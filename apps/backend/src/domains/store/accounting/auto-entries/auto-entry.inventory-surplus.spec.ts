import { AutoEntryService } from './auto-entry.service';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../account-mappings/account-mapping.service';

/**
 * r8 H15 — Como contador, quiero que un sobrante de inventario en un conteo
 * se registre como ingreso (aprovechamiento) y no como un crédito en el gasto
 * «Faltantes de Inventario»; el faltante y la carga inicial no cambian.
 */
describe('AutoEntryService · sobrantes y faltantes de inventario (r8 H15)', () => {
  const build = () => {
    const service = new AutoEntryService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    jest
      .spyOn(service as any, 'resolveAccountLine')
      .mockImplementation(async (_o: any, key: any, description: any, debit: any, credit: any) => ({
        account_code: DEFAULT_ACCOUNT_MAPPINGS[key as string].code,
        key,
        description,
        debit_amount: debit,
        credit_amount: credit,
      }));
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    return { service, create };
  };
  const linesOf = (create: jest.SpyInstance) =>
    (create.mock.calls[0][0] as any).lines.map((l: any) => [l.key, l.debit_amount, l.credit_amount]);
  const base = { adjustment_id: 4, organization_id: 1, store_id: 2, cost_amount: 50_000 };

  it('sobrante: DR inventario, CR 429505 Aprovechamientos', async () => {
    const { service, create } = build();
    await service.onInventoryAdjusted({ ...base, quantity_change: 3 });
    expect(linesOf(create)).toEqual([
      ['inventory.adjusted.inventory', 50_000, 0],
      ['inventory.adjusted.surplus', 0, 50_000],
    ]);
    expect(DEFAULT_ACCOUNT_MAPPINGS['inventory.adjusted.surplus'].code).toBe('429505');
  });

  it('faltante: DR 529505 Faltantes, CR inventario (sin cambio)', async () => {
    const { service, create } = build();
    await service.onInventoryAdjusted({ ...base, quantity_change: -3 });
    expect(linesOf(create)).toEqual([
      ['inventory.adjusted.shrinkage', 50_000, 0],
      ['inventory.adjusted.inventory', 0, 50_000],
    ]);
  });

  it('carga inicial: sigue acreditando patrimonio', async () => {
    const { service, create } = build();
    await service.onInventoryAdjusted({ ...base, quantity_change: 3, adjustment_type: 'initial_load' });
    expect(linesOf(create)[1]).toEqual(['inventory.initial_load.equity', 0, 50_000]);
  });
});
