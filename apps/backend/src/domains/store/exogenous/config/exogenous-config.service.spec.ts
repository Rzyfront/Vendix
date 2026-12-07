import { VendixHttpException } from '@common/errors';
import { ExogenousConfigService } from './exogenous-config.service';

/**
 * FF1 · TF1.3 (R2 · DT-49, A1, RF2.1, RF4.1, RF0.2): copia de la empresa por
 * entidad fiscal (NIT) y año, creada desde la plantilla oficial de Vendix,
 * con historial de cambios y sin cruzar entidades ni años.
 */
const ORG_A = { organization_id: 1, accounting_entity_id: 10, user_id: 7 };
const ORG_B = { organization_id: 2, accounting_entity_id: 20, user_id: 8 };

const TEMPLATE_2027 = {
  id: 501,
  fiscal_year: 2027,
  format_code: '1001',
  version: 1,
  format_version: '10',
  name: 'Pagos o abonos en cuenta y retenciones practicadas',
  dian_resolution: 'Resolución DIAN 000162 del 31 de octubre de 2023',
  is_system: true,
  columns: [
    { code: 'pago_deducible', name: 'Pago o abono en cuenta deducible' },
    { code: 'ret_renta', name: 'Retención en la fuente practicada en renta' },
  ],
  concepts: [
    {
      concept_code: '5001',
      name: 'Salarios, prestaciones sociales y demás pagos laborales',
      default_source: 'ACCOUNTING',
      alternative_source: 'PAYROLL',
      default_rules: [
        { column_code: 'pago_deducible', account_pattern: '5105', match_type: 'PREFIX', exclude: false, movement: 'DEBIT' },
      ],
      sort_order: 0,
    },
    {
      concept_code: '5002',
      name: 'Honorarios',
      default_source: 'ACCOUNTING',
      alternative_source: null,
      default_rules: [
        { column_code: 'pago_deducible', account_pattern: '5110', match_type: 'PREFIX', exclude: false, movement: 'DEBIT' },
        { column_code: 'ret_renta', account_pattern: '236515', match_type: 'PREFIX', exclude: false, movement: 'CREDIT' },
      ],
      sort_order: 1,
    },
  ],
};

type Row = Record<string, any>;

/** Base en memoria con lo mínimo que usa el servicio. */
function makeDb() {
  const db = {
    configs: [] as Row[],
    rules: [] as Row[],
    audit: [] as Row[],
    templates: [TEMPLATE_2027] as Row[],
    users: [
      { id: 7, first_name: 'Laura', last_name: 'Gómez', username: 'lgomez' },
    ] as Row[],
  };
  let next_id = 1000;
  const matches = (row: Row, where: Row = {}) =>
    Object.entries(where).every(([k, v]) => row[k] === v);

  const prisma: any = {
    exogenous_format_templates: {
      findFirst: jest.fn(async ({ where }: any) => {
        const rows = db.templates
          .filter((t) => matches(t, where))
          .sort((a, b) => b.version - a.version);
        return rows[0] ?? null;
      }),
      findMany: jest.fn(async ({ where }: any) =>
        db.templates.filter((t) => matches(t, where)),
      ),
      update: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
    exogenous_configs: {
      findFirst: jest.fn(async ({ where }: any) => {
        const row = db.configs.find((c) => matches(c, where));
        if (!row) return null;
        const template = db.templates.find((t) => t.id === row.template_id);
        return { ...row, template };
      }),
      findMany: jest.fn(async ({ where }: any) =>
        db.configs.filter((c) => matches(c, where)),
      ),
      create: jest.fn(async ({ data }: any) => {
        if (
          db.configs.some(
            (c) =>
              c.accounting_entity_id === data.accounting_entity_id &&
              c.fiscal_year === data.fiscal_year &&
              c.format_code === data.format_code,
          )
        ) {
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        }
        // DEFAULT de la columna en la base (EXO-T0).
        const row = { id: ++next_id, minor_amount_basis: 'total_tercero', ...data };
        db.configs.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = db.configs.find((c) => c.id === where.id)!;
        if (data.version?.increment) row.version += data.version.increment;
        if (data.updated_by_user_id !== undefined)
          row.updated_by_user_id = data.updated_by_user_id;
        if (data.minor_amount_basis !== undefined)
          row.minor_amount_basis = data.minor_amount_basis;
        if (data.template_id !== undefined) row.template_id = data.template_id;
        return { ...row };
      }),
    },
    exogenous_config_rules: {
      findMany: jest.fn(async ({ where }: any) =>
        db.rules.filter((r) => matches(r, where)),
      ),
      createMany: jest.fn(async ({ data }: any) => {
        for (const r of data) db.rules.push({ id: ++next_id, ...r });
        return { count: data.length };
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        const before = db.rules.length;
        db.rules = db.rules.filter((r) => !matches(r, where));
        return { count: before - db.rules.length };
      }),
    },
    exogenous_config_audit: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: ++next_id, created_at: new Date(), ...data };
        db.audit.push(row);
        return row;
      }),
      findMany: jest.fn(async ({ where }: any) =>
        db.audit.filter((a) => matches(a, where)),
      ),
      update: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
    users: {
      findMany: jest.fn(async ({ where }: any) =>
        db.users.filter((u) => where.id.in.includes(u.id)),
      ),
    },
    $transaction: jest.fn(async (fn: (tx: any) => Promise<unknown>) => fn(prisma)),
  };
  return { db, prisma };
}

