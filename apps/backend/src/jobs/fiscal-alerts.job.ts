import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { fiscal_document_type_enum } from '@prisma/client';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import { NotificationsService } from '../domains/store/notifications/notifications.service';
import { PlatformNotificationsService } from '../domains/superadmin/platform-notifications/platform-notifications.service';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Colombia has no daylight saving time: fixed UTC-5. */
const COLOMBIA_OFFSET_MS = 5 * 60 * 60 * 1000;

/** Certificates are reported from 30 days before expiry (tiers 30/15/7/expired). */
export const CERTIFICATE_ALERT_DAYS = 30;
/** A numbering range is "running out" at ≤10 % of its authorized size. */
export const RESOLUTION_LOW_PERCENT = 10;
/**
 * QUI-1196 · A resolution is "about to expire" from 30 days before `valid_to`,
 * with the certificate tiers (30/15/7). Its own flow (`resolution_expiry_fiscal`,
 * variant `expiring`), which starts off in every store.
 */
export const RESOLUTION_EXPIRY_ALERT_DAYS = 30;
/** Default business days without progress before an onboarding is stale. */
export const DEFAULT_ONBOARDING_STALE_BUSINESS_DAYS = 5;
/** Env var that overrides the stale threshold (positive integer). */
export const ONBOARDING_STALE_ENV = 'FISCAL_ONBOARDING_STALE_BUSINESS_DAYS';
/** A stale onboarding reminds the store at most once per this many days. */
export const ONBOARDING_STORE_REMINDER_DAYS = 7;
/**
 * Business days after the stale threshold during which a stalled onboarding is
 * still reported (≈4 weekly reminders). Past it the tenant is treated as having
 * set e-invoicing aside and is no longer reminded nor listed in the digest.
 */
export const ONBOARDING_REMINDER_WINDOW_BUSINESS_DAYS = 20;
/** Low (not yet exhausted) numbering and expired certificates repeat weekly. */
export const WEEKLY_REMINDER_DAYS = 7;
/** Max stores listed by name in the internal (platform) digest body. */
const PLATFORM_DIGEST_MAX_LINES = 10;

export type FiscalAlertType =
  | 'certificate_expiry_fiscal'
  | 'resolution_range_low_fiscal'
  | 'onboarding_stale_fiscal';

/** Onboarding statuses that still have steps left (not done, not dead). */
const ONBOARDING_OPEN_STATUSES = ['not_started', 'testing', 'test_set_passed'] as const;
/** Statuses where the certificate is in use (signing tests or production). */
const CERTIFICATE_ACTIVE_STATUSES = ['testing', 'test_set_passed', 'enabled'] as const;

const ENABLEMENT_STATUS_LABEL: Record<string, string> = {
  not_started: 'sin iniciar',
  testing: 'en pruebas con la DIAN',
  test_set_passed: 'con el set de pruebas aprobado, sin pasar a producción',
};

const DOCUMENT_TYPE_LABEL: Record<fiscal_document_type_enum, string> = {
  sales_invoice: 'factura electrónica',
  credit_note: 'nota crédito',
  debit_note: 'nota débito',
  support_document: 'documento soporte',
  support_adjustment_note: 'nota de ajuste del documento soporte',
  payroll: 'nómina electrónica',
  payroll_adjustment: 'nota de ajuste de nómina',
  pos_equivalent_document: 'documento equivalente POS',
  equivalent_adjustment_note: 'nota de ajuste del documento equivalente',
};

const STORE_ROUTE: Record<FiscalAlertType, string> = {
  certificate_expiry_fiscal: '/admin/invoicing/dian-config',
  resolution_range_low_fiscal: '/admin/invoicing/resolutions',
  onboarding_stale_fiscal: '/admin/invoicing/activation',
};

/** One fact about one fiscal owner (store, or organization when store_id is null). */
export interface FiscalAlertItem {
  type: FiscalAlertType;
  organization_id: number;
  store_id: number | null;
  /** Stable id of the fact (config / resolution group) for the payload. */
  ref: string;
  /**
   * Stage of the fact (certificate tier, low/exhausted, stale). A store is told
   * again only when the stage changes or `repeat_days` have passed since the
   * last notification that carried this same (ref, stage).
   */
  stage: string;
  /** Minimum days between two notifications of the same (ref, stage). */
  repeat_days: number;
  /**
   * `data.flow_variant` of the store notice: the fact belongs to another flow
   * of the same type. Told only to the store, never in the platform digest.
   */
  flow_variant?: string;
  /** Lower = more urgent; used to pick the title of a grouped alert. */
  urgency: number;
  title: string;
  line: string;
  data: Record<string, unknown>;
}

