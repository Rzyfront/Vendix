// Only the class token is used: the pool is a fake below.
jest.mock('../../subscriptions/services/ai-pool.service', () => ({
  AiPoolService: class AiPoolService {},
}));

import { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import { IMPORT_FORMATS_ALL_PLANS } from '../contracts/import-decisions';
import { IMPORT_FORMAT_CLASSES } from '../contracts/imports-contract';
import { ImportPlanCapabilitiesService } from './import-plan-capabilities.service';

function withPool(getStatus: jest.Mock) {
  return new ImportPlanCapabilitiesService({
    getStatus,
  } as unknown as AiPoolService);
}

const status = (monthCap: number) => ({
  tier: monthCap > 0 ? 'starter' : null,
  windows: [
    { key: 'window', tokens_cap: monthCap > 0 ? 10 : 0, tokens_used: 0 },
    { key: 'week', tokens_cap: monthCap > 0 ? 100 : 0, tokens_used: 0 },
    { key: 'month', tokens_cap: monthCap, tokens_used: 0 },
  ],
});

describe('ImportPlanCapabilitiesService (D3: un solo nivel, u1-02)', () => {
  it.each([
    ['Starter (pool chico)', 1_000_000],
    ['Pro', 20_000_000],
    ['plan sin IA (tope 0)', 0],
  ])('todo plan → todo formato, clasificador y lector: %s', async (_label, cap) => {
    const caps = await withPool(jest.fn(async () => status(cap))).forStore(5);

    for (const format of IMPORT_FORMAT_CLASSES) expect(caps.formats[format]).toBe(true);
    expect(IMPORT_FORMAT_CLASSES.length).toBe(IMPORT_FORMATS_ALL_PLANS.length);
    expect(caps.ai_classification).toBe(true);
    expect(caps.llm_extraction).toBe(true);
    expect(caps).not.toHaveProperty('ai_included');
  });

  it('ai_plan_enabled = la ventana mensual tiene tope > 0', async () => {
    const getStatus = jest.fn(async () => status(1_000_000));
    expect((await withPool(getStatus).forStore(5)).ai_plan_enabled).toBe(true);
    expect(getStatus).toHaveBeenCalledWith(5);

    expect(
      (await withPool(jest.fn(async () => status(0))).forStore(5)).ai_plan_enabled,
    ).toBe(false);
  });

  it('pool ilegible (sin suscripción o Redis caído): ai_plan_enabled true y nunca lanza', async () => {
    expect(
      (await withPool(jest.fn(async () => null)).forStore(5)).ai_plan_enabled,
    ).toBe(true);
    const broken = await withPool(
      jest.fn(async () => {
        throw new Error('redis down');
      }),
    ).forStore(5);
    expect(broken.ai_plan_enabled).toBe(true);
    expect(broken.formats.pdf).toBe(true);
  });
});
