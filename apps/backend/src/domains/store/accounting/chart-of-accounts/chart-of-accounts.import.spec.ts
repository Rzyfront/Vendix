import { BadRequestException } from '@nestjs/common';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ChartOfAccountsService } from './chart-of-accounts.service';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../../../../common/services/data/default-account-mappings.data';
import { natureForAccount } from './dto/create-account.dto';
import { getColombiaPucAccounts } from '../../../../common/services/data/colombia-puc.data';

/**
 * S13 — Como contador con un plan propio, quiero importar mi PUC por CSV en
 * el asistente (code, name, account_type, parent_code) y que, si edito una
 * cuenta que usa un concepto, se me diga cuáles conceptos la usan.
 */
const CTX = { organization_id: 1, store_id: 70, app_type: 'STORE_ADMIN' } as any;
const run = <T>(fn: () => Promise<T>) => RequestContextService.run(CTX, fn);

/**
 * Entry of `AccountMappingService.getMappings` (the single reader): the
 * configured code/account of a key in the scope the engine reads.
 */
const mapped = (mapping_key: string, account_code: string, extra: Record<string, unknown> = {}) => ({
  mapping_key,
  account_code,
  ...extra,
});

function build(
  accounts: any[],
  mappings: any[] = [],
  users: Record<string, any[]> = {},
  getMappings: jest.Mock = jest.fn().mockResolvedValue(
    Object.entries(DEFAULT_ACCOUNT_MAPPINGS).map(([key, d]) => mapped(key, d.code)),
  ),
) {
  const named = (model: string) => ({
    findMany: jest.fn(async () => users[model] ?? []),
    count: jest.fn(async () => (users[model] ?? []).length),
  });
  const prisma: any = {
    withholding_concepts: named('withholding_concepts'),
    expense_categories: named('expense_categories'),
    categories: named('categories'),
    fixed_asset_categories: named('fixed_asset_categories'),
    products: named('products'),
    product_variants: named('product_variants'),
    chart_of_accounts: {
      findFirst: jest.fn(async ({ where }: any) =>
        accounts.find(
          (a) =>
            (where.id === undefined || a.id === where.id) &&
            (where.code === undefined || a.code === where.code),
        ) ?? null,
      ),
      create: jest.fn(async ({ data }: any) => ({ id: 99, ...data })),
      update: jest.fn(async ({ data }: any) => ({ ...accounts[0], ...data })),
    },
    accounting_entry_lines: { count: jest.fn().mockResolvedValue(0) },
  };
  const fiscalScope: any = {
    resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 25 }),
  };
  const accountMappings: any = { getMappings };
  return { service: new ChartOfAccountsService(prisma, fiscalScope, accountMappings), prisma, getMappings };
}

const group = { id: 5, code: '1105', name: 'Caja', level: 3, accepts_entries: false };

describe('ChartOfAccountsService · importación CSV del PUC (S13)', () => {
  it('crea con el padre por código, nivel + 1 y naturaleza derivada del tipo', async () => {
    const { service, prisma } = build([group]);
    await run(() =>
      service.create({ code: '110505', name: 'Caja general', account_type: 'asset', parent_code: '1105', accepts_entries: true } as any),
    );
    const data = prisma.chart_of_accounts.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ parent_id: 5, level: 4, nature: 'debit', accepts_entries: true });
    expect(data.parent_code).toBeUndefined();
  });

  it('naturaleza crédito para pasivo, patrimonio e ingreso', async () => {
    for (const account_type of ['liability', 'equity', 'revenue']) {
      const { service, prisma } = build([]);
      await run(() => service.create({ code: '9', name: 'X', account_type } as any));
      expect(prisma.chart_of_accounts.create.mock.calls[0][0].data.nature).toBe('credit');
    }
  });

  it('rechaza un padre que no existe, que no es prefijo o que recibe movimientos', async () => {
    const missing: any = await run(() =>
      build([]).service.create({ code: '110505', name: 'C', account_type: 'asset', parent_code: '1105' } as any),
    ).catch((e) => e);
    expect(missing.getResponse().message).toBe(
      'La cuenta padre 1105 no existe en el plan de cuentas: impórtala antes que 110505.',
    );

    const prefix: any = await run(() =>
      build([group]).service.create({ code: '120505', name: 'C', account_type: 'asset', parent_code: '1105' } as any),
    ).catch((e) => e);
    expect(prefix.getResponse().message).toContain('el código de una subcuenta empieza por el de su cuenta padre');
    // r8 H16: a validation error of the parent is 400, not «not found» (404).
    expect(prefix.getStatus()).toBe(400);

    const postable: any = await run(() =>
      build([{ ...group, code: '110505', name: 'Caja general', accepts_entries: true }]).service.create(
        { code: '11050501', name: 'C', account_type: 'asset', parent_code: '110505' } as any,
      ),
    ).catch((e) => e);
    expect(postable.getResponse().message).toBe(
      'La cuenta padre 110505 (Caja general) recibe movimientos: una cuenta auxiliar no puede tener subcuentas.',
    );
    expect(postable.getStatus()).toBe(400);
  });
});

