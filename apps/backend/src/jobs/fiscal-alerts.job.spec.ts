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
  buildCertificateItem,
  buildOnboardingItem,
  buildPlatformDigest,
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
  onboardingConfigs?: any[];
  resolutions?: any[];
  stores?: any[];
  existingStore?: (where: any) => boolean;
  existingPlatform?: (where: any) => boolean;
}) {
  const prisma = {
    dian_configurations: {
      findMany: jest.fn(async ({ where }: any) =>
        where.certificate_expiry
          ? (overrides.certConfigs ?? [])
          : (overrides.onboardingConfigs ?? []),
      ),
    },
    invoice_resolutions: {
      findMany: jest.fn(async () => overrides.resolutions ?? []),
    },
    stores: {
      findMany: jest.fn(async () => overrides.stores ?? []),
    },
    notifications: {
      findFirst: jest.fn(async ({ where }: any) => {
        const hit =
          where.scope === 'platform'
            ? overrides.existingPlatform?.(where)
            : overrides.existingStore?.(where);
        return hit ? { id: 1 } : null;
      }),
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

  it('is idempotent per (store, type, day): an existing row today means nothing is written', async () => {
    const { job, prisma, notifications, platform } = makeJob({
      certConfigs: [cert()],
      stores: [{ id: 10, name: 'Tienda Uno', organization_id: 1 }],
      existingStore: () => true,
      existingPlatform: () => true,
    });

    const result = await job.runOnce(NOW);

    expect(notifications.createAndBroadcast).not.toHaveBeenCalled();
    expect(platform.notifyPlatform).not.toHaveBeenCalled();
    expect(result.store_skipped_duplicates).toBe(1);
    const storeWhere = (prisma.notifications.findFirst.mock.calls[0] as any)[0].where;
    expect(storeWhere).toMatchObject({
      scope: 'store',
      store_id: 10,
      type: 'certificate_expiry_fiscal',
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
    const { job, prisma } = makeJob({
      onboardingConfigs: [
        {
          id: 3,
          organization_id: 1,
          store_id: 10,
          name: 'Config',
          enablement_status: 'not_started',
          created_at: new Date('2026-11-01T15:00:00Z'),
          updated_at: null,
        },
      ],
      stores: [{ id: 10, name: 'Tienda Uno', organization_id: 1 }],
    });

    await job.runOnce(NOW);

    const where = (prisma.notifications.findFirst.mock.calls[0] as any)[0].where;
    expect(where.type).toBe('onboarding_stale_fiscal');
    expect(where.created_at.gte.toISOString()).toBe('2026-12-01T05:00:00.000Z');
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

  it('skips stores that are no longer active', async () => {
    const { job, notifications, platform } = makeJob({ certConfigs: [cert()], stores: [] });

    await job.runOnce(NOW);

    expect(notifications.createAndBroadcast).not.toHaveBeenCalled();
    expect(platform.notifyPlatform).not.toHaveBeenCalled();
  });
});
