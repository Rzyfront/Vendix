// The job only needs the services' shapes; mocking the modules keeps the spec
// off their heavy import graph (e-mail providers, push, SSE).
jest.mock('../domains/store/notifications/notifications.service', () => ({
  NotificationsService: class {},
}));
jest.mock(
  '../domains/superadmin/platform-notifications/platform-notifications.service',
  () => ({ PlatformNotificationsService: class {} }),
);

import {
  FiscalAlertsJob,
  alreadyNotified,
  buildCertificateItem,
  buildOnboardingItem,
  buildPlatformDigest,
  buildResolutionExpiryItems,
  buildResolutionItems,
  colombiaDayStart,
  countBusinessDays,
  resolveOnboardingStaleBusinessDays,
} from './fiscal-alerts.job';

// Monday 2026-12-07 10:00 Colombia (15:00 UTC).
const NOW = new Date('2026-12-07T15:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

function makeJob(overrides: {
  certConfigs?: any[];
  /** Enabled configurations of the organization itself. */
  organizationConfigs?: any[];
  onboardingConfigs?: any[];
  resolutions?: any[];
  stores?: any[];
  /** Recent store rows returned for the cadence look-back. */
  recentStore?: (where: any) => any[];
  /** E-mails queued without a bell row (bell off, e-mail on). */
  recentEmails?: (where: any) => any[];
  /** Platform digests written in the cadence look-back. */
  recentPlatform?: (where: any) => any[];
}) {
  const prisma = {
    dian_configurations: {
      findMany: jest.fn(async ({ where }: any) =>
        where.certificate_expiry
          ? (overrides.certConfigs ?? [])
          : where.store_id === null
          ? (overrides.organizationConfigs ?? [])
          : (overrides.onboardingConfigs ?? []),
      ),
    },
    invoice_resolutions: {
      findMany: jest.fn(async () => overrides.resolutions ?? []),
    },
    stores: {
      findMany: jest.fn(async () => overrides.stores ?? []),
    },
    notification_deliveries: {
      findMany: jest.fn(async ({ where }: any) => overrides.recentEmails?.(where) ?? []),
    },
    notifications: {
      findMany: jest.fn(async ({ where }: any) =>
        where.scope === 'platform'
          ? (overrides.recentPlatform?.(where) ?? [])
          : (overrides.recentStore?.(where) ?? []),
      ),
    },
  };
  const notifications = {
    createAndBroadcast: jest.fn(async () => ({ id: 99 })),
  };
  const platform = { notifyPlatform: jest.fn(async () => 2) };
  const job = new FiscalAlertsJob(prisma as any, notifications as any, platform as any);
  return { job, prisma, notifications, platform };
}

describe('fiscal alert helpers', () => {
  it('colombiaDayStart returns 05:00 UTC of the Colombia day', () => {
    expect(colombiaDayStart(NOW).toISOString()).toBe('2026-12-07T05:00:00.000Z');
    // 02:00 UTC on Dec 8 is still Dec 7 in Colombia.
    expect(colombiaDayStart(new Date('2026-12-08T02:00:00Z')).toISOString()).toBe(
      '2026-12-07T05:00:00.000Z',
    );
  });

  it('countBusinessDays skips weekends', () => {
    // Friday Dec 4 → Monday Dec 7 = 1 business day (Monday).
    expect(countBusinessDays(new Date('2026-12-04T15:00:00Z'), NOW)).toBe(1);
    // Monday Nov 30 → Monday Dec 7 = 5 business days.
    expect(countBusinessDays(new Date('2026-11-30T15:00:00Z'), NOW)).toBe(5);
  });

  it('stale threshold comes from env and falls back to 5 on invalid input', () => {
    expect(resolveOnboardingStaleBusinessDays('8')).toBe(8);
    expect(resolveOnboardingStaleBusinessDays('0')).toBe(5);
    expect(resolveOnboardingStaleBusinessDays('abc')).toBe(5);
    expect(resolveOnboardingStaleBusinessDays(undefined)).toBe(5);
  });

  it('certificate tiers: >30 days nothing, 30/15/7 and expired messages', () => {
    const base = { id: 1, organization_id: 1, store_id: 10, name: 'Tienda', nit: '900' };
    const at = (days: number) =>
      buildCertificateItem({ ...base, certificate_expiry: new Date(NOW.getTime() + days * DAY) }, NOW);
    expect(at(31)).toBeNull();
    expect(at(30)?.title).toBe('Certificado DIAN vence en 30 días');
    expect(at(7)?.line).toContain('Renuévalo ya');
    expect(at(1)?.title).toBe('Certificado DIAN vence en 1 día');
    expect(at(-2)?.title).toBe('Certificado DIAN vencido');
    expect(at(-2)?.type).toBe('certificate_expiry_fiscal');
  });

  it('resolution range: ≤10 % of the authorized range per document type, summing active resolutions', () => {
    const r = (over: any) => ({
      id: 1,
      organization_id: 1,
      store_id: 10,
      document_type: 'sales_invoice',
      prefix: 'FE',
      range_from: 1,
      range_to: 1000,
      current_number: 0,
      ...over,
    });
    // 80 left of 1000 → 8 % → alert.
    const low = buildResolutionItems([r({ current_number: 920 })]);
    expect(low).toHaveLength(1);
    expect(low[0].data).toMatchObject({ remaining: 80, percent_remaining: 8 });
    expect(low[0].line).toContain('factura electrónica');
    // 101 left → 10.1 % → no alert.
    expect(buildResolutionItems([r({ current_number: 899 })])).toHaveLength(0);
    // Next resolution already loaded → combined capacity is healthy → no alert.
    expect(
      buildResolutionItems([
        r({ current_number: 990 }),
        r({ id: 2, prefix: 'FE2', range_from: 1001, range_to: 2000, current_number: 0 }),
      ]),
    ).toHaveLength(0);
    // Different document type is evaluated on its own.
    const pos = buildResolutionItems([
      r({ current_number: 100 }),
      r({ id: 3, document_type: 'pos_equivalent_document', prefix: 'POS', current_number: 1000 }),
    ]);
    expect(pos).toHaveLength(1);
    expect(pos[0].title).toBe('Numeración de documento equivalente POS agotada');
    // current_number below range_from counts as nothing used.
    expect(
      buildResolutionItems([r({ range_from: 5001, range_to: 6000, current_number: 0 })]),
    ).toHaveLength(0);
  });

  it('resolution expiry: the latest valid_to of the owner and type, 30/15/7 tiers, none past 30 days', () => {
    const res = (id: number, days: number, extra: Record<string, unknown> = {}) => ({
      id,
      organization_id: 1,
      store_id: 10,
      document_type: 'sales_invoice' as const,
      prefix: 'FE',
      range_to: 1000,
      current_number: 10,
      valid_to: new Date(NOW.getTime() + days * DAY),
      ...extra,
    });
    expect(buildResolutionExpiryItems([res(1, 31)], NOW)).toEqual([]);

    const [item] = buildResolutionExpiryItems([res(1, 20)], NOW);
    expect(item).toMatchObject({
      type: 'resolution_range_low_fiscal',
      flow_variant: 'expiring',
      store_id: 10,
      stage: 'tier_30',
      urgency: 20,
      title: 'Resolución de factura electrónica vence en 20 días',
      data: expect.objectContaining({ days_remaining: 20, resolution_ids: [1] }),
    });
    expect(item.line).toContain('vence el 27/12/2026');
    expect(buildResolutionExpiryItems([res(1, 10)], NOW)[0].stage).toBe('tier_15');
    expect(buildResolutionExpiryItems([res(1, 1)], NOW)[0]).toMatchObject({ stage: 'tier_7', title: expect.stringContaining('en 1 día') });

    // A newer resolution already loaded for the same type: nothing to warn.
    expect(buildResolutionExpiryItems([res(1, 5), res(2, 200, { prefix: 'FE2' })], NOW)).toEqual([]);
    // An exhausted one is told by the range alert, not by date.
    expect(buildResolutionExpiryItems([res(1, 5, { current_number: 1000 })], NOW)).toEqual([]);
  });

  it('onboarding is stale only after N business days without changes', () => {
    const base = {
      id: 5,
      organization_id: 1,
      store_id: 10,
      name: 'Config',
      enablement_status: 'testing',
      created_at: null,
    };
    expect(
      buildOnboardingItem({ ...base, updated_at: new Date('2026-12-01T15:00:00Z') }, NOW, 5),
    ).toBeNull(); // Tue → Mon = 4 business days.
    const stale = buildOnboardingItem(
      { ...base, updated_at: new Date('2026-11-30T15:00:00Z') },
      NOW,
      5,
    );
    expect(stale?.type).toBe('onboarding_stale_fiscal');
    expect(stale?.line).toContain('5 días hábiles');
  });

  it('onboarding: a status change today without touching updated_at is not stale (P1)', () => {
    // updated_at stays frozen at creation (no @updatedAt), 10+ business days ago,
    // but the enablement flow sent the test set today (DIAN audit log).
    const config = {
      id: 5,
      organization_id: 1,
      store_id: 10,
      name: 'Config',
      enablement_status: 'testing',
      created_at: new Date('2026-11-16T15:00:00Z'),
      updated_at: new Date('2026-11-16T15:00:00Z'),
    };
    expect(buildOnboardingItem(config, NOW, 5)).not.toBeNull();
    expect(
      buildOnboardingItem({ ...config, activity_at: [new Date('2026-12-07T13:00:00Z')] }, NOW, 5),
    ).toBeNull();
    // Any of the traces counts; the latest one wins.
    const item = buildOnboardingItem(
      { ...config, activity_at: [null, new Date('2026-11-30T15:00:00Z'), undefined] },
      NOW,
      5,
    );
    expect(item?.data.business_days_without_progress).toBe(5);
  });

  it('onboarding stops being reported after the reminder window (no reminder forever)', () => {
    const config = {
      id: 5,
      organization_id: 1,
      store_id: 10,
      name: 'Config',
      enablement_status: 'not_started',
      created_at: null,
    };
    // Monday Nov 2 → Monday Dec 7 = 25 business days = 5 + 20 → still reported.
    expect(
      buildOnboardingItem({ ...config, updated_at: new Date('2026-11-02T15:00:00Z') }, NOW, 5),
    ).not.toBeNull();
    // One more business day → past the window → silent.
    expect(
      buildOnboardingItem({ ...config, updated_at: new Date('2026-10-30T15:00:00Z') }, NOW, 5),
    ).toBeNull();
  });

  it('certificate stages follow the 30/15/7 tiers', () => {
    const base = { id: 1, organization_id: 1, store_id: 10, name: 'Tienda', nit: '900' };
    const at = (days: number) =>
      buildCertificateItem({ ...base, certificate_expiry: new Date(NOW.getTime() + days * DAY) }, NOW);
    expect(at(30)).toMatchObject({ stage: 'tier_30', repeat_days: 15 });
    expect(at(16)).toMatchObject({ stage: 'tier_30' });
    expect(at(15)).toMatchObject({ stage: 'tier_15', repeat_days: 8 });
    expect(at(7)).toMatchObject({ stage: 'tier_7', repeat_days: 1 });
    expect(at(0)).toMatchObject({ stage: 'expired', repeat_days: 7 });
  });

  it('alreadyNotified matches the same (ref, stage) inside the repeat window only', () => {
    const dayStart = colombiaDayStart(NOW);
    const row = (daysAgo: number, stage: string) => ({
      created_at: new Date(NOW.getTime() - daysAgo * DAY),
      data: { items: [{ ref: 'dian_configuration:1', stage }] },
    });
    const item = { ref: 'dian_configuration:1', stage: 'tier_30', repeat_days: 15 };
    expect(alreadyNotified(item, [row(10, 'tier_30')], dayStart)).toBe(true);
    expect(alreadyNotified(item, [row(20, 'tier_30')], dayStart)).toBe(false);
    expect(alreadyNotified({ ...item, stage: 'tier_15' }, [row(1, 'tier_30')], dayStart)).toBe(
      false,
    );
    expect(alreadyNotified({ ...item, repeat_days: 1 }, [row(1, 'tier_30')], dayStart)).toBe(false);
    expect(alreadyNotified(item, [{ created_at: NOW, data: null }], dayStart)).toBe(false);
  });

  it('platform digest lists affected stores, most urgent first', () => {
    const item = (urgency: number, line: string) =>
      ({ type: 'certificate_expiry_fiscal', urgency, line }) as any;
    const digest = buildPlatformDigest('certificate_expiry_fiscal', [
      { item: item(20, 'vence en 20'), stores: [{ id: 1, name: 'A' }] },
      { item: item(-1, 'vencido'), stores: [{ id: 2, name: 'B' }] },
      { item: item(5, 'sin tienda activa'), stores: [] },
    ]);
    expect(digest?.title).toBe('2 tiendas con certificado DIAN por vencer o vencido');
    expect(digest?.body.split('\n')).toEqual(['• B (#2): vencido', '• A (#1): vence en 20']);
    expect(digest?.store_ids.sort()).toEqual([1, 2]);
  });
});

describe('FiscalAlertsJob.runOnce', () => {
  const cert = (over: any = {}) => ({
    id: 1,
    organization_id: 1,
    store_id: 10,
    name: 'Tienda Uno',
    nit: '900',
    certificate_expiry: new Date(NOW.getTime() + 5 * DAY),
    ...over,
  });

  it('notifies the store with its own type (never low_stock) and writes one platform digest', async () => {
    const { job, notifications, platform } = makeJob({
      certConfigs: [cert()],
      stores: [{ id: 10, name: 'Tienda Uno', organization_id: 1 }],
    });

    const result = await job.runOnce(NOW);

    expect(notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
    const [store_id, type, title, body, data] = (notifications.createAndBroadcast.mock
      .calls[0] as unknown) as any[];
    expect(store_id).toBe(10);
    expect(type).toBe('certificate_expiry_fiscal');
    expect(title).toBe('Certificado DIAN vence en 5 días');
    expect(body).toContain('Tienda Uno');
    expect(data).toMatchObject({
      alert_type: 'certificate_expiry_fiscal',
      alert_day: '2026-12-07',
      route: '/admin/invoicing/dian-config',
    });
    expect(platform.notifyPlatform).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'certificate_expiry_fiscal',
        severity: 'warning',
        data: expect.objectContaining({ store_ids: [10] }),
      }),
    );
    expect(result).toEqual({
      store_notifications: 1,
      store_skipped_duplicates: 0,
      platform_notifications: 1,
    });
  });

  // With the flow off nothing is written for the store, so the digest
  // keeps its own cadence instead of repeating the fact every day.
  it('a fact the digest already listed at this stage is not repeated the next day while the flow is off', async () => {
    const { job, notifications, platform } = makeJob({
      // 10 days left: stage tier_15, repeated every 8 days.
      certConfigs: [cert({ certificate_expiry: new Date(NOW.getTime() + 10 * DAY) })],
      stores: [{ id: 10, name: 'Tienda Uno', organization_id: 1 }],
      recentPlatform: () => [
        {
          created_at: new Date(NOW.getTime() - DAY),
          data: { items: [{ ref: 'dian_configuration:1', stage: 'tier_15' }] },
        },
      ],
    });
    notifications.createAndBroadcast.mockResolvedValue(null as never);

    await job.runOnce(NOW);

    expect(platform.notifyPlatform).not.toHaveBeenCalled();
  });

  it('the digest records which facts and stages it listed', async () => {
    const { job, platform } = makeJob({
      certConfigs: [cert()],
      stores: [{ id: 10, name: 'Tienda Uno', organization_id: 1 }],
    });
    await job.runOnce(NOW);
    expect(platform.notifyPlatform).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ items: [{ ref: 'dian_configuration:1', stage: 'tier_7' }] }),
      }),
    );
  });

  // QUI-1196: the team digest follows the facts, not the store bell.
  it('a store whose flow has no bell (silenced, or e-mail only) stays in the Vendix digest', async () => {
    const { job, notifications, platform } = makeJob({
      certConfigs: [cert()],
      stores: [{ id: 10, name: 'Tienda Uno', organization_id: 1 }],
    });
    notifications.createAndBroadcast.mockResolvedValue(null as never);

    const result = await job.runOnce(NOW);

    expect(platform.notifyPlatform).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'certificate_expiry_fiscal',
        data: expect.objectContaining({ store_ids: [10] }),
      }),
    );
    expect(result).toEqual({
      store_notifications: 0,
      store_skipped_duplicates: 0,
      platform_notifications: 1,
    });
  });

  it('is idempotent per day: a row written today for the same fact means nothing is written', async () => {
    const { job, prisma, notifications, platform } = makeJob({
      certConfigs: [cert()],
      stores: [{ id: 10, name: 'Tienda Uno', organization_id: 1 }],
      recentStore: () => [
        {
          created_at: new Date('2026-12-07T13:10:00Z'),
          data: { items: [{ ref: 'dian_configuration:1', stage: 'tier_7' }] },
        },
      ],
    });

    const result = await job.runOnce(NOW);

    expect(notifications.createAndBroadcast).not.toHaveBeenCalled();
    expect(platform.notifyPlatform).not.toHaveBeenCalled();
    expect(result.store_skipped_duplicates).toBe(1);
    const storeWhere = (prisma.notifications.findMany.mock.calls[0] as any)[0].where;
    expect(storeWhere).toMatchObject({
      scope: 'store',
      store_id: 10,
      type: 'certificate_expiry_fiscal',
      created_at: { gte: new Date('2026-12-07T05:00:00.000Z') },
    });
  });

  // QUI-1196: con la campana apagada y el correo encendido no hay fila
  // de campana; el correo ya encolado hoy para el mismo hecho cuenta como aviso.
  it('bell off, e-mail on: an e-mail queued today for the same fact means nothing is written', async () => {
    const { job, prisma, notifications } = makeJob({
      certConfigs: [cert()],
      stores: [{ id: 10, name: 'Tienda Uno', organization_id: 1 }],
      recentEmails: () => [
        {
          created_at: new Date('2026-12-07T13:10:00Z'),
          payload: {
            title: 'Certificado DIAN vence en 5 días',
            body: 'x',
            url: null,
            flow_key: 'certificate_expiry_fiscal',
            data: { items: [{ ref: 'dian_configuration:1', stage: 'tier_7' }] },
          },
        },
      ],
    });

    const result = await job.runOnce(NOW);

    expect(notifications.createAndBroadcast).not.toHaveBeenCalled();
    expect(result.store_skipped_duplicates).toBe(1);
    const emailWhere = (prisma.notification_deliveries.findMany.mock.calls[0] as any)[0].where;
    expect(emailWhere).toEqual({
      store_id: 10,
      type: 'certificate_expiry_fiscal',
      channel: 'email',
      notification_id: null,
      created_at: { gte: new Date('2026-12-07T05:00:00.000Z') },
    });
  });

  it('organization-scoped facts fan out to every active store of the organization', async () => {
    const { job, notifications } = makeJob({
      certConfigs: [cert({ store_id: null, organization_id: 7 })],
      stores: [
        { id: 70, name: 'Sede A', organization_id: 7 },
        { id: 71, name: 'Sede B', organization_id: 7 },
      ],
    });

    await job.runOnce(NOW);

    const targets = notifications.createAndBroadcast.mock.calls.map((c: any) => c[0]).sort();
    expect(targets).toEqual([70, 71]);
  });

  it('groups several facts of one type into a single store notification', async () => {
    const { job, notifications } = makeJob({
      certConfigs: [
        cert({ id: 1, certificate_expiry: new Date(NOW.getTime() + 20 * DAY) }),
        cert({ id: 2, name: 'Nómina', certificate_expiry: new Date(NOW.getTime() - DAY) }),
      ],
      stores: [{ id: 10, name: 'Tienda Uno', organization_id: 1 }],
    });

    await job.runOnce(NOW);

    expect(notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
    const [, , title, body] = notifications.createAndBroadcast.mock.calls[0] as any[];
    expect(title).toBe('Certificado DIAN vencido (+1 alerta)');
    expect(body.split('\n')).toHaveLength(2);
  });

  it('stale onboarding reminds the store at most once every 7 days', async () => {
    const onboarding = {
      id: 3,
      organization_id: 1,
      store_id: 10,
      name: 'Config',
      enablement_status: 'not_started',
      created_at: new Date('2026-11-16T15:00:00Z'),
      updated_at: null,
      certificate_uploaded_at: null,
      enabled_at: null,
      dian_audit_logs: [],
      identity_documents: [],
    };
    const reminded = (daysAgo: number) => () => [
      {
        created_at: new Date(NOW.getTime() - daysAgo * DAY),
        data: { items: [{ ref: 'dian_configuration:3', stage: 'stale' }] },
      },
    ];

    const recent = makeJob({
      onboardingConfigs: [onboarding],
      stores: [{ id: 10, name: 'Tienda Uno', organization_id: 1 }],
      recentStore: reminded(6),
    });
    await recent.job.runOnce(NOW);
    const where = (recent.prisma.notifications.findMany.mock.calls[0] as any)[0].where;
    expect(where.type).toBe('onboarding_stale_fiscal');
    expect(where.created_at.gte.toISOString()).toBe('2026-12-01T05:00:00.000Z');
    expect(recent.notifications.createAndBroadcast).not.toHaveBeenCalled();
    expect(recent.platform.notifyPlatform).not.toHaveBeenCalled();

    const old = makeJob({
      onboardingConfigs: [onboarding],
      stores: [{ id: 10, name: 'Tienda Uno', organization_id: 1 }],
      recentStore: reminded(7),
    });
    await old.job.runOnce(NOW);
    expect(old.notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
  });

  it('certificate: told once in the 30-day tier, again on entering the 15-day tier', async () => {
    const notifiedAt = (daysAgo: number, stage: string) => () => [
      {
        created_at: new Date(NOW.getTime() - daysAgo * DAY),
        data: { items: [{ ref: 'dian_configuration:1', stage }] },
      },
    ];
    const stores = [{ id: 10, name: 'Tienda Uno', organization_id: 1 }];

    // 20 days left, told 10 days ago in the same tier → silent (store and team).
    const sameTier = makeJob({
      certConfigs: [cert({ certificate_expiry: new Date(NOW.getTime() + 20 * DAY) })],
      stores,
      recentStore: notifiedAt(10, 'tier_30'),
    });
    await sameTier.job.runOnce(NOW);
    expect(sameTier.notifications.createAndBroadcast).not.toHaveBeenCalled();
    expect(sameTier.platform.notifyPlatform).not.toHaveBeenCalled();

    // 15 days left, last told in the 30-day tier → new tier → told now.
    const newTier = makeJob({
      certConfigs: [cert({ certificate_expiry: new Date(NOW.getTime() + 15 * DAY) })],
      stores,
      recentStore: notifiedAt(5, 'tier_30'),
    });
    await newTier.job.runOnce(NOW);
    expect(newTier.notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
    const data = (newTier.notifications.createAndBroadcast.mock.calls[0] as any[])[4];
    expect(data.items[0]).toMatchObject({ ref: 'dian_configuration:1', stage: 'tier_15' });
    expect(newTier.platform.notifyPlatform).toHaveBeenCalledTimes(1);
  });

  it('a cloned configuration with the same certificate is reported once', async () => {
    const { job, notifications } = makeJob({
      certConfigs: [
        cert({ id: 1, certificate_fingerprint: 'abc' }),
        cert({ id: 2, name: 'Tienda Uno (Documento Soporte)', certificate_fingerprint: 'abc' }),
      ],
      stores: [{ id: 10, name: 'Tienda Uno', organization_id: 1 }],
    });

    await job.runOnce(NOW);

    const [, , title, body] = notifications.createAndBroadcast.mock.calls[0] as any[];
    expect(title).toBe('Certificado DIAN vence en 5 días');
    expect(body.split('\n')).toHaveLength(1);
  });

  it('tolerates tenants without dian_configurations: only the resolution check runs', async () => {
    const { job, notifications } = makeJob({
      resolutions: [
        {
          id: 1,
          organization_id: 1,
          store_id: 10,
          document_type: 'sales_invoice',
          prefix: 'FE',
          range_from: 1,
          range_to: 100,
          current_number: 95,
        },
      ],
      stores: [{ id: 10, name: 'Tienda Uno', organization_id: 1 }],
    });

    await job.runOnce(NOW);

    expect(notifications.createAndBroadcast).toHaveBeenCalledWith(
      10,
      'resolution_range_low_fiscal',
      'Numeración de factura electrónica por agotarse',
      expect.stringContaining('le quedan 5 números'),
      expect.objectContaining({ route: '/admin/invoicing/resolutions' }),
    );
  });

  it('a resolution about to expire goes to the store under its own flow (variant expiring), never to the Vendix digest', async () => {
    const { job, notifications, platform } = makeJob({
      resolutions: [
        {
          id: 1,
          organization_id: 1,
          store_id: 10,
          document_type: 'sales_invoice',
          prefix: 'FE',
          range_from: 1,
          range_to: 1000,
          current_number: 10,
          valid_to: new Date(NOW.getTime() + 12 * DAY),
        },
      ],
      stores: [{ id: 10, name: 'Tienda Uno', organization_id: 1 }],
    });

    await job.runOnce(NOW);

    expect(notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
    expect(notifications.createAndBroadcast).toHaveBeenCalledWith(
      10,
      'resolution_range_low_fiscal',
      'Resolución de factura electrónica vence en 12 días',
      expect.stringContaining('Solicita una nueva autorización'),
      expect.objectContaining({
        flow_variant: 'expiring',
        route: '/admin/invoicing/resolutions',
        items: [expect.objectContaining({ stage: 'tier_15', days_remaining: 12 })],
      }),
    );
    expect(platform.notifyPlatform).not.toHaveBeenCalled();
  });

  it('a range running low and a date about to expire are two notices of two flows', async () => {
    const { job, notifications } = makeJob({
      resolutions: [
        {
          id: 1,
          organization_id: 1,
          store_id: 10,
          document_type: 'sales_invoice',
          prefix: 'FE',
          range_from: 1,
          range_to: 100,
          current_number: 95,
          valid_to: new Date(NOW.getTime() + 3 * DAY),
        },
      ],
      stores: [{ id: 10, name: 'Tienda Uno', organization_id: 1 }],
    });

    await job.runOnce(NOW);

    const calls = notifications.createAndBroadcast.mock.calls as unknown as Array<[number, string, string, string, any]>;
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c[4].flow_variant ?? null).sort()).toEqual(['expiring', null]);
  });

  it('a failing check does not stop the others', async () => {
    const { job, prisma, notifications } = makeJob({
      resolutions: [
        {
          id: 1,
          organization_id: 1,
          store_id: 10,
          document_type: 'sales_invoice',
          prefix: 'FE',
          range_from: 1,
          range_to: 100,
          current_number: 100,
        },
      ],
      stores: [{ id: 10, name: 'Tienda Uno', organization_id: 1 }],
    });
    prisma.dian_configurations.findMany.mockRejectedValue(new Error('db down'));

    await expect(job.runOnce(NOW)).resolves.toBeDefined();
    expect(notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
  });

  it('QUI-1451: no avisa del certificado de la tienda si ya factura con el de la organización', async () => {
    const own = cert({
      configuration_type: 'invoicing',
      organization: { fiscal_scope: 'ORGANIZATION' },
    });
    const stores = [{ id: 10, name: 'Tienda Uno', organization_id: 1 }];
    const run = async (organizationConfigs: any[]) => {
      const { job, notifications } = makeJob({ certConfigs: [own], organizationConfigs, stores });
      await job.runOnce(NOW);
      return notifications.createAndBroadcast.mock.calls.length;
    };
    expect(await run([{ organization_id: 1, configuration_type: 'invoicing' }])).toBe(0);
    // Sin una propia del mismo tipo, la de la tienda sigue en uso.
    expect(await run([{ organization_id: 1, configuration_type: 'payroll' }])).toBe(1);
  });

  it('skips stores that are no longer active', async () => {
    const { job, notifications, platform } = makeJob({ certConfigs: [cert()], stores: [] });

    await job.runOnce(NOW);

    expect(notifications.createAndBroadcast).not.toHaveBeenCalled();
    expect(platform.notifyPlatform).not.toHaveBeenCalled();
  });
});
