import { AiPoolRatesService } from '../../../store/subscriptions/services/ai-pool-rates.service';
import { AI_POOL_DEFAULT_RATES } from '../../../store/subscriptions/types/ai-pool-rates';
import { AiPoolRatesAdminService } from './ai-pool-rates-admin.service';

/** QUI-1477 — the super admin changes the equivalences without a release. */
describe('AiPoolRatesAdminService (QUI-1477)', () => {
  const build = () => {
    let row: { id: number; value: unknown; updated_at: Date } | null = null;
    const prisma = {
      platform_settings: {
        findUnique: jest.fn(async () => row),
        upsert: jest.fn(async ({ create }: { create: { value: unknown } }) => {
          row = { id: 9, value: create.value, updated_at: new Date('2026-12-28T00:00:00Z') };
          return row;
        }),
      },
    };
    const rates = new AiPoolRatesService(prisma as never);
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const service = new AiPoolRatesAdminService(prisma as never, rates, audit as never);
    return { service, rates, prisma, audit };
  };

  it('starts with the defaults', async () => {
    const { service } = build();
    await expect(service.get()).resolves.toEqual({
      rates: AI_POOL_DEFAULT_RATES,
      defaults: AI_POOL_DEFAULT_RATES,
      updated_at: null,
    });
  });

  it('a change applies at once to the next use and leaves who changed what', async () => {
    const { service, rates, audit } = build();
    await expect(rates.get()).resolves.toEqual(AI_POOL_DEFAULT_RATES);

    await service.update({ image: 400_000 }, 3);

    await expect(rates.get()).resolves.toEqual({ ...AI_POOL_DEFAULT_RATES, image: 400_000 });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 3,
        oldValues: { image: 350_000 },
        newValues: { image: 400_000 },
      }),
    );
  });

  it('saving the same figures writes nothing', async () => {
    const { service, prisma, audit } = build();
    await service.update({ image: 350_000 }, 3);
    expect(prisma.platform_settings.upsert).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('a failed read keeps the AI working with the defaults', async () => {
    const { rates, prisma } = build();
    prisma.platform_settings.findUnique.mockRejectedValue(new Error('db'));
    await expect(rates.get()).resolves.toEqual(AI_POOL_DEFAULT_RATES);
  });
});
