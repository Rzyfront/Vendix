import { RequestContextService } from '../../../../common/context/request-context.service';
import { ChartOfAccountsService } from './chart-of-accounts.service';

/**
 * u3-09 · `importAccountsForEntity` (CONTRATO-CONTABLE §4b, aprobado por
 * Perla el 13-dic): el Importador universal crea las cuentas NUEVAS del plan
 * del cliente con el mismo planificador (`planAccountImport`) que la carga por
 * CSV del asistente, pero desde el worker, sin contexto de request y dentro de
 * la transacción del runner.
 *
 * Como contador que importa su plan de cuentas, quiero que el Importador cree
 * mis cuentas con las mismas validaciones que el asistente (padres antes que
 * hijos, todo o nada, códigos existentes omitidos) para que mi plan nunca
 * quede a medias.
 *
 * Y `importAccounts` (asistente) no cambia: delega en el método nuevo y
 * responde exactamente igual.
 */

const CTX = { organization_id: 1, store_id: 70, app_type: 'STORE_ADMIN' } as any;
const run = <T>(fn: () => Promise<T>) => RequestContextService.run(CTX, fn);

function build(existing: any[], entity: { organization_id: number } | null = { organization_id: 1 }) {
  let next_id = 100;
  const makeClient = () => ({
    chart_of_accounts: {
      findMany: jest.fn().mockResolvedValue(existing),
      create: jest.fn(async ({ data }: any) => ({ id: next_id++, ...data })),
    },
    accounting_entities: {
      findFirst: jest.fn().mockResolvedValue(entity),
    },
  });
  const tx: any = makeClient();
  const unscoped: any = { ...makeClient(), $transaction: jest.fn(async (fn: any) => fn(tx)) };
  const prisma: any = {
    chart_of_accounts: {
      findMany: jest.fn().mockResolvedValue(existing),
      create: jest.fn(),
    },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
    withoutScope: jest.fn(() => unscoped),
  };
  const fiscalScope: any = {
    resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 25 }),
  };
  const service = new ChartOfAccountsService(prisma, fiscalScope, { getMappings: jest.fn() } as any);
  return { service, prisma, tx, unscoped, fiscalScope };
}

const ROOT = { id: 7, code: '1', name: 'Activo', level: 1, accepts_entries: false, account_type: 'asset', nature: 'debit' };

describe('ChartOfAccountsService · importAccounts sin cambios (no regresión, u3-09)', () => {
  it('responde { created, skipped } con su propia transacción y el contexto del request', async () => {
    const { service, prisma, tx, unscoped } = build([ROOT]);
    const result = await run(() =>
      service.importAccounts({
        accounts: [
          { code: '110505', name: 'Caja general' },
          { code: '1', name: 'Activo' },
          { code: '11', name: 'Disponible' },
          { code: '1105', name: 'Caja' },
        ],
      }),
    );
    expect(result).toEqual({ created: 3, skipped: 1 });
    expect(prisma.chart_of_accounts.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(unscoped.accounting_entities.findFirst).not.toHaveBeenCalled();
    const data = tx.chart_of_accounts.create.mock.calls.map((c: any) => c[0].data);
    expect(data.map((d: any) => [d.code, d.parent_id, d.level, d.accepts_entries, d.nature])).toEqual([
      ['11', 7, 2, false, 'debit'],
      ['1105', 100, 3, false, 'debit'],
      ['110505', 101, 4, true, 'debit'],
    ]);
    expect(data[2]).toMatchObject({ organization_id: 1, accounting_entity_id: 25, is_active: true });
  });

  it('con una fila mala no escribe nada y lanza el mismo error por fila', async () => {
    const { service, prisma, tx } = build([]);
    const err: any = await run(() =>
      service.importAccounts({ accounts: [{ code: '1', name: 'Activo' }, { code: '1105', name: 'Caja', account_type: 'banana' }] }),
    ).catch((e) => e);
    expect(err.getStatus()).toBe(400);
    expect(JSON.stringify(err.getResponse())).toContain('no se importó ninguna cuenta');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.chart_of_accounts.create).not.toHaveBeenCalled();
  });
});

