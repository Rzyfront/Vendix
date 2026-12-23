import { matchesWhere } from '../../../../testing/prisma-where-matcher';
import { AutoEntryService } from './auto-entry.service';

/**
 * L5 / QUI-1235 — Como administrador de una tienda en Productos, quiero que la
 * cuenta de ingreso que escribo se juzgue en el plan de cuentas de MI entidad
 * contable (la que registra la venta), sin importar qué tengan las demás
 * entidades de la organización ni el orden en que lleguen las filas.
 */
describe('AutoEntryService.validateProductAccountCodes · fila de la entidad (L5)', () => {
  const ORG = 1;
  const STORE = 7;
  const ENTITY = 10;
  const SIBLING = 20;

  const build = (rows: any[], entity: number | null = ENTITY) => {
    const findFiscalAccountingEntityId = jest.fn().mockResolvedValue(entity);
    const service = new AutoEntryService(
      {
        chart_of_accounts: {
          findMany: jest.fn(async ({ where }: any) =>
            rows.filter((row) => matchesWhere(row, where)),
          ),
        },
      } as any,
      {} as any,
      { findFiscalAccountingEntityId } as any,
      {} as any,
      {} as any,
    );
    return {
      findFiscalAccountingEntityId,
      validate: () =>
        service.validateProductAccountCodes(ORG, ['413505'], { store_id: STORE }),
    };
  };
  const row = (accounting_entity_id: number | null, is_active: boolean) => ({
    organization_id: ORG,
    code: '413505',
    name: 'Ventas',
    is_active,
    accepts_entries: true,
    accounting_entity_id,
  });
  const both_orders = (a: any, b: any): Array<[string, any[]]> => [
    ['en un orden', [a, b]],
    ['en el orden contrario', [b, a]],
  ];

  it.each(both_orders(row(null, false), row(ENTITY, true)))(
    'la fila activa de la entidad gana a la heredada inactiva (%s)',
    async (_label, rows) => {
      await expect(build(rows).validate()).resolves.toBeUndefined();
    },
  );

  it.each(both_orders(row(null, true), row(ENTITY, false)))(
    'si la fila de la entidad está inactiva, rechaza aunque la heredada esté activa (%s)',
    async (_label, rows) => {
      await expect(build(rows).validate()).rejects.toMatchObject({
        errorCode: 'PROD_ACCOUNT_CODE_INACTIVE_001',
      });
    },
  );

  it.each(both_orders(row(SIBLING, false), row(ENTITY, true)))(
    'QUI-1235: la cuenta inactiva de otra entidad no bloquea la mía (%s)',
    async (_label, rows) => {
      const { validate, findFiscalAccountingEntityId } = build(rows);
      await expect(validate()).resolves.toBeUndefined();
      expect(findFiscalAccountingEntityId).toHaveBeenCalledWith({
        organization_id: ORG,
        store_id: STORE,
      });
    },
  );

  it.each(both_orders(row(SIBLING, true), row(ENTITY, false)))(
    'QUI-1235: la cuenta activa de otra entidad no tapa que la mía esté inactiva (%s)',
    async (_label, rows) => {
      await expect(build(rows).validate()).rejects.toMatchObject({
        errorCode: 'PROD_ACCOUNT_CODE_INACTIVE_001',
      });
    },
  );

  it('QUI-1235: una cuenta que solo existe en otra entidad no existe para la mía', async () => {
    await expect(build([row(SIBLING, true)]).validate()).rejects.toMatchObject({
      errorCode: 'PROD_ACCOUNT_CODE_NOT_FOUND_001',
    });
  });

  it('sin entidad contable todavía, solo valen las filas heredadas', async () => {
    await expect(build([row(null, true)], null).validate()).resolves.toBeUndefined();
    await expect(build([row(SIBLING, true)], null).validate()).rejects.toMatchObject({
      errorCode: 'PROD_ACCOUNT_CODE_NOT_FOUND_001',
    });
  });
});
