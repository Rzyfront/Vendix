import { MembershipAforoJob } from './membership-aforo.job';

// 2026-11-30 10:00 en Bogotá (UTC-5).
const NOW = new Date('2026-11-30T15:00:00.000Z');

function build(opts: {
  counted: number[];
  settings?: { store_id: number; industries?: string[]; enabled?: boolean }[];
  businessDate?: string;
}) {
  const occupancy = {
    findMany: jest.fn().mockResolvedValue(opts.counted.map((store_id) => ({ store_id }))),
  };
  const storeSettings = {
    findMany: jest.fn().mockResolvedValue(
      (opts.settings ?? []).map((s) => ({
        store_id: s.store_id,
        settings: {
          general: { industries: s.industries ?? ['gym'], timezone: 'America/Bogota' },
          membership: { capacity_control_enabled: s.enabled ?? true },
        },
      })),
    ),
  };
  const access = {
    peekOccupancy: jest.fn().mockResolvedValue({
      current_count: 4,
      business_date: new Date(`${opts.businessDate ?? '2026-11-29'}T00:00:00.000Z`),
      last_leveled_at: null,
    }),
    resetOccupancy: jest.fn().mockResolvedValue(undefined),
    updateOccupancyMeta: jest.fn().mockResolvedValue(undefined),
    adjustOccupancy: jest.fn().mockResolvedValue(undefined),
  };
  const job = new MembershipAforoJob(
    access as any,
    {
      withoutScope: () => ({ membership_access_occupancy: occupancy }),
      store_settings: storeSettings,
    } as any,
    { runInStoreContext: jest.fn((_id: number, fn: () => Promise<void>) => fn()) } as any,
    { validateBusinessHours: jest.fn().mockResolvedValue({ isWithinBusinessHours: true }) } as any,
  );
  return { job, storeSettings, access };
}

describe('MembershipAforoJob (QUI-1439)', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('sin tiendas con contador no lee los ajustes de ninguna', async () => {
    const { job, storeSettings, access } = build({ counted: [] });
    await job.handleAforoMaintenance();
    expect(storeSettings.findMany).not.toHaveBeenCalled();
    expect(access.peekOccupancy).not.toHaveBeenCalled();
  });

  it('lee solo los ajustes de las tiendas con contador y reinicia el del día anterior', async () => {
    const { job, storeSettings, access } = build({
      counted: [3, 8],
      settings: [{ store_id: 3 }, { store_id: 8 }],
    });
    await job.handleAforoMaintenance();
    expect(storeSettings.findMany.mock.calls[0][0].where).toEqual({ store_id: { in: [3, 8] } });
    expect(access.resetOccupancy.mock.calls).toEqual([[3], [8]]);
  });

  it('no toca el contador del mismo día con la tienda abierta', async () => {
    const { job, access } = build({
      counted: [3],
      settings: [{ store_id: 3 }],
      businessDate: '2026-11-30',
    });
    await job.handleAforoMaintenance();
    expect(access.peekOccupancy).toHaveBeenCalledWith(3);
    expect(access.resetOccupancy).not.toHaveBeenCalled();
    expect(access.adjustOccupancy).not.toHaveBeenCalled();
  });

  it('salta la tienda con el control apagado y la que no es gimnasio', async () => {
    const { job, access } = build({
      counted: [3, 8],
      settings: [
        { store_id: 3, enabled: false },
        { store_id: 8, industries: ['retail'] },
      ],
    });
    await job.handleAforoMaintenance();
    expect(access.peekOccupancy).not.toHaveBeenCalled();
  });
});
