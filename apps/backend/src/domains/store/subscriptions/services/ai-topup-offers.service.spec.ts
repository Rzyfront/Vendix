import { readFileSync } from 'fs';
import { resolve } from 'path';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { UpdateAiTopupOfferDto } from '../../../superadmin/subscriptions/dto/update-ai-topup-offer.dto';
import { AiTopupPurchaseDto } from '../dto/ai-topup-purchase.dto';
import { AiTopupOffersService } from './ai-topup-offers.service';

/** QUI-1475 — sizes of the AI top-ups edited by the super admin. */
describe('AiTopupOffersService', () => {
  const NOW = new Date('2026-12-28T12:00:00.000Z');
  const input = { tokens: 120_000_000, price: 28_000, validity_days: 45, is_active: true, version: 3 };

  function setup() {
    const offer = {
      id: 2,
      code: 'medium',
      name: 'Mediana',
      tokens: 100_000_000,
      price: 25_000,
      currency: 'COP',
      validity_days: 30,
      is_active: true,
      sort_order: 2,
      version: 3,
      updated_at: NOW,
    };
    const audit: any[] = [];
    const prisma: any = {
      ai_topup_offers: {
        findUnique: jest.fn(async ({ where }: any) =>
          where.id === offer.id || where.code === offer.code ? { ...offer } : null,
        ),
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (where.id !== offer.id || where.version !== offer.version) return { count: 0 };
          Object.assign(offer, data, { version: offer.version + 1 });
          return { count: 1 };
        }),
      },
      audit_logs: { create: jest.fn(async ({ data }: any) => audit.push(data)) },
    };
    prisma.$transaction = (fn: any) => fn(prisma);
    return { service: new AiTopupOffersService(prisma), offer, audit };
  }

  it('saves the change, raises the version and records who changed what', async () => {
    const { service, audit } = setup();
    const view = await service.update(2, input, 9, NOW);
    expect(view).toMatchObject({ tokens: 120_000_000, price: 28_000, validity_days: 45, version: 4 });
    expect(audit).toEqual([
      {
        user_id: 9,
        action: 'UPDATE',
        resource: 'ai_topup_offers',
        resource_id: 2,
        old_values: { tokens: 100_000_000, price: 25_000, validity_days: 30, is_active: true },
        new_values: { tokens: 120_000_000, price: 28_000, validity_days: 45, is_active: true },
      },
    ]);
  });

  it('does not overwrite a change made by someone else, nor record it', async () => {
    const { service, audit, offer } = setup();
    await expect(service.update(2, { ...input, version: 2 }, 9, NOW)).rejects.toMatchObject({
      errorCode: 'AI_TOPUP_010',
    });
    expect(audit).toHaveLength(0);
    expect(offer.price).toBe(25_000);
  });

  it('saving without changes leaves no trace', async () => {
    const { service, audit } = setup();
    const same = { tokens: 100_000_000, price: 25_000, validity_days: 30, is_active: true, version: 3 };
    expect((await service.update(2, same, 9, NOW)).version).toBe(3);
    expect(audit).toHaveLength(0);
  });

  it('a size turned off cannot be bought', async () => {
    const { service } = setup();
    await service.update(2, { ...input, is_active: false }, 9, NOW);
    await expect(service.requireOnSale('medium', 4)).rejects.toMatchObject({
      errorCode: 'AI_TOPUP_005',
    });
  });

  it.each([
    [{ price: 0 }],
    [{ price: 12_000.5 }],
    [{ tokens: 0 }],
    [{ tokens: 3_000_000_000 }],
    [{ validity_days: 0 }],
  ])('refuses %j', async (bad) => {
    const errors = await validate(plainToInstance(UpdateAiTopupOfferDto, { ...input, ...bad }));
    expect(errors).toHaveLength(1);
  });

  it('a purchase without a chosen size or way to pay is refused', async () => {
    const errors = await validate(
      plainToInstance(AiTopupPurchaseDto, { idempotency_key: 'key-00000001' }),
    );
    expect(errors.map((e) => e.property).sort()).toEqual([
      'offer_code',
      'offer_version',
      'payment_method',
    ]);
  });

  it('the migration sells the three approved sizes and never overwrites a later price', () => {
    const sql = readFileSync(
      resolve(
        __dirname,
        '../../../../../prisma/migrations/20270622110000_ai_topup_offers/migration.sql',
      ),
      'utf8',
    );
    expect(sql).toMatch(/'small',\s+'Pequeña',\s+40000000, 12000, 30/);
    expect(sql).toMatch(/'medium', 'Mediana', 100000000, 25000, 30/);
    expect(sql).toMatch(/'large',\s+'Grande',\s+250000000, 55000, 30/);
    expect(sql).toMatch(/ON CONFLICT \("code"\) DO NOTHING/);
    expect(sql).not.toMatch(/\b(UPDATE|DELETE FROM|TRUNCATE|DROP)\b/);
  });
});
