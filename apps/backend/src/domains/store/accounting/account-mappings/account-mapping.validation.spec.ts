import { AccountMappingService } from './account-mapping.service';

/**
 * QUI-1112 (FQ7): un mapeo inválido se avisa antes de guardar. La cuenta debe
 * existir en el PUC de la contabilidad, estar activa y aceptar movimientos; si
 * una falla no se escribe nada y el mensaje nombra el concepto y la cuenta.
 */
const ACCOUNTS = [
  { id: 1, code: '130505', name: 'Clientes nacionales', is_active: true, accepts_entries: true },
  { id: 2, code: '13', name: 'Deudores', is_active: true, accepts_entries: false },
  { id: 3, code: '130510', name: 'Clientes viejos', is_active: false, accepts_entries: true },
  { id: 4, code: '413595', name: 'Otros ingresos', account_type: 'revenue', is_active: true, accepts_entries: true },
  { id: 8, code: '417505', name: 'Devoluciones en ventas', account_type: 'revenue', nature: 'debit', is_active: true, accepts_entries: true },
  { id: 9, code: '413510', name: 'Venta de mercancías', account_type: 'revenue', nature: 'credit', is_active: true, accepts_entries: true },
].map((a) => ({ ...a, accounting_entity_id: 25 as number | null }));
/** r9 H5: legacy organization rows without accounting entity. */
ACCOUNTS.push(
  { id: 5, code: '130520', name: 'Deudores varios heredados', is_active: true, accepts_entries: true, accounting_entity_id: null },
  { id: 6, code: '130505', name: 'Clientes heredados', is_active: true, accepts_entries: true, accounting_entity_id: null },
  { id: 7, code: '130515', name: 'Clientes de otra contabilidad', is_active: true, accepts_entries: true, accounting_entity_id: 99 },
);

function build() {
  const base = {
    accounting_account_mappings: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn((args: any) => ({ op: 'create', ...args })),
      update: jest.fn((args: any) => ({ op: 'update', ...args })),
    },
    $transaction: jest.fn(async (ops: any[]) => ops),
  };
  const prisma: any = {
    withoutScope: jest.fn().mockReturnValue(base),
    chart_of_accounts: {
      findMany: jest.fn(async ({ where }: any) =>
        ACCOUNTS.filter((a) => {
          if (where.id && !where.id.in.includes(a.id)) return false;
          if (where.code && !where.code.in.includes(a.code)) return false;
          if (where.OR) {
            return where.OR.some((c: any) => c.accounting_entity_id === a.accounting_entity_id);
          }
          return !('accounting_entity_id' in where) || where.accounting_entity_id === a.accounting_entity_id;
        }),
      ),
    },
  };
  const redis: any = { keys: jest.fn().mockResolvedValue([]), del: jest.fn() };
  const fiscalScope: any = {
    requireFiscalScope: jest.fn().mockResolvedValue('ORGANIZATION'),
    resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 25 }),
  };
  const service = new AccountMappingService(prisma, {} as any, redis, fiscalScope);
  return { service, prisma, base };
}

const KEY = 'invoice.validated.accounts_receivable';
// r13 H2: a member key writes the canonical row of its balance group.
const CANONICAL_KEY = 'payment.received.accounts_receivable';

