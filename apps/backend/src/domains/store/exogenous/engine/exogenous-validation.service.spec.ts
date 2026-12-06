import { ExogenousConfigService } from '../config/exogenous-config.service';
import { ExogenousEngineService } from './exogenous-engine.service';
import { ExogenousValidationService } from './exogenous-validation.service';
import {
  CTX,
  NIT_A,
  NIT_B,
  buildLedger,
  createFakeExogenousDb,
  type LedgerOptions,
} from '../../../../testing/exogenous-ledger.fixture';

/**
 * FF2 · TF2.2 (R1, R8 · RF3.2): validaciones de la vista previa. Si algo
 * falta se dice y se bloquea; nunca se inventa un número. Mensajes sin ids
 * internos (DT-68).
 */
describe('ExogenousValidationService (TF2.2)', () => {
  const run = async (options: LedgerOptions = {}, format_code = '1001') => {
    const db = createFakeExogenousDb(buildLedger(options));
    const engine = new ExogenousEngineService(db.client, new ExogenousConfigService(db.client));
    const validation = new ExogenousValidationService(db.client);
    const { format, result } = await engine.compute(CTX, 2026, '1001');
    const checked = await validation.validate(CTX, { ...format, format_code }, result);
    return { db, checked, validation, format, result };
  };

  const codes = (issues: Array<{ code: string }>) => issues.map((i) => i.code);
  const noInternalIds = (text: string) => {
    // Ningún id del fixture (cuenta 4, proveedor 301, cliente 501, config 200…).
    for (const id of ['301', '501', '200', 'id:', 'config_id', 'account_id']) {
      expect(text).not.toContain(id);
    }
  };

  it('cuenta con movimiento sin asignar → bloqueante con su razón', async () => {
    const { checked } = await run({ unassigned_5115: 250_000 });
    const issue = checked.blocking.find((i) => i.code === 'UNASSIGNED_ACCOUNT');
    expect(issue).toBeDefined();
    expect(issue!.message).toBe(
      'La cuenta 5115 Impuestos tiene movimiento en 2026 ($250.000,00) y no está asignada a ningún formato.',
    );
    expect(issue!.fix).toEqual({ kind: 'account', ref: '5115', label: 'Asignar la cuenta a un formato' });
    noInternalIds(issue!.message);
  });

  it('la regla de otra entidad no cuenta como asignación', async () => {
    // La entidad 11 tiene una regla «5» que cubriría 5115: no debe valer aquí.
    const { checked } = await run({ unassigned_5115: 1_000 });
    expect(codes(checked.blocking)).toContain('UNASSIGNED_ACCOUNT');
  });

  it('concepto vacío → bloqueante', async () => {
    const { checked } = await run({
      concepts: [
        { concept_code: '5002', name: 'Honorarios', default_source: 'ACCOUNTING', alternative_source: null, default_rules: [], sort_order: 0 },
        { concept_code: '5003', name: 'Comisiones', default_source: 'ACCOUNTING', alternative_source: null, default_rules: [], sort_order: 1 },
      ],
      rules: [{ concept_code: '5002', column_code: 'pago_deducible', account_pattern: '5110', movement: 'DEBIT' }],
    });
    const issue = checked.blocking.find((i) => i.code === 'EMPTY_CONCEPT');
    expect(issue!.message).toBe(
      'El concepto 5003 «Comisiones» del formato 1001 no tiene cuentas asignadas.',
    );
  });

  it('un concepto con solo exclusiones también está vacío', async () => {
    const { checked } = await run({
      rules: [
        { concept_code: '5001', column_code: 'pago_deducible', source: 'PAYROLL', source_field: 'total_earnings' },
        { concept_code: '5002', column_code: 'pago_deducible', account_pattern: '511095', exclude: true, movement: 'DEBIT' },
      ],
    });
    expect(checked.blocking.filter((i) => i.code === 'EMPTY_CONCEPT').map((i) => i.fix.ref)).toEqual(['5002']);
  });

  it('tercero sin dirección → bloqueante cuando el formato la pide (1001)', async () => {
    const { checked } = await run();
    const address = checked.blocking.filter((i) => i.code === 'MISSING_ADDRESS');
    // B (cliente sin dirección) bloquea; A (proveedor con dirección), la
    // empleada con dirección y el NIT genérico no.
    expect(address.map((i) => i.fix.ref)).toEqual([NIT_B]);
    expect(address[0].message).toBe(
      'Beatriz Bernal (NIT 1020304050) no tiene dirección ni municipio registrado; el formato 1001 lo exige.',
    );
    noInternalIds(address[0].message);
  });

  it('tercero sin dirección → no bloquea cuando el formato no la pide (1007)', async () => {
    const { checked } = await run({}, '1007');
    expect(codes(checked.blocking)).not.toContain('MISSING_ADDRESS');
    expect(codes(checked.warnings)).not.toContain('MISSING_ADDRESS');
  });

  it('descuadre contra el balance de prueba → bloqueante con la diferencia', async () => {
    const { checked } = await run({ line_without_third_party: 250_000 });
    const issue = checked.blocking.find((i) => i.code === 'LEDGER_MISMATCH');
    expect(issue!.message).toBe(
      'Descuadre en el concepto 5002, columna «Pago o abono en cuenta deducible»: el balance de prueba suma $1.850.000,00 y el formato reporta $1.600.000,00 (diferencia $250.000,00). Hay movimientos sin tercero en la cuenta 511025.',
    );
    expect(issue!.fix.ref).toBe('511025');
  });

  it('dato que la nómina no trae → bloqueante (nunca un número inventado)', async () => {
    const { checked } = await run({
      rules: [
        { concept_code: '5001', column_code: 'pago_deducible', source: 'PAYROLL', source_field: 'cesantias_pagadas' },
        { concept_code: '5002', column_code: 'pago_deducible', account_pattern: '5110', movement: 'DEBIT' },
      ],
    });
    const issue = checked.blocking.find((i) => i.code === 'PAYROLL_FIELD_UNAVAILABLE');
    expect(issue!.message).toContain('La fuente «Nómina» no trae el dato «cesantias_pagadas»');
  });

  it('DV que no corresponde al NIT, tercero sin tipo de documento o sin nombre → bloqueantes (P2-1)', () => {
    const validation = new ExogenousValidationService({} as never);
    const party = (nit: string, dv: string | null, document_type: string | null, name = 'Tercero') => ({
      concept_code: '5002',
      third_party: { nit, dv, document_type, name, is_generic: false, refs: [] },
      cells: { pago_deducible: 1 },
      lines: {},
    });
    const issues = validation.thirdPartyIdentity([
      party(NIT_A, '0', '31'),
      party('800200300', null, null),
      party('1030405060', null, 'CC', '  '),
    ]);
    expect(issues.map((i) => [i.code, i.severity])).toEqual([
      ['DV_MISMATCH', 'blocking'],
      ['MISSING_DOCUMENT_TYPE', 'blocking'],
      ['MISSING_NAME', 'blocking'],
    ]);
    expect(issues[1].message).toBe(
      'Tercero (NIT 800200300) no tiene tipo de documento registrado: completa los datos del tercero.',
    );
    expect(issues[2].message).toBe(
      'El tercero con identificación 1030405060 no tiene nombre ni razón social registrado: completa los datos del tercero.',
    );
  });

  it('P2-2: nómina sin el dato o empleado sin identificación → bloqueantes, nunca cero', () => {
    const validation = new ExogenousValidationService({} as never);
    const format = {
      format_code: '2276',
      columns: [{ code: 'salud', name: 'Aportes obligatorios a salud' }],
    } as never;
    const issues = validation.payrollValues(format, {
      missing_payroll_values: [
        { concept_code: '2276', column_code: 'salud', source_field: 'health', items: 5, examples: ['Ana (NOM-1)', 'Luis (NOM-1)', 'Eva (NOM-2)'] },
      ],
      payroll_without_identification: [
        { concept_code: '2276', employee_name: 'Marta Ruiz', payroll_number: 'NOM-3', amount: 45_000 },
      ],
    } as never);
    expect(issues.map((i) => [i.code, i.severity])).toEqual([
      ['PAYROLL_VALUE_MISSING', 'blocking'],
      ['PAYROLL_WITHOUT_IDENTIFICATION', 'blocking'],
    ]);
    expect(issues[0].message).toBe(
      '5 ítems de nómina no traen el dato «Aporte a salud del empleado» que pide el concepto 2276, columna «Aportes obligatorios a salud», del formato 2276: Ana (NOM-1), Luis (NOM-1), Eva (NOM-2) y 2 más. No se toma como cero.',
    );
    expect(issues[1].message).toBe(
      'Marta Ruiz tiene $45.000,00 en la nómina NOM-3 (concepto 2276), pero no tiene número de identificación: completa los datos del tercero.',
    );
  });

  it('P2-3: identificación con letras en un tipo que no las admite → bloqueante «identificación no numérica»', async () => {
    const validation = new ExogenousValidationService({} as never);
    const [issue] = validation.nonNumericIdentifications({
      non_numeric_identifications: [
        { raw: 'AB-123.456', document_type: 'CC', name: 'Carlos Pérez', origin: 'ACCOUNTING', where: '511025' },
      ],
    } as never);
    expect(issue).toMatchObject({ code: 'NON_NUMERIC_IDENTIFICATION', severity: 'blocking' });
    expect(issue.message).toBe(
      'Carlos Pérez tiene la identificación «AB-123.456», no numérica, y su tipo de documento (CC) no admite letras (cuenta 511025): identificación no numérica. Corrige el número o el tipo de documento; completa los datos del tercero.',
    );
  });

  it('P2-2: con deducciones nulas en la nómina, la vista previa bloquea (de punta a punta)', async () => {
    const db = createFakeExogenousDb(
      buildLedger({
        rules: [
          { concept_code: '5001', column_code: 'pago_deducible', source: 'PAYROLL', source_field: 'pension' },
          { concept_code: '5002', column_code: 'pago_deducible', account_pattern: '5110', movement: 'DEBIT' },
        ],
      }),
    );
    for (const item of db.tables.payroll_items) item.deductions = null;
    const engine = new ExogenousEngineService(db.client, new ExogenousConfigService(db.client));
    const { format, result } = await engine.compute(CTX, 2026, '1001');
    const checked = await new ExogenousValidationService(db.client).validate(CTX, format, result);
    expect(codes(checked.blocking)).toContain('PAYROLL_VALUE_MISSING');
  });

  it('el caso base solo bloquea por la dirección de B', async () => {
    const { checked } = await run();
    expect(codes(checked.blocking)).toEqual(['MISSING_ADDRESS']);
    expect(checked.warnings).toEqual([]);
  });

  it('cuenta que alimenta dos conceptos en la misma columna → bloqueante', async () => {
    const { checked } = await run({
      rules: [
        { concept_code: '5001', column_code: 'pago_deducible', account_pattern: '511025', movement: 'DEBIT' },
        { concept_code: '5002', column_code: 'pago_deducible', account_pattern: '5110', movement: 'DEBIT' },
      ],
    });
    const issue = checked.blocking.find((i) => i.code === 'DUPLICATED_ACCOUNT');
    expect(issue!.message).toBe(
      'La cuenta 511025 alimenta los conceptos 5001 y 5002 en la columna «Pago o abono en cuenta deducible»: su valor se contaría dos veces.',
    );
  });
});
