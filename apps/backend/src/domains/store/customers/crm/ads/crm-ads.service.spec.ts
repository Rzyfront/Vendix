import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../../common/errors';
import { CrmAdsService } from './crm-ads.service';

const STORE = 10;

const ad = (over: Record<string, unknown>) => ({
  id: 1,
  source_id: '111',
  headline: 'Sandalias',
  source_url: 'https://fb.me/a',
  campaign_id: null,
  investment_amount: null,
  first_seen_at: new Date('2026-12-01T00:00:00Z'),
  last_seen_at: new Date('2026-12-05T00:00:00Z'),
  campaign: null,
  _count: { chats: 0 },
  ...over,
});

const verano = { id: 7, name: 'Verano', investment_amount: null };

function setup(options: { ads?: unknown[]; counts?: unknown[] } = {}) {
  const queryRaw = jest.fn().mockResolvedValue(options.counts ?? []);
  const prisma = {
    store_settings: {
      findFirst: jest.fn().mockResolvedValue({
        settings: {},
        stores: { timezone: 'America/Bogota' },
      }),
    },
    crm_ads: {
      findMany: jest.fn().mockResolvedValue(options.ads ?? []),
      findFirst: jest.fn().mockResolvedValue(ad({})),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    crm_ad_campaigns: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 9, ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    withoutScope: () => ({ $queryRaw: queryRaw }),
  };
  return { service: new CrmAdsService(prisma as never), prisma, queryRaw };
}

beforeEach(() => {
  jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
    store_id: STORE,
    user_id: 1,
    is_super_admin: false,
    is_owner: true,
  } as never);
});
afterEach(() => jest.restoreAllMocks());