describe('AccountMappingService · validación previa del mapeo (QUI-1112)', () => {
  it('guarda cuando la cuenta está activa y acepta movimientos', async () => {
    const { service, base } = build();
    await service.bulkUpsertMappings(1, [{ mapping_key: KEY, account_id: 1 }]);
    expect(base.$transaction).toHaveBeenCalledTimes(1);
    expect(base.accounting_account_mappings.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ mapping_key: CANONICAL_KEY, account_id: 1 }),
    });
  });

  it.each([
    ['de agrupación', 2, 'es de agrupación y no acepta movimientos'],
    ['inactiva', 3, 'está inactiva'],
    ['inexistente en el PUC', 99, 'no existe en el plan de cuentas'],
  ])('cuenta %s → 400 ACC_MAPPING_001 sin escribir nada', async (_c, account_id, text) => {
    const { service, base } = build();
    const error: any = await service
      .bulkUpsertMappings(1, [
        { mapping_key: 'invoice.validated.revenue', account_id: 1 },
        { mapping_key: KEY, account_id },
      ])
      .catch((e) => e);
    expect(error.getStatus()).toBe(400);
    expect(JSON.stringify(error.getResponse())).toContain('ACC_MAPPING_001');
    expect(error.message).toContain(text);
    expect(error.message).toContain('No se guardó ningún cambio');
    // Names the concept, never the internal id.
    expect(error.message).toContain('Cuentas por Cobrar');
    expect(error.message).not.toMatch(/\b99\b/);
    expect(base.$transaction).not.toHaveBeenCalled();
    expect(base.accounting_account_mappings.create).not.toHaveBeenCalled();
  });

  /**
   * r9 H5 — Como contador con un plan heredado, quiero guardar en Mapeos la
   * auxiliar sin entidad que la pantalla me ofrece (el motor la acepta), pero
   * no una heredada cuyo código ya tiene cuenta propia en esta contabilidad
   * (el motor contabilizaría en la otra) ni una de otra contabilidad.
   */
  it('r9 H5: una auxiliar heredada sin entidad se guarda como la ofrece la pantalla', async () => {
    const { service, base } = build();
    await service.bulkUpsertMappings(1, [{ mapping_key: KEY, account_id: 5 }]);
    expect(base.$transaction).toHaveBeenCalledTimes(1);
    expect(base.accounting_account_mappings.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ mapping_key: CANONICAL_KEY, account_id: 5 }),
    });
  });

  it.each([
    ['heredada con el código ya propio de la contabilidad', 6],
    ['de otra contabilidad', 7],
  ])('r9 H5: cuenta %s → 400 sin escribir nada', async (_c, account_id) => {
    const { service, base } = build();
    const error: any = await service
      .bulkUpsertMappings(1, [{ mapping_key: KEY, account_id }])
      .catch((e) => e);
    expect(error.getStatus()).toBe(400);
    expect(error.message).toContain('no existe en el plan de cuentas');
    expect(base.$transaction).not.toHaveBeenCalled();
  });

  /**
   * r4 H3 — la regla de tipo (D6) es la misma función en tienda, organización
   * y plataforma: un ingreso como cuenta por cobrar no se guarda.
   */
  it('r4 H3: cuenta de tipo contrario al concepto → 400 con el motivo de tipo', async () => {
    const { service, base } = build();
    const error: any = await service
      .bulkUpsertMappings(1, [{ mapping_key: KEY, account_id: 4 }])
      .catch((e) => e);
    expect(error.getStatus()).toBe(400);
    expect(error.message).toContain('413595 Otros ingresos es de tipo ingreso y este concepto necesita una cuenta de activo');
    expect(base.$transaction).not.toHaveBeenCalled();
  });

  /** r14 H3 — CONTRATO §2: la naturaleza del significado también rige lo que elige el comercio. */
  it('r14 H3: cuenta de naturaleza contraria al concepto → 400 con el motivo de naturaleza', async () => {
    const { service, base } = build();
    const error: any = await service
      .bulkUpsertMappings(1, [{ mapping_key: 'invoice.validated.revenue', account_id: 8 }])
      .catch((e) => e);
    expect(error.getStatus()).toBe(400);
    expect(error.message).toContain('417505 Devoluciones en ventas tiene naturaleza débito y este concepto necesita una cuenta de naturaleza crédito');
    expect(base.$transaction).not.toHaveBeenCalled();
  });

  it('r14 H3: la correctora donde el concepto ES correctora y la de naturaleza correcta se guardan', async () => {
    const a = build();
    await a.service.bulkUpsertMappings(1, [{ mapping_key: 'refund.completed.revenue', account_id: 8 }]);
    expect(a.base.$transaction).toHaveBeenCalledTimes(1);
    const b = build();
    await b.service.bulkUpsertMappings(1, [{ mapping_key: 'invoice.validated.revenue', account_id: 9 }]);
    expect(b.base.$transaction).toHaveBeenCalledTimes(1);
  });

  it('upsertMapping individual aplica la misma validación', async () => {
    const { service, base } = build();
    const error: any = await service.upsertMapping(1, KEY, 2).catch((e) => e);
    expect(error.getStatus()).toBe(400);
    expect(error.message).toContain('13 Deudores es de agrupación');
    expect(base.accounting_account_mappings.create).not.toHaveBeenCalled();
  });

  it('concepto inexistente → 400 ACC_MAPPING_002 en español', async () => {
    const { service } = build();
    const error: any = await service
      .bulkUpsertMappings(1, [{ mapping_key: 'no.existe', account_id: 1 }])
      .catch((e) => e);
    expect(error.getStatus()).toBe(400);
    expect(JSON.stringify(error.getResponse())).toContain('ACC_MAPPING_002');
    expect(error.message).toContain('no existen en el catálogo');
  });
});
