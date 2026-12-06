import { readFileSync } from 'fs';
import { join } from 'path';
import { ExogenousConfigService } from '../config/exogenous-config.service';
import { ExogenousEngineService } from './exogenous-engine.service';
import { computeNitDv } from '@common/utils/nit.util';
import { computeExogenousFormat, movementAmount } from './exogenous-engine';
import type { EngineFormat } from './exogenous-engine.types';
import {
  CTX,
  EMPLOYEE_DOC,
  ENTITY,
  NIT_A,
  NIT_B,
  ORG,
  OTHER_ENTITY,
  buildLedger,
  createFakeExogenousDb,
} from '../../../../testing/exogenous-ledger.fixture';

/**
 * FF2 · TF2.1 (R1, R4 · RF1.1, RF1.2, RF0.2): el motor calcula desde el libro.
 *
 * Libro de prueba (ver fixture): tercero A (NIT 900123456) con honorarios
 * 5110 por 1.000.000 y retención 236515 por 110.000; tercero B (CC
 * 1020304050) con 500.000; 300.000 en 511095 excluido; C 60.000 y D 40.000
 * por debajo del tope de 100.000; más asientos que no deben contar (borrador,
 * 2025, otra entidad, otra organización) y nómina de 2.000.000.
 */
describe('ExogenousEngineService (TF2.1)', () => {
  const build = (options = {}) => {
    const db = createFakeExogenousDb(buildLedger(options));
    const config_service = new ExogenousConfigService(db.client);
    return { db, engine: new ExogenousEngineService(db.client, config_service) };
  };

  const row = (rows: any[], concept: string, nit: string) =>
    rows.find((r) => r.concept_code === concept && r.third_party.nit === nit);

  it('5002 suma por tercero los débitos de 5110* y respeta la exclusión de 511095', async () => {
    const { engine } = build();
    const { result } = await engine.compute(CTX, 2026, '1001');

    const a = row(result.rows, '5002', NIT_A);
    const b = row(result.rows, '5002', NIT_B);
    // 300.000 de 511095 están excluidos; borrador, 2025 y otra entidad no entran.
    expect(a.cells).toEqual({ pago_deducible: 1_000_000, ret_renta: 110_000 });
    expect(b.cells).toEqual({ pago_deducible: 500_000 });
    expect(a.lines.pago_deducible.map((l: any) => l.account_code)).toEqual(['511025']);
    expect(a.lines.pago_deducible[0]).toMatchObject({
      document: 'GA-1001',
      entry_number: 'CE-0001',
      amount: 1_000_000,
    });
  });

  it('la cuantía menor al tope de la plantilla cae en el NIT genérico', async () => {
    const { engine } = build();
    const { result } = await engine.compute(CTX, 2026, '1001');

    const generic = row(result.rows, '5002', '222222222');
    expect(generic.third_party).toMatchObject({
      name: 'Cuantías menores',
      is_generic: true,
      document_type: '43',
    });
    expect(generic.cells).toEqual({ pago_deducible: 100_000 });
    expect(generic.lines.pago_deducible.map((l: any) => l.amount)).toEqual([60_000, 40_000]);
    expect(row(result.rows, '5002', '79000001')).toBeUndefined();
    expect(row(result.rows, '5002', '79000002')).toBeUndefined();
  });

  it('la fuente «Nómina» toma la nómina aprobada de la misma entidad', async () => {
    const { engine } = build();
    const { result } = await engine.compute(CTX, 2026, '1001');

    const employee = row(result.rows, '5001', EMPLOYEE_DOC);
    expect(employee.cells).toEqual({ pago_deducible: 2_000_000 });
    expect(employee.lines.pago_deducible[0]).toMatchObject({
      origin: 'PAYROLL',
      document: 'NOM-800',
    });
    // La nómina de la otra entidad (9.000.000) y la de borrador no entran.
    expect(result.rows.filter((r) => r.concept_code === '5001')).toHaveLength(1);
  });

  it('un dato que la nómina no trae no se calcula: queda señalado', async () => {
    const { engine } = build({
      rules: [
        { concept_code: '5001', column_code: 'pago_deducible', source: 'PAYROLL', source_field: 'cesantias_pagadas' },
      ],
    });
    const { result } = await engine.compute(CTX, 2026, '1001');
    expect(result.missing_payroll_fields).toEqual([
      { concept_code: '5001', source_field: 'cesantias_pagadas' },
    ]);
    expect(result.rows).toHaveLength(0);
  });

  it('otra entidad fiscal no entra: ni sus líneas, ni su nómina, ni su configuración', async () => {
    const { db, engine } = build();
    const { result } = await engine.compute(CTX, 2026, '1001');

    const total = result.rows.reduce(
      (sum, r) => sum + Object.values(r.cells).reduce((a, b) => a + b, 0),
      0,
    );
    // 1.000.000 + 110.000 + 500.000 + 100.000 + 2.000.000 (nómina)
    expect(total).toBe(3_710_000);
    expect(result.mismatches).toEqual([]);

    const line_query = db.client.accounting_entry_lines.findMany.mock.calls[0][0];
    expect(line_query.where.entry).toMatchObject({
      organization_id: ORG,
      accounting_entity_id: ENTITY,
      status: 'posted',
    });
    const payroll_query = db.client.payroll_items.findMany.mock.calls[0][0];
    expect(payroll_query.where).toMatchObject({
      accounting_entity_id: ENTITY,
      payroll_run: { organization_id: ORG, accounting_entity_id: ENTITY },
    });

    // La otra entidad calcula con su propia configuración (regla «5» crédito).
    const other = await engine.compute(
      { organization_id: ORG, accounting_entity_id: OTHER_ENTITY },
      2026,
      '1001',
    );
    expect(other.result.rows).toEqual([]);
  });

  it('nunca usa withoutScope()', () => {
    for (const file of ['exogenous-engine.service.ts', 'exogenous-validation.service.ts', 'exogenous-preview.service.ts']) {
      const code = readFileSync(join(__dirname, file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      expect(code).not.toMatch(/withoutScope/);
    }
  });

  it('los formatos bloqueados del generador viejo siguen bloqueados (R7)', async () => {
    const { engine } = build();
    for (const code of ['1005', '1006', '1008', '1009']) {
      await expect(engine.compute(CTX, 2026, code)).rejects.toMatchObject({
        errorCode: 'EXOGENOUS_FORMAT_UNAVAILABLE',
      });
    }
  });
});

describe('computeExogenousFormat · tipos de movimiento (RF1.1)', () => {
  const amounts = { debit: 300, credit: 100, nature: 'debit' as const };

  it('débito, crédito y netos toman solo el año; el saldo a corte acumula', () => {
    expect(movementAmount('DEBIT', amounts, true)).toBe(300);
    expect(movementAmount('CREDIT', amounts, true)).toBe(100);
    expect(movementAmount('NET_DEBIT_CREDIT', amounts, true)).toBe(200);
    expect(movementAmount('NET_CREDIT_DEBIT', amounts, true)).toBe(-200);
    expect(movementAmount('DEBIT', amounts, false)).toBe(0);
    expect(movementAmount('BALANCE_AT_CUTOFF', amounts, false)).toBe(200);
    expect(
      movementAmount('BALANCE_AT_CUTOFF', { debit: 100, credit: 400, nature: 'credit' }, false),
    ).toBe(300);
  });

  it('el saldo a corte suma el saldo anterior y cuadra con el balance de prueba', () => {
    const format: EngineFormat = {
      fiscal_year: 2026,
      format_code: '1009',
      name: 'Saldos por pagar',
      format_version: '7',
      dian_resolution: 'Res',
      config_version: 1,
      columns: [{ code: 'saldo', name: 'Saldo' }],
      concepts: [{ concept_code: '2201', name: 'Proveedores' }],
      rules: [
        { concept_code: '2201', column_code: 'saldo', source: 'ACCOUNTING', account_pattern: '2205', match_type: 'PREFIX', exclude: false, movement: 'BALANCE_AT_CUTOFF', source_field: null },
      ],
      minor_amount_threshold: null,
      generic_nit: null,
    };
    const line = (date: string, debit: number, credit: number) => ({
      line_id: 1, entry_number: 'X', entry_date: new Date(date), entry_description: null, line_description: null,
      source_document_type: null, source_reference: null, account_code: '220505', account_name: 'Proveedores',
      account_nature: 'credit' as const, debit, credit, third_party_tax_id: NIT_A, third_party_dv: null,
      third_party_document_type: '31', third_party_name: 'A', third_party_type: null, third_party_id: null,
    });
    const result = computeExogenousFormat({
      format,
      ledger_lines: [line('2025-11-01T00:00:00Z', 0, 400), line('2026-05-01T00:00:00Z', 100, 0)],
      payroll_lines: [],
      trial: [{ account_code: '220505', account_name: 'Proveedores', account_nature: 'credit', opening_debit: 0, opening_credit: 400, debit: 100, credit: 0 }],
    });
    expect(result.rows[0].cells).toEqual({ saldo: 300 });
    expect(result.mismatches).toEqual([]);
  });

  // ── Correcciones del verificador independiente ──────────────────────────
  const format1001 = (rules: EngineFormat['rules']): EngineFormat => ({
    fiscal_year: 2026,
    format_code: '1001',
    name: 'Pagos',
    format_version: '10',
    dian_resolution: 'Res',
    config_version: 1,
    columns: [{ code: 'pago', name: 'Pago' }],
    concepts: [
      { concept_code: '5002', name: 'Honorarios' },
      { concept_code: '5004', name: 'Servicios' },
    ],
    rules,
    minor_amount_threshold: null,
    generic_nit: null,
  });
  const rule = (concept_code: string, account_pattern: string) => ({
    concept_code, column_code: 'pago', source: 'ACCOUNTING' as const, account_pattern,
    match_type: 'PREFIX' as const, exclude: false, movement: 'DEBIT' as const, source_field: null,
  });
  const ledgerLine = (line_id: number, tax_id: string, document_type: string | null) => ({
    line_id, entry_number: `CE-${line_id}`, entry_date: new Date('2026-05-01T00:00:00Z'),
    entry_description: null, line_description: null, source_document_type: null, source_reference: null,
    account_code: '511025', account_name: 'Honorarios', account_nature: 'debit' as const,
    debit: 100, credit: 0, third_party_tax_id: tax_id, third_party_dv: null,
    third_party_document_type: document_type, third_party_name: 'X SAS', third_party_type: null, third_party_id: null,
  });
  const trial = [{ account_code: '511025', account_name: 'Honorarios', account_nature: 'debit' as const, opening_debit: 0, opening_credit: 0, debit: 200, credit: 0 }];

  it('un NIT con guion y sin tipo de documento no se parte en dos renglones', () => {
    const result = computeExogenousFormat({
      format: format1001([rule('5002', '5110')]),
      ledger_lines: [ledgerLine(1, `900.123.456-${computeNitDv('900123456')}`, null), ledgerLine(2, '900123456', '31')],
      payroll_lines: [],
      trial,
    });
    expect(result.rows.map((r) => [r.third_party.nit, r.third_party.dv, r.cells])).toEqual([
      ['900123456', computeNitDv('900123456'), { pago: 200 }],
    ]);
  });

  it('una cuenta en dos conceptos de la misma columna queda señalada (doble conteo)', () => {
    const result = computeExogenousFormat({
      format: format1001([rule('5002', '5110'), rule('5004', '511025')]),
      ledger_lines: [ledgerLine(1, '900123456', '31')],
      payroll_lines: [],
      trial,
    });
    expect(result.duplicated_accounts).toEqual([
      { account_code: '511025', column_code: 'pago', concepts: ['5002', '5004'] },
    ]);
  });

  it('nómina y contabilidad en la misma celda no producen un descuadre falso', () => {
    const result = computeExogenousFormat({
      format: format1001([
        rule('5002', '5110'),
        { ...rule('5002', ''), account_pattern: null, source: 'PAYROLL', movement: null, source_field: 'total_earnings' },
      ]),
      ledger_lines: [ledgerLine(1, '900123456', '31'), ledgerLine(2, '900123456', '31')],
      payroll_lines: [{
        item_id: 1, payroll_number: 'NOM-1', period_end: new Date('2026-02-28T00:00:00Z'), employee_id: 7,
        employee_document_type: 'CC', employee_document_number: '1010101010', employee_name: 'Elena',
        values: { total_earnings: 500 },
      }],
      trial,
    });
    expect(result.mismatches).toEqual([]);
  });
  // ── FF2 fix1: datos que faltan se dicen, no se inventan (L4) ────────────
  const payrollRule = (source_field: string) => ({
    ...rule('5001', ''), account_pattern: null, source: 'PAYROLL' as const, movement: null, source_field,
  });
  const payrollItem = (over: Partial<{ employee_document_type: string | null; employee_document_number: string | null; employee_name: string; values: Record<string, number | null> }>) => ({
    item_id: 1, payroll_number: 'NOM-1', period_end: new Date('2026-02-28T00:00:00Z'), employee_id: 7,
    employee_document_type: 'CC', employee_document_number: '1010101010', employee_name: 'Elena',
    values: {}, ...over,
  });

  it('P2-2: nómina con deducciones nulas no se rellena con cero; queda señalada y no se descarta', async () => {
    const db = createFakeExogenousDb(
      buildLedger({
        rules: [{ concept_code: '5001', column_code: 'pago_deducible', source: 'PAYROLL', source_field: 'health' }],
      }),
    );
    const engine = new ExogenousEngineService(db.client, new ExogenousConfigService(db.client));
    for (const item of db.tables.payroll_items) item.deductions = null;
    const { result } = await engine.compute(CTX, 2026, '1001');

    expect(result.rows).toHaveLength(0);
    expect(result.missing_payroll_values).toEqual([
      { concept_code: '5001', column_code: 'pago_deducible', source_field: 'health', items: 1, examples: ['Elena Empleado (NOM-800)'] },
    ]);
  });

  it('P2-2: «la clave no existe» ≠ «vale 0»; un empleado con valor sin identificación se señala', () => {
    const result = computeExogenousFormat({
      format: format1001([payrollRule('retention')]),
      ledger_lines: [],
      payroll_lines: [
        payrollItem({ values: { retention: 0 } }),
        payrollItem({ employee_name: 'Sin clave', values: {} }),
        payrollItem({ employee_name: 'Sin documento', employee_document_number: null, values: { retention: 45_000 } }),
      ],
      trial: [],
    });
    expect(result.rows).toEqual([]);
    expect(result.missing_payroll_values).toEqual([
      { concept_code: '5001', column_code: 'pago', source_field: 'retention', items: 1, examples: ['Sin clave (NOM-1)'] },
    ]);
    expect(result.payroll_without_identification).toEqual([
      { concept_code: '5001', employee_name: 'Sin documento', payroll_number: 'NOM-1', amount: 45_000 },
    ]);
  });

  it('P2-3: un pasaporte conserva sus letras; en una cédula, la letra se señala y no se reporta otro número', () => {
    const result = computeExogenousFormat({
      format: format1001([rule('5002', '5110')]),
      ledger_lines: [ledgerLine(1, 'AB123456', '41'), ledgerLine(2, 'AB-123.456', 'CC')],
      payroll_lines: [payrollItem({ employee_document_type: 'PA', employee_document_number: 'xy 98765', values: { total_earnings: 10 } })],
      trial,
    });
    expect(result.rows.map((r) => r.third_party.nit)).toEqual(['AB123456']);
    expect(result.rows.some((r) => r.third_party.nit === '123456')).toBe(false);
    expect(result.non_numeric_identifications).toEqual([
      { raw: 'AB-123.456', document_type: 'CC', name: 'X SAS', origin: 'ACCOUNTING', where: '511025' },
    ]);

    const payroll = computeExogenousFormat({
      format: format1001([payrollRule('total_earnings')]),
      ledger_lines: [],
      payroll_lines: [
        payrollItem({ employee_document_type: 'PA', employee_document_number: 'xy 98765', values: { total_earnings: 10 } }),
        payrollItem({ employee_document_type: 'CC', employee_document_number: 'C1020', values: { total_earnings: 10 } }),
      ],
      trial: [],
    });
    expect(payroll.rows.map((r) => r.third_party.nit)).toEqual(['XY98765']);
    expect(payroll.non_numeric_identifications).toEqual([
      { raw: 'C1020', document_type: 'CC', name: 'Elena', origin: 'PAYROLL', where: 'NOM-1' },
    ]);
  });
});

/**
 * EXO-T0: el tope de cuantías menores se mide por defecto sobre el total del
 * tercero en el formato; la configuración puede pedir medirlo por columna.
 */
describe('computeExogenousFormat · tope de cuantías menores (EXO-T0)', () => {
  const NIT_X = '900555777';
  const NIT_Y = '79000009';
  const GENERIC = '222222222';
  const format = (
    minor_amount_basis?: 'total_tercero' | 'por_columna',
  ): EngineFormat => ({
    fiscal_year: 2026,
    format_code: '1001',
    name: 'Pagos',
    format_version: '10',
    dian_resolution: 'Res',
    config_version: 1,
    columns: [
      { code: 'pago_deducible', name: 'Pago deducible', counts_for_minor_amount: true },
      { code: 'pago_no_deducible', name: 'Pago no deducible', counts_for_minor_amount: true },
      { code: 'ret_renta', name: 'Retención en renta' },
    ],
    concepts: [
      { concept_code: '5002', name: 'Honorarios' },
      { concept_code: '5004', name: 'Servicios' },
    ],
    rules: [
      { concept_code: '5002', column_code: 'pago_deducible', source: 'ACCOUNTING', account_pattern: '511025', match_type: 'EXACT', exclude: false, movement: 'DEBIT', source_field: null },
      { concept_code: '5002', column_code: 'pago_no_deducible', source: 'ACCOUNTING', account_pattern: '511030', match_type: 'EXACT', exclude: false, movement: 'DEBIT', source_field: null },
      { concept_code: '5004', column_code: 'pago_deducible', source: 'ACCOUNTING', account_pattern: '513505', match_type: 'EXACT', exclude: false, movement: 'DEBIT', source_field: null },
      { concept_code: '5002', column_code: 'ret_renta', source: 'ACCOUNTING', account_pattern: '236515', match_type: 'EXACT', exclude: false, movement: 'CREDIT', source_field: null },
    ],
    minor_amount_threshold: 100_000,
    ...(minor_amount_basis ? { minor_amount_basis } : {}),
    generic_nit: GENERIC,
  });
  const line = (line_id: number, account_code: string, tax_id: string, debit: number, credit = 0) => ({
    line_id, entry_number: `CE-${line_id}`, entry_date: new Date('2026-05-01T00:00:00Z'),
    entry_description: null, line_description: null, source_document_type: null, source_reference: null,
    account_code, account_name: account_code, account_nature: credit > 0 ? ('credit' as const) : ('debit' as const),
    debit, credit, third_party_tax_id: tax_id, third_party_dv: null,
    third_party_document_type: '31', third_party_name: `Tercero ${tax_id}`, third_party_type: null, third_party_id: null,
  });
  // X: 60.000 de honorarios + 60.000 de servicios = 120.000 (dos conceptos).
  // Y: 60.000 deducible + 60.000 no deducible = 120.000 (dos columnas).
  // Z: 40.000 en total, siempre cuantía menor.
  // W: pago de 90.000 + retención en renta de 10.000: la retención no es pago.
  const NIT_W = '900111222';
  const ledger = [
    line(1, '511025', NIT_X, 60_000),
    line(2, '513505', NIT_X, 60_000),
    line(3, '511025', NIT_Y, 60_000),
    line(4, '511030', NIT_Y, 60_000),
    line(5, '511025', '79000010', 40_000),
    line(6, '511025', NIT_W, 90_000),
    line(7, '236515', NIT_W, 0, 10_000),
  ];
  const compute = (basis?: 'total_tercero' | 'por_columna') =>
    computeExogenousFormat({ format: format(basis), ledger_lines: ledger, payroll_lines: [], trial: [] }).rows;
  const find = (rows: ReturnType<typeof compute>, concept: string, nit: string) =>
    rows.find((r) => r.concept_code === concept && r.third_party.nit === nit);

  it('por defecto (sin valor) mide el total del tercero: 60.000 + 60.000 = 120.000 se reporta aparte', () => {
    for (const rows of [compute(), compute('total_tercero')]) {
      expect(find(rows, '5002', NIT_X)?.cells).toEqual({ pago_deducible: 60_000 });
      expect(find(rows, '5004', NIT_X)?.cells).toEqual({ pago_deducible: 60_000 });
      expect(find(rows, '5002', NIT_Y)?.cells).toEqual({ pago_deducible: 60_000, pago_no_deducible: 60_000 });
      // En cuantías menores: el tercero de 40.000 y W (90.000 de pago; su
      // retención de 10.000 no cuenta para el tope).
      expect(find(rows, '5002', NIT_W)).toBeUndefined();
      expect(find(rows, '5002', GENERIC)?.cells).toEqual({ pago_deducible: 130_000, ret_renta: 10_000 });
      expect(find(rows, '5004', GENERIC)).toBeUndefined();
    }
  });

  it('por columna, cada valor de 60.000 queda bajo el tope y el tercero cae en cuantías menores', () => {
    const rows = compute('por_columna');
    expect(find(rows, '5002', NIT_X)).toBeUndefined();
    expect(find(rows, '5004', NIT_X)).toBeUndefined();
    expect(find(rows, '5002', NIT_Y)).toBeUndefined();
    expect(find(rows, '5002', NIT_W)).toBeUndefined();
    expect(find(rows, '5002', GENERIC)?.cells).toEqual({ pago_deducible: 250_000, pago_no_deducible: 60_000, ret_renta: 10_000 });
    expect(find(rows, '5004', GENERIC)?.cells).toEqual({ pago_deducible: 60_000 });
  });

  it('caso W: pago de 90.000 + retención en renta de 10.000 va a cuantías menores por defecto', () => {
    const rows = compute();
    expect(find(rows, '5002', NIT_W)).toBeUndefined();
    expect(rows.some((r) => r.third_party.nit === NIT_W)).toBe(false);
  });

  it('1007: las devoluciones no se suman a los ingresos para el tope', () => {
    const f1007: EngineFormat = {
      ...format(),
      format_code: '1007',
      columns: [
        { code: 'ingresos', name: 'Ingresos', counts_for_minor_amount: true },
        { code: 'devoluciones', name: 'Devoluciones' },
      ],
      concepts: [{ concept_code: '4001', name: 'Ingresos' }],
      rules: [
        { concept_code: '4001', column_code: 'ingresos', source: 'ACCOUNTING', account_pattern: '413505', match_type: 'EXACT', exclude: false, movement: 'CREDIT', source_field: null },
        { concept_code: '4001', column_code: 'devoluciones', source: 'ACCOUNTING', account_pattern: '417505', match_type: 'EXACT', exclude: false, movement: 'DEBIT', source_field: null },
      ],
      minor_amount_threshold: 500_000,
    };
    // 400.000 de ingresos + 200.000 de devoluciones: sumarlas daría 600.000.
    const rows = computeExogenousFormat({
      format: f1007,
      ledger_lines: [line(11, '413505', NIT_X, 0, 400_000), line(12, '417505', NIT_X, 200_000)],
      payroll_lines: [],
      trial: [],
    }).rows;
    expect(find(rows, '4001', NIT_X)).toBeUndefined();
    expect(find(rows, '4001', GENERIC)?.cells).toEqual({ ingresos: 400_000, devoluciones: 200_000 });
  });

  it('el motor toma el valor de la configuración y, sin él, usa total_tercero', async () => {
    const run = async (options = {}) => {
      const db = createFakeExogenousDb(buildLedger(options));
      const engine = new ExogenousEngineService(db.client, new ExogenousConfigService(db.client));
      return (await engine.compute(CTX, 2026, '1001')).format.minor_amount_basis;
    };
    expect(await run()).toBe('total_tercero');
    expect(await run({ minor_amount_basis: 'por_columna' })).toBe('por_columna');
  });
});