describe('CrmAdsService · report (QUI-1216)', () => {
  const countsA = {
    ad_id: 1,
    chats: 40,
    new_customers: 25,
    opportunities: 6,
    sales_count: 4,
    sales_amount: new Prisma.Decimal('1300000'),
  };
  const countsB = {
    ad_id: 2,
    chats: 10,
    new_customers: 10,
    opportunities: 1,
    sales_count: 0,
    sales_amount: new Prisma.Decimal('0'),
  };

  it('per ad: metrics with investment, empty columns without it, store and window in the SQL', async () => {
    const { service, queryRaw } = setup({
      ads: [
        ad({ id: 1, investment_amount: new Prisma.Decimal('400000') }),
        ad({ id: 2, source_id: '222', headline: null }),
        ad({ id: 3, source_id: '333' }), // no chats, no investment: hidden
      ],
      counts: [countsA, countsB],
    });

    const report = await service.report({
      date_from: '2026-12-01',
      date_to: '2026-12-10',
      window_days: 15,
    });

    const sql = queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(sql.values).toEqual(
      expect.arrayContaining([
        STORE,
        15,
        '2026-12-01T05:00:00.000Z',
        '2026-12-11T04:59:59.999Z',
      ]),
    );
    expect(report).toMatchObject({
      group_by: 'ad',
      window_days: 15,
      date_from: '2026-12-01',
      date_to: '2026-12-10',
    });
    expect(report.rows).toEqual([
      expect.objectContaining({
        key: 'ad:1',
        label: 'Sandalias',
        chats: 40,
        sales_count: 4,
        sales_amount: '1300000.00',
        investment: '400000.00',
        cost_per_chat: '10000.00',
        cost_per_sale: '100000.00',
        roas: '3.25',
      }),
      expect.objectContaining({
        key: 'ad:2',
        label: 'Anuncio 222',
        chats: 10,
        investment: null,
        cost_per_chat: null,
        cost_per_sale: null,
        roas: null,
      }),
    ]);
    expect(report.totals).toEqual({
      chats: 50,
      new_customers: 35,
      opportunities: 7,
      sales_count: 4,
      sales_amount: '1300000.00',
      investment: '400000.00',
      cost_per_chat: '8000.00',
      cost_per_sale: '100000.00',
      roas: '3.25',
    });
  });

  it('rejects a range whose start is after its end, without querying', async () => {
    const { service, queryRaw } = setup();
    await expect(
      service.report({ date_from: '2026-12-10', date_to: '2026-12-01' }),
    ).rejects.toMatchObject({ errorCode: 'CRM_AD_004' });
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('only the end: no lower limit, and the report says so', async () => {
    const { service, queryRaw } = setup();
    const report = await service.report({ date_to: '2026-12-10' });
    expect(report).toMatchObject({ date_from: null, date_to: '2026-12-10' });
    const { values } = queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(JSON.stringify(values)).toContain('1970-01-01');
  });

  it('without dates the range stays the last 30 days whatever the window', async () => {
    const { service } = setup();
    const report = await service.report({ window_days: 90 });
    expect(
      (Date.parse(report.date_to) - Date.parse(report.date_from!)) / 86_400_000,
    ).toBe(29);
  });

  it('defaults: 30-day window and the last 30 store-local days', async () => {
    const { service, queryRaw } = setup();
    const report = await service.report({});
    expect(report.window_days).toBe(30);
    const days =
      (Date.parse(report.date_to) - Date.parse(report.date_from!)) / 86_400_000;
    expect(days).toBe(29);
    expect((queryRaw.mock.calls[0][0] as Prisma.Sql).values).toContain(30);
    expect(report.totals.investment).toBeNull();
  });

  it('per campaign label: own investment wins, else the sum of its ads; ads without label go to «Sin campaña»', async () => {
    const { service } = setup({
      ads: [
        ad({ id: 1, campaign_id: 7, campaign: verano, investment_amount: new Prisma.Decimal('100000') }),
        ad({ id: 2, campaign_id: 7, campaign: verano, investment_amount: new Prisma.Decimal('300000') }),
        ad({
          id: 4,
          campaign_id: 8,
          campaign: { id: 8, name: 'Navidad', investment_amount: new Prisma.Decimal('90000') },
          investment_amount: new Prisma.Decimal('5'),
        }),
        ad({ id: 5 }),
      ],
      counts: [countsA, countsB, { ...countsB, ad_id: 5, chats: 3, new_customers: 3, opportunities: 0 }],
    });

    const report = await service.report({ group_by: 'campaign' });

    expect(report.rows.map((row) => [row.label, row.chats, row.investment, row.roas])).toEqual([
      ['Verano', 50, '400000.00', '3.25'],
      ['Sin campaña', 3, null, null],
      ['Navidad', 0, '90000.00', '0.00'],
    ]);
    expect(report.rows[1]).toMatchObject({ key: 'campaign:none', campaign_id: null });
    expect(report.totals.investment).toBe('490000.00');
  });

  it('total investment is the same in both views: a campaign amount counts once, also per ad', async () => {
    const ads = [
      ad({
        id: 1,
        campaign_id: 8,
        campaign: { id: 8, name: 'Navidad', investment_amount: new Prisma.Decimal('1000000') },
      }),
      ad({
        id: 2,
        campaign_id: 8,
        campaign: { id: 8, name: 'Navidad', investment_amount: new Prisma.Decimal('1000000') },
        investment_amount: new Prisma.Decimal('300000'),
      }),
      ad({ id: 5, investment_amount: new Prisma.Decimal('50000') }),
    ];
    const counts = [countsA, countsB];

    const perAd = await setup({ ads, counts }).service.report({ group_by: 'ad' });
    const perCampaign = await setup({ ads, counts }).service.report({ group_by: 'campaign' });

    expect(perAd.totals.investment).toBe('1050000.00');
    expect(perCampaign.totals).toEqual(perAd.totals);
    // Rows keep their own amount: the campaign amount is not split by ad.
    expect(perAd.rows.map((row) => [row.key, row.investment])).toEqual([
      ['ad:1', null],
      ['ad:2', '300000.00'],
      ['ad:5', '50000.00'],
    ]);
  });
});

describe('CrmAdsService · campaigns and investment (QUI-1216)', () => {
  it('assigns a campaign label and an investment to an ad of the store', async () => {
    const { service, prisma } = setup();
    prisma.crm_ad_campaigns.findFirst.mockResolvedValue(verano);

    await service.updateAd(1, { campaign_id: 7, investment_amount: 250000 });

    expect(prisma.crm_ad_campaigns.findFirst).toHaveBeenCalledWith({ where: { id: 7 } });
    expect(prisma.crm_ads.updateMany).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { campaign_id: 7, investment_amount: 250000 },
    });
  });

  it('rejects an ad or a campaign that is not of the store (scoped lookup finds nothing)', async () => {
    const { service, prisma } = setup();
    prisma.crm_ads.findFirst.mockResolvedValue(null);
    await expect(service.updateAd(99, { investment_amount: 1 })).rejects.toBeInstanceOf(
      VendixHttpException,
    );
    prisma.crm_ads.findFirst.mockResolvedValue(ad({}));
    await expect(service.updateAd(1, { campaign_id: 55 })).rejects.toBeInstanceOf(
      VendixHttpException,
    );
    expect(prisma.crm_ads.updateMany).not.toHaveBeenCalled();
  });

  it('creates a campaign in the store of the request and clears an investment with null', async () => {
    const { service, prisma } = setup();
    await service.createCampaign({ name: '  Verano ', investment_amount: null });
    expect(prisma.crm_ad_campaigns.create).toHaveBeenCalledWith({
      data: { store_id: STORE, name: 'Verano', investment_amount: null },
    });
  });

  it('deleting a campaign only removes the label from its ads', async () => {
    const { service, prisma } = setup();
    prisma.crm_ad_campaigns.findFirst.mockResolvedValue(verano);
    await service.deleteCampaign(7);
    expect(prisma.crm_ads.updateMany).toHaveBeenCalledWith({
      where: { campaign_id: 7 },
      data: { campaign_id: null },
    });
    expect(prisma.crm_ad_campaigns.deleteMany).toHaveBeenCalledWith({ where: { id: 7 } });
  });
});