export interface FiscalAlertsRunResult {
  store_notifications: number;
  store_skipped_duplicates: number;
  platform_notifications: number;
}

/** UTC instant where the Colombia calendar day containing `now` starts. */
export function colombiaDayStart(now: Date): Date {
  const index = Math.floor((now.getTime() - COLOMBIA_OFFSET_MS) / DAY_MS);
  return new Date(index * DAY_MS + COLOMBIA_OFFSET_MS);
}

/** `YYYY-MM-DD` of the Colombia calendar day containing `now`. */
export function colombiaDayKey(now: Date): string {
  return new Date(now.getTime() - COLOMBIA_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Business days (Mon–Fri, Colombia calendar) strictly after `from` and up to
 * the day of `to`, inclusive. National holidays are not discounted. Stops
 * counting at `cap` so a years-old record never loops for long.
 */
export function countBusinessDays(from: Date, to: Date, cap = 365): number {
  const fromIndex = Math.floor((from.getTime() - COLOMBIA_OFFSET_MS) / DAY_MS);
  const toIndex = Math.floor((to.getTime() - COLOMBIA_OFFSET_MS) / DAY_MS);
  let count = 0;
  for (let day = fromIndex + 1; day <= toIndex && count < cap; day++) {
    const weekday = new Date(day * DAY_MS).getUTCDay();
    if (weekday !== 0 && weekday !== 6) count++;
  }
  return count;
}

/** Reads the stale threshold from the environment; invalid → default. */
export function resolveOnboardingStaleBusinessDays(
  raw: string | undefined = process.env[ONBOARDING_STALE_ENV],
): number {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1
    ? parsed
    : DEFAULT_ONBOARDING_STALE_BUSINESS_DAYS;
}

/** Whole days until `expiry` (≤0 means already expired). */
export function certificateDaysRemaining(expiry: Date, now: Date): number {
  return Math.ceil((expiry.getTime() - now.getTime()) / DAY_MS);
}

export function buildCertificateItem(
  config: {
    id: number;
    organization_id: number;
    store_id: number | null;
    name: string;
    nit: string;
    certificate_expiry: Date;
  },
  now: Date,
): FiscalAlertItem | null {
  const days = certificateDaysRemaining(config.certificate_expiry, now);
  if (days > CERTIFICATE_ALERT_DAYS) return null;

  const who = `El certificado digital de "${config.name}" (NIT ${config.nit})`;
  // Tiers 30/15/7: told once on entering the 30- and 15-day tiers, daily in the
  // last 7 days, and weekly once expired (it stays blocking until renewed).
  let title: string;
  let line: string;
  let stage: string;
  let repeat_days: number;
  if (days <= 0) {
    title = 'Certificado DIAN vencido';
    line = `${who} venció. No podrás emitir documentos electrónicos hasta renovarlo.`;
    stage = 'expired';
    repeat_days = WEEKLY_REMINDER_DAYS;
  } else if (days <= 7) {
    title = `Certificado DIAN vence en ${days} ${days === 1 ? 'día' : 'días'}`;
    line = `${who} vence en ${days} ${days === 1 ? 'día' : 'días'}. Renuévalo ya para no interrumpir la facturación.`;
    stage = 'tier_7';
    repeat_days = 1;
  } else if (days <= 15) {
    title = `Certificado DIAN vence en ${days} días`;
    line = `${who} vence en ${days} días. Planea su renovación pronto.`;
    stage = 'tier_15';
    repeat_days = 15 - 7;
  } else {
    title = `Certificado DIAN vence en ${days} días`;
    line = `${who} vence en ${days} días. Recuerda renovarlo a tiempo.`;
    stage = 'tier_30';
    repeat_days = CERTIFICATE_ALERT_DAYS - 15;
  }

  return {
    type: 'certificate_expiry_fiscal',
    organization_id: config.organization_id,
    store_id: config.store_id,
    ref: `dian_configuration:${config.id}`,
    stage,
    repeat_days,
    urgency: days,
    title,
    line,
    data: {
      dian_configuration_id: config.id,
      tier: stage,
      days_remaining: days,
      certificate_expiry: config.certificate_expiry.toISOString(),
    },
  };
}

/**
 * Groups active resolutions by owner + document type and reports the groups at
 * ≤10 % of their combined authorized range. Measured against the AUTHORIZED
 * range (same rule as `FiscalProductionReadinessService`); summing every active
 * resolution of the type means a tenant who already loaded the next resolution
 * is not warned.
 */
export function buildResolutionItems(
  resolutions: Array<{
    id: number;
    organization_id: number;
    store_id: number | null;
    document_type: fiscal_document_type_enum;
    prefix: string;
    range_from: number;
    range_to: number;
    current_number: number;
  }>,
): FiscalAlertItem[] {
  const groups = new Map<
    string,
    {
      organization_id: number;
      store_id: number | null;
      document_type: fiscal_document_type_enum;
      total: number;
      remaining: number;
      prefixes: string[];
      resolution_ids: number[];
    }
  >();

  for (const r of resolutions) {
    const total = r.range_to - r.range_from + 1;
    if (total <= 0) continue;
    const used_up_to = Math.max(r.current_number, r.range_from - 1);
    const remaining = Math.min(total, Math.max(0, r.range_to - used_up_to));
    const key = `${r.organization_id}:${r.store_id ?? 'org'}:${r.document_type}`;
    const group = groups.get(key) ?? {
      organization_id: r.organization_id,
      store_id: r.store_id,
      document_type: r.document_type,
      total: 0,
      remaining: 0,
      prefixes: [],
      resolution_ids: [],
    };
    group.total += total;
    group.remaining += remaining;
    if (!group.prefixes.includes(r.prefix)) group.prefixes.push(r.prefix);
    group.resolution_ids.push(r.id);
    groups.set(key, group);
  }

  const items: FiscalAlertItem[] = [];
  for (const g of groups.values()) {
    const percent = (g.remaining / g.total) * 100;
    if (percent > RESOLUTION_LOW_PERCENT) continue;
    const rounded = Math.round(percent * 10) / 10;
    const label = DOCUMENT_TYPE_LABEL[g.document_type] ?? g.document_type;
    const prefixes = g.prefixes.join(', ') || '(sin prefijo)';
    const line =
      g.remaining === 0
        ? `La numeración de ${label} (prefijo ${prefixes}) se agotó. Solicita una nueva autorización en la DIAN y cárgala en Resoluciones para seguir emitiendo.`
        : `A la numeración de ${label} (prefijo ${prefixes}) le quedan ${g.remaining} ${g.remaining === 1 ? 'número' : 'números'} (${rounded} % del rango). Solicita una nueva autorización en la DIAN antes de que se agote.`;
    items.push({
      type: 'resolution_range_low_fiscal',
      organization_id: g.organization_id,
      store_id: g.store_id,
      ref: `resolutions:${g.store_id ?? `org-${g.organization_id}`}:${g.document_type}`,
      // Running low → weekly; reaching zero is a new stage, so it is told at
      // once, then weekly while no new resolution is loaded.
      stage: g.remaining === 0 ? 'exhausted' : 'low',
      repeat_days: WEEKLY_REMINDER_DAYS,
      urgency: g.remaining,
      title:
        g.remaining === 0
          ? `Numeración de ${label} agotada`
          : `Numeración de ${label} por agotarse`,
      line,
      data: {
        document_type: g.document_type,
        remaining: g.remaining,
        percent_remaining: rounded,
        resolution_ids: g.resolution_ids,
      },
    });
  }
  return items;
}

/** Tier of a date `days` ahead (certificate cadence); null past the alert window. */
function expiryTier(days: number, window: number): { stage: string; repeat_days: number } | null {
  if (days > window) return null;
  if (days <= 7) return { stage: 'tier_7', repeat_days: 1 };
  if (days <= 15) return { stage: 'tier_15', repeat_days: 15 - 7 };
  return { stage: 'tier_30', repeat_days: window - 15 };
}

/**
 * QUI-1196 · Resolutions about to expire by date, per owner + document type.
 * The group is measured by its LATEST `valid_to` among the resolutions that
 * still have numbers: a tenant who already loaded the next resolution is not
 * warned, and an exhausted one is told by `buildResolutionItems`.
 */
export function buildResolutionExpiryItems(
  resolutions: Array<{
    id: number;
    organization_id: number;
    store_id: number | null;
    document_type: fiscal_document_type_enum;
    prefix: string;
    range_to: number;
    current_number: number;
    valid_to: Date;
  }>,
  now: Date,
): FiscalAlertItem[] {
  const groups = new Map<
    string,
    {
      organization_id: number;
      store_id: number | null;
      document_type: fiscal_document_type_enum;
      valid_to: Date;
      prefixes: string[];
      resolution_ids: number[];
    }
  >();
  for (const r of resolutions) {
    if (r.current_number >= r.range_to || !(r.valid_to instanceof Date)) continue;
    const key = `${r.organization_id}:${r.store_id ?? 'org'}:${r.document_type}`;
    const group = groups.get(key);
    if (!group) {
      groups.set(key, {
        organization_id: r.organization_id,
        store_id: r.store_id,
        document_type: r.document_type,
        valid_to: r.valid_to,
        prefixes: [r.prefix],
        resolution_ids: [r.id],
      });
      continue;
    }
    if (r.valid_to > group.valid_to) group.valid_to = r.valid_to;
    if (!group.prefixes.includes(r.prefix)) group.prefixes.push(r.prefix);
    group.resolution_ids.push(r.id);
  }

  const items: FiscalAlertItem[] = [];
  for (const g of groups.values()) {
    const days = Math.max(0, Math.ceil((g.valid_to.getTime() - now.getTime()) / DAY_MS));
    const tier = expiryTier(days, RESOLUTION_EXPIRY_ALERT_DAYS);
    if (!tier) continue;
    const label = DOCUMENT_TYPE_LABEL[g.document_type] ?? g.document_type;
    const prefixes = g.prefixes.join(', ') || '(sin prefijo)';
    const [y, m, d] = colombiaDayKey(g.valid_to).split('-');
    const when = days === 0 ? 'hoy' : `en ${days} ${days === 1 ? 'día' : 'días'}`;
    items.push({
      type: 'resolution_range_low_fiscal',
      flow_variant: 'expiring',
      organization_id: g.organization_id,
      store_id: g.store_id,
      ref: `resolution_expiry:${g.store_id ?? `org-${g.organization_id}`}:${g.document_type}:${g.valid_to.toISOString().slice(0, 10)}`,
      stage: tier.stage,
      repeat_days: tier.repeat_days,
      urgency: days,
      title: `Resolución de ${label} vence ${when}`,
      line: `La resolución de numeración de ${label} (prefijo ${prefixes}) vence el ${d}/${m}/${y}. Solicita una nueva autorización en la DIAN y cárgala en Resoluciones antes de esa fecha.`,
      data: {
        document_type: g.document_type,
        days_remaining: days,
        valid_to: g.valid_to.toISOString(),
        resolution_ids: g.resolution_ids,
      },
    });
  }
  return items;
}

/** Most recent of the given dates (nulls ignored); null when none. */
function latestDate(dates: Array<Date | null | undefined>): Date | null {
  let latest: Date | null = null;
  for (const d of dates) {
    if (d && (!latest || d.getTime() > latest.getTime())) latest = d;
  }
  return latest;
}

export function buildOnboardingItem(
  config: {
    id: number;
    organization_id: number;
    store_id: number | null;
    name: string;
    enablement_status: string;
    created_at: Date | null;
    updated_at: Date | null;
    /**
     * Other traces of progress: certificate upload, enablement, latest DIAN
     * audit log (test-set sends, status checks) and latest identity document.
     * `dian_configurations.updated_at` has no `@updatedAt`, and the enablement
     * flow changes the status without touching it, so on its own it freezes
     * at creation time.
     */
    activity_at?: Array<Date | null | undefined>;
  },
  now: Date,
  threshold: number,
): FiscalAlertItem | null {
  const last_activity = latestDate([
    config.created_at,
    config.updated_at,
    ...(config.activity_at ?? []),
  ]);
  if (!last_activity) return null;
  const business_days = countBusinessDays(last_activity, now);
  if (business_days < threshold) return null;
  // Past the reminder window the tenant set e-invoicing aside: stop nagging.
  if (business_days > threshold + ONBOARDING_REMINDER_WINDOW_BUSINESS_DAYS) return null;

  const status = ENABLEMENT_STATUS_LABEL[config.enablement_status] ?? config.enablement_status;
  return {
    type: 'onboarding_stale_fiscal',
    organization_id: config.organization_id,
    store_id: config.store_id,
    ref: `dian_configuration:${config.id}`,
    stage: 'stale',
    repeat_days: ONBOARDING_STORE_REMINDER_DAYS,
    urgency: -business_days,
    title: 'La activación de la facturación electrónica no avanza',
    line: `La configuración DIAN "${config.name}" sigue ${status} hace ${business_days} días hábiles. Retómala en Facturación › Activar facturación electrónica; si necesitas ayuda, escríbenos.`,
    data: {
      dian_configuration_id: config.id,
      enablement_status: config.enablement_status,
      business_days_without_progress: business_days,
      last_activity_at: last_activity.toISOString(),
    },
  };
}

/**
 * QUI-1083 — unified daily fiscal alerts. Replaces `CertificateExpiryAlertJob`
 * (which reused `low_stock` as its type and repeated itself on every run).
 *
 * Detects, across every tenant:
 * 1. DIAN certificates expiring in ≤30 days or already expired (tiers 30/15/7).
 * 2. Numbering ranges at ≤10 % of their authorized size, per document type,
 *    and (QUI-1196) resolutions ≤30 days from `valid_to` with no newer one
 *    loaded, under their own flow (variant `expiring`, store only).
 * 3. Fiscal onboarding stalled for N business days (env
 *    `FISCAL_ONBOARDING_STALE_BUSINESS_DAYS`, default 5).
 *
 * Each fact notifies the store (bell + SSE + web push through
 * `NotificationsService`, with its own type and route) and feeds ONE internal
 * digest per type for the Vendix team in the super-admin platform feed
 * (`PlatformNotificationsService`), never in a store bell.
 *
 * Cadence per fact (ref + stage): certificates are told on entering the 30-
 * and 15-day tiers, daily in the last 7 days and weekly once expired; low or
 * exhausted numbering weekly (exhausting is a new stage, told at once); stale
 * onboarding weekly, for at most `ONBOARDING_REMINDER_WINDOW_BUSINESS_DAYS`
 * business days past the threshold. A re-run on the same day finds the rows
 * already written and writes nothing (read-then-write: not atomic across two
 * concurrent runs; crons only mount on the worker role). Tenants without
 * `dian_configurations` simply produce no certificate/onboarding facts; the
 * resolution check does not depend on them. Never throws.
 */
@Injectable()
export class FiscalAlertsJob {
  private readonly logger = new Logger(FiscalAlertsJob.name);
  private isRunning = false;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly notifications: NotificationsService,
    private readonly platformNotifications: PlatformNotificationsService,
  ) {}

  /**
   * What the store was already told since `since`: its bell rows and, when the
   * store turned the bell off and the e-mail on, the e-mails queued without a
   * bell row (they keep the notice data). Without the second source the same
   * fact would go out by e-mail on every run (QUI-1196).
   */
  private async recentStoreAlerts(
    store_id: number,
    type: FiscalAlertType,
    since: Date,
  ): Promise<Array<{ created_at: Date | null; data: unknown }>> {
    const [bell, emails] = await Promise.all([
      this.prisma.notifications.findMany({
        where: { scope: 'store', store_id, type, created_at: { gte: since } },
        select: { created_at: true, data: true },
      }),
      this.prisma.notification_deliveries.findMany({
        where: {
          store_id,
          type,
          channel: 'email',
          notification_id: null,
          created_at: { gte: since },
        },
        select: { created_at: true, payload: true },
      }),
    ]);
    return [
      ...bell,
      ...emails.map((row) => ({
        created_at: row.created_at,
        data: (row.payload as { data?: unknown } | null)?.data ?? null,
      })),
    ];
  }

  @Cron('0 8 * * *', { timeZone: 'America/Bogota' })
  async handleFiscalAlerts(): Promise<void> {
    if (this.isRunning) {
      this.logger.warn('Fiscal alerts already running, skipping');
      return;
    }
    this.isRunning = true;
    try {
      const result = await this.runOnce();
      this.logger.log(
        `Fiscal alerts: ${result.store_notifications} store notification(s), ${result.store_skipped_duplicates} duplicate(s) skipped, ${result.platform_notifications} platform digest(s)`,
      );
    } catch (err: any) {
      this.logger.error(`Fiscal alerts run failed: ${err?.message ?? err}`, err?.stack);
    } finally {
      this.isRunning = false;
    }
  }

  /** Visible for tests; `now` is injectable to pin the clock. */
  async runOnce(now: Date = new Date()): Promise<FiscalAlertsRunResult> {
    const items = [
      ...(await this.safeCollect('certificates', () => this.collectCertificates(now))),
      ...(await this.safeCollect('resolutions', () => this.collectResolutions(now))),
      ...(await this.safeCollect('onboarding', () => this.collectOnboarding(now))),
    ];

    const result: FiscalAlertsRunResult = {
      store_notifications: 0,
      store_skipped_duplicates: 0,
      platform_notifications: 0,
    };
    if (items.length === 0) return result;

    const storesByItem = await this.resolveTargetStores(items);

    // Store alerts: one notification per (store, type, flow variant), grouping its facts.
    const byStoreType = new Map<
      string,
      { store_id: number; type: FiscalAlertType; flow_variant?: string; items: FiscalAlertItem[] }
    >();
    items.forEach((item, index) => {
      for (const store of storesByItem[index]) {
        const key = `${store.id}:${item.type}:${item.flow_variant ?? ''}`;
        const bucket = byStoreType.get(key) ?? {
          store_id: store.id,
          type: item.type,
          flow_variant: item.flow_variant,
          items: [],
        };
        bucket.items.push(item);
        byStoreType.set(key, bucket);
      }
    });

    const day_start = colombiaDayStart(now);
    const day_key = colombiaDayKey(now);
    /**
     * Facts due today by the store cadence, told or not: the digest is the
     * Vendix team's follow-up, so a store that silenced the flow (or kept
     * only its email) does not leave it (QUI-1196).
     */
    const notified = new Set<FiscalAlertItem>();
    for (const { store_id, type, flow_variant, items: group } of byStoreType.values()) {
      try {
        const max_repeat = Math.max(...group.map((i) => i.repeat_days));
        const recent = await this.recentStoreAlerts(
          store_id,
          type,
          reminderWindowStart(day_start, max_repeat),
        );
        const fresh = group.filter((item) => !alreadyNotified(item, recent, day_start));
        if (fresh.length === 0) {
          result.store_skipped_duplicates++;
          continue;
        }

        const sorted = [...fresh].sort((a, b) => a.urgency - b.urgency);
        const title =
          sorted.length === 1
            ? sorted[0].title
            : `${sorted[0].title} (+${sorted.length - 1} ${sorted.length - 1 === 1 ? 'alerta' : 'alertas'})`;
        const created = await this.notifications.createAndBroadcast(
          store_id,
          type,
          title.slice(0, 255),
          sorted.map((i) => i.line).join('\n'),
          {
            alert_type: type,
            alert_day: day_key,
            route: STORE_ROUTE[type],
            ...(flow_variant ? { flow_variant } : {}),
            items: sorted.map((i) => ({ ref: i.ref, stage: i.stage, ...i.data })),
          },
        );
        sorted.forEach((i) => notified.add(i));
        if (created) result.store_notifications++;
      } catch (err: any) {
        this.logger.error(`Fiscal alert ${type} for store ${store_id} failed: ${err?.message ?? err}`);
      }
    }

    // Internal digest for the Vendix team: one platform row per type per day,
    // listing only the facts due today by the store cadence, so the team
    // follows the same 30/15/7 and weekly cadence instead of a daily repeat.
    // The cadence is read from the digests themselves: a store that
    // switched the flow off writes no row, so its rows cannot tell whether
    // the team already saw the fact at this stage.
    const byType = new Map<FiscalAlertType, Array<{ item: FiscalAlertItem; stores: Array<{ id: number; name: string }> }>>();
    items.forEach((item, index) => {
      if (!notified.has(item) || item.flow_variant) return;
      const list = byType.get(item.type) ?? [];
      list.push({ item, stores: storesByItem[index] });
      byType.set(item.type, list);
    });
    for (const [type, all] of byType) {
      try {
        const max_repeat = Math.max(...all.map(({ item }) => item.repeat_days));
        const digested = await this.prisma.notifications.findMany({
          where: { scope: 'platform', type, created_at: { gte: reminderWindowStart(day_start, max_repeat) } },
          select: { created_at: true, data: true },
        });
        if (digested.some((row) => row.created_at && row.created_at >= day_start)) continue;
        const entries = all.filter(({ item }) => !alreadyNotified(item, digested, day_start));
        const digest = buildPlatformDigest(type, entries);
        if (!digest) continue;
        const written = await this.platformNotifications.notifyPlatform({
          type,
          title: digest.title,
          body: digest.body,
          severity: type === 'onboarding_stale_fiscal' ? 'info' : 'warning',
          data: {
            alert_type: type,
            alert_day: day_key,
            store_ids: digest.store_ids,
            items: entries.map(({ item }) => ({ ref: item.ref, stage: item.stage })),
          },
        });
        if (written > 0) result.platform_notifications++;
      } catch (err: any) {
        this.logger.error(`Fiscal platform digest ${type} failed: ${err?.message ?? err}`);
      }
    }

    return result;
  }

  private async safeCollect(
    label: string,
    collect: () => Promise<FiscalAlertItem[]>,
  ): Promise<FiscalAlertItem[]> {
    try {
      return await collect();
    } catch (err: any) {
      this.logger.error(`Fiscal alerts: ${label} check failed: ${err?.message ?? err}`);
      return [];
    }
  }

  private async collectCertificates(now: Date): Promise<FiscalAlertItem[]> {
    const configs = await this.prisma.dian_configurations.findMany({
      where: {
        enablement_status: { in: [...CERTIFICATE_ACTIVE_STATUSES] },
        certificate_expiry: {
          not: null,
          lte: new Date(now.getTime() + CERTIFICATE_ALERT_DAYS * DAY_MS),
        },
      },
      select: {
        id: true,
        organization_id: true,
        store_id: true,
        name: true,
        nit: true,
        certificate_expiry: true,
        certificate_fingerprint: true,
        configuration_type: true,
        organization: { select: { fiscal_scope: true } },
      },
      orderBy: { id: 'asc' },
    });
    // QUI-1451: con un solo NIT se envía con la configuración de la
    // organización; el certificado que quedó en la tienda ya no se usa.
    const replaceable = configs.filter(
      (c) => c.store_id != null && c.organization?.fiscal_scope === 'ORGANIZATION',
    );
    const consolidated = replaceable.length
      ? await this.prisma.dian_configurations.findMany({
          where: {
            organization_id: { in: replaceable.map((c) => c.organization_id) },
            store_id: null,
            enablement_status: 'enabled',
          },
          select: { organization_id: true, configuration_type: true },
        })
      : [];
    const typeKey = (c: { organization_id: number; configuration_type: string }) =>
      `${c.organization_id}:${c.configuration_type}`;
    const in_use = new Set(consolidated.map(typeKey));
    const active = configs.filter(
      (c) => !replaceable.includes(c) || !in_use.has(typeKey(c)),
    );
    // A cloned configuration (e.g. the "(Documento Soporte)" copy) carries the
    // same certificate: report each certificate once per owner.
    const seen = new Set<string>();
    const unique = active.filter((c) => {
      const key = `${c.organization_id}:${c.store_id ?? 'org'}:${
        c.certificate_fingerprint ?? c.certificate_expiry!.toISOString()
      }`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return unique
      .map((c) => buildCertificateItem({ ...c, certificate_expiry: c.certificate_expiry! }, now))
      .filter((i): i is FiscalAlertItem => i !== null);
  }

  private async collectResolutions(now: Date): Promise<FiscalAlertItem[]> {
    const resolutions = await this.prisma.invoice_resolutions.findMany({
      where: { is_active: true, valid_to: { gte: now } },
      select: {
        id: true,
        organization_id: true,
        store_id: true,
        document_type: true,
        prefix: true,
        range_from: true,
        range_to: true,
        current_number: true,
        valid_to: true,
      },
    });
    return [...buildResolutionItems(resolutions), ...buildResolutionExpiryItems(resolutions, now)];
  }

  private async collectOnboarding(now: Date): Promise<FiscalAlertItem[]> {
    const threshold = resolveOnboardingStaleBusinessDays();
    const configs = await this.prisma.dian_configurations.findMany({
      where: {
        enablement_status: { in: [...ONBOARDING_OPEN_STATUSES] },
        // Inherited enablement follows its parent; only the parent can stall.
        enablement_inherited_from_id: null,
      },
      select: {
        id: true,
        organization_id: true,
        store_id: true,
        name: true,
        enablement_status: true,
        created_at: true,
        updated_at: true,
        certificate_uploaded_at: true,
        enabled_at: true,
        dian_audit_logs: {
          select: { created_at: true },
          orderBy: { created_at: 'desc' },
          take: 1,
        },
        identity_documents: {
          select: { uploaded_at: true },
          orderBy: { uploaded_at: 'desc' },
          take: 1,
        },
      },
    });
    return configs
      .map((c) =>
        buildOnboardingItem(
          {
            id: c.id,
            organization_id: c.organization_id,
            store_id: c.store_id,
            name: c.name,
            enablement_status: c.enablement_status,
            created_at: c.created_at,
            updated_at: c.updated_at,
            activity_at: [
              c.certificate_uploaded_at,
              c.enabled_at,
              c.dian_audit_logs[0]?.created_at,
              c.identity_documents[0]?.uploaded_at,
            ],
          },
          now,
          threshold,
        ),
      )
      .filter((i): i is FiscalAlertItem => i !== null);
  }

  /**
   * Active target stores per item, in item order. A store-owned fact goes to
   * its store; an organization-owned fact (store_id null, fiscal scope
   * ORGANIZATION) fans out to every active store of the organization, because
   * `notifications` rows of scope store require a store.
   */
  private async resolveTargetStores(
    items: FiscalAlertItem[],
  ): Promise<Array<Array<{ id: number; name: string }>>> {
    const store_ids = [...new Set(items.filter((i) => i.store_id !== null).map((i) => i.store_id!))];
    const org_ids = [...new Set(items.filter((i) => i.store_id === null).map((i) => i.organization_id))];

    const stores = await this.prisma.stores.findMany({
      where: {
        is_active: true,
        OR: [
          ...(store_ids.length ? [{ id: { in: store_ids } }] : []),
          ...(org_ids.length ? [{ organization_id: { in: org_ids } }] : []),
        ],
      },
      select: { id: true, name: true, organization_id: true },
    });

    const byId = new Map(stores.map((s) => [s.id, s]));
    return items.map((item) =>
      item.store_id !== null
        ? byId.has(item.store_id)
          ? [{ id: item.store_id, name: byId.get(item.store_id)!.name }]
          : []
        : stores
            .filter((s) => s.organization_id === item.organization_id)
            .map((s) => ({ id: s.id, name: s.name })),
    );
  }
}

const PLATFORM_TITLE: Record<FiscalAlertType, (n: number) => string> = {
  certificate_expiry_fiscal: (n) =>
    `${n} ${n === 1 ? 'tienda con certificado DIAN' : 'tiendas con certificado DIAN'} por vencer o vencido`,
  resolution_range_low_fiscal: (n) =>
    `${n} ${n === 1 ? 'tienda con numeración' : 'tiendas con numeración'} por agotarse`,
  onboarding_stale_fiscal: (n) =>
    `${n} ${n === 1 ? 'tienda con activación fiscal' : 'tiendas con activación fiscal'} sin avanzar`,
};

/** Internal digest body: one line per affected store (capped), most urgent first. */
export function buildPlatformDigest(
  type: FiscalAlertType,
  entries: Array<{ item: FiscalAlertItem; stores: Array<{ id: number; name: string }> }>,
): { title: string; body: string; store_ids: number[] } | null {
  const lines: Array<{ urgency: number; text: string }> = [];
  const store_ids = new Set<number>();
  for (const { item, stores } of entries) {
    if (stores.length === 0) continue;
    stores.forEach((s) => store_ids.add(s.id));
    const names = stores.map((s) => `${s.name} (#${s.id})`).join(', ');
    lines.push({ urgency: item.urgency, text: `${names}: ${item.line}` });
  }
  if (store_ids.size === 0) return null;
  lines.sort((a, b) => a.urgency - b.urgency);
  const shown = lines.slice(0, PLATFORM_DIGEST_MAX_LINES).map((l) => `• ${l.text}`);
  if (lines.length > PLATFORM_DIGEST_MAX_LINES) {
    shown.push(`… y ${lines.length - PLATFORM_DIGEST_MAX_LINES} más.`);
  }
  return {
    title: PLATFORM_TITLE[type](store_ids.size),
    body: shown.join('\n'),
    store_ids: [...store_ids],
  };
}

/** Start of the look-back window for a fact that repeats every `repeat_days`. */
function reminderWindowStart(day_start: Date, repeat_days: number): Date {
  return new Date(day_start.getTime() - (Math.max(1, repeat_days) - 1) * DAY_MS);
}

/**
 * True when a store notification written inside the fact's repeat window
 * already carried the same (ref, stage).
 */
export function alreadyNotified(
  item: Pick<FiscalAlertItem, 'ref' | 'stage' | 'repeat_days'>,
  recent: Array<{ created_at: Date | null; data: unknown }>,
  day_start: Date,
): boolean {
  const since = reminderWindowStart(day_start, item.repeat_days).getTime();
  return recent.some((row) => {
    if (!row.created_at || row.created_at.getTime() < since) return false;
    const items = (row.data as { items?: unknown } | null)?.items;
    return (
      Array.isArray(items) &&
      items.some(
        (x) =>
          !!x &&
          typeof x === 'object' &&
          (x as { ref?: unknown }).ref === item.ref &&
          (x as { stage?: unknown }).stage === item.stage,
      )
    );
  });
}