/**
 * r2 H1 — Como contador que importa su plan por CSV (sin columna de
 * naturaleza), quiero que las cuentas correctoras (depreciación acumulada,
 * IVA descontable, devoluciones en ventas…) queden con su naturaleza PUC y no
 * con la de su clase, para que las compras con IVA, la depreciación, las
 * devoluciones y los descuentos se contabilicen en su cuenta y no en
 * Partidas por Clasificar.
 */
describe('natureForAccount · naturaleza PUC de una cuenta importada (r2 H1)', () => {
  it('deriva la naturaleza de TODAS las cuentas del PUC de Vendix desde nombre, tipo y padre', () => {
    const puc = getColombiaPucAccounts();
    const byCode = new Map(puc.map((a) => [a.code, a]));
    const wrong = puc
      .filter((a) => {
        const parent = a.parent_code ? byCode.get(a.parent_code) : null;
        return natureForAccount({ name: a.name, account_type: a.account_type, parent }) !== a.nature;
      })
      .map((a) => `${a.code} ${a.name}`);
    expect(wrong).toEqual([]);
  });

  it('correctoras de un plan Decreto 2650 sin marcas (CR)/(DB)', () => {
    const cases: Array<[string, string, string]> = [
      ['Depreciación acumulada', 'asset', 'credit'],
      ['Amortización acumulada', 'asset', 'credit'],
      ['Agotamiento acumulado', 'asset', 'credit'],
      ['Provisiones', 'asset', 'credit'],
      ['IVA descontable por compras', 'liability', 'debit'],
      ['Devoluciones en ventas', 'revenue', 'debit'],
      ['Devoluciones en compras', 'expense', 'credit'],
      ['Pérdidas acumuladas', 'equity', 'debit'],
      ['Provisiones', 'expense', 'debit'],
      ['Impuesto sobre las ventas por pagar', 'liability', 'credit'],
    ];
    for (const [name, account_type, nature] of cases) {
      expect([name, account_type, natureForAccount({ name, account_type })]).toEqual([name, account_type, nature]);
    }
  });

  it('una subcuenta sin concepto propio hereda la naturaleza de su padre del mismo tipo', () => {
    const parent = { account_type: 'asset', nature: 'credit' };
    expect(natureForAccount({ name: 'Maquinaria y equipo', account_type: 'asset', parent })).toBe('credit');
    expect(natureForAccount({ name: 'Maquinaria y equipo', account_type: 'expense', parent })).toBe('debit');
  });

  it('el servicio la usa al crear por CSV: 159210 bajo 1592 queda crédito', async () => {
    const dep = { id: 6, code: '1592', name: 'Depreciación acumulada', account_type: 'asset', nature: 'credit', level: 3, accepts_entries: false };
    const { service, prisma } = build([dep]);
    await run(() =>
      service.create({ code: '159210', name: 'Maquinaria y equipo', account_type: 'asset', parent_code: '1592', accepts_entries: true } as any),
    );
    expect(prisma.chart_of_accounts.create.mock.calls[0][0].data).toMatchObject({ parent_id: 6, nature: 'credit' });
  });

  it('una naturaleza enviada explícitamente gana sobre la derivada', async () => {
    const { service, prisma } = build([]);
    await run(() => service.create({ code: '9', name: 'Devoluciones en ventas', account_type: 'revenue', nature: 'credit' } as any));
    expect(prisma.chart_of_accounts.create.mock.calls[0][0].data.nature).toBe('credit');
  });
});

