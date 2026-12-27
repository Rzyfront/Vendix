import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
import {
  NOTIFICATION_FLOWS,
  NOTIFICATION_FLOWS_HIDDEN_UNTIL_RELEASE,
  NOTIFICATION_FLOW_MODULES,
  getNotificationFlow,
  getNotificationFlowVariables,
  notificationFlowTemplateScope,
} from './notification-flow-catalog';
import type { NotificationFlowDefinition } from './notification-flow.types';
import { NotificationFlowsService } from './notification-flows.service';
import { NOTIFICATION_FLOW_ATTENTION_MARKED } from './notification-flow-attention.events';

const STORE = 7;
const OTHER_STORE = 8;
const ORG = 3;
const USER = 41;
const SOUND = '0b6a4d1e-5c0f-4a8e-9d55-1f2a3b4c5d6e';

function flow(predicate: (f: NotificationFlowDefinition) => boolean): NotificationFlowDefinition {
  const found = NOTIFICATION_FLOWS.find(predicate);
  if (!found) throw new Error('catalog fixture not found');
  return found;
}

const NEW_ORDER = getNotificationFlow('new_order')!;
const LOW_STOCK = flow((f) => f.enabled_binding?.path === 'notifications.low_stock_alerts');
const CRITICAL = flow((f) => f.lock?.kind === 'critical' && f.channels.in_app && f.channels.email);
const VENDIX_EMAIL = getNotificationFlow('subscription_payment_reminder_soft')!;
const MANDATORY_CUSTOMER = flow(
  (f) => f.audience === 'customer' && f.lock !== null && f.channels.email && f.required_variables.length > 0,
);
const WA_FLOW = flow(
  (f) => f.audience === 'customer' && f.channels.whatsapp && f.template_binding?.scope === 'order_event',
);
/** Customer flow with a default email when the store assigned no template. */
const DEFAULT_EMAIL_FLOW = flow(
  (f) => f.audience === 'customer' && f.channels.email && f.default_email && f.templates && f.lock === null,
);
const AP_PARAM_FLOW = flow((f) => f.params.some((p) => p.binding === 'notifications.ap_due_soon_days'));
const STAFF_EMITTER_EMAIL = flow((f) => f.audience === 'admin' && f.email_sender === 'emitter');

/** Approved template with one body variable bound to `customer.first_name`. */
const APPROVED_WA = {
  status: 'APPROVED',
  components: [{ type: 'BODY', text: 'Hola {{1}}', example: { body_text: [['María']] } }],
  variable_bindings: { header: '', body: ['customer.first_name'], buttons: [] },
  header_media: null,
};

/** A data token of the WhatsApp flow other than the customer name. */
function WA_FLOW_TOKEN(): string {
  return getNotificationFlowVariables(WA_FLOW).find((v) => v.token !== 'customer.first_name')!.token;
}

/** Every flow of a group, as the screen sends the ones it shows (`flow_keys` is required). */
function wholeGroup(audience: 'admin' | 'customer', module: string) {
  return {
    audience,
    module,
    flow_keys: NOTIFICATION_FLOWS.filter((f) => f.audience === audience && f.module === module).map((f) => f.key),
  } as { audience: 'admin' | 'customer'; module: NotificationFlowDefinition['module']; flow_keys: string[] };
}

function reject(code: string) {
  return expect.objectContaining({ errorCode: code });
}