describe('ChartOfAccountsService · importAccountsForEntity (u3-09, worker sin request)', () => {
  it('con tx: lee y escribe en la tx del llamador, sin abrir otra, y devuelve los ids creados', async () => {
    const { service, prisma, tx, unscoped } = build([ROOT]);
    const result = await service.importAccountsForEntity(
      25,
      [
        { code: '11', name: 'Disponible', account_type: 'asset' },
        { code: '1105', name: 'Caja', account_type: 'asset', parent_code: '11' },
        { code: '1', name: 'Activo' },
      ],
      { tx },
    );
    expect(result).toEqual({
      created: 2,
      skipped: 1,
      created_accounts: [
        { id: 100, code: '11' },
        { id: 101, code: '1105' },
      ],
      skipped_codes: ['1'],
    });
    expect(tx.accounting_entities.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 25 } }),
    );
    expect(tx.chart_of_accounts.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { accounting_entity_id: 25 } }),
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(unscoped.$transaction).not.toHaveBeenCalled();
    expect(prisma.chart_of_accounts.findMany).not.toHaveBeenCalled();
    expect(tx.chart_of_accounts.create.mock.calls[1][0].data).toMatchObject({
      code: '1105',
      parent_id: 100,
      level: 3,
      organization_id: 1,
      accounting_entity_id: 25,
    });
  });

  it('una naturaleza explícita de la fila gana sobre la derivada (correctora 159240 bajo 1592)', async () => {
    const dep = { id: 9, code: '1592', name: 'Depreciación acumulada', level: 3, accepts_entries: false, account_type: 'asset', nature: 'credit' };
    const { service, tx } = build([dep]);
    await service.importAccountsForEntity(
      25,
      [
        { code: '159240', name: 'Muebles', account_type: 'asset', parent_code: '1592', nature: 'debit' },
        { code: '159245', name: 'Equipo', account_type: 'asset', parent_code: '1592' },
      ],
      { tx },
    );
    const data = tx.chart_of_accounts.create.mock.calls.map((c: any) => c[0].data);
    expect(data.map((d: any) => [d.code, d.nature])).toEqual([
      ['159240', 'debit'],
      ['159245', 'credit'],
    ]);
  });

  it('sin tx: abre su propia transacción con el cliente sin alcance', async () => {
    const { service, unscoped, tx } = build([ROOT]);
    const result = await service.importAccountsForEntity(25, [{ code: '11', name: 'Disponible' }]);
    expect(result.created).toBe(1);
    expect(unscoped.$transaction).toHaveBeenCalledTimes(1);
    expect(unscoped.chart_of_accounts.findMany).toHaveBeenCalledTimes(1);
    expect(tx.chart_of_accounts.create).toHaveBeenCalledTimes(1);
  });

  it('una entidad contable inexistente falla sin escribir', async () => {
    const { service, tx } = build([], null);
    await expect(
      service.importAccountsForEntity(404, [{ code: '1', name: 'Activo' }], { tx }),
    ).rejects.toThrow('La entidad contable 404 no existe');
    expect(tx.chart_of_accounts.create).not.toHaveBeenCalled();
  });

  it('con tx y organization_id: la entidad debe ser de esa organización; si no, falla sin escribir', async () => {
    const own = build([ROOT]);
    await own.service.importAccountsForEntity(25, [{ code: '11', name: 'Disponible' }], { tx: own.tx, organization_id: 1 });
    expect(own.tx.accounting_entities.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 25, organization_id: 1 } }),
    );
    expect(own.tx.chart_of_accounts.create.mock.calls[0][0].data).toMatchObject({ organization_id: 1, accounting_entity_id: 25 });

    const foreign = build([ROOT], null);
    await expect(
      foreign.service.importAccountsForEntity(25, [{ code: '11', name: 'Disponible' }], { tx: foreign.tx, organization_id: 2 }),
    ).rejects.toThrow('La entidad contable 25 no existe');
    expect(foreign.tx.chart_of_accounts.findMany).not.toHaveBeenCalled();
    expect(foreign.tx.chart_of_accounts.create).not.toHaveBeenCalled();
  });

  it('con errores de plan lanza el error por fila y no escribe', async () => {
    const { service, tx } = build([]);
    const err: any = await service
      .importAccountsForEntity(25, [{ code: '11A', name: 'X' }], { tx })
      .catch((e) => e);
    expect(err.getStatus()).toBe(400);
    expect(err.getResponse().details?.row_errors ?? err.getResponse().row_errors).toBeDefined();
    expect(tx.chart_of_accounts.create).not.toHaveBeenCalled();
  });
});