describe('ChartOfAccountsService · aviso al editar una cuenta usada por un concepto (S13)', () => {
  const caja = {
    id: 10, code: '110505', name: 'Caja general', account_type: 'asset', nature: 'debit',
    level: 4, parent_id: 5, accounting_entity_id: 25, children: [],
  };

  it('cambiar el nombre de una cuenta del sistema devuelve los conceptos afectados', async () => {
    const { service, prisma } = build([caja]);
    const result: any = await run(() => service.update(10, { name: 'Caja menor' } as any));
    expect(prisma.chart_of_accounts.update).toHaveBeenCalled();
    expect(result.mapping_notice).toContain('La cuenta 110505 la usan estos conceptos:');
    expect(result.mapping_notice).toContain('Partidas por Clasificar');
    expect(result.mapping_notice).not.toContain('289590');
    expect(result.mapping_notice).not.toContain('parent_code');
  });

  it('sin conceptos que la usen o sin cambio de significado no hay aviso', async () => {
    const other = { ...caja, id: 11, code: '110595' };
    const { service } = build([other]);
    expect((await run(() => service.update(11, { name: 'Otra' } as any)) as any).mapping_notice).toBeUndefined();

    const same = build([caja]);
    expect((await run(() => same.service.update(10, { is_active: true } as any)) as any).mapping_notice).toBeUndefined();
    expect(same.getMappings).not.toHaveBeenCalled();
  });

  /**
   * r3 H7 — Como contador, si renombro una cuenta que eligió una categoría de
   * gasto, un concepto de retención, una categoría de producto o de activo, o
   * un producto, el aviso me dice cuáles la usan: esas elecciones siguen
   * contabilizando en ella y debo revisarlas.
   */
  it('r3 H7: el aviso incluye conceptos de retención, categorías y productos que usan la cuenta', async () => {
    const other = { ...caja, id: 12, code: '236540', name: 'Arrendamientos' };
    const { service, prisma } = build([other], [], {
      withholding_concepts: [{ name: 'Arriendo de locales' }],
      expense_categories: [{ name: 'Arriendo' }],
      fixed_asset_categories: [{ name: 'Locales' }],
      products: [{ id: 1 }, { id: 2 }],
    });
    const result: any = await run(() => service.update(12, { name: 'Honorarios' } as any));
    expect(result.mapping_notice).toContain('concepto de retención «Arriendo de locales»');
    expect(result.mapping_notice).toContain('categoría de gasto «Arriendo»');
    expect(result.mapping_notice).toContain('categoría de activo fijo «Locales»');
    expect(result.mapping_notice).toContain('2 productos');
    expect(result.mapping_notice).toContain('siguen contabilizando en ella');
    expect(prisma.withholding_concepts.findMany.mock.calls[0][0].where).toEqual({ account_code: '236540' });
  });

  it('un mapeo explícito a la cuenta también cuenta; un default sobrescrito no', async () => {
    // getMappings already resolved the scope: payment.received.cash points to
    // account 10 (explicit row), the other keys keep their defaults.
    const { service } = build(
      [{ ...caja, code: '110595' }],
      [],
      {},
      jest.fn().mockResolvedValue([
        mapped('payment.received.cash', '110595', { account_id: 10 }),
        mapped('payment.received.card', '111005'),
      ]),
    );
    const result: any = await run(() => service.update(10, { name: 'Caja POS' } as any));
    expect(result.mapping_notice).toContain('La cuenta 110595 la usan este concepto:');
  });

  /**
   * H4 (r13) — Como contador, el aviso al renombrar una cuenta sale del lector
   * único de mapeos con el ámbito de la petición (tienda o organización según
   * el ámbito fiscal), sin filtro propio: lo que el motor contabiliza ahí
   * aparece, también los equivalentes.
   */
  it('H4: lee con el lector único (organización de la petición, tienda por contexto) y cuenta los equivalentes que el motor usa', async () => {
    const getMappings = jest.fn().mockResolvedValue([
      mapped('payment.received.cash', '110505'),
      mapped('sales.revenue', '413500', { effective_account_code: '110505' }),
      mapped('payment.received.card', '111005'),
    ]);
    const { service } = build([caja], [], {}, getMappings);
    const result: any = await run(() => service.update(10, { name: 'Caja menor' } as any));
    expect(getMappings).toHaveBeenCalledTimes(1);
    expect(getMappings).toHaveBeenCalledWith(1);
    expect(result.mapping_notice).toContain('La cuenta 110505 la usan estos conceptos:');
    expect(result.mapping_notice).not.toContain('y 1 más');
  });

  it('H4: con contabilidad por tienda y sin tienda elegida avisa que depende de cada tienda (no calla ni inventa)', async () => {
    const getMappings = jest.fn().mockRejectedValue(new BadRequestException('Elige la tienda'));
    const { service } = build([caja], [], {}, getMappings);
    const result: any = await run(() => service.update(10, { name: 'Caja menor' } as any));
    expect(result.mapping_notice).toContain('depende de cada tienda');
  });

  it('H4: un error distinto no se traga', async () => {
    const getMappings = jest.fn().mockRejectedValue(new Error('db down'));
    const { service } = build([caja], [], {}, getMappings);
    await expect(run(() => service.update(10, { name: 'Caja menor' } as any))).rejects.toThrow('db down');
  });
});

