import { freezeDate } from '../../../../../testing/freeze-date';
import { MessagingPricesService } from '../../../../../messaging/pricing/messaging-prices.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../../common/errors';
import { CRM_CAMPAIGN_DISPATCH_EVENT, CrmCampaignsService } from './crm-campaigns.service';
import type { SegmentRecipientRow } from '../segments/crm-segment-query.service';

const STORE = 1;
const USER = 9;
// Tuesday and Wednesday, 10 a. m. in Colombia: inside the legal hours of advertising.
const NOW = '2026-10-27T15:00:00Z';
const FUTURE = new Date('2026-10-28T15:00:00Z');

beforeEach(() => freezeDate(NOW));
afterEach(() => jest.useRealTimers());

const recipient = (id: number, overrides: Partial<SegmentRecipientRow> = {}): SegmentRecipientRow => ({
  id,
  first_name: `C${id}`,
  last_name: 'L',
  email: `c${id}@shop.co`,
  phone: `30012345${String(id).padStart(2, '0')}`,
  whatsapp_consent: 'opted_in',
  sms_consent: 'unknown',
  email_consent: 'unknown',
  ...overrides,
});

function draft(overrides: Record<string, unknown> = {}) {
  return {
    id: 30,
    name: 'Octubre',
    channel: 'sms',
    segment_id: 4,
    template_name: null,
    template_language: null,
    template_variables: null,
    body: 'Hola {first_name}, 20% hoy',
    subject: null,
    status: 'draft',
    scheduled_at: null,
    started_at: null,
    finished_at: null,
    recipients_total: 0,
    recipients_sent: 0,
    recipients_failed: 0,
    estimated_cost: null,
    created_by_user_id: USER,
    created_at: new Date(),
    updated_at: new Date(),
    segment: { id: 4, name: 'VIP' },
    ...overrides,
  };
}

function setup(options: {
  rows?: SegmentRecipientRow[];
  campaign?: ReturnType<typeof draft> | null;
  env?: Record<string, string>;
  priceRow?: { value: unknown } | null;
  smsChannel?: Record<string, unknown> | null;
  templates?: Array<Record<string, unknown>>;
  assignment?: { template_id: number; enabled: boolean } | null;
  libraryTemplate?: Record<string, unknown> | null;
  coupon?: Record<string, unknown> | null;
} = {}) {
  const rows = options.rows ?? [recipient(1), recipient(2), recipient(3, { sms_consent: 'opted_out' })];
  const env: Record<string, string> = {
    SNS_SMS_PRICE_TABLE: '{"57":0.0075}',
    ...(options.env ?? {}),
  };
  const prisma = {
    crm_segments: {
      findMany: jest.fn(({ where, select }: { where: { id: { in: number[] } }; select: Record<string, boolean> }) =>
        Promise.resolve(
          where.id.in.map((id) =>
            select.filter
              ? { id, filter: { op: 'and', rules: [] }, is_dynamic: true }
              : { id, name: `S${id}` },
          ),
        ),
      ),
    },
    crm_campaigns: {
      findFirst: jest.fn().mockResolvedValue(options.campaign === undefined ? draft() : options.campaign),
      findMany: jest.fn().mockResolvedValue([]),
      // With `updated_at` it asks whether the prepared campaign is still the one read.
      count: jest.fn(async (args?: { where?: { updated_at?: unknown; id?: number } }) => (args?.where?.id ? 1 : 0)),
      create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...draft(), ...data, segment: { id: 4, name: 'VIP' } })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    crm_messages: {
      groupBy: jest.fn().mockResolvedValue([]),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      count: jest.fn().mockResolvedValue(0),
    },
    crm_message_templates: {
      findMany: jest.fn().mockResolvedValue(options.templates ?? []),
      findFirst: jest.fn(async () => (options.templates ?? [])[0] ?? null),
    },
    email_templates: {
      findFirst: jest.fn().mockResolvedValue(
        options.libraryTemplate === undefined ? null : options.libraryTemplate,
      ),
      findMany: jest.fn().mockResolvedValue([{ id: 8, name: 'Plantilla Octubre' }]),
    },
    template_assignments: {
      findFirst: jest.fn().mockResolvedValue(options.assignment ?? null),
      findMany: jest.fn().mockResolvedValue([]),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    coupons: {
      findFirst: jest.fn().mockResolvedValue(
        options.coupon === undefined ? { id: 77 } : options.coupon,
      ),
    },
    store_users: { count: jest.fn().mockResolvedValue(0) },
    social_channels: {
      findFirst: jest.fn().mockResolvedValue(
        options.smsChannel === undefined
          ? { id: 8, monthly_spend_limit: 10, monthly_spend_used: 0, spend_period_start: null }
          : options.smsChannel,
      ),
    },
    audit_logs: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn(),
    // Answers, opt-outs and recipients of a send: raw SQL, proven against Postgres.
    $queryRaw: jest.fn().mockResolvedValue([]),
    withoutScope: () => ({
      stores: { findUnique: jest.fn().mockResolvedValue({ name: 'Tienda Sol' }) },
      $queryRaw: prisma.$queryRaw,
    }),
  };
  prisma.$transaction.mockImplementation((work: (tx: unknown) => Promise<unknown>) => work(prisma));
  const segments = {
    resolve: jest.fn().mockResolvedValue({ store_id: STORE, filter: {}, from: {} }),
    resolveSaved: jest.fn().mockResolvedValue({ store_id: STORE, filter: {}, from: {} }),
    recipients: jest.fn().mockResolvedValue(rows),
    count: jest.fn().mockResolvedValue(rows.length),
    memberIds: jest.fn().mockResolvedValue(rows.map((row) => row.id)),
    canReadContact: jest.fn().mockReturnValue(false),
  };
  const messaging = { isDryRun: jest.fn().mockReturnValue(env.MESSAGING_DRY_RUN === 'true') };
  const smsSpend = {
    snapshot: jest.fn((row: { monthly_spend_limit: number; monthly_spend_used: number }) => ({
      period_start: '2026-10-01',
      limit: row.monthly_spend_limit,
      used: row.monthly_spend_used,
      remaining: row.monthly_spend_limit - row.monthly_spend_used,
    })),
  };
  const config = { get: jest.fn((key: string) => env[key]) };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const events = { emit: jest.fn() };
  const prices = new MessagingPricesService(
    { platform_settings: { findUnique: jest.fn().mockResolvedValue(options.priceRow ?? null) } } as never,
    config as never,
  );
  const assignments = {
    upsert: jest.fn().mockResolvedValue({ id: 1 }),
    resolve: jest.fn().mockResolvedValue({ template_id: 31, enabled: true }),
  };
  const tokens = {
    resolve: jest.fn().mockResolvedValue({ store: { phone: '6011234' }, promotion: { code: 'NAVIDAD' } }),
    customerTokens: jest.fn(async (_store: number, ids: number[]) =>
      new Map(ids.map((id) => [id, { 'customer.document_number': `10${id}` }])),
    ),
  };
  // Same answer as Redis `SET … NX`: only the first one takes the key.
  const taken = new Set<string>();
  const redis = {
    set: jest.fn(async (key: string) => (taken.has(key) ? null : (taken.add(key), 'OK'))),
    del: jest.fn(async (key: string) => (taken.delete(key) ? 1 : 0)),
  };
  const service = new CrmCampaignsService(
    prisma as never,
    segments as never,
    messaging as never,
    smsSpend as never,
    config as never,
    audit as never,
    events as never,
    prices,
    assignments as never,
    tokens as never,
    redis as never,
  );
  return { service, redis, prisma, assignments, segments, audit, events, smsSpend, tokens };
}

const asStore = <T>(fn: () => Promise<T>) =>
  RequestContextService.runIsolated(
    { store_id: STORE, user_id: USER, is_super_admin: false, is_owner: false },
    fn,
  );

const errorCode = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(VendixHttpException);
    return (error as VendixHttpException).errorCode;
  }
  throw new Error('expected a VendixHttpException');
};

