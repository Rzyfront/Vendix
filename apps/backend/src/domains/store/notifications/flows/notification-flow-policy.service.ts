import { Inject, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import {
  STORE_SETTINGS_UPDATED_EVENT,
  StoreSettingsUpdatedEvent,
} from '@common/constants/store-settings-events';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import {
  NOTIFICATION_FLOWS,
  findNotificationFlowByEmission,
  getNotificationFlow,
} from './notification-flow-catalog';
import type {
  NotificationFlowAudience,
  NotificationFlowDefinition,
  NotificationFlowParam,
} from './notification-flow.types';

/** Redis key of the per-store snapshot; dropped when the store saves a flow. */
export const NOTIFICATION_FLOWS_CACHE_PREFIX = 'notif-flows:';
export const NOTIFICATION_FLOWS_CACHE_TTL_SECONDS = 60;
/**
 * Last configuration read from the database, shared by every process and kept
 * apart from the 60 s cache: a worker that never read the store still applies
 * it when the database fails, instead of the catalog defaults.
 */
export const NOTIFICATION_FLOWS_LAST_GOOD_PREFIX = 'notif-flows:last-good:';
export const NOTIFICATION_FLOWS_LAST_GOOD_TTL_SECONDS = 30 * 24 * 60 * 60;
/**
 * Second drop of the cache after a save: an emission that read the
 * database just before the save committed may write the old snapshot back
 * after the first drop. This one removes it.
 */
export const NOTIFICATION_FLOWS_REINVALIDATE_MS = 2000;
/** Stores whose last good snapshot is kept in memory for a database failure. */
const LAST_GOOD_SNAPSHOTS = 500;

/** `sound` column value meaning "no sound for this flow". */
export const NOTIFICATION_FLOW_SOUND_NONE = 'none';
/** `sound` column value meaning "the store default sound" (same as null). */
export const NOTIFICATION_FLOW_SOUND_DEFAULT = 'default';

/** Recipients chosen by the store for a flow that today goes to the whole store. */
export interface NotificationFlowRecipientsOverride {
  role_ids: number[];
  user_ids: number[];
}

/** One `store_notification_flows` row, only the columns the gate reads. */
export interface NotificationFlowOverride {
  enabled: boolean | null;
  in_app: boolean | null;
  sound: string | null;
  email_enabled: boolean | null;
  whatsapp_enabled: boolean | null;
  recipients: unknown;
  needs_attention: boolean;
}

/** Store settings the gate needs: default sound and the legacy `enabled_binding`s. */
export interface NotificationFlowSettingsSnapshot {
  /** `undefined` = unknown (the settings could not be read): see `liveSoundPayload`. */
  sound_id: string | null | undefined;
  /** `path → value`; `null` when the setting is missing or not a boolean. */
  bindings: Record<string, boolean | null>;
  /**
   * The settings were never read and cannot be read now: a flow switched by
   * a setting (`enabled_binding`) stays off, as its emitter did before the
   * module when it could not read that setting (r20 H8).
   */
  unknown?: true;
}

export interface StoreNotificationFlowsSnapshot {
  overrides: Record<string, NotificationFlowOverride>;
  settings: NotificationFlowSettingsSnapshot;
}

/** What a store receives for one emission, after its configuration (S6.1). */
export interface EffectiveNotificationFlow {
  /** `null` = an emission outside the catalog (a new notice: not sent, see `uncataloguedFlow`). */
  flow_key: string | null;
  audience: NotificationFlowAudience;
  locked: boolean;
  /** Master switch of the flow: off = no bell, no push, no email. */
  enabled: boolean;
  /** Bell + SSE + web push. */
  in_app: boolean;
  /** The store allows the email of this flow (personal preferences still apply). */
  email_enabled: boolean;
  /**
   * The hub queues this email (`email_enabled` and the flow has no emitter
   * that sends its own email). False for emissions outside the catalog.
   */
  hub_email: boolean;
  /**
   * The store allows WhatsApp for this customer flow. A message still needs
   * an enabled WhatsApp template assignment, a connected channel and an
   * approved template.
   */
  whatsapp_enabled: boolean;
  /** WhatsApp stopped (template no longer approved, channel disconnected). */
  needs_attention: boolean;
  /**
   * WhatsApp switch of the flow as the store saved it: `true` = turned on
   * from the settings screen (every variable was assigned then), `false` =
   * switched off, `null` = never touched (decided by its template assignment,
   * as before the flows).
   */
  whatsapp_switch: boolean | null;
  /**
   * Effective sound id, `null` = silent, `undefined` = the store default
   * could not be read (the browser plays the default it knows).
   */
  sound_id: string | null | undefined;
  /** Only flows delivered to the whole store; `null` = today's recipients. */
  recipients: NotificationFlowRecipientsOverride | null;
  /**
   * Only staff flows delivered to specific people (`targeted`): roles and
   * people who also get a copy; the person the notice belongs to keeps it.
   * `null` = no copies.
   */
  copies: NotificationFlowRecipientsOverride | null;
}

/**
 * Flows and settings never read and unreadable now: catalog defaults, except
 * the flows switched by a setting, which stay off (`unknown`), and the
 * store default sound unknown (`undefined`), so a live notice is not sent
 * as silent when the store does have a sound.
 */
const EMPTY_SNAPSHOT: StoreNotificationFlowsSnapshot = {
  overrides: {},
  settings: { sound_id: undefined, bindings: {}, unknown: true },
};

/**
 * `sound` of a live SSE event: `{ id }` the flow sound, `{ id: null }` a
 * silent flow; nothing when the store default is unknown, so the browser
 * plays the default sound it has, as an event without a flow does.
 */
export function liveSoundPayload(sound_id: string | null | undefined): { sound?: { id: string | null } } {
  return sound_id === undefined ? {} : { sound: { id: sound_id } };
}

/** Every setting path a flow binds its `enabled` to (read once per store). */
const BINDING_PATHS: readonly string[] = [
  ...new Set(
    NOTIFICATION_FLOWS.flatMap((flow) =>
      flow.enabled_binding ? [flow.enabled_binding.path] : [],
    ),
  ),
];

/**
 * A staff bell the screen offers no sound for (`bell_sound: false`, D82): its
 * emitter writes the row without the stream, so it never sounded. When it
 * goes to chosen recipients through the dispatcher it stays silent.
 */
export function offersNoSound(flow: NotificationFlowDefinition): boolean {
  return flow.audience === 'admin' && flow.channels.in_app && !flow.bell_sound;
}

/**
 * Effective configuration of a flow for a store (S5.3). Without an override
 * row it reproduces what every store receives today (S1.15):
 * - `enabled`: the legacy setting when the flow is bound to one, otherwise the
 *   catalog default (on for everything emitted today).
 * - `in_app`: the catalog default (every notice reaches the bell today; a
 *   flow without a configurable bell keeps whatever its emitter writes).
 * - `email_enabled`: the catalog default (broadcasts off, personal notices on).
 * - `sound_id`: the store default sound (`notifications.sound_id`); null = silent.
 * - `whatsapp_enabled`: on unless the store switched it off; whether a
 *   message goes out is still decided by its `template_assignments` row, as
 *   today. A flow that needs attention sends no WhatsApp until a person
 *   reviews it or its cause goes away (D70).
 * A locked flow can never be switched off nor lose its bell; a locked
 * customer flow never loses its email either (S1.13).
 */
export function computeEffectiveNotificationFlow(
  flow: NotificationFlowDefinition,
  override: NotificationFlowOverride | undefined,
  settings: NotificationFlowSettingsSnapshot,
): EffectiveNotificationFlow {
  const locked = flow.lock !== null;
  let enabled: boolean;
  if (locked) {
    enabled = true;
  } else if (flow.enabled_binding) {
    enabled =
      settings.bindings[flow.enabled_binding.path] ??
      (settings.unknown ? false : flow.enabled_binding.missing_value);
  } else {
    enabled = override?.enabled ?? flow.defaults.enabled;
  }

  const configured = configuredNotificationFlowChannels(flow, override);
  const in_app = enabled && configured.in_app;
  const email_enabled = enabled && configured.email_enabled;
  const needs_attention = override?.needs_attention ?? false;

  return {
    flow_key: flow.key,
    audience: flow.audience,
    locked,
    enabled,
    in_app,
    email_enabled,
    hub_email: email_enabled && flow.email_sender === 'hub',
    whatsapp_enabled:
      enabled && flow.channels.whatsapp && !needs_attention && override?.whatsapp_enabled !== false,
    needs_attention,
    whatsapp_switch: override?.whatsapp_enabled ?? null,
    // A flow whose bell the screen offers no sound for stays silent on every path (D82).
    sound_id:
      in_app && !offersNoSound(flow)
        ? resolveSound(override?.sound ?? null, settings.sound_id)
        : null,
    // A locked notice reaches its whole audience: recipients saved before
    // the lock never narrow it (the API refuses to save them on a locked flow).
    recipients:
      flow.delivery === 'broadcast' && !locked ? parseNotificationFlowRecipients(override?.recipients) : null,
    copies: takesCopies(flow) && !locked ? parseNotificationFlowRecipients(override?.recipients) : null,
  };
}

/**
 * Staff notices that belong to one person (task owner, waiter of the table,
 * store administrators): the store may add roles or people who also get a
 * copy (S8.4). The saved `recipients` of such a flow are those copies.
 */
export function takesCopies(flow: NotificationFlowDefinition): boolean {
  return flow.audience === 'admin' && flow.delivery === 'targeted';
}

/**
 * Bell and email of a flow as the store configured them, before the master
 * switch: what the settings screen shows and what the gate applies while the
 * flow is on.
 * - A flow without a configurable bell (`email_only`, like the daily task
 *   digest) keeps the bell row its emitter writes today.
 * - A locked flow never loses its bell; a locked customer flow never loses
 *   its email either (S1.13).
 */
export function configuredNotificationFlowChannels(
  flow: NotificationFlowDefinition,
  override: Pick<NotificationFlowOverride, 'in_app' | 'email_enabled'> | undefined,
): { in_app: boolean; email_enabled: boolean } {
  const locked = flow.lock !== null;
  return {
    in_app: locked || !flow.channels.in_app || (override?.in_app ?? flow.defaults.in_app),
    email_enabled:
      flow.channels.email &&
      ((locked && flow.audience === 'customer') ||
        (override?.email_enabled ?? flow.defaults.email)),
  };
}

/**
 * Emission without a flow (S4.3). Every type sent today has a flow (the enum
 * coverage spec), so a type outside the catalog is by definition a new
 * notice: like every new notice it starts off (D129). The gate logs it as an
 * error so the missing flow gets added.
 */
function uncataloguedFlow(): EffectiveNotificationFlow {
  return {
    flow_key: null,
    audience: 'admin',
    locked: false,
    enabled: false,
    in_app: false,
    email_enabled: false,
    hub_email: false,
    whatsapp_enabled: false,
    needs_attention: false,
    whatsapp_switch: null,
    sound_id: null,
    recipients: null,
    copies: null,
  };
}

function resolveSound(
  sound: string | null,
  store_default: string | null | undefined,
): string | null | undefined {
  if (!sound || sound === NOTIFICATION_FLOW_SOUND_DEFAULT) return store_default;
  if (sound === NOTIFICATION_FLOW_SOUND_NONE) return null;
  return sound;
}

/** Positive integer ids, without repeats. */
function idList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is number => Number.isInteger(id) && id > 0))];
}

