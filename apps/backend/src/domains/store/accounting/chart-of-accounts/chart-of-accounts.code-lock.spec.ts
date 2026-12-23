import { RequestContextService } from '../../../../common/context/request-context.service';
import { ChartOfAccountsService } from './chart-of-accounts.service';

/**
 * QUI-1112 (FQ7): el código de una cuenta con movimientos no se puede cambiar
 * (reescribiría en silencio libros, reportes y exógena). El nombre sí.
 */
const CTX = { organization_id: 1, store_id: 70, app_type: 'STORE_ADMIN' } as any;
const run = <T>(fn: () => Promise<T>) => RequestContextService.run(CTX, fn);

function build(entry_lines: number, expense_categories: Array<{ name: string }> = []) {
  const account = {
    id: 10,
    code: '130505',
    name: 'Clientes',
    level: 4,
    parent_id: 5,
    accounting_entity_id: 25,
    children: [],
  };
  const prisma: any = {
    chart_of_accounts: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.id === 10 ? account : null,
      ),
      update: jest.fn(async ({ data }: any) => ({ ...account, ...data })),
    },
    accounting_entry_lines: { count: jest.fn().mockResolvedValue(entry_lines) },
    accounting_account_mappings: { findMany: jest.fn().mockResolvedValue([]) },
    // r4 H1: renaming checks the entities that chose this account.
    withholding_concepts: { findMany: jest.fn().mockResolvedValue([]) },
    expense_categories: { findMany: jest.fn().mockResolvedValue(expense_categories) },
    categories: { findMany: jest.fn().mockResolvedValue([]) },
    fixed_asset_categories: { findMany: jest.fn().mockResolvedValue([]) },
    products: { count: jest.fn().mockResolvedValue(0) },
    product_variants: { count: jest.fn().mockResolvedValue(0) },
  };
  const fiscalScope: any = {
    resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 25 }),
  };
  return { service: new ChartOfAccountsService(prisma, fiscalScope, { getMappings: jest.fn().mockResolvedValue([]) } as any), prisma };
}

describe('ChartOfAccountsService · código bloqueado con movimientos (QUI-1112)', () => {
  it('cuenta con movimientos: cambiar el código → 409 ACC_ACCOUNT_CODE_LOCKED sin escribir', async () => {
    const { service, prisma } = build(3);
    const error: any = await run(() =>
      service.update(10, { code: '130599' } as any),
    ).catch((e) => e);
    expect(error.getStatus()).toBe(409);
    expect(JSON.stringify(error.getResponse())).toContain('ACC_ACCOUNT_CODE_LOCKED');
    expect(error.message).toContain('La cuenta 130505 ya tiene movimientos');
    expect(prisma.chart_of_accounts.update).not.toHaveBeenCalled();
  });

  it('cuenta con movimientos: cambiar solo el nombre sí se guarda', async () => {
    const { service, prisma } = build(3);
    await run(() => service.update(10, { name: 'Clientes nacionales' } as any));
    expect(prisma.chart_of_accounts.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 10 },
        data: expect.objectContaining({ name: 'Clientes nacionales' }),
      }),
    );
  });

  /**
   * r4 H1 — Como contador, si renombro una cuenta con movimientos que eligió
   * una categoría de gasto, el nombre se guarda y el aviso me dice que esa
   * categoría sigue contabilizando en ella.
   */
  it('cuenta con movimientos usada por una categoría de gasto: se renombra y avisa', async () => {
    const { service, prisma } = build(3, [{ name: 'Cartera comercial' }]);
    const result: any = await run(() =>
      service.update(10, { name: 'Clientes nacionales' } as any),
    );
    expect(prisma.chart_of_accounts.update).toHaveBeenCalled();
    expect(prisma.expense_categories.findMany.mock.calls[0][0].where).toEqual({ account_code: '130505' });
    expect(result.mapping_notice).toContain('categoría de gasto «Cartera comercial»');
    expect(result.mapping_notice).toContain('siguen contabilizando en ella');
  });

  it('mismo código reenviado (formulario completo) no se bloquea', async () => {
    const { service, prisma } = build(3);
    await run(() =>
      service.update(10, { code: '130505', name: 'Clientes' } as any),
    );
    expect(prisma.chart_of_accounts.update).toHaveBeenCalled();
  });

  it('cuenta sin movimientos: el código se puede cambiar', async () => {
    const { service, prisma } = build(0);
    await run(() => service.update(10, { code: '130599' } as any));
    expect(prisma.chart_of_accounts.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ code: '130599' }),
      }),
    );
  });
});