describe('CrmCampaignsService', () => {
  describe('estimate', () => {
    it('counts recipients, excludes opt-outs and estimates the SMS cost against the cap', async () => {
      const { service } = setup();
      const estimate = await asStore(() =>
        service.estimate({ segment_id: 4, channel: 'sms', body: 'Hola {first_name}' }),
      );
      expect(estimate).toMatchObject({
        segment_total: 3,
        recipients: 2,
        excluded_no_consent: 1,
        estimated_cost: 0.015,
        currency: 'USD',
        spend_remaining: 10,
        exceeds_spend_limit: false,
        template_verified: null,
      });
    });

    it('estimates SMS, WhatsApp and email with the Superadmin prices over the environment', async () => {
      const priceRow = {
        value: {
          sms_price_table: { '57': 0.0509 },
          whatsapp_price_table: { '57': 0.02 },
          email_price_usd: 0.001,
        },
      };
      const { service } = setup({ priceRow, env: { CRM_EMAIL_PRICE_USD: '0.5' } });

      const sms = await asStore(() =>
        service.estimate({ segment_id: 4, channel: 'sms', body: 'Hola' }),
      );
      expect(sms).toMatchObject({ recipients: 2, estimated_cost: 0.1018 });

      const wa = await asStore(() =>
        service.estimate({ segment_id: 4, channel: 'whatsapp', template: { name: 'promo', language: 'es' } }),
      );
      expect(wa.recipients).toBeGreaterThan(0);
      expect(wa.estimated_cost).toBeCloseTo(wa.recipients * 0.02, 4);

      const email = await asStore(() =>
        service.estimate({ segment_id: 4, channel: 'email', subject: 'Hola', body: 'x' }),
      );
      expect(email.recipients).toBeGreaterThan(0);
      expect(email.estimated_cost).toBeCloseTo(email.recipients * 0.001, 4);
    });

    it('flags an SMS campaign that does not fit in the remaining monthly cap', async () => {
      const { service } = setup({
        smsChannel: { id: 8, monthly_spend_limit: 0.01, monthly_spend_used: 0, spend_period_start: null },
      });
      const estimate = await asStore(() =>
        service.estimate({ segment_id: 4, channel: 'sms', body: 'Hola' }),
      );
      expect(estimate).toMatchObject({ estimated_cost: 0.015, spend_remaining: 0.01, exceeds_spend_limit: true });
    });

    it('counts WhatsApp opt-ins and customers without data (decision 7C), and says why the rest is out', async () => {
      const { service } = setup({
        rows: [recipient(1), recipient(2, { whatsapp_consent: 'unknown' }), recipient(3, { whatsapp_consent: 'opted_out' })],
      });
      const estimate = await asStore(() =>
        service.estimate({ segment_id: 4, channel: 'whatsapp', template: { name: 'promo', language: 'es' } }),
      );
      expect(estimate).toMatchObject({
        recipients: 2,
        recipients_unknown_consent: 1,
        excluded_no_consent: 1,
        excluded_opted_out: 1,
        excluded_unknown: 0,
        estimated_cost: 0.1,
        template_verified: false,
      });
    });

    it('detects a segment larger than the campaign maximum', async () => {
      const { service, segments } = setup({ env: { CRM_CAMPAIGN_MAX_RECIPIENTS: '2' } });
      const estimate = await asStore(() => service.estimate({ segment_id: 4, channel: 'email', subject: 'Hola', body: 'x' }));
      expect(estimate).toMatchObject({ max_recipients: 2, exceeds_max_recipients: true });
      // Asks for one more than the cap to detect overflow without loading the whole segment.
      expect(segments.recipients).toHaveBeenCalledWith(expect.anything(), 2);
    });

    it('answers 404 for a segment of another store (scoped lookup)', async () => {
      const { service, prisma } = setup();
      prisma.crm_segments.findMany.mockResolvedValue([]);
      await expect(
        errorCode(asStore(() => service.estimate({ segment_id: 99, channel: 'sms', body: 'x' }))),
      ).resolves.toBe('CRM_SEGMENT_002');
    });
  });

  describe('content (closed catalog)', () => {
    it.each([
      [{ segment_id: 4, channel: 'sms', body: 'Tu clave es {password}' }, 'CRM_CAMPAIGN_004'],
      [{ segment_id: 4, channel: 'sms' }, 'CRM_CAMPAIGN_004'],
      [{ segment_id: 4, channel: 'email', body: 'sin asunto' }, 'CRM_CAMPAIGN_004'],
      [{ segment_id: 4, channel: 'whatsapp', body: 'texto libre' }, 'CRM_CAMPAIGN_004'],
    ])('rejects %o', async (dto, code) => {
      const { service } = setup();
      await expect(errorCode(asStore(() => service.estimate(dto as never)))).resolves.toBe(code);
    });

    it('requires a cached WhatsApp template to be APPROVED and MARKETING, with its variables', async () => {
      const utility = setup({ templates: [{ status: 'APPROVED', category: 'UTILITY', components: [] }] });
      await expect(
        errorCode(asStore(() => utility.service.estimate({ segment_id: 4, channel: 'whatsapp', template: { name: 'aviso', language: 'es' } }))),
      ).resolves.toBe('CRM_CAMPAIGN_004');

      const body = [{ type: 'BODY', text: 'Hola {{1}}, {{2}}' }];
      const marketing = setup({ templates: [{ status: 'APPROVED', category: 'MARKETING', components: body }] });
      await expect(
        errorCode(asStore(() => marketing.service.estimate({ segment_id: 4, channel: 'whatsapp', template: { name: 'promo', language: 'es', variables: ['{first_name}'] } }))),
      ).resolves.toBe('CRM_CAMPAIGN_004');
      const ok = await asStore(() =>
        marketing.service.estimate({ segment_id: 4, channel: 'whatsapp', template: { name: 'promo', language: 'es', variables: ['{first_name}', '20%'] } }),
      );
      expect(ok.template_verified).toBe(true);
    });

    // QUI-1199 (D8): the dispatcher would not send a switched-off template, so
    // the campaign is refused up front with the reason; an active one is as before.
    it('QUI-1199 · refuses a template switched off in Plantillas and accepts it once active', async () => {
      const body = [{ type: 'BODY', text: 'Hola {{1}}' }];
      const template = { name: 'promo', language: 'es', variables: ['{first_name}'] };
      const off = setup({ templates: [{ status: 'APPROVED', category: 'MARKETING', components: body, is_active: false }] });
      await expect(
        errorCode(asStore(() => off.service.estimate({ segment_id: 4, channel: 'whatsapp', template }))),
      ).resolves.toBe('CRM_CAMPAIGN_004');

      const on = setup({ templates: [{ status: 'APPROVED', category: 'MARKETING', components: body, is_active: true }] });
      const ok = await asStore(() => on.service.estimate({ segment_id: 4, channel: 'whatsapp', template }));
      expect(ok.template_verified).toBe(true);
    });

    // QUI-1199 (H28): two templates of the store share name and language; the
    // campaign validates and links the one it will send, not the first row.
    it('QUI-1199 · with two templates sharing name and language it validates and links the active one', async () => {
      const body = [{ type: 'BODY', text: 'Hola {{1}}' }];
      const switchedOff = { id: 40, status: 'APPROVED', category: 'MARKETING', components: body, is_active: false };
      const active = { id: 41, status: 'APPROVED', category: 'MARKETING', components: body, is_active: true };
      const template = { name: 'promo', language: 'es', variables: ['{first_name}'] };

      const both = setup({ templates: [switchedOff, active] });
      const ok = await asStore(() => both.service.estimate({ segment_id: 4, channel: 'whatsapp', template }));
      expect(ok.template_verified).toBe(true);
      await asStore(() =>
        both.service.create({
          name: 'Promo',
          segment_id: 4,
          channel: 'whatsapp',
          template,
          whatsapp_template_enabled: true,
        }),
      );
      expect(both.assignments.upsert).toHaveBeenCalledWith(expect.objectContaining({ template_id: 41 }));

      const onlyOff = setup({ templates: [switchedOff, { ...active, id: 42, status: 'PENDING' }] });
      await expect(
        errorCode(asStore(() => onlyOff.service.estimate({ segment_id: 4, channel: 'whatsapp', template }))),
      ).resolves.toBe('CRM_CAMPAIGN_004');
    });

    it.each([
      ['a header variable', [{ type: 'HEADER', format: 'TEXT', text: 'Hola {{1}}' }]],
      ['a dynamic link', [{ type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Ver', url: 'https://x.co/{{1}}' }] }]],
      ['a copy-code button', [{ type: 'BUTTONS', buttons: [{ type: 'COPY_CODE', example: 'DIC20' }] }]],
    ])('accepts an approved template with %s (filled per recipient from its bindings)', async (_label, extra) => {
      const components = [...extra, { type: 'BODY', text: 'Hola {{1}}, tenemos ofertas.' }];
      const { service } = setup({ templates: [{ status: 'APPROVED', category: 'MARKETING', components }] });
      const ok = await asStore(() =>
        service.estimate({ segment_id: 4, channel: 'whatsapp', template: { name: 'promo', language: 'es', variables: ['{first_name}'] } }),
      );
      expect(ok.template_verified).toBe(true);
    });

    it('needs the file Vendix keeps for a media header', async () => {
      const components = [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Hola {{1}}' }];
      const without = setup({ templates: [{ status: 'APPROVED', category: 'MARKETING', components, header_media: null }] });
      await expect(
        errorCode(asStore(() => without.service.estimate({ segment_id: 4, channel: 'whatsapp', template: { name: 'promo', language: 'es', variables: ['{first_name}'] } }))),
      ).resolves.toBe('CRM_CAMPAIGN_004');
      const withFile = setup({
        templates: [{ status: 'APPROVED', category: 'MARKETING', components, header_media: { format: 'IMAGE', s3_key: 'k.png' } }],
      });
      const ok = await asStore(() =>
        withFile.service.estimate({ segment_id: 4, channel: 'whatsapp', template: { name: 'promo', language: 'es', variables: ['{first_name}'] } }),
      );
      expect(ok.template_verified).toBe(true);
    });

    it('QUI-1199 · E-W1 · acepta un carrusel con el archivo de cada tarjeta y rechaza el que tiene una sin archivo', async () => {
      const card = (n: number) => ({
        components: [
          { type: 'HEADER', format: 'IMAGE', example: { header_handle: [`h${n}`] } },
          { type: 'BODY', text: `Tarjeta ${n}` },
          { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Lo quiero' }] },
        ],
      });
      const components = [
        { type: 'BODY', text: 'Hola {{1}}, mira esto' },
        { type: 'CAROUSEL', cards: [card(1), card(2)] },
      ];
      const carousel = (keys: string[]) =>
        setup({
          templates: [
            {
              status: 'APPROVED',
              category: 'MARKETING',
              components,
              header_media: { format: 'IMAGE', cards: keys.map((s3_key) => ({ s3_key, filename: null })) },
            },
          ],
        });
      const estimate = (service: ReturnType<typeof setup>['service']) =>
        service.estimate({ segment_id: 4, channel: 'whatsapp', template: { name: 'catalogo', language: 'es', variables: ['{first_name}'] } });

      const complete = carousel(['c1.jpg', 'c2.jpg']);
      await expect(asStore(() => estimate(complete.service))).resolves.toMatchObject({ template_verified: true });

      const missing = carousel(['c1.jpg', '']);
      await expect(errorCode(asStore(() => estimate(missing.service)))).resolves.toBe('CRM_CAMPAIGN_004');
    });

    it('accepts catalog tokens of the customer and the store, not data a campaign lacks', async () => {
      const components = [{ type: 'BODY', text: 'Hola {{ 1 }}, te escribe {{2}}' }];
      const { service } = setup({ templates: [{ status: 'APPROVED', category: 'MARKETING', components }] });
      const ok = await asStore(() =>
        service.estimate({ segment_id: 4, channel: 'whatsapp', template: { name: 'promo', language: 'es', variables: ['{customer.full_name}', '{store.name}'] } }),
      );
      expect(ok.template_verified).toBe(true);
      await expect(
        errorCode(asStore(() => service.estimate({ segment_id: 4, channel: 'whatsapp', template: { name: 'promo', language: 'es', variables: ['{order.number}', 'x'] } }))),
      ).resolves.toBe('CRM_CAMPAIGN_004');
    });

    it('accepts static links, calls and quick replies', async () => {
      const components = [
        { type: 'HEADER', format: 'TEXT', text: 'Ofertas' },
        { type: 'BODY', text: 'Hola {{1}}, tenemos ofertas.' },
        { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Ver', url: 'https://x.co' }, { type: 'PHONE_NUMBER', text: 'Llamar', phone_number: '+573001234567' }] },
      ];
      const { service } = setup({ templates: [{ status: 'APPROVED', category: 'MARKETING', components }] });
      const ok = await asStore(() =>
        service.estimate({ segment_id: 4, channel: 'whatsapp', template: { name: 'promo', language: 'es', variables: ['{first_name}'] } }),
      );
      expect(ok.template_verified).toBe(true);
    });

    it('rejects a schedule in the past', async () => {
      const { service } = setup();
      await expect(
        errorCode(asStore(() => service.create({ name: 'x', segment_id: 4, channel: 'sms', body: 'x', scheduled_at: '2020-01-01T00:00:00Z' }))),
      ).resolves.toBe('CRM_CAMPAIGN_007');
    });

    it('creates a draft with the estimate and the store of the request', async () => {
      const { service, prisma } = setup();
      const created = await asStore(() => service.create({ name: ' Octubre ', segment_id: 4, channel: 'sms', body: 'Hola' }));
      expect(prisma.crm_campaigns.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ store_id: STORE, name: 'Octubre', status: 'draft', estimated_cost: 0.015, created_by_user_id: USER }),
        }),
      );
      expect(created.estimate.recipients).toBe(2);
    });

    it('records the template of a WhatsApp campaign as its campaign assignment (contract)', async () => {
      const components = [{ type: 'BODY', text: 'Hola {{1}}' }];
      const { service, assignments } = setup({
        templates: [{ id: 31, status: 'APPROVED', category: 'MARKETING', components }],
      });
      await asStore(() =>
        service.create({
          name: 'Promo',
          segment_id: 4,
          channel: 'whatsapp',
          template: { name: 'promo', language: 'es', variables: ['{first_name}'] },
          whatsapp_template_enabled: true,
        }),
      );
      expect(assignments.upsert).toHaveBeenCalledWith({
        scope: 'campaign',
        scope_ref: '30',
        channel: 'whatsapp',
        template_id: 31,
        enabled: true,
      });
    });

    it('QUI-1132 · P2-1 · no guarda una campaña de WhatsApp con «Enviar este WhatsApp» apagado', async () => {
      const components = [{ type: 'BODY', text: 'Hola {{1}}' }];
      const { service, prisma, assignments } = setup({
        templates: [{ id: 31, status: 'APPROVED', category: 'MARKETING', components }],
      });
      const content = {
        name: 'Promo',
        segment_id: 4,
        channel: 'whatsapp' as const,
        template: { name: 'promo', language: 'es', variables: ['{first_name}'] },
      };
      for (const dto of [content, { ...content, whatsapp_template_enabled: false }]) {
        const error = await asStore(() => service.create(dto)).catch((e: VendixHttpException) => e);
        expect(error).toBeInstanceOf(VendixHttpException);
        expect((error as VendixHttpException).errorCode).toBe('CRM_CAMPAIGN_004');
        expect(JSON.stringify((error as VendixHttpException).getResponse())).toContain('Enviar este WhatsApp');
        await expect(
          errorCode(asStore(() => service.createPrepared(dto))),
        ).resolves.toBe('CRM_CAMPAIGN_004');
      }
      expect(prisma.crm_campaigns.create).not.toHaveBeenCalled();
      expect(assignments.upsert).not.toHaveBeenCalled();
    });

    it('QUI-1132 · P2-1 · si la asignación no se puede guardar, la campaña tampoco queda', async () => {
      const components = [{ type: 'BODY', text: 'Hola {{1}}' }];
      const { service, prisma, assignments } = setup({
        templates: [{ id: 31, status: 'APPROVED', category: 'MARKETING', components }],
      });
      assignments.upsert.mockRejectedValueOnce(new Error('db down'));
      await expect(
        asStore(() =>
          service.create({
            name: 'Promo',
            segment_id: 4,
            channel: 'whatsapp',
            template: { name: 'promo', language: 'es', variables: ['{first_name}'] },
            whatsapp_template_enabled: true,
          }),
        ),
      ).rejects.toThrow('db down');
      expect(prisma.crm_campaigns.deleteMany).toHaveBeenCalledWith({ where: { id: 30, status: 'draft' } });
    });

    it('QUI-1132 · una campaña de WhatsApp con el interruptor encendido guarda el cupón de las variables promotion.*', async () => {
      const components = [{ type: 'BODY', text: 'Hola {{1}}, usa {{2}}' }];
      const dto = {
        name: 'Promo',
        segment_id: 4,
        channel: 'whatsapp' as const,
        template: { name: 'promo', language: 'es', variables: ['{customer.first_name}', '{promotion.code}'] },
        whatsapp_template_enabled: true,
        coupon_id: 77,
      };
      const on = setup({ templates: [{ id: 31, status: 'APPROVED', category: 'MARKETING', components }] });
      await asStore(() => on.service.create(dto));
      expect(on.prisma.coupons.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 77, loyalty_reward_id: null } }));
      expect(on.prisma.crm_campaigns.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ coupon_id: 77 }) }),
      );

      // A coupon of another store is refused, as in email.
      const foreign = setup({
        templates: [{ id: 31, status: 'APPROVED', category: 'MARKETING', components }],
        coupon: null,
      });
      await expect(errorCode(asStore(() => foreign.service.create(dto)))).resolves.toBe('CRM_CAMPAIGN_004');
      expect(foreign.prisma.crm_campaigns.create).not.toHaveBeenCalled();
    });

    it('SMS y correo no cambian: no piden el interruptor ni graban asignación', async () => {
      const { service, assignments } = setup();
      await asStore(() => service.create({ name: 'Octubre', segment_id: 4, channel: 'sms', body: 'Hola' }));
      expect(assignments.upsert).not.toHaveBeenCalled();
    });

    it('without an email template it behaves as before: plain body, no assignment', async () => {
      const { service, prisma, assignments } = setup();
      const created = await asStore(() =>
        service.create({ name: 'Correo', segment_id: 4, channel: 'email', subject: 'Hola', body: 'Texto' }),
      );
      expect(prisma.email_templates.findFirst).not.toHaveBeenCalled();
      expect(assignments.upsert).not.toHaveBeenCalled();
      expect(prisma.crm_campaigns.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ body: 'Texto', subject: 'Hola' }) }),
      );
      expect(created).toMatchObject({ email_template_id: null, email_template_name: null });
      await expect(
        errorCode(asStore(() => service.create({ name: 'x', segment_id: 4, channel: 'email', subject: 'Hola' }))),
      ).resolves.toBe('CRM_CAMPAIGN_004');
    });

    describe('with an email template (QUI-1131)', () => {
      const library = { id: 8, name: 'Plantilla Octubre', subject: 'Hola {{customer.first_name}}' };

      it('switch on: defaults the subject to the template, stores a text fallback and assigns the template to the campaign', async () => {
        const { service, prisma, assignments } = setup({ libraryTemplate: library });
        const created = await asStore(() =>
          service.create({
            name: 'Correo',
            segment_id: 4,
            channel: 'email',
            email_template_id: 8,
            email_template_enabled: true,
          }),
        );
        expect(prisma.email_templates.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 8, kind: 'library', is_active: true } }),
        );
        expect(prisma.crm_campaigns.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              channel: 'email',
              subject: 'Hola {{customer.first_name}}',
              body: 'Plantilla Octubre',
            }),
          }),
        );
        expect(assignments.upsert).toHaveBeenCalledWith({
          scope: 'campaign',
          scope_ref: '30',
          channel: 'email',
          template_id: 8,
          enabled: true,
        });
        expect(created).toMatchObject({
          email_template_id: 8,
          email_template_name: 'Plantilla Octubre',
          email_template_enabled: true,
        });
      });

      it('switch off (default): the template is kept but the campaign sends its plain message, as before', async () => {
        const { service, prisma, assignments } = setup({ libraryTemplate: library });
        const created = await asStore(() =>
          service.create({
            name: 'Correo',
            segment_id: 4,
            channel: 'email',
            email_template_id: 8,
            subject: 'Promo',
            body: 'Hola {first_name}',
          }),
        );
        expect(prisma.crm_campaigns.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ subject: 'Promo', body: 'Hola {first_name}', coupon_id: null }),
          }),
        );
        expect(assignments.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ scope: 'campaign', template_id: 8, enabled: false }),
        );
        expect(created).toMatchObject({ email_template_id: 8, email_template_enabled: false });
      });

      it('stores the coupon of the {{promotion.*}} tokens when it belongs to the store', async () => {
        const { service, prisma } = setup({ libraryTemplate: library });
        await asStore(() =>
          service.create({
            name: 'Correo',
            segment_id: 4,
            channel: 'email',
            email_template_id: 8,
            email_template_enabled: true,
            coupon_id: 77,
          }),
        );
        expect(prisma.coupons.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 77, loyalty_reward_id: null } }),
        );
        expect(prisma.crm_campaigns.create).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ coupon_id: 77 }) }),
        );
      });

      it('rejects a coupon of another store', async () => {
        const { service, prisma } = setup({ libraryTemplate: library, coupon: null });
        await expect(
          errorCode(
            asStore(() =>
              service.create({
                name: 'Correo',
                segment_id: 4,
                channel: 'email',
                email_template_id: 8,
                email_template_enabled: true,
                coupon_id: 99,
              }),
            ),
          ),
        ).resolves.toBe('CRM_CAMPAIGN_004');
        expect(prisma.crm_campaigns.create).not.toHaveBeenCalled();
      });

      it('keeps an edited subject', async () => {
        const { service, prisma } = setup({ libraryTemplate: library });
        await asStore(() =>
          service.create({
            name: 'Correo',
            segment_id: 4,
            channel: 'email',
            email_template_id: 8,
            email_template_enabled: true,
            subject: 'Otro asunto',
          }),
        );
        expect(prisma.crm_campaigns.create).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ subject: 'Otro asunto' }) }),
        );
      });

      it.each([
        ['missing, inactive or of another store', { channel: 'email' as const }],
        ['not an email campaign', { channel: 'sms' as const, body: 'Hola' }],
      ])('rejects a template that is %s', async (_label, extra) => {
        const { service, prisma, assignments } = setup({ libraryTemplate: null });
        await expect(
          errorCode(asStore(() => service.create({ name: 'x', segment_id: 4, email_template_id: 8, ...extra }))),
        ).resolves.toBe('CRM_CAMPAIGN_EMAIL_TEMPLATE_INVALID');
        expect(prisma.crm_campaigns.create).not.toHaveBeenCalled();
        expect(assignments.upsert).not.toHaveBeenCalled();
      });
    });
  });

  describe('send', () => {
    it('refuses a confirmation that does not match the current estimate, without touching the campaign', async () => {
      const { service, prisma, events } = setup();
      await expect(errorCode(asStore(() => service.send(30, 0.0075)))).resolves.toBe('CRM_CAMPAIGN_003');
      expect(prisma.crm_campaigns.updateMany).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('starts sending when the confirmed cost matches, audits it and wakes the dispatcher', async () => {
      const { service, prisma, events, audit } = setup();
      await asStore(() => service.send(30, 0.015));
      expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 30, status: 'draft' }),
        data: expect.objectContaining({ status: 'sending', estimated_cost: 0.015 }),
      });
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          storeId: STORE,
          resource: 'crm_campaigns',
          metadata: expect.objectContaining({ reason: 'crm_campaign_send', recipients: 2, excluded_no_consent: 1, estimated_cost: 0.015 }),
        }),
      );
      expect(events.emit).toHaveBeenCalledWith(CRM_CAMPAIGN_DISPATCH_EVENT, { campaign_id: 30 });
    });

    it('schedules a campaign with a future date without dispatching it yet', async () => {
      const { service, prisma, events } = setup({ campaign: draft({ scheduled_at: FUTURE }) });
      await asStore(() => service.send(30, 0.015));
      expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 30, status: 'draft' }),
        data: expect.objectContaining({ status: 'scheduled' }),
      });
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('refuses an SMS campaign that would exceed the store spend cap (#1032)', async () => {
      const { service, prisma } = setup({
        smsChannel: { id: 8, monthly_spend_limit: 0.01, monthly_spend_used: 0, spend_period_start: null },
      });
      await expect(errorCode(asStore(() => service.send(30, 0.015)))).resolves.toBe('CRM_SMS_SPEND_LIMIT');
      expect(prisma.crm_campaigns.updateMany).not.toHaveBeenCalled();
    });

    it('refuses an SMS campaign when the store has no SMS channel (no cap to respect)', async () => {
      const { service } = setup({ smsChannel: null });
      await expect(errorCode(asStore(() => service.send(30, 0.015)))).resolves.toBe('CRM_SMS_SPEND_LIMIT');
    });

    it('refuses a campaign whose whole segment opted out', async () => {
      const { service } = setup({ rows: [recipient(1, { sms_consent: 'opted_out' })] });
      await expect(errorCode(asStore(() => service.send(30, 0)))).resolves.toBe('CRM_CAMPAIGN_005');
    });

    it('QUI-1132 · P2-1 · no envía una campaña de WhatsApp cuya plantilla tiene el interruptor apagado', async () => {
      const components = [{ type: 'BODY', text: 'Hola {{1}}' }];
      const { service, prisma, events } = setup({
        campaign: draft({ channel: 'whatsapp', body: null, template_name: 'promo', template_language: 'es', template_variables: ['{first_name}'] }),
        templates: [{ id: 31, status: 'APPROVED', category: 'MARKETING', components }],
        assignment: { template_id: 31, enabled: false },
      });
      await expect(errorCode(asStore(() => service.send(30, 0)))).resolves.toBe('CRM_CAMPAIGN_004');
      expect(prisma.template_assignments.findFirst).toHaveBeenCalledWith({
        where: { scope: 'campaign', scope_ref: '30', channel: 'whatsapp' },
        select: { enabled: true },
      });
      expect(prisma.crm_campaigns.updateMany).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('QUI-1132 · P3-4 · no confirma el costo si la plantilla asignada ya no se puede enviar (p. ej. tarjeta sin archivo)', async () => {
      const components = [{ type: 'BODY', text: 'Hola {{1}}' }];
      const { service, prisma, events, assignments } = setup({
        campaign: draft({ channel: 'whatsapp', body: null, template_name: 'promo', template_language: 'es', template_variables: ['{first_name}'] }),
        templates: [{ id: 31, status: 'APPROVED', category: 'MARKETING', components }],
        assignment: { template_id: 31, enabled: true },
      });
      assignments.resolve.mockResolvedValueOnce(null);
      await expect(errorCode(asStore(() => service.send(30, 0)))).resolves.toBe('CRM_CAMPAIGN_004');
      expect(assignments.resolve).toHaveBeenCalledWith(STORE, 'campaign', 30, 'whatsapp');
      expect(prisma.crm_campaigns.updateMany).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('only sends drafts', async () => {
      const { service } = setup({ campaign: draft({ status: 'sent' }) });
      await expect(errorCode(asStore(() => service.send(30, 0.015)))).resolves.toBe('CRM_CAMPAIGN_002');
    });

    it('answers 404 for a campaign of another store', async () => {
      const { service } = setup({ campaign: null });
      await expect(errorCode(asStore(() => service.send(30, 0.015)))).resolves.toBe('CRM_CAMPAIGN_001');
      await expect(errorCode(asStore(() => service.get(30)))).resolves.toBe('CRM_CAMPAIGN_001');
      await expect(errorCode(asStore(() => service.cancel(30)))).resolves.toBe('CRM_CAMPAIGN_001');
    });
  });

  it('cancel drops the messages still queued', async () => {
    const { service, prisma } = setup({ campaign: draft({ status: 'sending', started_at: new Date() }) });
    await asStore(() => service.cancel(30));
    expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
      where: { campaign_id: 30, status: 'queued' },
      data: expect.objectContaining({ status: 'failed', error_code: 'CAMPAIGN_CANCELLED' }),
    });
  });

  it('cancelar un reintento conserva lo logrado: no queda «Cancelada»', async () => {
    const { service, prisma } = setup({
      campaign: draft({ status: 'sending', started_at: new Date(), finished_at: new Date() }),
    });
    prisma.crm_messages.count.mockResolvedValueOnce(0).mockResolvedValueOnce(480);
    await asStore(() => service.cancel(30));
    expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
      where: { campaign_id: 30, status: 'queued' },
      data: expect.objectContaining({ status: 'failed', error_code: 'CAMPAIGN_CANCELLED' }),
    });
    expect(prisma.crm_campaigns.updateMany.mock.calls).toEqual([
      [{ where: { id: 30, status: 'sending' }, data: { status: 'sent', finished_at: expect.any(Date) } }],
    ]);
  });

  it('al cancelar un reintento con un mensaje saliendo, el envío se cierra cuando termine', async () => {
    const { service, prisma } = setup({
      campaign: draft({ status: 'sending', started_at: new Date(), finished_at: new Date() }),
    });
    prisma.crm_messages.count.mockResolvedValueOnce(1);
    await asStore(() => service.cancel(30));
    expect(prisma.crm_campaigns.updateMany).not.toHaveBeenCalled();
  });

  it('un SMS sin confirmar y un rebote cuentan como cobro posible', async () => {
    const { service, prisma } = setup();
    prisma.crm_campaigns.findMany.mockResolvedValue([
      draft({ id: 1, channel: 'sms', status: 'sent' }),
      draft({ id: 2, channel: 'whatsapp', status: 'sent' }),
      draft({ id: 3, channel: 'email', status: 'sent' }),
    ]);
    const failed = (campaign_id: number, error_code: string, error_message: string | null = null) => ({
      campaign_id, status: 'failed', error_code, error_message, _count: { _all: 1 },
    });
    prisma.crm_messages.groupBy.mockResolvedValue([
      failed(1, 'UNKNOWN'), failed(1, 'TIMEOUT'), failed(1, 'OPTED_OUT'),
      // A worker that stopped leaves no code of Meta; with one, Meta did refuse it.
      failed(2, 'UNKNOWN'), failed(2, 'TIMEOUT'), failed(2, 'UNKNOWN', '[131000] Something went wrong'),
      failed(3, 'PROVIDER_ERROR', 'read ECONNRESET'), failed(3, 'PROVIDER_ERROR', 'Daily quota exceeded'),
      { campaign_id: 2, status: 'bounced', error_code: null, _count: { _all: 1 } },
    ]);
    const { data } = await asStore(() => service.list({}));
    expect(data.map((row) => row.recipients_maybe_charged)).toEqual([2, 3, 1]);
  });

  it('reports the funnel, and splits who got it into unread, read without answer and answered', async () => {
    const { service, prisma } = setup({ campaign: draft({ status: 'sent', started_at: new Date() }) });
    prisma.crm_messages.groupBy
      .mockResolvedValueOnce([
        { status: 'sent', _count: { _all: 2 } },
        { status: 'delivered', _count: { _all: 3 } },
        { status: 'read', _count: { _all: 4 } },
        { status: 'failed', _count: { _all: 1 } },
      ])
      .mockResolvedValueOnce([{ status: 'failed', error_code: 'OPTED_OUT', _count: { _all: 1 } }]);
    prisma.$queryRaw.mockResolvedValueOnce([
      { replied: 3, replied_read: 1, opted_out: 1, follow_unread: 3, follow_read_no_reply: 2, follow_no_reply: 5, follow_replied: 3 },
    ]);

    const result = await asStore(() => service.get(30));

    expect(result.metrics).toEqual({
      queued: 0,
      sent: 9,
      delivered: 7,
      read: 4,
      charged: null,
      maybe_charged: 0,
      replied: 3,
      unread: 3,
      read_no_reply: 3,
      follow_up: { unread: 3, read_no_reply: 2, no_reply: 5, replied: 3 },
      failed: 1,
      bounced: 0,
      opted_out: 1,
      failed_by_reason: { OPTED_OUT: 1 },
      failures: [{ reason: expect.any(String), count: 1 }],
    });
    const { unread, read_no_reply, replied, sent } = result.metrics;
    expect(unread + read_no_reply + replied).toBe(sent);
  });

  describe('recipients of a send (QUI-1482)', () => {
    const at = new Date('2026-12-20T15:00:00Z');
    const message = (assigned_user_id: number | null) => ({
      id: 7,
      status: 'read',
      template_variables: { variables: ['Ana', 5] },
      conversation: {
        id: 70,
        contact_address: '+573001234501',
        assigned_user_id,
        customer: { id: 1, first_name: '', last_name: null, legal_name: 'Panadería Sol' },
      },
    });
    const found = { id: 7, conversation_id: 70, customer_id: 1, reply_id: 71, replied_at: at, opted_out_at: null, total: 1 };
    const read = (permissions: string[], assigned: number | null) => {
      const t = setup({ campaign: draft({ status: 'sent' }) });
      t.prisma.$queryRaw.mockResolvedValueOnce([found]);
      t.prisma.crm_messages.findMany
        .mockResolvedValueOnce([message(assigned)])
        .mockResolvedValueOnce([{ id: 71, body: null, media: [{ type: 'audio' }] }]);
      return RequestContextService.runIsolated(
        { store_id: STORE, user_id: USER, is_super_admin: false, is_owner: false, permissions },
        () => t.service.recipients(30, { result: 'replied' }),
      );
    };

    it('shows the first answer and the chat to whoever may open it', async () => {
      const page = await read(['store:crm_inbox:read'], USER);
      expect(page).toMatchObject({ total: 1, page: 1 });
      expect(page.data[0]).toMatchObject({
        conversation_id: 70,
        reply_text: 'Audio',
        replied_at: at,
        template_variables: ['Ana', '5'],
        customer: { id: 1, first_name: 'Panadería Sol' },
      });
    });

    it('un correo con plantilla ofrece el correo guardado solo a quien puede abrir el chat', async () => {
      const open = async (permissions: string[]) => {
        const t = setup({ campaign: draft({ channel: 'email', status: 'sent' }) });
        t.prisma.$queryRaw.mockResolvedValueOnce([{ ...found, reply_id: null }]);
        t.prisma.crm_messages.findMany.mockResolvedValueOnce([
          { ...message(USER), template_key: 'Promo', storage_status: 'stored', html_s3_key: 'k', content_protected: false },
        ]);
        const { data } = await RequestContextService.runIsolated(
          { store_id: STORE, user_id: USER, is_super_admin: false, is_owner: false, permissions },
          () => t.service.recipients(30, {}),
        );
        return data[0];
      };
      const allowed = await open(['store:crm_inbox:read']);
      expect(allowed).toMatchObject({ email_templated: true, email_preview: true });
      expect(allowed).not.toHaveProperty('html_s3_key');
      expect(await open([])).toMatchObject({ email_templated: true, email_preview: false });
    });

    it.each([
      ['without permission to read chats', [], USER],
      ['when the chat is of someone else', ['store:crm_inbox:read'], 88],
    ])('%s it says there was an answer, but neither what it says nor the chat', async (_name, permissions, assigned) => {
      const page = await read(permissions as string[], assigned as number);
      expect(page.data[0]).toMatchObject({ conversation_id: null, reply_text: null, replied_at: at });
    });
  });
  it('QUI-1198 r5 H1 · bounced messages count as failed, show on their own and in the failure reasons', async () => {
    const { service, prisma } = setup({ campaign: draft({ status: 'sent', started_at: null }) });
    prisma.crm_messages.groupBy
      .mockResolvedValueOnce([
        { status: 'delivered', _count: { _all: 5 } },
        { status: 'bounced', _count: { _all: 2 } },
        { status: 'failed', _count: { _all: 1 } },
      ])
      .mockResolvedValueOnce([
        { status: 'bounced', error_code: 'bounce_no_email', _count: { _all: 2 } },
        { status: 'failed', error_code: 'OPTED_OUT', _count: { _all: 1 } },
      ]);

    const result = await asStore(() => service.get(30));

    expect(result.metrics).toEqual(
      expect.objectContaining({ sent: 5, delivered: 5, failed: 3, bounced: 2, failed_by_reason: { bounce_no_email: 2, OPTED_OUT: 1 } }),
    );
    expect(prisma.crm_messages.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ by: ['status', 'error_code', 'error_message', 'status_reason_code'], where: { campaign_id: 30, status: { in: ['failed', 'bounced'] } } }),
    );
  });

  describe('prepared campaigns and launches (QUI-1133)', () => {
    const prepared = (overrides: Record<string, unknown> = {}) =>
      draft({ id: 50, is_prepared: true, segment_id: null, segment_ids: [], segment: null, ...overrides });

    it('estimates several segments as one audience: a customer in both gets one message', async () => {
      const { service, segments } = setup({ rows: [] });
      segments.recipients
        .mockResolvedValueOnce([recipient(1), recipient(2)])
        .mockResolvedValueOnce([recipient(2), recipient(3)]);
      segments.memberIds.mockResolvedValueOnce([1, 2]).mockResolvedValueOnce([2, 3]);
      const estimate = await asStore(() =>
        service.estimate({ segment_ids: [4, 5], channel: 'sms', body: 'Hola {first_name}' }),
      );
      expect(estimate).toMatchObject({
        segment_id: 4,
        segment_ids: [4, 5],
        segment_total: 3,
        segments_overlap: 1,
        recipients: 3,
        excluded_duplicate: 0,
        estimated_cost: 0.0225,
      });
      expect(segments.count).not.toHaveBeenCalled();
    });

    it('shows a preview with the data of the first eligible recipient', async () => {
      const { service } = setup();
      const estimate = await asStore(() =>
        service.estimate({ segment_id: 4, channel: 'email', subject: 'Hola {first_name}', body: 'En {store_name} te esperamos' }),
      );
      expect(estimate.sample).toEqual({
        customer_name: 'C1 L',
        subject: 'Hola C1',
        body: 'En Tienda Sol te esperamos',
        template_variables: [],
      });
    });

    it('r9 H8 · the WhatsApp sample carries the same store, coupon and customer data the real send uses', async () => {
      const body = [{ type: 'BODY', text: 'Hola {{1}}, doc {{2}}, llama al {{3}} con {{4}} en {{5}}' }];
      const { service, prisma, tokens } = setup({
        templates: [{ status: 'APPROVED', category: 'MARKETING', components: body }],
      });
      (prisma.crm_segments as Record<string, jest.Mock>).findFirst = jest.fn().mockResolvedValue({ name: 'VIP' });
      const estimate = await asStore(() =>
        service.estimate({
          segment_id: 4,
          channel: 'whatsapp',
          coupon_id: 77,
          template: {
            name: 'promo',
            language: 'es',
            variables: ['{first_name}', '{customer.document_number}', '{store.phone}', '{promotion.code}', '{customer.segment}'],
          },
        }),
      );
      expect(estimate.sample?.template_variables).toEqual(['C1', '101', '6011234', 'NAVIDAD', 'VIP']);
      expect(tokens.resolve).toHaveBeenCalledWith(STORE, { coupon_id: 77 });
      expect(tokens.customerTokens).toHaveBeenCalledWith(STORE, [1]);
    });

    it('refuses an estimate without segments', async () => {
      const { service } = setup();
      await expect(
        errorCode(asStore(() => service.estimate({ channel: 'sms', body: 'x' }))),
      ).resolves.toBe('CRM_CAMPAIGN_009');
    });

    it('saves a prepared campaign without segments, schedule or cost, validating its content', async () => {
      const { service, prisma, segments } = setup();
      const created = await asStore(() =>
        service.createPrepared({ name: 'Navidad', channel: 'sms', body: 'Hola {first_name}', prepared: true }),
      );
      expect(prisma.crm_campaigns.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            is_prepared: true,
            segment_id: null,
            segment_ids: [],
            status: 'draft',
            body: 'Hola {first_name}',
          }),
        }),
      );
      expect(created.estimate).toBeNull();
      expect(segments.recipients).not.toHaveBeenCalled();
      await expect(
        errorCode(asStore(() => service.createPrepared({ name: 'x', channel: 'sms', prepared: true }))),
      ).resolves.toBe('CRM_CAMPAIGN_004');
    });

    it('QUI-1482 · a prepared campaign may keep its usual segments, still without a date or a cost', async () => {
      const { service, prisma } = setup();
      const created = await asStore(() =>
        service.createPrepared({ name: 'x', channel: 'sms', body: 'x', prepared: true, segment_id: 4 }),
      );
      expect(prisma.crm_campaigns.create.mock.calls[0][0].data).toMatchObject({ is_prepared: true, segment_ids: [4] });
      expect(created.estimate).toBeNull();
      await expect(
        errorCode(
          asStore(() =>
            service.createPrepared({ name: 'x', channel: 'sms', body: 'x', prepared: true, scheduled_at: '2999-01-01T10:00:00Z' }),
          ),
        ),
      ).resolves.toBe('CRM_CAMPAIGN_004');
    });

    it('never sends or estimates a prepared campaign by itself', async () => {
      const { service, prisma } = setup({ campaign: prepared() });
      await expect(errorCode(asStore(() => service.send(50, 0)))).resolves.toBe('CRM_CAMPAIGN_008');
      await expect(errorCode(asStore(() => service.estimateSaved(50)))).resolves.toBe('CRM_CAMPAIGN_008');
      expect(prisma.crm_campaigns.updateMany).not.toHaveBeenCalled();
    });

    it('estimates a launch of the prepared content to the chosen segments', async () => {
      const { service, segments } = setup({ campaign: prepared() });
      const estimate = await asStore(() => service.estimateLaunch(50, { segment_ids: [4] }));
      expect(estimate).toMatchObject({ segment_ids: [4], recipients: 2, estimated_cost: 0.015 });
      expect(segments.resolveSaved).toHaveBeenCalledTimes(1);
    });

    it('launches into a new send linked to the prepared campaign and starts it', async () => {
      const { service, prisma, events, audit } = setup();
      prisma.crm_campaigns.create.mockResolvedValueOnce({ id: 61 });
      prisma.crm_campaigns.findFirst
        .mockResolvedValueOnce(prepared())
        .mockResolvedValue(draft({ id: 61, launched_from_id: 50, segment_id: 4, segment_ids: [4, 5] }));

      await asStore(() => service.launch(50, { segment_ids: [4, 5], confirm_estimated_cost: 0.015 }));

      expect(prisma.crm_campaigns.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            name: 'Octubre',
            channel: 'sms',
            body: 'Hola {first_name}, 20% hoy',
            segment_id: 4,
            segment_ids: [4, 5],
            launched_from_id: 50,
            status: 'draft',
            scheduled_at: null,
          }),
        }),
      );
      expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 61, status: 'draft' }),
        data: expect.objectContaining({ status: 'sending' }),
      });
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ segment_ids: [4, 5], launched_from_id: 50 }) }),
      );
      expect(events.emit).toHaveBeenCalledWith(CRM_CAMPAIGN_DISPATCH_EVENT, { campaign_id: 61 });
      expect(prisma.crm_campaigns.deleteMany).not.toHaveBeenCalled();
    });

    it('a launch sends the same email template, switch and coupon as its prepared campaign (QUI-1131)', async () => {
      const { service, prisma, assignments } = setup();
      prisma.template_assignments.findMany.mockResolvedValue([
        { scope_ref: '50', template_id: 9, enabled: true },
      ]);
      prisma.crm_campaigns.create.mockResolvedValueOnce({ id: 61 });
      prisma.crm_campaigns.findFirst
        .mockResolvedValueOnce(prepared({ coupon_id: 77 }))
        .mockResolvedValue(draft({ id: 61, launched_from_id: 50, segment_id: 4, segment_ids: [4, 5] }));

      await asStore(() => service.launch(50, { segment_ids: [4, 5], confirm_estimated_cost: 0.015 }));

      expect(prisma.crm_campaigns.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ coupon_id: 77 }) }),
      );
      expect(assignments.upsert).toHaveBeenCalledWith({
        scope: 'campaign',
        scope_ref: '61',
        channel: 'email',
        template_id: 9,
        enabled: true,
      });
    });

    it('schedules a launch for later, so it can still be cancelled before it leaves', async () => {
      const { service, prisma, events } = setup();
      prisma.crm_campaigns.create.mockResolvedValueOnce({ id: 62 });
      prisma.crm_campaigns.findFirst
        .mockResolvedValueOnce(prepared())
        .mockResolvedValue(draft({ id: 62, launched_from_id: 50, scheduled_at: FUTURE }));

      await asStore(() =>
        service.launch(50, { segment_ids: [4], scheduled_at: FUTURE.toISOString(), confirm_estimated_cost: 0.015 }),
      );

      expect(prisma.crm_campaigns.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ scheduled_at: FUTURE }) }),
      );
      expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 62, status: 'draft' }),
        data: expect.objectContaining({ status: 'scheduled' }),
      });
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('QUI-1132 · P2-1 · un lanzamiento usa la plantilla y el interruptor de la campaña prediseñada', async () => {
      const { service, prisma, assignments } = setup({ assignment: { template_id: 31, enabled: true } });
      prisma.crm_campaigns.create.mockResolvedValueOnce({ id: 64 });
      prisma.crm_campaigns.findFirst
        .mockResolvedValueOnce(prepared())
        .mockResolvedValue(draft({ id: 64, launched_from_id: 50 }));

      await asStore(() => service.launch(50, { segment_ids: [4], confirm_estimated_cost: 0.015 }));

      expect(prisma.template_assignments.findFirst).toHaveBeenCalledWith({
        where: { scope: 'campaign', scope_ref: '50', channel: 'whatsapp' },
        select: { template_id: true, enabled: true },
      });
      expect(assignments.upsert).toHaveBeenCalledWith({
        scope: 'campaign',
        scope_ref: '64',
        channel: 'whatsapp',
        template_id: 31,
        enabled: true,
      });
    });

    it('a refused launch (cost changed) leaves no draft behind', async () => {
      const { service, prisma } = setup();
      prisma.crm_campaigns.create.mockResolvedValueOnce({ id: 63 });
      prisma.crm_campaigns.findFirst
        .mockResolvedValueOnce(prepared())
        .mockResolvedValue(draft({ id: 63, launched_from_id: 50 }));

      await expect(
        errorCode(asStore(() => service.launch(50, { segment_ids: [4], confirm_estimated_cost: 0.0075 }))),
      ).resolves.toBe('CRM_CAMPAIGN_003');
      expect(prisma.crm_campaigns.deleteMany).toHaveBeenCalledWith({ where: { id: 63, status: 'draft' } });
      // Nor its template assignments, email or WhatsApp (QUI-1131/QUI-1132).
      expect(prisma.template_assignments.deleteMany).toHaveBeenCalledWith({
        where: { scope: 'campaign', scope_ref: '63' },
      });
    });

    it('only launches prepared campaigns that are not archived', async () => {
      const notPrepared = setup();
      await expect(
        errorCode(asStore(() => notPrepared.service.launch(30, { segment_ids: [4], confirm_estimated_cost: 0 }))),
      ).resolves.toBe('CRM_CAMPAIGN_002');
      const archived = setup({ campaign: prepared({ status: 'cancelled' }) });
      await expect(
        errorCode(asStore(() => archived.service.estimateLaunch(50, { segment_ids: [4] }))),
      ).resolves.toBe('CRM_CAMPAIGN_002');
      expect(notPrepared.prisma.crm_campaigns.create).not.toHaveBeenCalled();
    });

    it('lists every launch of a prepared campaign with its segments and results', async () => {
      const { service, prisma } = setup({ campaign: prepared() });
      prisma.crm_campaigns.findMany.mockResolvedValue([
        draft({ id: 62, launched_from_id: 50, segment_ids: [5], status: 'sent', recipients_sent: 7, recipients_failed: 1, estimated_cost: 0.07 }),
        draft({ id: 61, launched_from_id: 50, segment_ids: [4, 5], status: 'sent', recipients_sent: 3 }),
      ]);

      const detail = await asStore(() => service.get(50));

      expect(prisma.crm_campaigns.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { launched_from_id: 50 }, orderBy: { created_at: 'desc' } }),
      );
      expect(detail.launches).toHaveLength(2);
      expect(detail.launches[0]).toMatchObject({
        id: 62,
        recipients_sent: 7,
        recipients_failed: 1,
        estimated_cost: 0.07,
        segments: [{ id: 5, name: 'S5' }],
      });
      expect(detail.launches[1].segments).toEqual([
        { id: 4, name: 'S4' },
        { id: 5, name: 'S5' },
      ]);
    });

    it('a single-segment campaign of before keeps its segment in `segments`', async () => {
      const { service } = setup();
      const detail = await asStore(() => service.get(30));
      expect(detail.segments).toEqual([{ id: 4, name: 'VIP' }]);
      expect(detail.launches).toEqual([]);
    });

    it('filters the list by kind', async () => {
      const { service, prisma } = setup();
      await asStore(() => service.list({ kind: 'prepared' }));
      expect(prisma.crm_campaigns.count).toHaveBeenCalledWith({ where: { is_prepared: true } });
      await asStore(() => service.list({}));
      expect(prisma.crm_campaigns.count).toHaveBeenLastCalledWith({ where: {} });
    });
  });

  describe('QUI-1482 · editar, programar y enviar prediseñadas', () => {
    const UPDATED = new Date('2026-12-28T10:00:00.123Z');
    const prepared = (overrides: Record<string, unknown> = {}) =>
      draft({
        id: 50,
        is_prepared: true,
        segment_id: 4,
        segment_ids: [4],
        updated_at: UPDATED,
        ...overrides,
      });
    const scheduledRun = (overrides: Record<string, unknown> = {}) =>
      draft({
        id: 61,
        status: 'scheduled',
        scheduled_at: FUTURE,
        launched_from_id: 50,
        segment_ids: [5],
        estimated_cost: 0.015,
        updated_at: UPDATED,
        ...overrides,
      });
    const EDIT = { name: 'Navidad 2', channel: 'sms' as const, body: 'Nuevo {first_name}', segment_ids: [4, 5] };

    it('guarda los segmentos sugeridos y rechaza los que no son de la tienda', async () => {
      const { service, prisma } = setup();
      await asStore(() => service.createPrepared({ ...EDIT, prepared: true }));
      expect(prisma.crm_campaigns.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ is_prepared: true, segment_ids: [4, 5] }) }),
      );
      prisma.crm_segments.findMany.mockResolvedValueOnce([{ id: 4 }] as never);
      await expect(
        errorCode(asStore(() => service.createPrepared({ ...EDIT, prepared: true }))),
      ).resolves.toBe('CRM_SEGMENT_002');
    });

    it('editar la prediseñada no toca lo enviado ni lo programado si no se pide', async () => {
      const { service, prisma } = setup({ campaign: prepared() });
      await asStore(() => service.update(50, EDIT));
      expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          id: 50,
          store_id: STORE,
          status: 'draft',
          updated_at: { gte: UPDATED, lt: new Date(UPDATED.getTime() + 1) },
        }),
        data: expect.objectContaining({ name: 'Navidad 2', body: 'Nuevo {first_name}', segment_ids: [4, 5], is_prepared: true }),
      });
    });

    it('al cambiar de canal quita la plantilla que la campaña ya no usa', async () => {
      const { service, assignments, prisma } = setup({ campaign: prepared({ channel: 'whatsapp' }) });
      await asStore(() => service.update(50, EDIT));
      for (const channel of ['whatsapp', 'email']) {
        expect(assignments.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ scope_ref: '50', channel, template_id: null }),
          prisma,
        );
      }
    });

    it('actualiza los programados solo con su costo vigente confirmado', async () => {
      const { service, prisma } = setup({ campaign: prepared() });
      prisma.crm_campaigns.findMany.mockResolvedValue([scheduledRun()]);
      const estimate = await asStore(() => service.estimateScheduled(50, EDIT));
      expect(estimate).toMatchObject({ recipients: 2, estimated_cost: 0.015 });
      expect(estimate.sends[0]).toMatchObject({ id: 61, segments: [{ id: 5, name: 'S5' }] });

      await expect(
        errorCode(asStore(() => service.update(50, { ...EDIT, update_scheduled: true }))),
      ).resolves.toBe('CRM_CAMPAIGN_003');
      expect(prisma.crm_campaigns.updateMany).not.toHaveBeenCalled();

      await asStore(() =>
        service.update(50, { ...EDIT, update_scheduled: true, confirm_scheduled_cost: 0.015 }),
      );
      const run = prisma.crm_campaigns.updateMany.mock.calls.find(([args]) => args.where.id === 61)![0];
      expect(run.where).toMatchObject({ status: 'scheduled', store_id: STORE });
      expect(run.data).toMatchObject({ body: 'Nuevo {first_name}', estimated_cost: 0.015 });
      // Each send keeps its own segments.
      expect(run.data).not.toHaveProperty('segment_ids');
    });

    it('si un programado empezó mientras se editaba, no guarda nada a medias', async () => {
      const { service, prisma } = setup({ campaign: prepared() });
      prisma.crm_campaigns.findMany.mockResolvedValue([scheduledRun()]);
      prisma.crm_campaigns.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });
      await expect(
        errorCode(
          asStore(() => service.update(50, { ...EDIT, update_scheduled: true, confirm_scheduled_cost: 0.015 })),
        ),
      ).resolves.toBe('CRM_CAMPAIGN_011');
    });

    it('un borrador se edita con sus segmentos y se convierte en prediseñada', async () => {
      const { service, prisma } = setup({ campaign: draft({ scheduled_at: FUTURE }) });
      const saved = await asStore(() => service.update(30, EDIT));
      expect(saved.estimate).toMatchObject({ segment_ids: [4, 5], recipients: 2 });
      expect(prisma.crm_campaigns.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ is_prepared: false, estimated_cost: 0.015 }) }),
      );
      await asStore(() => service.update(30, { ...EDIT, prepared: true }));
      expect(prisma.crm_campaigns.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ is_prepared: true, scheduled_at: null, estimated_cost: null }),
        }),
      );
    });

    it('no edita lo que ya salió, está programado o se archivó', async () => {
      for (const status of ['scheduled', 'sending', 'sent', 'cancelled', 'failed']) {
        const { service, prisma } = setup({ campaign: draft({ status }) });
        await expect(errorCode(asStore(() => service.update(30, EDIT)))).resolves.toBe('CRM_CAMPAIGN_002');
        expect(prisma.crm_campaigns.updateMany).not.toHaveBeenCalled();
      }
    });

    it('un doble toque lanza una sola vez; con otros segmentos es otro envío', async () => {
      const { service, prisma } = setup();
      prisma.crm_campaigns.create.mockResolvedValue({ id: 61 });
      prisma.crm_campaigns.findFirst.mockImplementation(({ where }: { where: { id: number } }) =>
        Promise.resolve(where.id === 50 ? prepared() : draft({ id: 61, launched_from_id: 50 })),
      );
      const launch = (segment_ids: number[]) =>
        asStore(() => service.launch(50, { segment_ids, confirm_estimated_cost: 0.015 }));
      const [first, second] = await Promise.allSettled([launch([4, 5]), launch([5, 4])]);
      expect(first.status).toBe('fulfilled');
      expect(second.status).toBe('rejected');
      expect((second as PromiseRejectedResult).reason.errorCode).toBe('CRM_CAMPAIGN_010');
      expect(prisma.crm_campaigns.create).toHaveBeenCalledTimes(1);
      await launch([4]);
      expect(prisma.crm_campaigns.create).toHaveBeenCalledTimes(2);
    });

    it('un envío rechazado se puede volver a confirmar enseguida', async () => {
      const { service, prisma, redis } = setup();
      prisma.crm_campaigns.create.mockResolvedValue({ id: 61 });
      prisma.crm_campaigns.findFirst.mockImplementation(({ where }: { where: { id: number } }) =>
        Promise.resolve(where.id === 50 ? prepared() : draft({ id: 61 })),
      );
      await expect(
        errorCode(asStore(() => service.launch(50, { segment_ids: [4], confirm_estimated_cost: 1 }))),
      ).resolves.toBe('CRM_CAMPAIGN_003');
      expect(redis.del).toHaveBeenCalledTimes(1);
      await asStore(() => service.launch(50, { segment_ids: [4], confirm_estimated_cost: 0.015 }));
    });

    it('si falla después de empezar a salir, el envío queda y no se puede repetir', async () => {
      const { service, prisma, redis, audit } = setup();
      prisma.crm_campaigns.create.mockResolvedValue({ id: 61 });
      prisma.crm_campaigns.findFirst.mockImplementation(({ where }: { where: { id: number } }) =>
        Promise.resolve(where.id === 50 ? prepared() : draft({ id: 61 })),
      );
      prisma.crm_campaigns.deleteMany.mockResolvedValue({ count: 0 });
      audit.log.mockRejectedValueOnce(new Error('db'));
      const launch = () =>
        asStore(() => service.launch(50, { segment_ids: [4], confirm_estimated_cost: 0.015 }));
      await expect(launch()).rejects.toThrow('db');
      expect(redis.del).not.toHaveBeenCalled();
      expect(prisma.template_assignments.deleteMany).not.toHaveBeenCalled();
      await expect(errorCode(launch())).resolves.toBe('CRM_CAMPAIGN_010');
    });

    it('reprograma lo que no ha empezado, con el costo vigente confirmado', async () => {
      const { service, prisma } = setup({ campaign: scheduledRun() });
      const later = new Date(Date.now() + 3 * 86_400_000);
      await expect(
        errorCode(
          asStore(() => service.reschedule(61, { scheduled_at: later.toISOString(), confirm_estimated_cost: 9 })),
        ),
      ).resolves.toBe('CRM_CAMPAIGN_003');
      await asStore(() =>
        service.reschedule(61, { scheduled_at: later.toISOString(), confirm_estimated_cost: 0.015 }),
      );
      expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 61, status: 'scheduled' }),
        data: { scheduled_at: later, estimated_cost: 0.015 },
      });
      const started = setup({ campaign: scheduledRun({ status: 'sending' }) });
      await expect(
        errorCode(
          asStore(() =>
            started.service.reschedule(61, { scheduled_at: later.toISOString(), confirm_estimated_cost: 0.015 }),
          ),
        ),
      ).resolves.toBe('CRM_CAMPAIGN_002');
    });

    it('duplica como prediseñada, con sus segmentos y su plantilla', async () => {
      const { service, prisma, assignments } = setup({
        campaign: prepared({ channel: 'whatsapp', name: 'N'.repeat(120) }),
        assignment: { template_id: 31, enabled: true },
      });
      prisma.crm_campaigns.create.mockResolvedValueOnce({ id: 70 });
      await asStore(() => service.duplicate(50));
      const { data } = prisma.crm_campaigns.create.mock.calls[0][0];
      expect(data).toMatchObject({ is_prepared: true, status: 'draft', segment_ids: [4] });
      expect(data.name).toHaveLength(120);
      expect(data.name.endsWith(' (copia)')).toBe(true);
      expect(assignments.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ scope_ref: '70', channel: 'whatsapp', template_id: 31, enabled: true }),
      );
    });

    it('dice por qué una plantilla ya no se puede enviar, antes de confirmar', async () => {
      const content = { channel: 'whatsapp', template_name: 'promo', template_language: 'es', template_variables: [] };
      const { service } = setup({
        campaign: prepared(content),
        templates: [{ id: 31, status: 'PAUSED', category: 'MARKETING', components: [] }],
      });
      await expect(asStore(() => service.estimateLaunch(50, { segment_ids: [4] }))).rejects.toThrow(/pausó/);

      const email = setup({
        campaign: prepared({ channel: 'email', subject: 'Hola', body: 'x' }),
        assignment: { template_id: 8, enabled: true },
      });
      email.assignments.resolve.mockResolvedValue(null);
      await expect(
        asStore(() => email.service.estimateLaunch(50, { segment_ids: [4] })),
      ).rejects.toThrow(/plantilla de correo/);
    });

    it('los totales salen de los mensajes: siempre cuadran, también los cerrados en 0 y 0', async () => {
      const { service, prisma } = setup();
      prisma.crm_campaigns.findMany.mockResolvedValue([
        draft({ id: 1, status: 'sent', recipients_total: 1 }),
        draft({ id: 2, status: 'sent', recipients_total: 3, recipients_sent: 3 }),
      ]);
      prisma.crm_messages.groupBy.mockResolvedValue([
        { campaign_id: 1, status: 'failed', _count: { _all: 1 } },
        { campaign_id: 2, status: 'read', _count: { _all: 1 } },
        { campaign_id: 2, status: 'sending', _count: { _all: 1 } },
        { campaign_id: 2, status: 'bounced', _count: { _all: 1 } },
      ]);
      const { data } = await asStore(() => service.list({}));
      expect(data[0]).toMatchObject({ status: 'failed', recipients_total: 1, recipients_sent: 0, recipients_failed: 1 });
      expect(data[1]).toMatchObject({ status: 'sent', recipients_sent: 1, recipients_failed: 1, recipients_pending: 1 });
      for (const row of data) {
        expect(row.recipients_sent + row.recipients_failed + row.recipients_pending).toBe(row.recipients_total);
      }
    });

    it('un envío viejo cerrado sin nadie a quien enviarle se lee «Fallida», con su motivo', async () => {
      const old = { status: 'sent', recipients_total: 0, estimated_cost: 5 };
      const { service, prisma } = setup({ campaign: draft(old) });
      prisma.crm_campaigns.findMany.mockResolvedValue([
        draft({ ...old, id: 1 }),
        // Its messages are gone, but it did go out.
        draft({ id: 2, status: 'sent', recipients_total: 3, recipients_sent: 3 }),
      ]);
      const { data } = await asStore(() => service.list({}));
      expect(data[0]).toMatchObject({ status: 'failed', failure_reason: expect.stringContaining('ya no quedaba nadie') });
      expect(data[1]).toMatchObject({ status: 'sent', failure_reason: null });
      const detail = await asStore(() => service.get(30));
      expect(detail).toMatchObject({ status: 'failed', failure_reason: expect.stringContaining('ya no quedaba nadie') });
    });

    it('un envío que no llegó a salir dice su motivo', async () => {
      const { service, prisma } = setup({ campaign: draft({ status: 'failed' }) });
      prisma.audit_logs.findMany.mockResolvedValue([
        { resource_id: 30, metadata: { reason: 'crm_campaign_template_unavailable' } },
        { resource_id: 30, metadata: { reason: 'crm_campaign_scheduled' } },
      ]);
      const detail = await asStore(() => service.get(30));
      expect(detail.failure_reason).toContain('dejó de estar aprobada');
      expect(prisma.audit_logs.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ store_id: STORE }) }),
      );
    });

    it('cada destinatario fallido lleva su motivo en palabras', async () => {
      const { service, prisma } = setup();
      const conversation = { id: 7, contact_address: '+573001234501', customer: null };
      prisma.crm_messages.findMany.mockResolvedValue([
        { id: 1, status: 'failed', error_code: 'SPEND_LIMIT', error_message: 'cap', status_reason_code: null, conversation },
        { id: 2, status: 'sent', error_code: null, error_message: null, status_reason_code: null, conversation },
      ]);
      const found = { replied_at: null, reply_id: null, opted_out_at: null, total: 2 };
      prisma.$queryRaw.mockResolvedValueOnce([{ id: 1, ...found }, { id: 2, ...found }]);
      const { data, total } = await asStore(() => service.recipients(30, { status: 'queued' }));
      expect(total).toBe(2);
      expect(data.map((row) => row.failure_reason)).toEqual(['Se llegó al tope mensual de SMS de la tienda.', null]);
      // The query itself runs against Postgres in `campaign-recipients.postgres.integration.spec`.
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });
  });

  describe('QUI-1495 · horario legal de la publicidad', () => {
    const SUNDAY = '2026-10-25T15:00:00Z';
    const MONDAY_OPENING = new Date('2026-10-26T12:00:00Z');

    it('enviar un domingo la deja programada para el lunes a las 7, sin empezar', async () => {
      freezeDate(SUNDAY);
      const { service, prisma, events } = setup();
      await asStore(() => service.send(30, 0.015));
      expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 30, status: 'draft' }),
        data: { status: 'scheduled', scheduled_at: MONDAY_OPENING, estimated_cost: 0.015 },
      });
      expect(events.emit).not.toHaveBeenCalledWith(CRM_CAMPAIGN_DISPATCH_EVENT, expect.anything());
    });

    it('una fecha elegida fuera del horario se guarda en la siguiente hora permitida', async () => {
      const { service, prisma } = setup();
      await asStore(() =>
        service.create({
          name: 'Festivo',
          channel: 'sms',
          segment_id: 4,
          body: 'Hola {first_name}',
          // Monday 2 November, a holiday.
          scheduled_at: '2026-11-02T15:00:00Z',
        } as never),
      );
      expect(prisma.crm_campaigns.create.mock.calls[0][0].data.scheduled_at).toEqual(
        new Date('2026-11-03T12:00:00Z'),
      );
    });

    it('dice cuándo saldrá antes de confirmar', () => {
      const { service } = setup();
      expect(service.sendWindow()).toMatchObject({ allowed: true, send_at: new Date(NOW) });
      expect(service.sendWindow('2026-11-01T15:00:00Z')).toEqual({
        allowed: false,
        reason: 'sunday',
        send_at: new Date('2026-11-03T12:00:00Z'),
      });
    });

    it('una campaña a medias dice hasta cuándo espera lo que falta', async () => {
      freezeDate(SUNDAY);
      const { service, prisma } = setup({
        campaign: draft({ status: 'sending', started_at: new Date(), recipients_total: 3 }),
      });
      prisma.crm_messages.groupBy.mockResolvedValue([
        { campaign_id: 30, status: 'sent', _count: { _all: 1 } },
        { campaign_id: 30, status: 'queued', _count: { _all: 2 } },
      ]);
      expect(await asStore(() => service.get(30))).toMatchObject({ waiting_until: MONDAY_OPENING });
    });
  });
});