/** `null` unless the store picked at least one role or user. */
export function parseNotificationFlowRecipients(value: unknown): NotificationFlowRecipientsOverride | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as { role_ids?: unknown; user_ids?: unknown };
  const recipients = { role_ids: idList(raw.role_ids), user_ids: idList(raw.user_ids) };
  return recipients.role_ids.length > 0 || recipients.user_ids.length > 0
    ? recipients
    : null;
}

/** Value at a dotted path (`<section>.<field>`) of the `store_settings.settings` JSON. */
export function readSettingsPath(settings: unknown, path: string): unknown {
  let current: unknown = settings;
  for (const part of path.split('.')) {
    if (!current || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/** A number of the parameter type (whole unless `decimal`) within the catalog range. */
export function isNotificationFlowParamValue(param: NotificationFlowParam, value: unknown): value is number {
  return (
    typeof value === 'number' &&
    (param.type === 'decimal' ? Number.isFinite(value) : Number.isInteger(value)) &&
    value >= param.min &&
    value <= param.max
  );
}

/**
 * Value of a flow parameter for a store: its bound setting when it is a
 * valid value, otherwise the catalog default. The screen shows and the
 * emitter uses this same value.
 */
export function notificationFlowParamValue(settings: unknown, param: NotificationFlowParam): number {
  const value = readSettingsPath(settings, param.binding);
  return isNotificationFlowParamValue(param, value) ? value : param.default;
}

/** Default sound and `enabled_binding` values of a store, from its `store_settings.settings`. */
export function notificationFlowSettingsSnapshot(settings: unknown): NotificationFlowSettingsSnapshot {
  const sound_id = readSettingsPath(settings, 'notifications.sound_id');
  const bindings: Record<string, boolean | null> = {};
  for (const path of BINDING_PATHS) {
    const value = readSettingsPath(settings, path);
    bindings[path] = typeof value === 'boolean' ? value : null;
  }
  return { sound_id: typeof sound_id === 'string' && sound_id ? sound_id : null, bindings };
}

/** Variant written by emitters that share a notification type (S6.2). */
function emissionVariant(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const variant = (data as { flow_variant?: unknown }).flow_variant;
  return typeof variant === 'string' && variant ? variant : null;
}

/**
 * Single decision point of every notice (odd/tasks/notificaciones-por-flujo.md
 * §S6). Runs without request context (listeners, crons), so the store is
 * always explicit and reads go through `GlobalPrismaService`.
 *
 * Never throws and never blocks a business flow: if the configuration cannot
 * be read, the catalog defaults apply, which reproduce today's behavior.
 */
@Injectable()
export class NotificationFlowPolicyService {
  private readonly logger = new Logger(NotificationFlowPolicyService.name);
  /** Emissions without a flow already warned about in this process. */
  private readonly warned = new Set<string>();
  /**
   * Last snapshot read per store: when the database fails, the gate
   * keeps what the store configured instead of switching back on what it
   * switched off. Only without any previous read do the catalog defaults apply.
   */
  private readonly lastGood = new Map<number, StoreNotificationFlowsSnapshot>();
  /**
   * Read of each store in progress: a burst of notices of one store (a bulk
   * stock adjustment) with the cache empty or expired shares one read
   * instead of one database round trip per notice.
   */
  private readonly inflight = new Map<number, Promise<StoreNotificationFlowsSnapshot>>();

  constructor(
    private readonly global_prisma: GlobalPrismaService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /** Configuration that governs an emission of `type` (variant in `data.flow_variant`). */
  async resolveEmission(
    store_id: number,
    type: string,
    data?: unknown,
  ): Promise<EffectiveNotificationFlow> {
    const variant = emissionVariant(data);
    const flow = findNotificationFlowByEmission(type, variant);
    if (!flow) {
      const id = variant ? `${type}/${variant}` : type;
      if (!this.warned.has(id)) {
        this.warned.add(id);
        this.logger.error(
          `Notification "${id}" has no flow in the catalog; not sent (a new notice starts off). Add its flow.`,
        );
      }
      return uncataloguedFlow();
    }
    const snapshot = await this.snapshot(store_id);
    return computeEffectiveNotificationFlow(flow, snapshot.overrides[flow.key], snapshot.settings);
  }

  /** Configuration of a flow by key (email-only flows and direct senders). */
  async resolveFlow(store_id: number, flow_key: string): Promise<EffectiveNotificationFlow> {
    const flow = getNotificationFlow(flow_key);
    if (!flow) throw new Error(`Unknown notification flow "${flow_key}"`);
    const snapshot = await this.snapshot(store_id);
    return computeEffectiveNotificationFlow(flow, snapshot.overrides[flow.key], snapshot.settings);
  }

  /**
   * Stores that switched on at least one of `flow_keys`, for a job that
   * would otherwise walk the rows of every store. Only meaningful for flows
   * that are off unless a store turns them on (off by default, no lock, no
   * setting binding): for any other flow, and when the rows cannot be read,
   * returns `null` = "do not filter", and the per-store gate decides as before.
   */
  async storesWithFlowsOn(flow_keys: readonly string[]): Promise<number[] | null> {
    const offUnlessSwitched = flow_keys.every((key) => {
      const flow = getNotificationFlow(key);
      return !!flow && !flow.defaults.enabled && flow.lock === null && !flow.enabled_binding;
    });
    if (!offUnlessSwitched) return null;
    try {
      const rows = await this.global_prisma.store_notification_flows.findMany({
        where: { flow_key: { in: [...flow_keys] }, enabled: true },
        select: { store_id: true },
        distinct: ['store_id'],
      });
      return rows.map((row: { store_id: number }) => row.store_id);
    } catch (error) {
      this.logger.warn(`Stores with ${flow_keys.join(', ')} on not read: ${(error as Error)?.message}`);
      return null;
    }
  }

  /**
   * Drops the cached snapshot of the store; call it after saving its flows or
   * settings. The last good copy is replaced by a fresh read, never dropped:
   * if the database fails right after a save, the gate keeps what was saved
   * instead of falling back to the catalog defaults.
   */
  async invalidate(store_id: number): Promise<void> {
    // A read that started before the save must not be shared after it.
    this.inflight.delete(store_id);
    try {
      const snapshot = this.remember(store_id, await this.load(store_id));
      await this.shareLastGood(store_id, snapshot);
    } catch (error) {
      this.logger.warn(
        `Notification flows of store ${store_id} not re-read after a save; the last read stays: ${(error as Error)?.message}`,
      );
    }
    await this.dropCache(store_id);
    const again = setTimeout(() => void this.dropCache(store_id), NOTIFICATION_FLOWS_REINVALIDATE_MS);
    again.unref?.();
  }

  private async dropCache(store_id: number): Promise<void> {
    try {
      await this.redis.del(this.cacheKey(store_id));
    } catch (error) {
      this.logger.warn(
        `Notification flows cache of store ${store_id} not invalidated: ${(error as Error)?.message}`,
      );
    }
  }

  /**
   * The snapshot keeps the default sound and the switches bound to the store
   * settings (`low_stock_alerts`, hospitality e-mails…): a save from the
   * general preferences drops it so the next notice reads the new value.
   */
  @OnEvent(STORE_SETTINGS_UPDATED_EVENT)
  async onStoreSettingsUpdated(event: StoreSettingsUpdatedEvent): Promise<void> {
    if (!event?.store_id) return;
    if (!event.lazy) return this.invalidate(event.store_id);
    // A bulk write: the next notice reads the store again, no read now.
    this.inflight.delete(event.store_id);
    await this.dropCache(event.store_id);
  }

  private cacheKey(store_id: number): string {
    return `${NOTIFICATION_FLOWS_CACHE_PREFIX}${store_id}`;
  }

  private snapshot(store_id: number): Promise<StoreNotificationFlowsSnapshot> {
    const running = this.inflight.get(store_id);
    if (running) return running;
    const read = this.readSnapshot(store_id).finally(() => {
      if (this.inflight.get(store_id) === read) this.inflight.delete(store_id);
    });
    this.inflight.set(store_id, read);
    return read;
  }

  private async readSnapshot(store_id: number): Promise<StoreNotificationFlowsSnapshot> {
    const key = this.cacheKey(store_id);
    try {
      const cached = await this.redis.get(key);
      if (cached) return this.remember(store_id, JSON.parse(cached) as StoreNotificationFlowsSnapshot);
    } catch (error) {
      this.logger.debug(
        `Notification flows cache unreadable for store ${store_id}: ${(error as Error)?.message}`,
      );
    }

    let snapshot: StoreNotificationFlowsSnapshot;
    try {
      snapshot = await this.load(store_id);
    } catch (error) {
      const last = this.lastGood.get(store_id) ?? (await this.sharedLastGood(store_id));
      const reason = (error as Error)?.message;
      if (last) {
        this.logger.warn(`Notification flows of store ${store_id} unreadable; last read configuration applies: ${reason}`);
      } else {
        // Never read by any process in the last 30 days: the catalog defaults
        // may send a flow the store switched off until the database answers.
        this.logger.error(
          `Notification flows of store ${store_id} unreadable and no last read configuration; catalog defaults apply (flows the store switched off may go out): ${reason}`,
        );
      }
      return last ?? EMPTY_SNAPSHOT;
    }
    this.remember(store_id, snapshot);
    await this.shareLastGood(store_id, snapshot);

    try {
      await this.redis.set(key, JSON.stringify(snapshot), 'EX', NOTIFICATION_FLOWS_CACHE_TTL_SECONDS);
    } catch {
      // Without cache the next emission reads the database again.
    }
    return snapshot;
  }

  /** Keeps a configuration just read from the database for every process (see `NOTIFICATION_FLOWS_LAST_GOOD_PREFIX`). */
  private async shareLastGood(store_id: number, snapshot: StoreNotificationFlowsSnapshot): Promise<void> {
    try {
      await this.redis.set(
        `${NOTIFICATION_FLOWS_LAST_GOOD_PREFIX}${store_id}`,
        JSON.stringify(snapshot),
        'EX',
        NOTIFICATION_FLOWS_LAST_GOOD_TTL_SECONDS,
      );
    } catch {
      // Only the in-memory copy of this process remains.
    }
  }

  private async sharedLastGood(store_id: number): Promise<StoreNotificationFlowsSnapshot | null> {
    try {
      const shared = await this.redis.get(`${NOTIFICATION_FLOWS_LAST_GOOD_PREFIX}${store_id}`);
      return shared ? this.remember(store_id, JSON.parse(shared) as StoreNotificationFlowsSnapshot) : null;
    } catch {
      return null;
    }
  }

  private remember(
    store_id: number,
    snapshot: StoreNotificationFlowsSnapshot,
  ): StoreNotificationFlowsSnapshot {
    this.lastGood.delete(store_id);
    this.lastGood.set(store_id, snapshot);
    if (this.lastGood.size > LAST_GOOD_SNAPSHOTS) {
      this.lastGood.delete(this.lastGood.keys().next().value as number);
    }
    return snapshot;
  }

  private async load(store_id: number): Promise<StoreNotificationFlowsSnapshot> {
    const [rows, settingsRow] = await Promise.all([
      this.global_prisma.store_notification_flows.findMany({
        where: { store_id },
        select: {
          flow_key: true,
          enabled: true,
          in_app: true,
          sound: true,
          email_enabled: true,
          whatsapp_enabled: true,
          recipients: true,
          needs_attention: true,
        },
      }),
      this.global_prisma.store_settings.findFirst({
        where: { store_id },
        select: { settings: true },
      }),
    ]);

    const overrides: Record<string, NotificationFlowOverride> = {};
    for (const { flow_key, ...override } of rows) overrides[flow_key] = override;

    return { overrides, settings: notificationFlowSettingsSnapshot(settingsRow?.settings ?? null) };
  }
}