/**
 * r3 H2 — Como contador, importar mi plan por CSV es todo o nada: con una
 * fila mala no se crea ninguna cuenta y veo cada error por fila; sin errores,
 * se crea todo en una transacción y reintentar no choca con lo que ya está.
 */
describe('ChartOfAccountsService · importación en lote (r3 H2)', () => {
  function buildBatch(existing: any[]) {
    let next_id = 100;
    const tx: any = {
      chart_of_accounts: {
        create: jest.fn(async ({ data }: any) => ({ id: next_id++, ...data })),
      },
    };
    const prisma: any = {
      chart_of_accounts: {
        findMany: jest.fn().mockResolvedValue(existing),
        create: jest.fn(),
      },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const fiscalScope: any = {
      resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 25 }),
    };
    return { service: new ChartOfAccountsService(prisma, fiscalScope, { getMappings: jest.fn() } as any), prisma, tx };
  }

  it('con una fila mala no escribe nada y devuelve los errores por fila', async () => {
    const { service, prisma, tx } = buildBatch([]);
    const err: any = await run(() =>
      service.importAccounts({
        accounts: [
          { code: '1', name: 'Activo' },
          { code: '1105', name: 'Caja', account_type: 'banana' },
        ],
      }),
    ).catch((e) => e);
    expect(err.getStatus()).toBe(400);
    const body = err.getResponse();
    expect(JSON.stringify(body)).toContain('no se importó ninguna cuenta');
    expect(JSON.stringify(body)).toContain('«banana»');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.chart_of_accounts.create).not.toHaveBeenCalled();
    expect(prisma.chart_of_accounts.create).not.toHaveBeenCalled();
  });

  it('crea todo en una transacción con el id del padre recién creado y salta lo existente', async () => {
    const existing = [{ id: 7, code: '1', name: 'Activo', level: 1, accepts_entries: false, account_type: 'asset', nature: 'debit' }];
    const { service, prisma, tx } = buildBatch(existing);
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
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    const data = tx.chart_of_accounts.create.mock.calls.map((c: any) => c[0].data);
    expect(data.map((d: any) => [d.code, d.parent_id, d.level, d.accepts_entries])).toEqual([
      ['11', 7, 2, false],
      ['1105', 100, 3, false],
      ['110505', 101, 4, true],
    ]);
    expect(data[2]).toMatchObject({ organization_id: 1, accounting_entity_id: 25, account_type: 'asset', nature: 'debit' });
  });
});
