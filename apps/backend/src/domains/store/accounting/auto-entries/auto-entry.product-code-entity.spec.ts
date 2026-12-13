import { AutoEntryService } from './auto-entry.service';

/**
 * L5 — Como contador, si el código de la cuenta de un producto existe en el
 * plan de mi entidad y también como fila heredada sin entidad, quiero que se
 * juzgue la fila de mi entidad (la que contabiliza), sin importar el orden.
 */
describe('AutoEntryService.validateProductAccountCodes · fila de la entidad (L5)', () => {
  const build = (rows: any[]) =>
    new AutoEntryService(
      {
        chart_of_accounts: { findMany: jest.fn().mockResolvedValue(rows) },
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  const legacy_inactive = {
    code: '413505',
    name: 'Ventas',
    is_active: false,
    accepts_entries: true,
    accounting_entity_id: null,
  };
  const entity_active = { ...legacy_inactive, is_active: true, accounting_entity_id: 10 };

  it.each([
    ['fila heredada primero', [legacy_inactive, entity_active]],
    ['fila de la entidad primero', [entity_active, legacy_inactive]],
  ])('usa la fila de la entidad (%s)', async (_label, rows) => {
    await expect(
      build(rows as any[]).validateProductAccountCodes(1, ['413505']),
    ).resolves.toBeUndefined();
  });

  it('si la fila de la entidad está inactiva, rechaza aunque la heredada esté activa', async () => {
    const entity_inactive = { ...legacy_inactive, accounting_entity_id: 10 };
    const legacy_active = { ...legacy_inactive, is_active: true };
    await expect(
      build([legacy_active, entity_inactive] as any[]).validateProductAccountCodes(1, ['413505']),
    ).rejects.toBeDefined();
  });
});