describe('NotificationFlowsService (QUI-1196 · API de flujos)', () => {
  let rows: Record<string, unknown>[];
  let storePrisma: Record<string, Record<string, jest.Mock>> & Record<string, any>;
  let tx: Record<string, any>;
  let globalPrisma: Record<string, Record<string, jest.Mock>>;
  let policy: { invalidate: jest.Mock };
  let assignments: { upsert: jest.Mock };
  let dispatch: { dispatch: jest.Mock };
  let recipients: { classify: jest.Mock };
  let email: { isStoreEmailEnabled: jest.Mock; send: jest.Mock; renderDefault: jest.Mock };
  let redis: { set: jest.Mock; incr: jest.Mock; decr: jest.Mock; expire: jest.Mock; del: jest.Mock; multi: jest.Mock };
  let events: { emit: jest.Mock };
  let audit: { log: jest.Mock };
  let service: NotificationFlowsService;

  beforeEach(() => {
    rows = [];
    storePrisma = {
      store_notification_flows: {
        findMany: jest.fn().mockImplementation(() => Promise.resolve(rows)),
        findFirst: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
      },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({ settings: { notifications: { sound_id: SOUND } } }),
        findUnique: jest.fn().mockResolvedValue({
          settings: { notifications: { sound_id: SOUND, email_enabled: true } },
        }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      template_assignments: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      social_channels: {
        findFirst: jest.fn().mockResolvedValue({ id: 1 }),
        // Group checks read every connected number: same answer as `findFirst`.
        findMany: jest.fn(async (args: unknown) => {
          const one = await storePrisma.social_channels.findFirst(args);
          return one ? [one] : [];
        }),
      },
      crm_message_templates: {
        findFirst: jest.fn().mockResolvedValue({ id: 30, ...APPROVED_WA }),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      email_templates: {
        findFirst: jest.fn().mockResolvedValue({ subject: 'Hola', body_html: '<p>{{customer.first_name}}</p>' }),
      },
      roles: { findMany: jest.fn().mockResolvedValue([]) },
      crm_campaigns: { findMany: jest.fn().mockResolvedValue([]) },
    };
    // The real interactive transaction hands the UNSCOPED base client: every
    // write inside it names `store_id` itself (asserted below) and the
    // template assignment is covered with an unscoped `tx` in
    // `template-assignments.service.spec.ts` (QUI-1196).
    tx = storePrisma;
    Object.assign(storePrisma, {
      $transaction: jest.fn(async (fn: (client: unknown) => unknown) => fn(tx)),
      $queryRaw: jest.fn().mockResolvedValue([]),
    });
    globalPrisma = {
      notification_sounds: { findFirst: jest.fn().mockResolvedValue({ id: SOUND }) },
      users: {
        findUnique: jest.fn().mockResolvedValue({
          email: 'ana@tienda.com',
          phone: '+57 300 123 4567',
          first_name: 'Ana',
        }),
      },
    };
    policy = { invalidate: jest.fn().mockResolvedValue(undefined) };
    assignments = { upsert: jest.fn().mockResolvedValue({}) };
    dispatch = { dispatch: jest.fn().mockResolvedValue({ sent: true, channel: 'email' }) };
    recipients = { classify: jest.fn().mockResolvedValue(new Map()) };
    email = {
      isStoreEmailEnabled: jest.fn().mockResolvedValue(true),
      send: jest.fn().mockResolvedValue({ success: true }),
      renderDefault: jest.fn().mockResolvedValue({ subject: 'S', html: '<p>H</p>' }),
    };
    redis = {
      set: jest.fn().mockResolvedValue('OK'),
      incr: jest.fn().mockResolvedValue(1),
      decr: jest.fn().mockResolvedValue(0),
      expire: jest.fn(),
      del: jest.fn().mockResolvedValue(1),
      multi: jest.fn(() => {
        // ioredis MULTI: queues the calls and replies [error, result] per call.
        const queued: Array<() => Promise<unknown>> = [];
        const chain = {
          incr: (key: string) => (queued.push(() => redis.incr(key)), chain),
          expire: (key: string, ttl: number) => (queued.push(() => redis.expire(key, ttl)), chain),
          exec: async () => {
            const replies: Array<[Error | null, unknown]> = [];
            for (const run of queued) replies.push([null, await run()]);
            return replies;
          },
        };
        return chain;
      }),
    };
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({
        store_id: STORE,
        organization_id: ORG,
        user_id: USER,
        permissions: ['store:settings:update', 'store:social_sales:manage', 'store:email_templates:write'],
      } as never);
    events = { emit: jest.fn() };
    audit = { log: jest.fn().mockResolvedValue(undefined) };
    service = new NotificationFlowsService(
      storePrisma as never,
      globalPrisma as never,
      policy as never,
      assignments as never,
      dispatch as never,
      recipients as never,
      email as never,
      redis as never,
      events as never,
      audit as never,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  describe('GET (lectura por audiencia)', () => {
    it('lists only the flows of the audience asked, with the groups that have them', async () => {
      const admin = await service.list('admin');
      const customer = await service.list('customer');

      expect(admin.flows.map((f) => f.key)).toEqual(
        NOTIFICATION_FLOWS.filter((f) => f.audience === 'admin' && !NOTIFICATION_FLOWS_HIDDEN_UNTIL_RELEASE.has(f.key)).map(
          (f) => f.key,
        ),
      );
      expect(customer.flows.every((f) => f.audience === 'customer')).toBe(true);
      expect(customer.flows).toHaveLength(NOTIFICATION_FLOWS.filter((f) => f.audience === 'customer').length);
      const groups = new Set(admin.flows.map((f) => f.module));
      expect(admin.modules.map((m) => m.key)).toEqual(
        NOTIFICATION_FLOW_MODULES.filter((m) => groups.has(m.key)).map((m) => m.key),
      );
    });

    it('hides the importer notices until its release (O5): not listed nor editable', async () => {
      expect([...NOTIFICATION_FLOWS_HIDDEN_UNTIL_RELEASE].sort()).toEqual([
        'import_completed',
        'import_needs_review',
        'import_undo_expiring',
      ]);
      const admin = await service.list('admin');
      for (const key of NOTIFICATION_FLOWS_HIDDEN_UNTIL_RELEASE) {
        expect(getNotificationFlow(key)).toBeDefined();
        expect(admin.flows.some((f) => f.key === key)).toBe(false);
        await expect(service.update(key, { enabled: false })).rejects.toEqual(reject('NOTIFICATION_FLOW_NOT_FOUND'));
      }
      expect(storePrisma.store_notification_flows.upsert).not.toHaveBeenCalled();
    });

    it('without configuration shows what every store receives today (S1.15)', async () => {
      const view = await service.list('admin');
      for (const item of view.flows) {
        const def = getNotificationFlow(item.key)!;
        // New notices start off so an existing store receives the same as before (D111).
        expect(item.enabled).toBe(def.defaults.enabled);
        expect(item.sound).toBe('default');
        expect(item.email_enabled).toBe(def.defaults.email && def.channels.email);
        expect(item.recipients).toBeNull();
        expect(item.needs_attention).toBe(false);
      }
      expect(view.default_sound_id).toBe(SOUND);
      expect(view.whatsapp_connected).toBe(true);
    });

    it('reads a bound flow and its params from the existing settings (D3)', async () => {
      storePrisma.store_settings.findFirst.mockResolvedValue({
        settings: { notifications: { low_stock_alerts: false, ap_due_soon_days: 9 } },
      });
      const view = await service.list('admin');
      const lowStock = view.flows.find((f) => f.key === LOW_STOCK.key);
      expect(lowStock?.enabled).toBe(false);
      // The screen keeps its copy of the store settings in step with what the flow writes.
      expect(lowStock?.enabled_setting).toBe('notifications.low_stock_alerts');
      expect(view.flows.find((f) => f.key === AP_PARAM_FLOW.key)?.enabled_setting).toBeNull();
      const param = view.flows
        .find((f) => f.key === AP_PARAM_FLOW.key)
        ?.params.find((p) => p.key === 'ap_due_soon_days');
      expect(param).toEqual(
        expect.objectContaining({ value: 9, setting: 'notifications.ap_due_soon_days' }),
      );
      expect(param).not.toHaveProperty('binding');
    });

    it('shows the value the notice really uses: the default when the setting is missing or out of range', async () => {
      const membershipDays = async () =>
        (await service.list('admin')).flows
          .find((f) => f.key === 'membership_expiring')
          ?.params.find((p) => p.key === 'membership_expiring_days');

      storePrisma.store_settings.findFirst.mockResolvedValue({ settings: { notifications: {} } });
      expect(await membershipDays()).toEqual(
        expect.objectContaining({ value: 3, min: 1, max: 30, setting: 'notifications.membership_expiring_days' }),
      );

      storePrisma.store_settings.findFirst.mockResolvedValue({
        settings: { notifications: { membership_expiring_days: 400 } },
      });
      expect((await membershipDays())?.value).toBe(3);

      storePrisma.store_settings.findFirst.mockResolvedValue({
        settings: { notifications: { membership_expiring_days: 12 } },
      });
      expect((await membershipDays())?.value).toBe(12);
    });

    it('shows the low stock threshold the store already uses, decimals included (§2.6)', async () => {
      const threshold = async () =>
        (await service.list('admin')).flows
          .find((f) => f.key === LOW_STOCK.key)
          ?.params.find((p) => p.key === 'low_stock_threshold');

      storePrisma.store_settings.findFirst.mockResolvedValue({ settings: { inventory: {} } });
      expect(await threshold()).toEqual(
        expect.objectContaining({ value: 10, type: 'decimal', min: 0, setting: 'inventory.low_stock_threshold' }),
      );

      storePrisma.store_settings.findFirst.mockResolvedValue({
        settings: { inventory: { low_stock_threshold: 2.5 } },
      });
      expect((await threshold())?.value).toBe(2.5);
    });

    it('shows WhatsApp of a customer flow on only with its template on and no attention', async () => {
      const scope = notificationFlowTemplateScope(WA_FLOW)!;
      storePrisma.template_assignments.findMany.mockResolvedValue([
        { ...scope, channel: 'whatsapp', template_id: 30, enabled: true },
      ]);
      let view = await service.list('customer');
      expect(view.flows.find((f) => f.key === WA_FLOW.key)).toEqual(
        expect.objectContaining({ whatsapp_enabled: true, whatsapp_template: { template_id: 30, enabled: true } }),
      );

      rows = [{ flow_key: WA_FLOW.key, needs_attention: true, attention_reason: 'template_not_approved' }];
      view = await service.list('customer');
      expect(view.flows.find((f) => f.key === WA_FLOW.key)).toEqual(
        expect.objectContaining({ whatsapp_enabled: false, needs_attention: true, attention_reason: 'template_not_approved' }),
      );
    });

    it('tells the screen when the store has no WhatsApp connected (S1.7)', async () => {
      storePrisma.social_channels.findFirst.mockResolvedValue(null);
      expect((await service.list('customer')).whatsapp_connected).toBe(false);
    });

    it('reads everything through the store-scoped client of the request (S1.16)', async () => {
      await service.list('admin');
      expect(storePrisma.store_notification_flows.findMany).toHaveBeenCalledTimes(1);
      expect(storePrisma.social_channels.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ store_id: STORE }) }),
      );
    });
  });

  describe('PATCH (edición de un flujo)', () => {
    it('switches a flow off in its own row and drops the gate cache', async () => {
      await service.update(NEW_ORDER.key, { enabled: false });
      expect(storePrisma.store_notification_flows.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
        create: { enabled: false, updated_by_user_id: USER, store_id: STORE, flow_key: NEW_ORDER.key },
        }),
      );
      expect(policy.invalidate).toHaveBeenCalledWith(STORE);
    });

    // QUI-1196: one upsert on the (store_id, flow_key) unique, inside the
    // same transaction as the bound setting and the templates.
    it('saves the row with one upsert on (store_id, flow_key) inside a transaction', async () => {
      await service.update(NEW_ORDER.key, { in_app: false, email_enabled: true });
      expect(storePrisma.$transaction).toHaveBeenCalledTimes(1);
      expect(storePrisma.store_notification_flows.upsert).toHaveBeenCalledWith({
        where: { store_id_flow_key: { store_id: STORE, flow_key: NEW_ORDER.key } },
        update: { in_app: false, email_enabled: true, updated_by_user_id: USER },
        create: {
          in_app: false,
          email_enabled: true,
          updated_by_user_id: USER,
          store_id: STORE,
          flow_key: NEW_ORDER.key,
        },
      });
      expect(tx.store_notification_flows.upsert).toBe(storePrisma.store_notification_flows.upsert);
    });

    it('a failing write leaves the gate cache untouched and surfaces the error', async () => {
      storePrisma.store_notification_flows.upsert.mockRejectedValueOnce(new Error('db down'));
      await expect(service.update(NEW_ORDER.key, { enabled: false })).rejects.toThrow('db down');
      expect(policy.invalidate).not.toHaveBeenCalled();
    });

    it('locks the settings row before merging a bound value, inside the transaction', async () => {
      await service.update(LOW_STOCK.key, { enabled: false });
      expect(storePrisma.$queryRaw).toHaveBeenCalledTimes(1);
      const [sql, store] = storePrisma.$queryRaw.mock.calls[0];
      expect((sql as string[]).join('?')).toBe('SELECT 1 FROM store_settings WHERE store_id = ? FOR UPDATE');
      expect(store).toBe(STORE);
      expect(storePrisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        storePrisma.store_settings.findUnique.mock.invocationCallOrder[0],
      );
    });

    it('passes the transaction to the template assignment', async () => {
      await service.update(WA_FLOW.key, { email_template_id: null });
      expect(assignments.upsert).toHaveBeenCalledWith(expect.objectContaining({ channel: 'email' }), tx);
    });

    it('rejects switching off a locked flow or its bell (S1.13)', async () => {
      await expect(service.update(CRITICAL.key, { enabled: false })).rejects.toEqual(
        reject('NOTIFICATION_FLOW_LOCKED'),
      );
      await expect(service.update(CRITICAL.key, { in_app: false })).rejects.toEqual(
        reject('NOTIFICATION_FLOW_LOCKED'),
      );
      await expect(service.update(MANDATORY_CUSTOMER.key, { email_enabled: false })).rejects.toEqual(
        reject('NOTIFICATION_FLOW_LOCKED'),
      );
      expect(storePrisma.store_notification_flows.upsert).not.toHaveBeenCalled();
    });

    it('lets a critical flow keep its sound and email choices (ticket §2.7)', async () => {
      await service.update(CRITICAL.key, { sound: 'none', email_enabled: true });
      expect(storePrisma.store_notification_flows.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
        create: expect.objectContaining({ sound: 'none', email_enabled: true }),
        }),
      );
    });

    it('a critical Vendix account notice also offers its email to the team, off until the store turns it on (S8.5)', async () => {
      const listed = (await service.list('admin')).flows.find((f) => f.key === VENDIX_EMAIL.key)!;
      // Vendix keeps mailing the organization account; the team email is an extra the store chooses.
      expect(listed).toEqual(
        expect.objectContaining({ email_enabled: false, templates: true, email_note: expect.stringContaining('Vendix') }),
      );
      await service.update(VENDIX_EMAIL.key, { email_enabled: true });
      expect(storePrisma.store_notification_flows.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ create: expect.objectContaining({ email_enabled: true }) }),
      );
      await expect(service.update(VENDIX_EMAIL.key, { enabled: false })).rejects.toEqual(
        reject('NOTIFICATION_FLOW_LOCKED'),
      );
    });

    it('writes a bound flow to its setting, keeping the rest of the JSON (D3)', async () => {
      await service.update(LOW_STOCK.key, { enabled: false });
      expect(storePrisma.store_settings.upsert).toHaveBeenCalledWith({
        where: { store_id: STORE },
        update: {
          settings: { notifications: { sound_id: SOUND, email_enabled: true, low_stock_alerts: false } },
          updated_at: expect.any(Date),
        },
        create: expect.anything(),
      });
      expect(storePrisma.store_notification_flows.upsert).not.toHaveBeenCalled();
    });

    it('validates params against the catalog range and writes them to their setting', async () => {
      await expect(
        service.update(AP_PARAM_FLOW.key, { params: { ap_due_soon_days: 999 } }),
      ).rejects.toEqual(reject('NOTIFICATION_FLOW_PARAM_INVALID'));
      await expect(service.update(AP_PARAM_FLOW.key, { params: { otra_cosa: 1 } })).rejects.toEqual(
        reject('NOTIFICATION_FLOW_PARAM_INVALID'),
      );
      expect(storePrisma.store_settings.upsert).not.toHaveBeenCalled();

      await service.update(AP_PARAM_FLOW.key, { params: { ap_due_soon_days: 5 } });
      expect(storePrisma.store_settings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            settings: expect.objectContaining({
              notifications: expect.objectContaining({ ap_due_soon_days: 5 }),
            }),
          }),
        }),
      );
    });

    it('membership expiring days: 1-30, written to notifications.membership_expiring_days (§2.6)', async () => {
      const membershipExpiring = getNotificationFlow('membership_expiring')!;
      for (const days of [0, 31, 2.5]) {
        await expect(
          service.update(membershipExpiring.key, { params: { membership_expiring_days: days } }),
        ).rejects.toEqual(reject('NOTIFICATION_FLOW_PARAM_INVALID'));
      }
      expect(storePrisma.store_settings.upsert).not.toHaveBeenCalled();

      await service.update(membershipExpiring.key, { params: { membership_expiring_days: 10 } });
      expect(storePrisma.store_settings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            settings: expect.objectContaining({
              notifications: expect.objectContaining({ membership_expiring_days: 10 }),
            }),
          }),
        }),
      );
    });

    it('low stock threshold: decimals within range, written to inventory keeping its other keys (§2.6)', async () => {
      storePrisma.store_settings.findUnique.mockResolvedValue({
        settings: { inventory: { low_stock_threshold: 10, track_inventory: true } },
      });
      for (const value of [-1, 1_000_001, Number.NaN]) {
        await expect(
          service.update(LOW_STOCK.key, { params: { low_stock_threshold: value } }),
        ).rejects.toEqual(reject('NOTIFICATION_FLOW_PARAM_INVALID'));
      }
      expect(storePrisma.store_settings.upsert).not.toHaveBeenCalled();

      await service.update(LOW_STOCK.key, { params: { low_stock_threshold: 2.5 } });
      expect(storePrisma.store_settings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            settings: { inventory: { low_stock_threshold: 2.5, track_inventory: true } },
          }),
        }),
      );
    });

    it('stores `default` sound as no override and rejects a sound outside the catalog', async () => {
      await service.update(NEW_ORDER.key, { sound: 'default' });
      expect(storePrisma.store_notification_flows.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
        create: expect.objectContaining({ sound: null }),
        }),
      );
      globalPrisma.notification_sounds.findFirst.mockResolvedValue(null);
      await expect(service.update(NEW_ORDER.key, { sound: SOUND })).rejects.toEqual(
        reject('NOTIFICATION_FLOW_SOUND_INVALID'),
      );
    });

    it('rejects a channel the flow does not offer', async () => {
      const customerWithoutWa = flow((f) => f.audience === 'customer' && !f.channels.whatsapp);
      await expect(service.update(customerWithoutWa.key, { whatsapp_enabled: true })).rejects.toEqual(
        reject('NOTIFICATION_FLOW_CHANNEL_UNAVAILABLE'),
      );
      await expect(service.update(WA_FLOW.key, { sound: 'none' })).rejects.toEqual(
        reject('NOTIFICATION_FLOW_CHANNEL_UNAVAILABLE'),
      );
      // Recipients only exist on staff notices that are stored: not on a live
      // signal of the open panels, an email-only notice or a customer message.
      for (const other of [
        flow((f) => f.delivery === 'live'),
        flow((f) => f.delivery === 'email_only' && f.lock === null),
        flow((f) => f.audience === 'customer'),
      ]) {
        await expect(
          service.update(other.key, { recipients: { role_ids: [2], user_ids: [] } }),
        ).rejects.toEqual(reject('NOTIFICATION_FLOW_CHANNEL_UNAVAILABLE'));
      }
    });

    it('a targeted staff notice saves and shows the roles and people that get a copy (S8.4)', async () => {
      const targeted = flow((f) => f.audience === 'admin' && f.delivery === 'targeted' && f.lock === null);
      storePrisma.roles.findMany.mockResolvedValue([{ id: 3 }]);
      await service.update(targeted.key, { recipients: { role_ids: [3], user_ids: [] } });
      expect(storePrisma.store_notification_flows.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ recipients: { role_ids: [3], user_ids: [] } }),
        }),
      );

      rows = [{ flow_key: targeted.key, enabled: true, recipients: { role_ids: [3], user_ids: [] } }];
      const view = await service.list('admin');
      expect(view.flows.find((f) => f.key === targeted.key)?.recipients).toEqual({
        role_ids: [3],
        user_ids: [],
      });
    });

    // A locked notice cannot be narrowed to people who may not exist.
    it('a locked notice keeps today\'s recipients', async () => {
      const locked = flow((f) => f.audience === 'admin' && f.lock !== null && f.delivery === 'broadcast');
      storePrisma.roles.findMany.mockResolvedValue([{ id: 2 }]);
      await expect(
        service.update(locked.key, { recipients: { role_ids: [2], user_ids: [] } }),
      ).rejects.toEqual(reject('NOTIFICATION_FLOW_LOCKED'));
      expect(storePrisma.roles.findMany).toHaveBeenCalled();
      expect(storePrisma.store_notification_flows.upsert).not.toHaveBeenCalled();
      await service.update(locked.key, { recipients: null });
      expect(storePrisma.store_notification_flows.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ create: expect.objectContaining({ recipients: Prisma.DbNull }) }),
      );
    });

    // No sound where the bell never plays it.
    it('offers no sound on a flow whose emitter writes the bell row itself', async () => {
      await expect(service.update('pqr_new', { sound: 'none' })).rejects.toEqual(
        reject('NOTIFICATION_FLOW_CHANNEL_UNAVAILABLE'),
      );
      const view = await service.list('admin');
      expect(view.flows.find((f) => f.key === 'pqr_new')?.takes_sound).toBe(false);
      expect(view.flows.find((f) => f.key === NEW_ORDER.key)?.takes_sound).toBe(true);
    });

    it('404 for a flow outside the catalog', async () => {
      await expect(service.update('no_existe', { enabled: false })).rejects.toEqual(
        reject('NOTIFICATION_FLOW_NOT_FOUND'),
      );
    });

    describe('recipients (only roles and people of this store)', () => {
      it('saves roles visible to the store and active staff', async () => {
        storePrisma.roles.findMany.mockResolvedValue([{ id: 2 }, { id: 4 }]);
        recipients.classify.mockResolvedValue(new Map([[50, { user_id: 50, kind: 'staff' }]]));
        await service.update(NEW_ORDER.key, { recipients: { role_ids: [2, 4, 2], user_ids: [50] } });

        const where = storePrisma.roles.findMany.mock.calls[0][0].where;
        expect(where).toEqual(
          expect.objectContaining({ id: { in: [2, 4] }, name: { not: 'customer' } }),
        );
        expect(JSON.stringify(where.OR)).toContain(`"store_id":${STORE}`);
        expect(recipients.classify).toHaveBeenCalledWith(STORE, [50]);
        expect(storePrisma.store_notification_flows.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
          create: expect.objectContaining({ recipients: { role_ids: [2, 4], user_ids: [50] } }),
          }),
        );
      });

      it('rejects a role of another store or organization', async () => {
        storePrisma.roles.findMany.mockResolvedValue([{ id: 2 }]);
        await expect(
          service.update(NEW_ORDER.key, { recipients: { role_ids: [2, 99], user_ids: [] } }),
        ).rejects.toEqual(reject('NOTIFICATION_FLOW_RECIPIENTS_INVALID'));
      });

      it('rejects a person who is not active staff of this store', async () => {
        recipients.classify.mockResolvedValue(new Map([[60, { user_id: 60, kind: 'customer' }]]));
        await expect(
          service.update(NEW_ORDER.key, { recipients: { role_ids: [], user_ids: [60, 61] } }),
        ).rejects.toEqual(reject('NOTIFICATION_FLOW_RECIPIENTS_INVALID'));
        expect(storePrisma.store_notification_flows.upsert).not.toHaveBeenCalled();
      });

      it('null (or both empty) goes back to today\'s recipients', async () => {
        await service.update(NEW_ORDER.key, { recipients: null });
        expect(storePrisma.store_notification_flows.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
          create: expect.objectContaining({ recipients: Prisma.DbNull }),
          }),
        );
      });
    });

    // Choosing a template here replaces PUT store/template-assignments: it keeps
    // the template permissions that route asked on top of store:settings:update.
    describe('template permissions', () => {
      const only = (permissions: string[]) =>
        jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
          store_id: STORE,
          organization_id: ORG,
          user_id: USER,
          permissions,
        } as never);

      it('elegir una plantilla de correo exige store:email_templates:write', async () => {
        only(['store:settings:update', 'store:social_sales:manage']);
        await expect(service.update(NEW_ORDER.key, { email_template_id: 12 })).rejects.toEqual(reject('AUTH_PERM_001'));
        expect(assignments.upsert).not.toHaveBeenCalled();
        expect(storePrisma.$transaction).not.toHaveBeenCalled();
      });

      it('volver al correo por defecto no exige el permiso de plantillas', async () => {
        only(['store:settings:update']);
        await service.update(NEW_ORDER.key, { email_template_id: null });
        expect(assignments.upsert).toHaveBeenCalledWith(expect.objectContaining({ template_id: null }), tx);
      });

      it('elegir o activar una plantilla de WhatsApp exige store:social_sales:manage', async () => {
        only(['store:settings:update', 'store:email_templates:write']);
        await expect(service.update(WA_FLOW.key, { whatsapp_template_id: 30 })).rejects.toEqual(reject('AUTH_PERM_001'));
        await expect(service.update(WA_FLOW.key, { whatsapp_enabled: true })).rejects.toEqual(reject('AUTH_PERM_001'));
        expect(assignments.upsert).not.toHaveBeenCalled();
        expect(storePrisma.$transaction).not.toHaveBeenCalled();
      });

      it('apagar WhatsApp no exige el permiso de plantillas', async () => {
        only(['store:settings:update']);
        await expect(service.update(WA_FLOW.key, { whatsapp_enabled: false })).resolves.toBeDefined();
      });

      it('el super admin no necesita los permisos de plantillas', async () => {
        jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
          store_id: STORE,
          organization_id: ORG,
          user_id: USER,
          is_super_admin: true,
          permissions: [],
        } as never);
        await service.update(NEW_ORDER.key, { email_template_id: 12 });
        expect(assignments.upsert).toHaveBeenCalledWith(expect.objectContaining({ template_id: 12 }), tx);
      });
    });

    describe('email template', () => {
      it('assigns a library template of the store to a staff flow the hub sends', async () => {
        await service.update(NEW_ORDER.key, { email_template_id: 12 });
        expect(storePrisma.email_templates.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 12, kind: 'library', is_active: true } }),
        );
        expect(assignments.upsert).toHaveBeenCalledWith({
          scope: 'notification_flow',
          scope_ref: NEW_ORDER.key,
          channel: 'email',
          template_id: 12,
          enabled: true,
        }, tx);
      });

      it('null goes back to the default email', async () => {
        await service.update(NEW_ORDER.key, { email_template_id: null });
        expect(assignments.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ template_id: null, enabled: false }),
          tx,
        );
      });

      it('only takes an active library template', async () => {
        await service.update(NEW_ORDER.key, { email_template_id: 12 }).catch(() => undefined);
        expect(storePrisma.email_templates.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 12, kind: 'library', is_active: true } }),
        );
      });

      it('rejects a template of another store and one without the required variables (D39)', async () => {
        storePrisma.email_templates.findFirst.mockResolvedValueOnce(null);
        await expect(service.update(NEW_ORDER.key, { email_template_id: 12 })).rejects.toEqual(
          reject('EMAIL_TEMPLATE_NOT_FOUND'),
        );
        await expect(
          service.update(MANDATORY_CUSTOMER.key, { email_template_id: 12 }),
        ).rejects.toEqual(reject('NOTIFICATION_FLOW_TEMPLATE_MISSING_VARIABLES'));
        expect(assignments.upsert).not.toHaveBeenCalled();
      });

      it('accepts a template that uses the required variables of a mandatory flow', async () => {
        const tokens = MANDATORY_CUSTOMER.required_variables.map((v) => `{{${v.token}}}`).join(' ');
        storePrisma.email_templates.findFirst.mockResolvedValue({ subject: 'Hola', body_html: tokens });
        await service.update(MANDATORY_CUSTOMER.key, { email_template_id: 12 });
        expect(assignments.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ ...notificationFlowTemplateScope(MANDATORY_CUSTOMER)!, template_id: 12 }),
          tx,
        );
      });

      it('rejects a template on a staff notice whose emitter writes its own email', async () => {
        await expect(
          service.update(STAFF_EMITTER_EMAIL.key, { email_template_id: 12 }),
        ).rejects.toEqual(reject('NOTIFICATION_FLOW_CHANNEL_UNAVAILABLE'));
      });
    });

    describe('«Producto o servicio adquirido»: cada producto elige sus plantillas', () => {
      it('solo enciende o apaga WhatsApp, sin tocar asignaciones', async () => {
        const view = await service.update('product_acquired', { whatsapp_enabled: false });
        expect(assignments.upsert).not.toHaveBeenCalled();
        expect(storePrisma.store_notification_flows.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ create: expect.objectContaining({ whatsapp_enabled: false }) }),
        );
        expect(view).toMatchObject({ template_source: 'product', templates: false });
      });

      it('no admite una plantilla aquí y pide el número conectado para encenderlo', async () => {
        await expect(service.update('product_acquired', { whatsapp_template_id: 30 })).rejects.toEqual(
          reject('NOTIFICATION_FLOW_CHANNEL_UNAVAILABLE'),
        );
        storePrisma.social_channels.findFirst.mockResolvedValue(null);
        await expect(service.update('product_acquired', { whatsapp_enabled: true })).rejects.toEqual(
          reject('NOTIFICATION_FLOW_WHATSAPP_NOT_CONNECTED'),
        );
      });
    });

    describe('WhatsApp (S1.8)', () => {
      const scope = () => notificationFlowTemplateScope(WA_FLOW)!;

      // Switching a flow on never brings it back without WhatsApp silently.
      describe('al encender el aviso', () => {
        const upserted = () => storePrisma.store_notification_flows.upsert.mock.calls[0]?.[0]?.create;

        // The check reads assignments, rows and templates in one query
        // each (findMany); these cases keep describing them with findFirst.
        beforeEach(() => {
          const rowsOf = storePrisma.store_notification_flows.findMany.getMockImplementation();
          storePrisma.template_assignments.findMany.mockImplementation(async (args: any) => {
            if (!args?.where?.OR) return [];
            const row = await storePrisma.template_assignments.findFirst();
            return row ? [{ ...scope(), ...row }] : [];
          });
          storePrisma.crm_message_templates.findMany.mockImplementation(async (args: any) => {
            if (!args?.where?.id?.in) return [];
            const row = await storePrisma.crm_message_templates.findFirst();
            return row ? [{ ...row, id: 30 }] : [];
          });
          storePrisma.store_notification_flows.findMany.mockImplementation(async (args: any) => {
            if (!args?.where?.flow_key?.in) return rowsOf?.(args);
            const row = await storePrisma.store_notification_flows.findFirst();
            return row ? [{ flow_key: WA_FLOW.key, ...row }] : [];
          });
        });

        it('con la plantilla ya no aprobada queda en «Requiere atención» con ese motivo', async () => {
          storePrisma.template_assignments.findFirst.mockResolvedValue({ template_id: 30, enabled: true });
          storePrisma.crm_message_templates.findFirst.mockResolvedValue({ ...APPROVED_WA, status: 'REJECTED' });
          await service.update(WA_FLOW.key, { enabled: true });
          expect(upserted()).toMatchObject({
            needs_attention: true,
            attention_reason: 'template_not_approved',
            attention_since: expect.any(Date),
          });
        });

        it('la marca al encender avisa a los administradores después de guardar', async () => {
          storePrisma.template_assignments.findFirst.mockResolvedValue({ template_id: 30, enabled: true });
          storePrisma.crm_message_templates.findFirst.mockResolvedValue({ ...APPROVED_WA, status: 'REJECTED' });
          let committed = false;
          const transaction = storePrisma.$transaction.getMockImplementation()!;
          storePrisma.$transaction.mockImplementation(async (...args: unknown[]) => {
            const result = await transaction(...args);
            committed = true;
            return result;
          });
          events.emit.mockImplementation((name: string) => {
            if (name === NOTIFICATION_FLOW_ATTENTION_MARKED) expect(committed).toBe(true);
          });
          await service.update(WA_FLOW.key, { enabled: true });
          expect(events.emit).toHaveBeenCalledWith(NOTIFICATION_FLOW_ATTENTION_MARKED, {
            store_id: expect.any(Number),
            reason: 'template_not_approved',
            flow_keys: [WA_FLOW.key],
          });
        });

        it('con la plantilla todavía en revisión de Meta no marca ni avisa (D70)', async () => {
          storePrisma.template_assignments.findFirst.mockResolvedValue({ template_id: 30, enabled: true });
          for (const status of ['PENDING', 'IN_APPEAL']) {
            storePrisma.store_notification_flows.upsert.mockClear();
            events.emit.mockClear();
            storePrisma.crm_message_templates.findFirst.mockResolvedValue({ ...APPROVED_WA, status });
            await service.update(WA_FLOW.key, { enabled: true });
            expect(upserted()).not.toHaveProperty('needs_attention');
            expect(events.emit).not.toHaveBeenCalledWith(NOTIFICATION_FLOW_ATTENTION_MARKED, expect.anything());
          }
        });

        it('con el número desconectado queda en atención por desconexión', async () => {
          storePrisma.template_assignments.findFirst.mockResolvedValue({ template_id: 30, enabled: true });
          storePrisma.social_channels.findFirst.mockResolvedValue(null);
          await service.update(WA_FLOW.key, { enabled: true });
          expect(upserted()).toMatchObject({ needs_attention: true, attention_reason: 'whatsapp_disconnected' });
        });

        it('encendido desde la pantalla con variables sin datos: atención por variables', async () => {
          storePrisma.template_assignments.findFirst.mockResolvedValue({ template_id: 30, enabled: true });
          storePrisma.store_notification_flows.findFirst.mockResolvedValue({
            whatsapp_enabled: true,
            needs_attention: false,
          });
          storePrisma.crm_message_templates.findFirst.mockResolvedValue({
            ...APPROVED_WA,
            variable_bindings: { header: '', body: [''], buttons: [] },
          });
          await service.update(WA_FLOW.key, { enabled: true });
          expect(upserted()).toMatchObject({ attention_reason: 'template_variables_unassigned' });
        });

        it('listo para enviar, sin WhatsApp o con WhatsApp apagado: no marca nada', async () => {
          storePrisma.template_assignments.findFirst.mockResolvedValue({ template_id: 30, enabled: true });
          await service.update(WA_FLOW.key, { enabled: true });
          expect(upserted()).not.toHaveProperty('needs_attention');

          storePrisma.store_notification_flows.upsert.mockClear();
          storePrisma.template_assignments.findFirst.mockResolvedValue(null);
          await service.update(WA_FLOW.key, { enabled: true });
          expect(upserted()).not.toHaveProperty('needs_attention');

          storePrisma.store_notification_flows.upsert.mockClear();
          storePrisma.template_assignments.findFirst.mockResolvedValue({ template_id: 30, enabled: true });
          storePrisma.store_notification_flows.findFirst.mockResolvedValue({ whatsapp_enabled: false, needs_attention: false });
          storePrisma.crm_message_templates.findFirst.mockResolvedValue({ ...APPROVED_WA, status: 'REJECTED' });
          await service.update(WA_FLOW.key, { enabled: true });
          expect(upserted()).not.toHaveProperty('needs_attention');
        });

        it('la acción por grupo también marca los que no pueden enviar', async () => {
          storePrisma.template_assignments.findFirst.mockResolvedValue({ template_id: 30, enabled: true });
          storePrisma.crm_message_templates.findFirst.mockResolvedValue({ ...APPROVED_WA, status: 'PAUSED' });
          await service.bulk({ ...wholeGroup('customer', WA_FLOW.module), patch: { enabled: true } });
          const call = storePrisma.store_notification_flows.upsert.mock.calls.find(
            ([args]: [{ where: { store_id_flow_key: { flow_key: string } } }]) =>
              args.where.store_id_flow_key.flow_key === WA_FLOW.key,
          );
          expect(call?.[0].create).toMatchObject({ needs_attention: true, attention_reason: 'template_not_approved' });
        });

        it('la acción por grupo lee una vez para todo el grupo, no por aviso', async () => {
          storePrisma.template_assignments.findFirst.mockResolvedValue({ template_id: 30, enabled: true });
          await service.bulk({ ...wholeGroup('customer', WA_FLOW.module), patch: { enabled: true } });
          const attentionReads = storePrisma.template_assignments.findMany.mock.calls.filter(
            ([args]: [{ where?: { OR?: unknown } }]) => args?.where?.OR,
          );
          expect(attentionReads).toHaveLength(1);
          expect(storePrisma.social_channels.findFirst).toHaveBeenCalledTimes(1);
          expect(storePrisma.crm_message_templates.findFirst).toHaveBeenCalledTimes(1);
        });
      });

      it('turns it on with a connected number and an approved template with every variable assigned', async () => {
        await service.update(WA_FLOW.key, { whatsapp_template_id: 30, whatsapp_enabled: true });
        expect(assignments.upsert).toHaveBeenCalledWith({
          ...scope(),
          channel: 'whatsapp',
          template_id: 30,
          enabled: true,
        }, tx);
        expect(storePrisma.store_notification_flows.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
          create: expect.objectContaining({
            whatsapp_enabled: true,
            needs_attention: false,
            attention_reason: null,
            attention_since: null,
          }),
          }),
        );
      });

      it('r11 H7: checks the number and the template again inside the write, with both rows locked', async () => {
        await service.update(WA_FLOW.key, { whatsapp_template_id: 30, whatsapp_enabled: true });
        const locks = storePrisma.$queryRaw.mock.calls.map(([sql]: [string[]]) => sql.join('?'));
        expect(locks).toEqual(
          expect.arrayContaining([
            "SELECT 1 FROM social_channels WHERE store_id = ? AND channel_type = 'whatsapp' FOR UPDATE",
            'SELECT 1 FROM crm_message_templates WHERE id = ? AND store_id = ? FOR UPDATE',
          ]),
        );
        expect(storePrisma.crm_message_templates.findFirst).toHaveBeenCalledTimes(2);
      });

      it('r11 H7: a template Meta paused between the check and the write keeps «Requiere atención» (nothing is written)', async () => {
        storePrisma.crm_message_templates.findFirst
          .mockResolvedValueOnce({ id: 30, ...APPROVED_WA })
          .mockResolvedValueOnce({ id: 30, ...APPROVED_WA, status: 'PAUSED' });
        await expect(
          service.update(WA_FLOW.key, { whatsapp_template_id: 30, whatsapp_enabled: true }),
        ).rejects.toEqual(reject('NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_NOT_APPROVED'));
        expect(storePrisma.store_notification_flows.upsert).not.toHaveBeenCalled();
        expect(policy.invalidate).not.toHaveBeenCalled();
      });

      it('r11 H8: a template of a number the store no longer has connected cannot be turned on', async () => {
        storePrisma.crm_message_templates.findFirst.mockResolvedValue({ id: 30, ...APPROVED_WA, social_channel_id: 2 });
        storePrisma.social_channels.findFirst.mockImplementation(async ({ where }: { where: { id?: number } }) =>
          where.id === undefined || where.id === 1 ? { id: 1 } : null,
        );
        await expect(
          service.update(WA_FLOW.key, { whatsapp_template_id: 30, whatsapp_enabled: true }),
        ).rejects.toEqual(reject('NOTIFICATION_FLOW_WHATSAPP_NOT_CONNECTED'));
        expect(storePrisma.social_channels.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: expect.objectContaining({ store_id: STORE, id: 2, status: 'connected' }) }),
        );
      });

      it('rejects it without a connected number', async () => {
        storePrisma.social_channels.findFirst.mockResolvedValue(null);
        await expect(
          service.update(WA_FLOW.key, { whatsapp_template_id: 30, whatsapp_enabled: true }),
        ).rejects.toEqual(reject('NOTIFICATION_FLOW_WHATSAPP_NOT_CONNECTED'));
      });

      it('rejects it without a template', async () => {
        await expect(service.update(WA_FLOW.key, { whatsapp_enabled: true })).rejects.toEqual(
          reject('NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_REQUIRED'),
        );
      });

      it.each(['PENDING', 'REJECTED', 'PAUSED'])('rejects a %s template', async (status) => {
        storePrisma.crm_message_templates.findFirst.mockResolvedValue({ ...APPROVED_WA, status });
        await expect(
          service.update(WA_FLOW.key, { whatsapp_template_id: 30, whatsapp_enabled: true }),
        ).rejects.toEqual(reject('NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_NOT_APPROVED'));
      });

      it('rejects an approved template with a variable unassigned or bound to data the flow lacks', async () => {
        storePrisma.crm_message_templates.findFirst.mockResolvedValue({
          ...APPROVED_WA,
          variable_bindings: { header: '', body: [''], buttons: [] },
        });
        await expect(
          service.update(WA_FLOW.key, { whatsapp_template_id: 30, whatsapp_enabled: true }),
        ).rejects.toEqual(reject('NOTIFICATION_FLOW_WHATSAPP_VARIABLES_UNASSIGNED'));

        storePrisma.crm_message_templates.findFirst.mockResolvedValue({
          ...APPROVED_WA,
          variable_bindings: { header: '', body: ['stay.room_number'], buttons: [] },
        });
        await expect(
          service.update(WA_FLOW.key, { whatsapp_template_id: 30, whatsapp_enabled: true }),
        ).rejects.toEqual(reject('NOTIFICATION_FLOW_WHATSAPP_VARIABLES_UNASSIGNED'));
        expect(assignments.upsert).not.toHaveBeenCalled();
      });

      it('removing the template of a WhatsApp that is on turns it off instead of failing', async () => {
        storePrisma.template_assignments.findFirst.mockResolvedValue({ template_id: 30, enabled: true });
        await service.update(WA_FLOW.key, { whatsapp_template_id: null });
        expect(assignments.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ channel: 'whatsapp', template_id: null, enabled: false }),
          tx,
        );
      });

      it('switching it off keeps the template, turns the assignment off and clears the attention', async () => {
        storePrisma.template_assignments.findFirst.mockResolvedValue({ template_id: 30, enabled: true });
        await service.update(WA_FLOW.key, { whatsapp_enabled: false });
        expect(assignments.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ channel: 'whatsapp', template_id: 30, enabled: false }),
          tx,
        );
        expect(storePrisma.store_notification_flows.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
          create: expect.objectContaining({ whatsapp_enabled: false, needs_attention: false }),
          }),
        );
        expect(storePrisma.social_channels.findFirst).not.toHaveBeenCalled();
      });

      it('switching it off drops a kept template deleted from the library instead of failing', async () => {
        storePrisma.template_assignments.findFirst.mockResolvedValue({ template_id: 30, enabled: false });
        storePrisma.crm_message_templates.findFirst.mockResolvedValue(null);
        await service.update(WA_FLOW.key, { whatsapp_enabled: false });
        expect(assignments.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ channel: 'whatsapp', template_id: null, enabled: false }),
          tx,
        );
        // A template named in the request must still exist.
        await expect(
          service.update(WA_FLOW.key, { whatsapp_enabled: false, whatsapp_template_id: 31 }),
        ).rejects.toEqual(reject('CRM_WA_TEMPLATE_001'));
      });

      // The store did not switch it off, so a new template keeps its intent (D70).
      it('changing the template of a flow in «Requiere atención» keeps it on when the new one is ready', async () => {
        storePrisma.template_assignments.findFirst.mockResolvedValue({ template_id: 30, enabled: true });
        storePrisma.store_notification_flows.findFirst.mockResolvedValueOnce({
          whatsapp_enabled: null,
          needs_attention: true,
        });
        await service.update(WA_FLOW.key, { whatsapp_template_id: 31 });
        expect(assignments.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ template_id: 31, enabled: true }),
          tx,
        );
        expect(storePrisma.store_notification_flows.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            create: expect.objectContaining({ whatsapp_enabled: true, needs_attention: false }),
          }),
        );
      });

      it('changing the template of a flow in «Requiere atención» to one not ready is rejected, not saved off', async () => {
        storePrisma.template_assignments.findFirst.mockResolvedValue({ template_id: 30, enabled: true });
        storePrisma.store_notification_flows.findFirst.mockResolvedValueOnce({
          whatsapp_enabled: null,
          needs_attention: true,
        });
        storePrisma.crm_message_templates.findFirst.mockResolvedValue({ ...APPROVED_WA, status: 'PAUSED' });
        await expect(service.update(WA_FLOW.key, { whatsapp_template_id: 31 })).rejects.toEqual(
          reject('NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_NOT_APPROVED'),
        );
        expect(assignments.upsert).not.toHaveBeenCalled();
      });

      it('a flow the store switched off stays off when only its template changes', async () => {
        storePrisma.template_assignments.findFirst.mockResolvedValue({ template_id: 30, enabled: false });
        storePrisma.store_notification_flows.findFirst.mockResolvedValueOnce({
          whatsapp_enabled: false,
          needs_attention: false,
        });
        await service.update(WA_FLOW.key, { whatsapp_template_id: 31 });
        expect(assignments.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ template_id: 31, enabled: false }),
          tx,
        );
      });

      it('changing only the email keeps «Requiere atención»', async () => {
        await service.update(WA_FLOW.key, { email_enabled: false });
        const data = storePrisma.store_notification_flows.upsert.mock.calls[0][0].create;
        expect(data).not.toHaveProperty('needs_attention');
      });
    });
  });

  // «qué dato del flujo va en cada variable» se asigna en el módulo.
  describe('variables de WhatsApp del flujo', () => {
    const TWO_VARS = {
      components: [{ type: 'BODY', text: 'Hola {{1}}, pedido {{2}}', example: { body_text: [['María', 'ORD-1']] } }],
      variable_bindings: { header: '', body: ['customer.first_name', ''], buttons: [] },
    };
    const scope = () => notificationFlowTemplateScope(WA_FLOW)!;

    it('GET muestra cada variable de la plantilla con su dato y si está asignada', async () => {
      storePrisma.template_assignments.findMany.mockResolvedValue([
        { ...scope(), channel: 'whatsapp', template_id: 30, enabled: false },
      ]);
      storePrisma.crm_message_templates.findMany.mockResolvedValue([{ id: 30, ...TWO_VARS }]);
      const view = await service.list('customer');
      const flowView = view.flows.find((f) => f.key === WA_FLOW.key)!;
      expect(flowView.whatsapp_variables).toEqual([
        { key: 'body.0', example: 'María', token: 'customer.first_name', assigned: true },
        { key: 'body.1', example: 'ORD-1', token: '', assigned: false },
      ]);
      expect(view.flows.find((f) => f.key !== WA_FLOW.key && f.channels.whatsapp)?.whatsapp_variables ?? null).toBeNull();
    });

    const assigned = (template_id: number, enabled: boolean, binding = scope()) => ({
      ...binding,
      channel: 'whatsapp',
      template_id,
      enabled,
    });

    it('si otra persona cambió las variables mientras tanto, no las pisa', async () => {
      storePrisma.template_assignments.findMany.mockResolvedValue([assigned(30, false)]);
      storePrisma.crm_message_templates.findFirst.mockResolvedValue({ ...TWO_VARS });
      storePrisma.crm_message_templates.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(
        service.assignWhatsappVariables(WA_FLOW.key, { template_id: 30, variables: { 'body.1': WA_FLOW_TOKEN() } }),
      ).rejects.toEqual(reject('NOTIFICATION_FLOW_WHATSAPP_VARIABLES_CHANGED'));
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('asigna un dato del flujo a una variable de su plantilla, en la plantilla de la tienda', async () => {
      storePrisma.template_assignments.findMany.mockResolvedValue([assigned(30, false)]);
      storePrisma.crm_message_templates.findFirst.mockResolvedValue({ ...TWO_VARS });
      const token = WA_FLOW_TOKEN();
      await service.assignWhatsappVariables(WA_FLOW.key, { template_id: 30, variables: { 'body.1': token } });
      expect(storePrisma.crm_message_templates.updateMany).toHaveBeenCalledWith({
        where: { id: 30, store_id: STORE, variable_bindings: { equals: TWO_VARS.variable_bindings } },
        data: { variable_bindings: { header: '', body: ['customer.first_name', token], buttons: [] } },
      });
      // Flows waiting for missing variables are checked again.
      expect(events.emit).toHaveBeenCalledWith('notification_flows.whatsapp_restored', {
        store_id: STORE,
        reason: 'template_variables_unassigned',
        template_ids: [30],
      });
    });

    it('no cambia las variables de una plantilla que también usan campañas, productos o automatizaciones (S8.6)', async () => {
      storePrisma.template_assignments.findMany.mockResolvedValue([
        assigned(30, false),
        { scope: 'campaign', scope_ref: '7', channel: 'whatsapp', template_id: 30, enabled: true },
        { scope: 'product', scope_ref: '12', channel: 'whatsapp', template_id: 30, enabled: true },
        { scope: 'workflow_node', scope_ref: '4:send_wa', channel: 'whatsapp', template_id: 30, enabled: true },
      ]);
      storePrisma.crm_message_templates.findFirst.mockResolvedValue({ ...TWO_VARS });
      Object.assign(storePrisma, {
        crm_campaigns: {
          findMany: jest
            .fn()
            .mockImplementation(({ where }: { where: { id?: { in: number[] } } }) =>
              Promise.resolve(where.id && 'in' in where.id ? [{ name: 'Promo junio' }] : []),
            ),
        },
        products: { findMany: jest.fn().mockResolvedValue([{ name: 'Masaje' }]) },
        workflow_definitions: { findMany: jest.fn().mockResolvedValue([]) },
      });
      const attempt = service.assignWhatsappVariables(WA_FLOW.key, {
        template_id: 30,
        variables: { 'body.1': WA_FLOW_TOKEN() },
      });
      await expect(attempt).rejects.toMatchObject({
        errorCode: 'NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_SHARED',
      });
      await expect(attempt).rejects.toMatchObject({
        message: expect.stringContaining('la campaña «Promo junio», el producto «Masaje»'),
      });
      expect(storePrisma.template_assignments.findMany).toHaveBeenCalledWith({
        where: {
          channel: 'whatsapp',
          template_id: 30,
          enabled: true,
          scope: { in: ['campaign', 'product', 'workflow_node'] },
        },
        select: { scope: true, scope_ref: true },
      });
      // A campaign already sent or cancelled and an archived automation send nothing more.
      expect(storePrisma.crm_campaigns.findMany).toHaveBeenCalledWith({
        where: { id: { in: [7] }, status: { notIn: ['sent', 'cancelled'] } },
        select: { name: true },
      });
      expect(storePrisma.workflow_definitions.findMany).toHaveBeenCalledWith({
        where: { id: { in: [4] }, status: { not: 'archived' } },
        select: { name: true },
      });
      expect(storePrisma.crm_message_templates.updateMany).not.toHaveBeenCalled();
    });

    // The dispatcher sends a campaign without assignment row by template name and language.
    it('tampoco cambia las variables si una campaña heredada usa la plantilla por nombre (S8.6)', async () => {
      storePrisma.template_assignments.findMany.mockImplementation(({ where }: { where: { scope?: string } }) =>
        Promise.resolve(
          where.scope === 'campaign'
            ? [{ scope_ref: '9' }]
            : [assigned(30, false)],
        ),
      );
      storePrisma.crm_message_templates.findFirst.mockResolvedValue({
        name: 'pedido_listo',
        language: 'es',
        ...TWO_VARS,
      });
      storePrisma.crm_campaigns.findMany.mockResolvedValue([
        { id: 8, name: 'Recordatorio heredado' },
        { id: 9, name: 'Con su asignación' },
      ]);
      const attempt = service.assignWhatsappVariables(WA_FLOW.key, {
        template_id: 30,
        variables: { 'body.1': WA_FLOW_TOKEN() },
      });
      await expect(attempt).rejects.toMatchObject({
        errorCode: 'NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_SHARED',
        message: expect.stringContaining('la campaña «Recordatorio heredado»'),
      });
      await expect(attempt).rejects.toMatchObject({ message: expect.not.stringContaining('Con su asignación') });
      expect(storePrisma.crm_campaigns.findMany).toHaveBeenCalledWith({
        where: {
          channel: 'whatsapp',
          template_name: 'pedido_listo',
          template_language: 'es',
          status: { notIn: ['sent', 'cancelled'] },
        },
        select: { id: true, name: true },
      });
      expect(storePrisma.crm_message_templates.updateMany).not.toHaveBeenCalled();
    });

    // «No se puede guardar con variables sin asignar» while WhatsApp is on.
    it('con WhatsApp encendido no deja una variable sin dato del flujo', async () => {
      storePrisma.template_assignments.findMany.mockResolvedValue([assigned(30, true)]);
      storePrisma.crm_message_templates.findFirst.mockResolvedValue({ ...TWO_VARS });
      await expect(
        service.assignWhatsappVariables(WA_FLOW.key, { template_id: 30, variables: { 'body.0': '' } }),
      ).rejects.toEqual(reject('NOTIFICATION_FLOW_WHATSAPP_VARIABLES_UNASSIGNED'));
      expect(storePrisma.crm_message_templates.updateMany).not.toHaveBeenCalled();
      await service.assignWhatsappVariables(WA_FLOW.key, { template_id: 30, variables: { 'body.1': WA_FLOW_TOKEN() } });
      expect(storePrisma.crm_message_templates.updateMany).toHaveBeenCalledTimes(1);
    });

    // «No se puede guardar con variables sin asignar» (§4.3) also with WhatsApp off.
    it('con WhatsApp apagado tampoco guarda una asignación parcial', async () => {
      storePrisma.template_assignments.findMany.mockResolvedValue([assigned(30, true)]);
      rows = [{ flow_key: WA_FLOW.key, whatsapp_enabled: false, needs_attention: false }];
      storePrisma.crm_message_templates.findFirst.mockResolvedValue({ ...TWO_VARS });
      await expect(
        service.assignWhatsappVariables(WA_FLOW.key, { template_id: 30, variables: { 'body.0': '' } }),
      ).rejects.toEqual(reject('NOTIFICATION_FLOW_WHATSAPP_VARIABLES_UNASSIGNED'));
      expect(storePrisma.crm_message_templates.updateMany).not.toHaveBeenCalled();
    });

    // The binding lives on the template; another flow must not lose its data.
    it('rechaza dejar sin datos a otro aviso con WhatsApp activo que usa la misma plantilla', async () => {
      // A data of this flow the other flow does not have: assigning it leaves the other one without data.
      const ownOnly = (f: NotificationFlowDefinition) =>
        getNotificationFlowVariables(WA_FLOW)
          .map((v) => v.token)
          .find((token) => !getNotificationFlowVariables(f).some((v) => v.token === token));
      const other = flow(
        (f) =>
          f.audience === 'customer' &&
          f.channels.whatsapp &&
          !!f.template_binding &&
          f.key !== WA_FLOW.key &&
          !!ownOnly(f),
      );
      const token = ownOnly(other)!;
      const otherScope = notificationFlowTemplateScope(other)!;
      storePrisma.template_assignments.findMany.mockResolvedValue([
        assigned(30, false),
        assigned(30, true, otherScope),
      ]);
      storePrisma.crm_message_templates.findFirst.mockResolvedValue({
        ...TWO_VARS,
        variable_bindings: { header: '', body: ['customer.first_name', 'customer.first_name'], buttons: [] },
      });
      await expect(
        service.assignWhatsappVariables(WA_FLOW.key, { template_id: 30, variables: { 'body.1': token } }),
      ).rejects.toEqual(
        expect.objectContaining({
          errorCode: 'NOTIFICATION_FLOW_WHATSAPP_VARIABLES_SHARED',
        }),
      );
      expect(storePrisma.crm_message_templates.updateMany).not.toHaveBeenCalled();

      // With WhatsApp of the other flow off, the change is free.
      rows = [{ flow_key: other.key, whatsapp_enabled: false, needs_attention: false }];
      await service.assignWhatsappVariables(WA_FLOW.key, { template_id: 30, variables: { 'body.1': token } });
      expect(storePrisma.crm_message_templates.updateMany).toHaveBeenCalledTimes(1);
    });

    // Editing a CRM template needs the CRM permission too.
    it('exige también el permiso de plantillas del CRM', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: STORE,
        organization_id: ORG,
        user_id: USER,
        permissions: ['store:settings:update'],
      } as never);
      storePrisma.template_assignments.findMany.mockResolvedValue([assigned(30, false)]);
      storePrisma.crm_message_templates.findFirst.mockResolvedValue({ ...TWO_VARS });
      await expect(
        service.assignWhatsappVariables(WA_FLOW.key, { template_id: 30, variables: { 'body.1': '' } }),
      ).rejects.toEqual(reject('AUTH_PERM_001'));
      expect(storePrisma.crm_message_templates.updateMany).not.toHaveBeenCalled();
    });

    it('rechaza otra plantilla que la del flujo, una variable que no existe o un dato ajeno al flujo', async () => {
      storePrisma.template_assignments.findMany.mockResolvedValue([assigned(30, false)]);
      storePrisma.crm_message_templates.findFirst.mockResolvedValue({ ...TWO_VARS });
      await expect(
        service.assignWhatsappVariables(WA_FLOW.key, { template_id: 31, variables: { 'body.1': '' } }),
      ).rejects.toEqual(reject('NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_REQUIRED'));
      await expect(
        service.assignWhatsappVariables(WA_FLOW.key, { template_id: 30, variables: { 'body.5': '' } }),
      ).rejects.toEqual(reject('NOTIFICATION_FLOW_WHATSAPP_VARIABLES_INVALID'));
      await expect(
        service.assignWhatsappVariables(WA_FLOW.key, { template_id: 30, variables: { 'body.1': 'stay.room_number' } }),
      ).rejects.toEqual(reject('NOTIFICATION_FLOW_WHATSAPP_VARIABLES_INVALID'));
      expect(storePrisma.crm_message_templates.updateMany).not.toHaveBeenCalled();
    });

    it('un aviso al personal no tiene WhatsApp', async () => {
      await expect(
        service.assignWhatsappVariables(NEW_ORDER.key, { template_id: 30, variables: {} }),
      ).rejects.toEqual(reject('NOTIFICATION_FLOW_CHANNEL_UNAVAILABLE'));
    });
  });

  describe('POST /bulk (acciones por grupo, S1.12)', () => {
    it('changes only the flows of that module and audience', async () => {
      const result = await service.bulk({ ...wholeGroup('admin', 'sales'), patch: { enabled: false } });
      const sales = NOTIFICATION_FLOWS.filter((f) => f.audience === 'admin' && f.module === 'sales');
      expect([...result.updated, ...result.skipped].sort()).toEqual(sales.map((f) => f.key).sort());
      const written = storePrisma.store_notification_flows.upsert.mock.calls.map((c) => c[0].create.flow_key);
      expect(written.every((key: string) => getNotificationFlow(key)?.module === 'sales')).toBe(true);
      expect(storePrisma.$transaction).toHaveBeenCalledTimes(1);
      expect(storePrisma.store_notification_flows.findFirst).not.toHaveBeenCalled();
      expect(policy.invalidate).toHaveBeenCalledWith(STORE);
    });

    it('with the visible flows of the group, leaves the others untouched', async () => {
      const sales = NOTIFICATION_FLOWS.filter((f) => f.audience === 'admin' && f.module === 'sales');
      const visible = sales.slice(0, 1).map((f) => f.key);
      const result = await service.bulk({
        audience: 'admin',
        module: 'sales',
        flow_keys: [...visible, 'payroll_ready'],
        patch: { enabled: false },
      });
      expect([...result.updated, ...result.skipped]).toEqual(visible);
      const written = storePrisma.store_notification_flows.upsert.mock.calls.map((c) => c[0].create.flow_key);
      expect(written.every((key: string) => visible.includes(key))).toBe(true);
    });

    it('never switches off a locked flow (skips it) but can still apply its sound', async () => {
      const off = await service.bulk({ ...wholeGroup('admin', CRITICAL.module), patch: { enabled: false } });
      expect(off.skipped).toContain(CRITICAL.key);
      expect(off.updated).not.toContain(CRITICAL.key);

      const sound = await service.bulk({ ...wholeGroup('admin', CRITICAL.module), patch: { sound: 'none' } });
      expect(sound.updated).toContain(CRITICAL.key);
    });

    it('writes a bound flow of the group to its setting', async () => {
      await service.bulk({ ...wholeGroup('admin', LOW_STOCK.module), patch: { enabled: false } });
      expect(storePrisma.store_settings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            settings: expect.objectContaining({
              notifications: expect.objectContaining({ low_stock_alerts: false }),
            }),
          }),
        }),
      );
    });

    it('switches WhatsApp off in every flow of the group that has it, and clears «Requiere atención» (S8.8)', async () => {
      const group = NOTIFICATION_FLOWS.filter((f) => f.audience === 'customer' && f.module === WA_FLOW.module);
      const result = await service.bulk({
        ...wholeGroup('customer', WA_FLOW.module),
        patch: { whatsapp_enabled: false },
      });
      expect(result.updated.sort()).toEqual(group.filter((f) => f.channels.whatsapp).map((f) => f.key).sort());
      expect(result.skipped.sort()).toEqual(group.filter((f) => !f.channels.whatsapp).map((f) => f.key).sort());
      expect(storePrisma.store_notification_flows.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            flow_key: WA_FLOW.key,
            whatsapp_enabled: false,
            needs_attention: false,
            attention_reason: null,
          }),
        }),
      );
      // Only the WhatsApp switch: the flow itself and its email stay as they were.
      const changed = storePrisma.store_notification_flows.upsert.mock.calls.map((c) => c[0].update);
      expect(changed.every((u: Record<string, unknown>) => !('enabled' in u) && !('email_enabled' in u))).toBe(true);

      const staff = await service.bulk({ ...wholeGroup('admin', 'sales'), patch: { whatsapp_enabled: false } });
      expect(staff.updated).toEqual([]);
    });

    it('rejects an empty patch and an unknown sound before writing', async () => {
      await expect(service.bulk({ ...wholeGroup('admin', 'sales'), patch: {} })).rejects.toEqual(
        reject('NOTIFICATION_FLOW_BULK_EMPTY'),
      );
      globalPrisma.notification_sounds.findFirst.mockResolvedValue(null);
      await expect(
        service.bulk({ ...wholeGroup('admin', 'sales'), patch: { sound: SOUND } }),
      ).rejects.toEqual(reject('NOTIFICATION_FLOW_SOUND_INVALID'));
      expect(storePrisma.store_notification_flows.upsert).not.toHaveBeenCalled();
    });
  });

  describe('POST /:key/test (S1.10)', () => {
    it('sends the staff email of the flow to the person asking, with its saved template', async () => {
      const result = await service.test(NEW_ORDER.key, { channel: 'email' }, 1_000);
      expect(email.send).toHaveBeenCalledWith(
        expect.objectContaining({
          store_id: STORE,
          to: 'ana@tienda.com',
          flow_key: NEW_ORDER.key,
          template_id: undefined,
        }),
      );
      expect(result).toEqual({ channel: 'email', status: 'sent', to: 'a***@tienda.com' });
    });

    // Prisma, Meta or SMTP messages never reach the browser (closed set of reasons).
    it('a failed test gives back a closed reason, never the raw provider text', async () => {
      email.send.mockResolvedValueOnce({ success: false, error: 'SMTP 535 auth failed for user x@y' });
      await expect(service.test(NEW_ORDER.key, { channel: 'email' }, 1_000)).resolves.toEqual({
        channel: 'email',
        status: 'failed',
        to: 'a***@tienda.com',
        reason: 'provider_error',
      });
      dispatch.dispatch.mockResolvedValueOnce({ sent: false, channel: 'email', reason: 'Invalid `prisma.x()` call' });
      await expect(service.test(WA_FLOW.key, { channel: 'email', template_id: 12 }, 40_000)).resolves.toMatchObject({
        status: 'failed',
        reason: 'provider_error',
      });
      dispatch.dispatch.mockResolvedValueOnce({ sent: false, channel: 'email', reason: 'template_inactive' });
      await expect(service.test(WA_FLOW.key, { channel: 'email', template_id: 12 }, 80_000)).resolves.toMatchObject({
        status: 'failed',
        reason: 'template_inactive',
      });
    });

    it('an order message without template has no default email to test', async () => {
      const order = flow((f) => f.key === 'order_created');
      const result = await service.test(order.key, { channel: 'email' }, 1_000);
      expect(result).toEqual({ channel: 'email', status: 'failed', to: null, reason: 'no_default_email' });
      expect(email.send).not.toHaveBeenCalled();
      expect(dispatch.dispatch).not.toHaveBeenCalled();
      const view = await service.list('customer');
      expect(view.flows.find((f) => f.key === 'order_created')?.default_email).toBe(false);
      expect(view.flows.find((f) => f.key === WA_FLOW.key)?.default_email).toBe(WA_FLOW.default_email);
    });

    it('tests an unsaved template choice of a staff flow', async () => {
      await service.test(NEW_ORDER.key, { channel: 'email', template_id: 12 }, 1_000);
      expect(email.send).toHaveBeenCalledWith(expect.objectContaining({ template_id: 12 }));
    });

    it('sends a customer template with the sample data of the flow', async () => {
      await service.test(WA_FLOW.key, { channel: 'email', template_id: 12 }, 1_000);
      expect(dispatch.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          storeId: STORE,
          channel: 'email',
          templateId: 12,
          recipient: { email: 'ana@tienda.com', name: 'Ana' },
          context: { extra: expect.objectContaining({ customer: expect.objectContaining({ first_name: 'María' }) }) },
        }),
      );
    });

    it('sends the default email sample of a customer flow without a store template', async () => {
      const result = await service.test(DEFAULT_EMAIL_FLOW.key, { channel: 'email' }, 1_000);
      expect(dispatch.dispatch).not.toHaveBeenCalled();
      expect(email.send).toHaveBeenCalledWith(
        expect.objectContaining({
          store_id: STORE,
          to: 'ana@tienda.com',
          first_name: 'Ana',
          title: `Prueba: ${DEFAULT_EMAIL_FLOW.name}`,
          body: expect.stringContaining(DEFAULT_EMAIL_FLOW.description),
          url: null,
          flow_key: null,
          template_id: null,
        }),
      );
      // The sample data of the flow travels in the body instead of real data.
      expect((email.send.mock.calls[0][0] as { body: string }).body).toContain('María');
      expect(result).toEqual({ channel: 'email', status: 'sent', to: 'a***@tienda.com' });
    });

    it('the customer default sample does not depend on the staff email master', async () => {
      email.isStoreEmailEnabled.mockResolvedValue(false);
      const result = await service.test(DEFAULT_EMAIL_FLOW.key, { channel: 'email', template_id: null }, 1_000);
      expect(email.send).toHaveBeenCalledWith(expect.objectContaining({ template_id: null, flow_key: null }));
      expect(result.status).toBe('sent');
    });

    it('sends the WhatsApp test to the phone of the person asking', async () => {
      dispatch.dispatch.mockResolvedValue({ sent: true, channel: 'whatsapp' });
      const result = await service.test(WA_FLOW.key, { channel: 'whatsapp', template_id: 30 }, 1_000);
      expect(dispatch.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: 'whatsapp',
          templateId: 30,
          recipient: { phone: '+57 300 123 4567', name: 'Ana' },
          source: `notification_flow_test:${WA_FLOW.key}:1000`,
          test: true,
        }),
      );
      expect(result).toEqual({ channel: 'whatsapp', status: 'sent', to: '***4567' });
      // The profile phone is not verified: the audit log keeps who tested to which number (S8.7).
      expect(audit.log).toHaveBeenCalledWith({
        userId: USER,
        storeId: STORE,
        action: 'CUSTOM',
        resource: 'notification_flow_whatsapp_test',
        newValues: { flow_key: WA_FLOW.key, template_id: 30, to: '***4567', sent: true },
      });
    });

    it('a WhatsApp test that does not go out gives its daily quota back', async () => {
      dispatch.dispatch.mockResolvedValue({ sent: false, channel: 'whatsapp', reason: 'no_marketing_consent' });
      const result = await service.test(WA_FLOW.key, { channel: 'whatsapp', template_id: 30 }, 1_000);
      expect(result.status).toBe('failed');
      expect(redis.decr).toHaveBeenCalledWith(`notification-flows:test-whatsapp:${STORE}:1970-01-01`);

      // One that goes out keeps it.
      redis.decr.mockClear();
      redis.set.mockResolvedValue('OK');
      dispatch.dispatch.mockResolvedValue({ sent: true, channel: 'whatsapp' });
      await service.test(WA_FLOW.key, { channel: 'whatsapp', template_id: 30 }, 40_000);
      expect(redis.decr).not.toHaveBeenCalled();
    });

    it('a WhatsApp send that throws gives its daily quota back', async () => {
      dispatch.dispatch.mockRejectedValue(new Error('meta down'));
      await expect(
        service.test(WA_FLOW.key, { channel: 'whatsapp', template_id: 30 }, 1_000),
      ).rejects.toThrow('meta down');
      expect(redis.decr).toHaveBeenCalledWith(`notification-flows:test-whatsapp:${STORE}:1970-01-01`);
    });

    it('a WhatsApp test asks store:social_sales:manage; an email test does not', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: STORE,
        organization_id: ORG,
        user_id: USER,
        permissions: ['store:settings:update'],
      } as never);
      await expect(
        service.test(WA_FLOW.key, { channel: 'whatsapp', template_id: 30 }, 1_000),
      ).rejects.toEqual(reject('AUTH_PERM_001'));
      expect(dispatch.dispatch).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();

      const result = await service.test(NEW_ORDER.key, { channel: 'email' }, 1_000);
      expect(result.status).not.toBe('failed');
    });

    it('caps the WhatsApp tests of a store per day', async () => {
      redis.incr.mockResolvedValue(11);
      await expect(
        service.test(WA_FLOW.key, { channel: 'whatsapp', template_id: 30 }, 1_000),
      ).rejects.toEqual(reject('NOTIFICATION_TEST_DAILY_LIMIT'));
      expect(redis.incr).toHaveBeenCalledWith(`notification-flows:test-whatsapp:${STORE}:1970-01-01`);
      expect(dispatch.dispatch).not.toHaveBeenCalled();
      // The 30 s slot is given back: the person sees the daily limit at once.
      expect(redis.del).toHaveBeenCalledWith(`notification-flows:test:${STORE}:${USER}`);
    });

    it('caps the email tests of a store per day, with its own counter', async () => {
      redis.incr.mockResolvedValue(21);
      await expect(service.test(NEW_ORDER.key, { channel: 'email' }, 1_000)).rejects.toEqual(
        reject('NOTIFICATION_TEST_EMAIL_DAILY_LIMIT'),
      );
      expect(redis.incr).toHaveBeenCalledWith(`notification-flows:test-email:${STORE}:1970-01-01`);
      expect(email.send).not.toHaveBeenCalled();
      expect(redis.del).toHaveBeenCalledWith(`notification-flows:test:${STORE}:${USER}`);
    });

    it('an email test that does not go out gives its daily quota back; one that goes out keeps it', async () => {
      email.isStoreEmailEnabled.mockResolvedValue(false);
      expect((await service.test(NEW_ORDER.key, { channel: 'email' }, 1_000)).status).toBe('store_disabled');
      expect(redis.decr).toHaveBeenCalledWith(`notification-flows:test-email:${STORE}:1970-01-01`);

      redis.decr.mockClear();
      email.isStoreEmailEnabled.mockResolvedValue(true);
      expect((await service.test(NEW_ORDER.key, { channel: 'email' }, 50_000)).status).toBe('sent');
      expect(redis.decr).not.toHaveBeenCalled();
    });

    it('does not test WhatsApp without the requirements', async () => {
      storePrisma.social_channels.findFirst.mockResolvedValue(null);
      await expect(
        service.test(WA_FLOW.key, { channel: 'whatsapp', template_id: 30 }, 1_000),
      ).rejects.toEqual(reject('NOTIFICATION_FLOW_WHATSAPP_NOT_CONNECTED'));
      expect(dispatch.dispatch).not.toHaveBeenCalled();
    });

    it('one test every 30 s per person and store', async () => {
      redis.set.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);
      await service.test(NEW_ORDER.key, { channel: 'email' }, 1_000);
      await expect(service.test(NEW_ORDER.key, { channel: 'email' }, 2_000)).rejects.toEqual(
        reject('NOTIFICATION_TEST_RATE_LIMITED'),
      );
      expect(redis.set).toHaveBeenCalledWith(
        `notification-flows:test:${STORE}:${USER}`,
        '1000',
        'PX',
        30_000,
        'NX',
      );
      expect(email.send).toHaveBeenCalledTimes(1);
    });

    it('reports a missing address or the store email master off without sending', async () => {
      email.isStoreEmailEnabled.mockResolvedValue(false);
      expect(await service.test(NEW_ORDER.key, { channel: 'email' }, 1_000)).toEqual(
        expect.objectContaining({ status: 'store_disabled' }),
      );
      globalPrisma.users.findUnique.mockResolvedValue({ email: null, phone: null, first_name: 'Ana' });
      expect(await service.test(NEW_ORDER.key, { channel: 'email' }, 50_000)).toEqual({
        channel: 'email',
        status: 'no_address',
        to: null,
      });
      expect(email.send).not.toHaveBeenCalled();
    });

    it('a test without an address does not spend the 30 s slot', async () => {
      globalPrisma.users.findUnique.mockResolvedValue({ email: null, phone: null, first_name: 'Ana' });
      expect(await service.test(NEW_ORDER.key, { channel: 'email' }, 1_000)).toEqual({
        channel: 'email',
        status: 'no_address',
        to: null,
      });
      expect(redis.set).not.toHaveBeenCalled();
    });

    it('previews the default email of a flow with its sample data, without sending', async () => {
      const preview = await service.defaultEmailPreview(STAFF_EMITTER_EMAIL.key);
      expect(email.renderDefault).toHaveBeenCalledWith(STORE, {
        first_name: 'Ana',
        title: `Prueba: ${STAFF_EMITTER_EMAIL.name}`,
        body: expect.stringContaining(STAFF_EMITTER_EMAIL.description),
      });
      expect(preview).toEqual({ subject: 'S', html: '<p>H</p>' });
      expect(email.send).not.toHaveBeenCalled();
    });

    it('sends the default sample of a staff email its emitter writes, behind the store master', async () => {
      const result = await service.test(STAFF_EMITTER_EMAIL.key, { channel: 'email' }, 1_000);
      expect(email.send).toHaveBeenCalledWith(
        expect.objectContaining({
          title: `Prueba: ${STAFF_EMITTER_EMAIL.name}`,
          body: expect.stringContaining(STAFF_EMITTER_EMAIL.description),
          flow_key: null,
          template_id: null,
        }),
      );
      expect(result.status).toBe('sent');

      email.send.mockClear();
      email.isStoreEmailEnabled.mockResolvedValue(false);
      expect(await service.test(STAFF_EMITTER_EMAIL.key, { channel: 'email' }, 50_000)).toEqual(
        expect.objectContaining({ status: 'store_disabled' }),
      );
      expect(email.send).not.toHaveBeenCalled();
    });

    it('still has no email test for a notice without email', async () => {
      const no_email = flow((f) => !f.channels.email);
      await expect(service.test(no_email.key, { channel: 'email' }, 1_000)).rejects.toEqual(
        reject('NOTIFICATION_FLOW_CHANNEL_UNAVAILABLE'),
      );
    });
  });

  describe('multi-tenant (S1.16)', () => {
    it('without a store in context nothing is read or written', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ user_id: USER } as never);
      await expect(service.list('admin')).rejects.toBeInstanceOf(VendixHttpException);
      await expect(service.update(NEW_ORDER.key, { enabled: false })).rejects.toEqual(
        reject('STORE_CONTEXT_001'),
      );
      expect(storePrisma.store_notification_flows.findMany).not.toHaveBeenCalled();
      expect(storePrisma.store_notification_flows.upsert).not.toHaveBeenCalled();
    });

    it('store B writes only its own row and drops only its own cache', async () => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ store_id: OTHER_STORE, organization_id: ORG, user_id: USER } as never);
      await service.update(NEW_ORDER.key, { enabled: false });
      expect(storePrisma.store_notification_flows.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
        create: expect.objectContaining({ store_id: OTHER_STORE }),
        }),
      );
      expect(policy.invalidate).toHaveBeenCalledWith(OTHER_STORE);
      expect(policy.invalidate).not.toHaveBeenCalledWith(STORE);
    });
  });
});
