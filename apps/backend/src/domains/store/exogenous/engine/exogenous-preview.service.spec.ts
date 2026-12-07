import { ExogenousConfigService } from '../config/exogenous-config.service';
import { ExogenousEngineService } from './exogenous-engine.service';
import { ExogenousValidationService } from './exogenous-validation.service';
import {
  ExogenousPreviewService,
  LAST_NOT_GUARANTEED_YEAR,
  NOT_GUARANTEED_NOTICE,
  OFFICIAL_FILE_NOT_GUARANTEED,
} from './exogenous-preview.service';
import {
  CTX,
  NIT_A,
  NIT_B,
  buildLedger,
  createFakeExogenousDb,
  hashExogenousTables,
} from '../../../../testing/exogenous-ledger.fixture';

/**
 * FF2 · TF2.3 (R1 · RF3.1): la vista previa no escribe nada, baja por celda
 * hasta las líneas que la componen y se exporta a XLSX. Sin ids (DT-68).
 */
describe('ExogenousPreviewService (TF2.3)', () => {
  const build = () => {
    const db = createFakeExogenousDb(buildLedger());
    const engine = new ExogenousEngineService(db.client, new ExogenousConfigService(db.client));
    const service = new ExogenousPreviewService(engine, new ExogenousValidationService(db.client));
    return { db, service };
  };

  it('no escribe: el hash de las tablas de exógena es igual antes y después', async () => {
    const { db, service } = build();
    const before = hashExogenousTables(db.tables);

    await service.preview(CTX, 2026, '1001');
    await service.cellDetail(CTX, 2026, '1001', {
      concept_code: '5002',
      nit: NIT_A,
      column_code: 'pago_deducible',
    });
    await service.exportXlsx(CTX, 2026, '1001');

    expect(hashExogenousTables(db.tables)).toBe(before);
    expect(db.writes).toEqual([]);
  });

  it('terceros × columnas con totales, banda de 2026 y «Generar» con su razón', async () => {
    const { service } = build();
    const preview = await service.preview(CTX, 2026, '1001');

    expect(preview.format).toEqual({
      code: '1001',
      name: 'Pagos o abonos en cuenta y retenciones practicadas',
      format_version: '10',
      dian_resolution: 'Resolución DIAN 000162 del 31 de octubre de 2023',
      config_version: 3,
    });
    expect(preview.notice).toBe(NOT_GUARANTEED_NOTICE);
    expect(
      preview.rows.map((r) => [r.concept_code, r.third_party.nit, r.cells, r.total]),
    ).toEqual([
      ['5001', '1010101010', { pago_deducible: 2_000_000 }, 2_000_000],
      ['5002', NIT_B, { pago_deducible: 500_000 }, 500_000],
      ['5002', NIT_A, { pago_deducible: 1_000_000, ret_renta: 110_000 }, 1_110_000],
      ['5002', '222222222', { pago_deducible: 100_000 }, 100_000],
    ]);
    expect(preview.totals).toEqual({ pago_deducible: 3_600_000, ret_renta: 110_000 });
    expect(preview.grand_total).toBe(3_710_000);
    expect(preview.review_clean).toBe(false);
    expect(preview.can_generate).toBe(false);
    expect(preview.generate_blocked_reason).toBe(
      'No se puede generar: Beatriz Bernal (NIT 1020304050) no tiene dirección ni municipio registrado; el formato 1001 lo exige.',
    );
  });

  it('P2-4: 2026 sin bloqueantes nunca queda «lista para generar»; 2027 sí', async () => {
    const { service } = build();
    const toPreview = (fiscal_year: number) =>
      (service as any).toPreview(
        { fiscal_year, format_code: '1001', name: 'Pagos', format_version: '10', dian_resolution: 'Res', config_version: 1, columns: [], concepts: [], rules: [], minor_amount_threshold: null, generic_nit: null },
        [],
        { blocking: [], warnings: [] },
      );

    const y2026 = toPreview(LAST_NOT_GUARANTEED_YEAR);
    expect(y2026).toMatchObject({ notice: NOT_GUARANTEED_NOTICE, review_clean: true, can_generate: false });
    expect(y2026.generate_blocked_reason).toBe(OFFICIAL_FILE_NOT_GUARANTEED);
    expect(y2026.generate_blocked_reason).not.toContain('lista para generar');

    const y2027 = toPreview(LAST_NOT_GUARANTEED_YEAR + 1);
    expect(y2027).toMatchObject({ notice: null, review_clean: true, can_generate: true, generate_blocked_reason: null });
  });

  it('la respuesta no expone ids internos', async () => {
    const { service } = build();
    const preview = await service.preview(CTX, 2026, '1001');
    const json = JSON.stringify(preview);
    for (const key of ['"id"', 'line_id', 'refs', 'third_party_id', 'organization_id', 'accounting_entity_id', 'config_id']) {
      expect(json).not.toContain(key);
    }
  });

  it('detalle por celda hasta las líneas, con documento origen', async () => {
    const { service } = build();
    const cell = await service.cellDetail(CTX, 2026, '1001', {
      concept_code: '5002',
      nit: NIT_A,
      column_code: 'pago_deducible',
    });
    expect(cell).toMatchObject({
      concept_name: 'Honorarios',
      column_name: 'Pago o abono en cuenta deducible',
      third_party: { nit: NIT_A, name: 'Asesores Andinos SAS' },
      amount: 1_000_000,
    });
    expect(cell.lines).toEqual([
      {
        origin: 'Contabilidad',
        third_party_nit: NIT_A,
        third_party_name: 'Asesores Andinos SAS',
        date: '2026-03-01',
        document: 'GA-1001',
        document_type: 'Gasto',
        entry_number: 'CE-0001',
        account_code: '511025',
        account_name: 'Honorarios asesoría jurídica',
        cost_center: 'ADM · Administrativo',
        description: 'Asiento 1',
        debit: 1_000_000,
        credit: 0,
        amount: 1_000_000,
      },
    ]);
    expect(JSON.stringify(cell)).not.toMatch(/"id"|line_id|refs/);

    const generic = await service.cellDetail(CTX, 2026, '1001', {
      concept_code: '5002',
      nit: '222222222',
      column_code: 'pago_deducible',
    });
    // El renglón de cuantías menores dice de qué tercero es cada línea.
    expect(generic.lines.map((l) => [l.amount, l.third_party_name, l.third_party_nit])).toEqual([
      [60_000, 'Carlos Cuervo', '79000001'],
      [40_000, 'Diana Díaz', '79000002'],
    ]);
  });

  it('una celda inexistente responde un error en español', async () => {
    const { service } = build();
    await expect(
      service.cellDetail(CTX, 2026, '1001', { concept_code: '5002', nit: '123', column_code: 'pago_deducible' }),
    ).rejects.toMatchObject({ errorCode: 'EXOGENOUS_PREVIEW_CELL_NOT_FOUND' });
  });

  it('exporta la vista previa a XLSX: resumen, detalle por celda y validaciones', async () => {
    const { service } = build();
    const { buffer, filename } = await service.exportXlsx(CTX, 2026, '1001');
    expect(filename).toMatch(/^vista_previa_exogena_1001_2026_\d{4}-\d{2}-\d{2}\.xlsx$/);

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    expect(wb.worksheets.map((s: any) => s.name)).toEqual([
      'Formato 1001 (no garantizado)',
      'Detalle por celda',
      'Validaciones',
    ]);

    const summary = wb.worksheets[0];
    const header = summary.getRow(1).values.slice(1);
    expect(header).toEqual([
      'Concepto',
      'Nombre del concepto',
      'Tipo de documento',
      'Número de identificación',
      'DV',
      'Tercero',
      'Pago o abono en cuenta deducible',
      'Retención en la fuente practicada en renta',
      'Total',
    ]);
    const a_row = summary
      .getSheetValues()
      .find((r: any) => Array.isArray(r) && r[4] === NIT_A);
    expect(a_row.slice(7, 10)).toEqual([1_000_000, 110_000, 1_110_000]);

    const detail = wb.worksheets[1];
    // 5 líneas contables (A ×2, B, C, D) + 1 de nómina.
    expect(detail.rowCount).toBe(1 + 6);
    // QUI-1111: columnas de conciliación (documento origen, tercero, NIT,
    // cuenta, centro de costo, fechas y referencias).
    expect(detail.getRow(1).values.slice(1)).toEqual([
      'Concepto',
      'Número de identificación',
      'DV',
      'Tercero',
      'Columna',
      'Tercero de la línea (cuantías menores)',
      'Fuente',
      'Fecha',
      'Documento origen',
      'Referencia',
      'Comprobante',
      'Cuenta',
      'Nombre de la cuenta',
      'Centro de costo',
      'Descripción',
      'Débito',
      'Crédito',
      'Valor tomado',
    ]);
    const a_line = detail
      .getSheetValues()
      .find((r: any) => Array.isArray(r) && r[2] === NIT_A && r[18] === 1_000_000);
    expect(a_line.slice(1, 16)).toEqual([
      '5002',
      NIT_A,
      a_row[5],
      'Asesores Andinos SAS',
      'Pago o abono en cuenta deducible',
      '',
      'Contabilidad',
      '2026-03-01',
      'Gasto',
      'GA-1001',
      'CE-0001',
      '511025',
      'Honorarios asesoría jurídica',
      'ADM · Administrativo',
      'Asiento 1',
    ]);
    // Una línea sin centro de costo (y la de nómina) deja la celda vacía.
    const b_line = detail
      .getSheetValues()
      .find((r: any) => Array.isArray(r) && r[2] === NIT_B);
    expect(b_line[14] ?? '').toBe('');
    // Un tercero con cédula (sin DV) deja el DV vacío.
    expect(b_line[3] ?? '').toBe('');
    // La línea de nómina no tiene centro de costo.
    const payroll_line = detail
      .getSheetValues()
      .find((r: any) => Array.isArray(r) && r[7] === 'Nómina');
    expect(payroll_line).toBeDefined();
    expect(payroll_line[14] ?? '').toBe('');

    const validations = wb.worksheets[2];
    expect(validations.getRow(2).values.slice(1, 3)).toEqual([
      'Bloqueante',
      'Beatriz Bernal (NIT 1020304050) no tiene dirección ni municipio registrado; el formato 1001 lo exige.',
    ]);
  });
});