async function expectError(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toBeInstanceOf(VendixHttpException);
  await promise.catch((e: VendixHttpException) => {
    expect((e.getResponse() as any).error_code).toBe(code);
  });
}

describe('ExogenousConfigService (FF1 · TF1.3)', () => {
  let db: ReturnType<typeof makeDb>['db'];
  let prisma: any;
  let service: ExogenousConfigService;

  beforeEach(() => {
    ({ db, prisma } = makeDb());
    service = new ExogenousConfigService(prisma);
  });

  it('crea la copia 2027 desde la plantilla de Vendix con sus reglas y su historial', async () => {
    const config = await service.createFromTemplate(ORG_A, 2027, '1001');

    expect(config).toMatchObject({
      organization_id: 1,
      accounting_entity_id: 10,
      fiscal_year: 2027,
      format_code: '1001',
      template_id: 501,
      version: 1,
      created_by_user_id: 7,
    });
    expect(
      db.rules.map((r) => [r.concept_code, r.column_code, r.account_pattern, r.movement, r.source]),
    ).toEqual([
      ['5001', 'pago_deducible', '5105', 'DEBIT', 'ACCOUNTING'],
      ['5002', 'pago_deducible', '5110', 'DEBIT', 'ACCOUNTING'],
      ['5002', 'ret_renta', '236515', 'CREDIT', 'ACCOUNTING'],
    ]);
    expect(db.audit).toHaveLength(1);
    expect(db.audit[0]).toMatchObject({
      action: 'CREATE_FROM_TEMPLATE',
      config_version: 1,
      user_id: 7,
      organization_id: 1,
      accounting_entity_id: 10,
    });
    expect(db.audit[0].after.template).toEqual({
      version: 1,
      format_version: '10',
      dian_resolution: 'Resolución DIAN 000162 del 31 de octubre de 2023',
    });
  });

  it('sin plantilla publicada para el año → EXOGENOUS_TEMPLATE_NOT_FOUND y nada se escribe', async () => {
    await expectError(service.createFromTemplate(ORG_A, 2030, '1001'), 'EXOGENOUS_TEMPLATE_NOT_FOUND');
    expect(db.configs).toEqual([]);
    expect(db.audit).toEqual([]);
  });

  it('crear dos veces el mismo año y formato → EXOGENOUS_CONFIG_EXISTS', async () => {
    await service.createFromTemplate(ORG_A, 2027, '1001');
    await expectError(service.createFromTemplate(ORG_A, 2027, '1001'), 'EXOGENOUS_CONFIG_EXISTS');
    expect(db.configs).toHaveLength(1);
  });

  it('un cambio en un concepto sube la versión y deja antes/después en el historial', async () => {
    await service.createFromTemplate(ORG_A, 2027, '1001');

    await service.updateConcept(ORG_A, 2027, '1001', '5002', {
      rules: [
        { column_code: 'pago_deducible', account_pattern: '5110', match_type: 'PREFIX', movement: 'DEBIT' },
        { column_code: 'pago_deducible', account_pattern: '511095', match_type: 'EXACT', exclude: true, movement: 'DEBIT' },
      ],
    });

    expect(db.configs[0].version).toBe(2);
    expect(db.configs[0].updated_by_user_id).toBe(7);
    const rules_5002 = db.rules.filter((r) => r.concept_code === '5002');
    expect(rules_5002.map((r) => [r.account_pattern, r.match_type, r.exclude])).toEqual([
      ['5110', 'PREFIX', false],
      ['511095', 'EXACT', true],
    ]);
    // El otro concepto no se toca.
    expect(db.rules.filter((r) => r.concept_code === '5001')).toHaveLength(1);

    const change = db.audit.find((a) => a.action === 'UPDATE_CONCEPT')!;
    expect(change).toMatchObject({ concept_code: '5002', config_version: 2, user_id: 7 });
    expect(change.before.rules.map((r: Row) => r.account_pattern)).toEqual(['5110', '236515']);
    expect(change.after.rules.map((r: Row) => r.account_pattern)).toEqual(['5110', '511095']);

    const history = await service.getHistory(ORG_A, 2027, '1001');
    expect(history.map((h: Row) => h.action).sort()).toEqual(['CREATE_FROM_TEMPLATE', 'UPDATE_CONCEPT']);
  });

  it('EXO-T0: el tope se mide por defecto sobre el total del tercero y cambiarlo queda en el historial', async () => {
    await service.createFromTemplate(ORG_A, 2027, '1001');
    expect(db.configs[0].minor_amount_basis).toBe('total_tercero');

    await service.updateMinorAmountBasis(ORG_A, 2027, '1001', { minor_amount_basis: 'por_columna' });

    expect(db.configs[0]).toMatchObject({ minor_amount_basis: 'por_columna', version: 2, updated_by_user_id: 7 });
    expect(db.rules).toHaveLength(3);
    const change = db.audit.find((a) => a.action === 'UPDATE_MINOR_AMOUNT_BASIS')!;
    expect(change).toMatchObject({
      config_version: 2,
      user_id: 7,
      before: { minor_amount_basis: 'total_tercero' },
      after: { minor_amount_basis: 'por_columna' },
    });
    // Otra entidad no puede cambiar la configuración ajena.
    await expectError(
      service.updateMinorAmountBasis(ORG_B, 2027, '1001', { minor_amount_basis: 'total_tercero' }),
      'EXOGENOUS_CONFIG_NOT_FOUND',
    );
    expect(db.configs[0].minor_amount_basis).toBe('por_columna');
  });

  it('el historial dice quién cambió con su nombre, no con su id (RF4.1 · R9 · DT-68)', async () => {
    await service.createFromTemplate(ORG_A, 2027, '1001');
    await service.createFromTemplate({ ...ORG_A, accounting_entity_id: 11, user_id: null }, 2027, '1001');

    const history = await service.getHistory(ORG_A, 2027, '1001');
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ action: 'CREATE_FROM_TEMPLATE', user_name: 'Laura Gómez' });
    expect(prisma.users.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [7] } } }),
    );

    const anonymous = await service.getHistory({ ...ORG_A, accounting_entity_id: 11 }, 2027, '1001');
    expect(anonymous[0].user_name).toBeNull();
  });

  it('bloquea la configuración antes de leer y reemplazar las reglas (guardados simultáneos)', async () => {
    await service.createFromTemplate(ORG_A, 2027, '1001');
    const order: string[] = [];
    prisma.exogenous_configs.update.mockImplementationOnce(async (args: any) => {
      order.push('lock');
      const row = db.configs.find((c) => c.id === args.where.id)!;
      row.version += 1;
      return { ...row };
    });
    const find = prisma.exogenous_config_rules.findMany.getMockImplementation();
    prisma.exogenous_config_rules.findMany.mockImplementationOnce(async (args: any) => {
      order.push('read');
      return find!(args);
    });
    const del = prisma.exogenous_config_rules.deleteMany.getMockImplementation();
    prisma.exogenous_config_rules.deleteMany.mockImplementationOnce(async (args: any) => {
      order.push('delete');
      return del!(args);
    });

    await service.updateConcept(ORG_A, 2027, '1001', '5002', {
      rules: [{ column_code: 'pago_deducible', account_pattern: '5111', movement: 'DEBIT' }],
    });

    expect(order).toEqual(['lock', 'read', 'delete']);
  });

  it('cambiar 2027 no altera la copia 2026 de la misma entidad', async () => {
    db.templates.push({ ...TEMPLATE_2027, id: 401, fiscal_year: 2026 });
    await service.createFromTemplate(ORG_A, 2026, '1001');
    await service.createFromTemplate(ORG_A, 2027, '1001');
    const config_2026 = db.configs.find((c) => c.fiscal_year === 2026)!;
    const rules_2026 = JSON.stringify(db.rules.filter((r) => r.config_id === config_2026.id));

    await service.updateConcept(ORG_A, 2027, '1001', '5002', {
      rules: [{ column_code: 'pago_deducible', account_pattern: '5199', movement: 'DEBIT' }],
    });

    expect(config_2026.version).toBe(1);
    expect(JSON.stringify(db.rules.filter((r) => r.config_id === config_2026.id))).toBe(rules_2026);
  });

  it('otra entidad no ve ni edita la configuración ajena', async () => {
    await service.createFromTemplate(ORG_A, 2027, '1001');

    expect(await service.listConfigs(ORG_B, 2027)).toEqual([]);
    await expectError(service.getConfig(ORG_B, 2027, '1001'), 'EXOGENOUS_CONFIG_NOT_FOUND');
    await expectError(
      service.updateConcept(ORG_B, 2027, '1001', '5002', {
        rules: [{ column_code: 'pago_deducible', account_pattern: '5110', movement: 'DEBIT' }],
      }),
      'EXOGENOUS_CONFIG_NOT_FOUND',
    );
    await expectError(service.getHistory(ORG_B, 2027, '1001'), 'EXOGENOUS_CONFIG_NOT_FOUND');
    // Cada lectura filtra por organización y entidad fiscal.
    for (const call of prisma.exogenous_configs.findFirst.mock.calls) {
      expect(call[0].where).toEqual(
        expect.objectContaining({ organization_id: expect.any(Number), accounting_entity_id: expect.any(Number) }),
      );
    }
  });

  describe('fuente por concepto (RF1.2 · DT-51)', () => {
    beforeEach(() => service.createFromTemplate(ORG_A, 2027, '1001'));

    it('el concepto que admite nómina puede tomarla', async () => {
      await service.updateConcept(ORG_A, 2027, '1001', '5001', {
        rules: [{ column_code: 'pago_deducible', source: 'PAYROLL', source_field: 'total_earnings' }],
      });
      const rule = db.rules.find((r) => r.concept_code === '5001')!;
      expect(rule).toMatchObject({ source: 'PAYROLL', source_field: 'total_earnings', account_pattern: null, movement: null });
    });

    it('un concepto sin alternativa rechaza nómina y no cambia nada', async () => {
      const before = JSON.stringify(db.rules);
      await expectError(
        service.updateConcept(ORG_A, 2027, '1001', '5002', {
          rules: [{ column_code: 'pago_deducible', source: 'PAYROLL', source_field: 'total_earnings' }],
        }),
        'EXOGENOUS_RULE_INVALID',
      );
      expect(JSON.stringify(db.rules)).toBe(before);
      expect(db.configs[0].version).toBe(1);
    });

    it('con fuente contable exige cuenta y movimiento', async () => {
      await expectError(
        service.updateConcept(ORG_A, 2027, '1001', '5002', {
          rules: [{ column_code: 'pago_deducible', movement: 'DEBIT' }],
        }),
        'EXOGENOUS_RULE_INVALID',
      );
      await expectError(
        service.updateConcept(ORG_A, 2027, '1001', '5002', {
          rules: [{ column_code: 'pago_deducible', account_pattern: '5110' }],
        }),
        'EXOGENOUS_RULE_INVALID',
      );
    });

    it('columna fuera del formato o concepto fuera de la plantilla → error', async () => {
      await expectError(
        service.updateConcept(ORG_A, 2027, '1001', '5002', {
          rules: [{ column_code: 'inventada', account_pattern: '5110', movement: 'DEBIT' }],
        }),
        'EXOGENOUS_RULE_INVALID',
      );
      await expectError(
        service.updateConcept(ORG_A, 2027, '1001', '9999', { rules: [] }),
        'EXOGENOUS_CONCEPT_NOT_IN_TEMPLATE',
      );
    });
  });

  it('la plantilla de Vendix nunca se edita ni el historial se reescribe', async () => {
    await service.createFromTemplate(ORG_A, 2027, '1001');
    await service.updateConcept(ORG_A, 2027, '1001', '5002', {
      rules: [{ column_code: 'pago_deducible', account_pattern: '5110', movement: 'DEBIT' }],
    });
    for (const fn of ['update', 'updateMany', 'delete', 'deleteMany']) {
      expect(prisma.exogenous_format_templates[fn]).not.toHaveBeenCalled();
      expect(prisma.exogenous_config_audit[fn]).not.toHaveBeenCalled();
    }
  });

  it('lista las plantillas publicadas del año en su última versión, con resolución y versión', async () => {
    db.templates.push({ ...TEMPLATE_2027, id: 502, version: 2, format_version: '11' });
    const templates = await service.listTemplates(2027);
    expect(templates).toHaveLength(1);
    expect(templates[0]).toMatchObject({ format_code: '1001', version: 2, format_version: '11' });
  });

  describe('FF3 (QUI-1110): copiar entre años y restaurar por defecto', () => {
    const TEMPLATE_2028 = {
      ...TEMPLATE_2027,
      id: 601,
      fiscal_year: 2028,
      // 2028 retira la columna ret_renta y agrega el concepto 5003.
      columns: [{ code: 'pago_deducible', name: 'Pago o abono en cuenta deducible' }],
      concepts: [
        { ...TEMPLATE_2027.concepts[0], alternative_source: null },
        TEMPLATE_2027.concepts[1],
        {
          concept_code: '5003',
          name: 'Comisiones',
          default_source: 'ACCOUNTING',
          alternative_source: null,
          default_rules: [
            { column_code: 'pago_deducible', account_pattern: '5115', match_type: 'PREFIX', exclude: false, movement: 'DEBIT' },
          ],
          sort_order: 2,
        },
      ],
    };

    const rulesOf = (config_id: number) =>
      db.rules
        .filter((r) => r.config_id === config_id)
        .map((r) => [r.concept_code, r.column_code, r.source, r.account_pattern, r.movement, r.source_field]);

    beforeEach(async () => {
      db.templates.push(TEMPLATE_2028);
      await service.createFromTemplate(ORG_A, 2027, '1001');
      await service.updateConcept(ORG_A, 2027, '1001', '5001', {
        rules: [{ column_code: 'pago_deducible', source: 'PAYROLL', source_field: 'total_earnings' }],
      });
      await service.updateConcept(ORG_A, 2027, '1001', '5002', {
        rules: [
          { column_code: 'pago_deducible', account_pattern: '5110', movement: 'NET_DEBIT_CREDIT' },
          { column_code: 'ret_renta', account_pattern: '236515', movement: 'CREDIT' },
        ],
      });
      await service.updateMinorAmountBasis(ORG_A, 2027, '1001', { minor_amount_basis: 'por_columna' });
    });

    it('copia 2027 → 2028: crea la copia con las reglas del origen, deja rastro y omite lo que la plantilla nueva no admite', async () => {
      const source = db.configs.find((c) => c.fiscal_year === 2027)!;
      const source_rules = JSON.stringify(rulesOf(source.id));

      const result = await service.copyFromYear(ORG_A, 2028, 2027);

      const target = db.configs.find((c) => c.fiscal_year === 2028)!;
      expect(target).toMatchObject({
        organization_id: 1,
        accounting_entity_id: 10,
        format_code: '1001',
        template_id: 601,
        version: 1,
        minor_amount_basis: 'por_columna',
      });
      expect(rulesOf(target.id)).toEqual([
        ['5002', 'pago_deducible', 'ACCOUNTING', '5110', 'NET_DEBIT_CREDIT', null],
        ['5003', 'pago_deducible', 'ACCOUNTING', '5115', 'DEBIT', null],
      ]);
      expect(result.copied).toEqual([{ format_code: '1001', created: true, version: 1 }]);
      expect(result.skipped_rules).toEqual([
        expect.objectContaining({ format_code: '1001', concept_code: '5001', column_code: 'pago_deducible' }),
        expect.objectContaining({ format_code: '1001', concept_code: '5002', column_code: 'ret_renta' }),
      ]);
      // El origen no cambia.
      expect(JSON.stringify(rulesOf(source.id))).toBe(source_rules);
      expect(source.version).toBe(4);

      const audit = db.audit.find((a) => a.action === 'COPY_FROM_YEAR')!;
      expect(audit).toMatchObject({ config_id: target.id, config_version: 1, user_id: 7, before: null });
      expect(audit.after).toMatchObject({ source_year: 2027, minor_amount_basis: 'por_columna' });
      expect(audit.after.skipped_rules).toHaveLength(2);
      const history = await service.getHistory(ORG_A, 2028, '1001');
      expect(history.map((h: Row) => h.action)).toEqual(['COPY_FROM_YEAR']);
    });

    it('copiar sobre una configuración existente reemplaza sus reglas, sube la versión y guarda el antes', async () => {
      await service.createFromTemplate(ORG_A, 2028, '1001');
      const target = db.configs.find((c) => c.fiscal_year === 2028)!;

      const result = await service.copyFromYear(ORG_A, 2028, 2027);

      expect(result.copied).toEqual([{ format_code: '1001', created: false, version: 2 }]);
      expect(target.version).toBe(2);
      expect(target.minor_amount_basis).toBe('por_columna');
      expect(rulesOf(target.id).map((r) => r[3])).toEqual(['5110', '5115']);
      const audit = db.audit.find((a) => a.action === 'COPY_FROM_YEAR')!;
      expect(audit.before.minor_amount_basis).toBe('total_tercero');
      expect(audit.before.rules.map((r: Row) => r.account_pattern)).toEqual(['5105', '5110', '236515', '5115']);
    });

    it('copiar sobre una configuración anclada a una plantilla anterior la mueve a la última publicada', async () => {
      await service.createFromTemplate(ORG_A, 2028, '1001');
      const target = db.configs.find((c) => c.fiscal_year === 2028)!;
      expect(target.template_id).toBe(601);
      db.templates.push({ ...TEMPLATE_2028, id: 602, version: 2, format_version: '11' });

      await service.copyFromYear(ORG_A, 2028, 2027);

      expect(target.template_id).toBe(602);
      const audit = db.audit.find((a) => a.action === 'COPY_FROM_YEAR')!;
      expect(audit.after.template).toMatchObject({ version: 2, format_version: '11' });
    });

    it('año destino sin plantilla publicada → bloquea con mensaje claro y no escribe', async () => {
      const writes = db.audit.length;
      await expectError(service.copyFromYear(ORG_A, 2031, 2027), 'EXOGENOUS_TEMPLATE_NOT_FOUND');
      await service.copyFromYear(ORG_A, 2031, 2027).catch((e: VendixHttpException) => {
        expect((e.getResponse() as any).message).toContain('2031');
      });
      expect(db.audit).toHaveLength(writes);
      expect(db.configs.some((c) => c.fiscal_year === 2031)).toBe(false);
    });

    it('mismo año, u origen sin configuración, o de otra entidad → error y nada cambia', async () => {
      await expectError(service.copyFromYear(ORG_A, 2027, 2027), 'EXOGENOUS_COPY_SAME_YEAR');
      await expectError(service.copyFromYear(ORG_A, 2027, 2026), 'EXOGENOUS_COPY_SOURCE_EMPTY');
      await expectError(service.copyFromYear(ORG_B, 2028, 2027), 'EXOGENOUS_COPY_SOURCE_EMPTY');
      expect(db.configs.some((c) => c.fiscal_year === 2028)).toBe(false);
    });

    it('restaurar el formato vuelve a la última plantilla publicada y queda en el historial', async () => {
      db.templates.push({ ...TEMPLATE_2027, id: 502, version: 2, format_version: '11' });
      const config = db.configs.find((c) => c.fiscal_year === 2027)!;

      await service.restoreFormat(ORG_A, 2027, '1001');

      expect(config).toMatchObject({ version: 5, template_id: 502, minor_amount_basis: 'total_tercero' });
      expect(rulesOf(config.id)).toEqual([
        ['5001', 'pago_deducible', 'ACCOUNTING', '5105', 'DEBIT', null],
        ['5002', 'pago_deducible', 'ACCOUNTING', '5110', 'DEBIT', null],
        ['5002', 'ret_renta', 'ACCOUNTING', '236515', 'CREDIT', null],
      ]);
      const audit = db.audit.find((a) => a.action === 'RESTORE_FORMAT')!;
      expect(audit).toMatchObject({ config_version: 5, user_id: 7 });
      expect(audit.before).toMatchObject({ template_version: 1, minor_amount_basis: 'por_columna' });
      expect(audit.before.rules.map((r: Row) => r.movement)).toEqual([null, 'NET_DEBIT_CREDIT', 'CREDIT']);
      expect(audit.after.template).toMatchObject({ version: 2, format_version: '11' });
    });

    it('restaurar un concepto solo toca ese concepto y deja rastro', async () => {
      const config = db.configs.find((c) => c.fiscal_year === 2027)!;

      await service.restoreConcept(ORG_A, 2027, '1001', '5001');

      expect(rulesOf(config.id)).toEqual([
        ['5002', 'pago_deducible', 'ACCOUNTING', '5110', 'NET_DEBIT_CREDIT', null],
        ['5002', 'ret_renta', 'ACCOUNTING', '236515', 'CREDIT', null],
        ['5001', 'pago_deducible', 'ACCOUNTING', '5105', 'DEBIT', null],
      ]);
      const audit = db.audit.find((a) => a.action === 'RESTORE_CONCEPT')!;
      expect(audit).toMatchObject({ concept_code: '5001', config_version: 5 });
      expect(audit.before.rules[0]).toMatchObject({ source: 'PAYROLL', source_field: 'total_earnings' });
      await expectError(service.restoreConcept(ORG_A, 2027, '1001', '9999'), 'EXOGENOUS_CONCEPT_NOT_IN_TEMPLATE');
      await expectError(service.restoreFormat(ORG_B, 2027, '1001'), 'EXOGENOUS_CONFIG_NOT_FOUND');
    });
  });
});
