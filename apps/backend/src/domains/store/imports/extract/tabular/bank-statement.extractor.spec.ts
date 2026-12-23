import { ruleLevel } from '../../classify/cascade/rule-level';
import {
  RegistryCascadeTargetCatalog,
  type CascadeTargetSpec,
} from '../../classify/cascade/target-catalog';
import type { CascadeTableInput } from '../../classify/cascade/cascade.types';
import {
  IMPORT_DEFERRED_KINDS,
  type ImportDeferredKind,
  type ImportDeferredKindEntry,
  type RawTableChunk,
} from '../../contracts/imports-contract';
import { TabularExtractorRegistry } from './tabular-extractors';
import { TableNormalizer } from '../../normalize/table-normalizer';
import {
  BANK_STATEMENT_TABLE_HEADERS,
  BankStatementExtractor,
  bankCsvColumnMapping,
  detectBankStatementFormat,
} from './bank-statement.extractor';
import { BankStatementImportTarget } from '../../adapters/bank-statements/bank-statement.import-target';

/**
 * u3-14 · reconocimiento y lectura de extractos (odd/tasks/importador-
 * universal.md §5.3.1 «Gastos y extractos · Lectura», SP4, S2 · S19).
 *
 * Como contador de una tienda en Vendix, quiero soltar el extracto de mi
 * banco (OFX, MT940 o el CSV que descargo de la sucursal virtual) en el
 * Importador para que lo reconozca como «Extractos bancarios» sin pedirme
 * que mapee columnas ni gastar IA.
 *
 * Pasos en pantalla (cuando exista la UI de O5): Importar → soltar el
 * archivo → Revisar. Lo que se ve: la tabla dice «Extractos bancarios» (no
 * «aún no se importa aquí»), con las columnas Fecha, Descripción, Débito,
 * Crédito… ya asignadas.
 */

const handler = new BankStatementImportTarget({} as never, {} as never, {} as never);

const BANK_SPEC: CascadeTargetSpec = {
  key: 'bank_statement',
  fields: handler.fields,
  required_groups: handler.fields.filter((f) => f.required).map((f) => [f.key]),
  movements: [...handler.movements],
  impact: () => handler.impact(),
};

/** The catalog once u3-14 is registered: every other target competes too. */
const catalog = (): CascadeTargetSpec[] => [
  ...new RegistryCascadeTargetCatalog().list().filter((s) => s.key !== 'bank_statement'),
  BANK_SPEC,
];

/** `IMPORT_DEFERRED_KINDS` without the key the parent removes on integration. */
const AFTER_U3_14 = Object.fromEntries(
  Object.entries(IMPORT_DEFERRED_KINDS).filter(([key]) => key !== 'bank_statement'),
) as Partial<Record<ImportDeferredKind, ImportDeferredKindEntry>>;

const BEFORE_U3_14: Partial<Record<ImportDeferredKind, ImportDeferredKindEntry>> = {
  ...AFTER_U3_14,
  bank_statement: { label_key: 'imports.deferred.bank_statement', route: '/admin/accounting/bank-reconciliation', unit: 'u3-14' },
};

const normalizer = new TableNormalizer({ today: '2026-12-13' });

function tableInput(
  rows: string[][],
  extra: Partial<CascadeTableInput> = {},
): CascadeTableInput {
  const [table] = normalizer.normalize({ table_key: 't1', locator: 't1', rows });
  return { table_id: 't1', source_id: 1, table_key: 't1', locator: 't1', format: 'sheet', table, ...extra };
}

const OFX = [
  'OFXHEADER:100',
  'DATA:OFXSGML',
  'VERSION:102',
  '',
  '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKACCTFROM><ACCTID>123456789</BANKACCTFROM><BANKTRANLIST>',
  '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261201<TRNAMT>-150000.00<FITID>F001<NAME>Distribuidora El Sol<MEMO>Pago factura</STMTTRN>',
  '<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261202120000<TRNAMT>2500000.50<FITID>F002<CHECKNUM>CH-77<NAME>Cliente Uno</STMTTRN>',
  '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
].join('\n');

const MT940 = [
  ':20:REF123',
  ':25:12345678',
  ':28C:1/1',
  ':60F:C261130COP1000000,00',
  ':61:2612011201D150000,00NTRFREF1',
  ':86:Pago proveedor',
  ':61:2612021202C2500000,00NTRFREF2',
  ':86:Consignacion cliente',
  ':62F:C261202COP3350000,00',
].join('\n');

const BANK_CSV = [
  'Fecha;Descripción;Referencia;Débito;Crédito;Saldo',
  '01/12/2026;Pago proveedor;CH-1;150.000,00;;850.000,00',
  '02/12/2026;Consignación cliente;;;2.500.000,50;3.350.000,50',
].join('\n');

async function chunksOf(extractor: BankStatementExtractor, buffer: Buffer, file_name: string): Promise<RawTableChunk[]> {
  const out: RawTableChunk[] = [];
  for await (const chunk of extractor.extract(
    { source_id: 1, file_name, mime: 'text/plain', format: 'bank', size_bytes: buffer.length, buffer },
    { store_id: 1, locale: 'es-CO' },
  )) {
    out.push(chunk);
  }
  return out;
}

describe('BankStatementExtractor · reconocimiento por contenido', () => {
  it('OFX por su firma (OFXHEADER: o <OFX>), MT940 por :20: + :61:', () => {
    expect(detectBankStatementFormat(OFX)).toBe('ofx');
    expect(detectBankStatementFormat('<OFX><SIGNONMSGSRSV1>')).toBe('ofx');
    expect(detectBankStatementFormat(MT940)).toBe('mt940');
  });

  it('CSV de banco por encabezados (fecha + descripción + débito/crédito o valor); otro CSV no', () => {
    expect(detectBankStatementFormat(BANK_CSV)).toBe('csv');
    expect(detectBankStatementFormat('Fecha,Concepto,Valor\n2026-12-01,Pago,-100')).toBe('csv');
    expect(detectBankStatementFormat('Nombre;Sku;Precio\nCamiseta;CAM-1;25000')).toBeNull();
    expect(detectBankStatementFormat('Fecha;Descripción;Cantidad\n01/12/2026;Arroz;3')).toBeNull();
  });

  it('mapeo del CSV para el parser de siempre: columnas, fecha día/mes/año y coma decimal', () => {
    const [header, sample] = BANK_CSV.split('\n');
    expect(bankCsvColumnMapping(header.split(';'), sample)).toEqual({
      date_column: 'Fecha',
      description_column: 'Descripción',
      debit_column: 'Débito',
      credit_column: 'Crédito',
      reference_column: 'Referencia',
      date_format: 'DD/MM/YYYY',
      decimal_separator: ',',
    });
  });

  it('separador decimal con varias líneas: un «.dd» en otra línea gana a una última columna «,d» ambigua', () => {
    const headers = ['Fecha', 'Descripción', 'Valor', 'Saldo'];
    expect(bankCsvColumnMapping(headers, ['2026-12-01,Pago,1500.50,3', '2026-12-02,Abono,200.00,12'])?.decimal_separator).toBe('.');
    expect(bankCsvColumnMapping(headers, ['01/12/2026;Pago;1.500,50;3.000,00'])?.decimal_separator).toBe(',');
    expect(bankCsvColumnMapping(headers, ['01/12/2026,Pago,"1,500.50","3,000.00"'])?.decimal_separator).toBe('.');
  });

  it('el registro de extractores toma una fuente bank y un .ofx/.sta clasificado como text (antes que TextExtractor)', () => {
    const meta = { source_id: 1, mime: 'text/plain', size_bytes: 10 };
    const registry = new TabularExtractorRegistry();
    expect(registry.pick({ ...meta, file_name: 'banco.ofx', format: 'bank' })).toBeInstanceOf(BankStatementExtractor);
    expect(registry.pick({ ...meta, file_name: 'banco.ofx', format: 'text' })).toBeInstanceOf(BankStatementExtractor);
    expect(registry.pick({ ...meta, file_name: 'mov.sta', format: 'text' })).toBeInstanceOf(BankStatementExtractor);
    // Un texto cualquiera sigue siendo del TextExtractor.
    expect(registry.pick({ ...meta, file_name: 'notas.txt', format: 'text' })).not.toBeInstanceOf(BankStatementExtractor);
  });

  it('acepta las fuentes de clase bank y las extensiones de extracto; no un Excel', () => {
    const extractor = new BankStatementExtractor();
    const meta = { source_id: 1, mime: 'text/plain', size_bytes: 10 };
    expect(extractor.canHandle({ ...meta, file_name: 'x.txt', format: 'bank' })).toBe(true);
    expect(extractor.canHandle({ ...meta, file_name: 'extracto.OFX', format: 'text' })).toBe(true);
    expect(extractor.canHandle({ ...meta, file_name: 'mov.sta', format: 'text' })).toBe(true);
    expect(extractor.canHandle({ ...meta, file_name: 'productos.xlsx', format: 'sheet' })).toBe(false);
  });
});

describe('BankStatementExtractor · lectura con los parsers de Bancos', () => {
  const extractor = new BankStatementExtractor();

  it('OFX → una tabla con los encabezados del handler, débito y crédito positivos y el FITID', async () => {
    const chunks = await chunksOf(extractor, Buffer.from(OFX), 'banco.ofx');
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ table_key: 'b1', headers: [...BANK_STATEMENT_TABLE_HEADERS], first_row_number: 1, done: true });
    expect(chunks[0].rows).toEqual([
      ['2026-12-01', '', '[DEBIT] Distribuidora El Sol - Pago factura', '150000.00', '', '', 'F001', 'Distribuidora El Sol', '123456789'],
      ['2026-12-02', '', '[CREDIT] Cliente Uno', '', '2500000.50', 'CH-77', 'F002', 'Cliente Uno', '123456789'],
    ]);
  });

  it('MT940 → dos movimientos con el id que deriva el parser de Bancos', async () => {
    const [chunk] = await chunksOf(extractor, Buffer.from(MT940), 'mov.sta');
    expect(chunk.rows).toHaveLength(2);
    expect(chunk.rows.map((r) => [r[0], r[3], r[4]])).toEqual([
      ['2026-12-01', '150000.00', ''],
      ['2026-12-02', '', '2500000.00'],
    ]);
    expect(chunk.rows.every((r) => String(r[6]).length > 0)).toBe(true);
    // «Cuenta del extracto» = :25:, para elegir la cuenta sin tarjeta.
    expect(chunk.rows.every((r) => r[8] === '12345678')).toBe(true);
  });

  it('MT940 con dos comisiones iguales el mismo día → las dos filas, sin el ID derivado repetido (el importador las numera)', async () => {
    const twice = [
      ':20:REF123',
      ':25:12345678',
      ':60F:C261130COP1000000,00',
      ':61:2612011201D9000,00NCHGNONREF',
      ':86:Comision',
      ':61:2612011201D9000,00NCHGNONREF',
      ':86:Comision',
      ':61:2612021202C2500000,00NTRFREF2',
      ':86:Consignacion cliente',
    ].join('\n');
    const [chunk] = await chunksOf(extractor, Buffer.from(twice), 'mov.sta');
    expect(chunk.rows).toHaveLength(3);
    expect(chunk.rows.map((r) => [r[0], r[3], r[6] === '' ? 'sin id' : 'con id'])).toEqual([
      ['2026-12-01', '9000.00', 'sin id'],
      ['2026-12-01', '9000.00', 'sin id'],
      ['2026-12-02', '', 'con id'],
    ]);
  });

  it('OFX dañado (el parser devuelve errores y ningún movimiento) → «No pudimos leer el extracto», no una tabla vacía', async () => {
    const parse = jest.fn().mockResolvedValue({ transactions: [], errors: ['Failed to parse OFX: unexpected end'] });
    const broken = new BankStatementExtractor({}, { parse } as never);
    await expect(chunksOf(broken, Buffer.from('OFXHEADER:100\n<OFX><BANKTRANLIST>'), 'banco.ofx')).rejects.toMatchObject({
      name: 'ImportExtractError',
      message: expect.stringContaining('No pudimos leer el extracto (Failed to parse OFX: unexpected end)'),
    });
  });

  it('una línea que el parser no lee queda como fila con error en Revisar, no desaparece', async () => {
    const badLine = [
      ':20:REF123',
      ':25:12345678',
      ':61:2612011201D150000,00NTRFREF1',
      ':86:Pago proveedor',
      ':61:XXXXXX',
      ':86:Linea dañada',
    ].join('\n');
    const [chunk] = await chunksOf(extractor, Buffer.from(badLine), 'mov.sta');
    expect(chunk.rows).toHaveLength(2);
    const failed = chunk.rows[1] as string[];
    expect(failed[0]).toBe('');
    expect(failed[2]).toMatch(/^No se pudo leer esta línea del extracto: Transaction 2/);
    const row = Object.fromEntries(handler.fields.map((f) => [f.key, undefined])) as Record<string, unknown>;
    BANK_STATEMENT_TABLE_HEADERS.forEach((label, i) => {
      const field = handler.fields.find((f) => f.label === label);
      if (field) row[field.key] = failed[i] === '' ? null : failed[i];
    });
    expect(handler.parse(row).issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'transaction_date', code: 'required', severity: 'error' })]),
    );
  });

  it('CSV de banco → el parser CSV de Bancos con el mapeo por encabezados', async () => {
    const [chunk] = await chunksOf(extractor, Buffer.from(BANK_CSV), 'extracto.csv');
    expect(chunk.rows.map((r) => [r[0], r[2], r[3], r[4], r[5]])).toEqual([
      ['2026-12-01', 'Pago proveedor', '150000.00', '', 'CH-1'],
      ['2026-12-02', 'Consignación cliente', '', '2500000.50', ''],
    ]);
  });

  it('un archivo que no es extracto falla con su motivo, sin filas', async () => {
    await expect(chunksOf(extractor, Buffer.from('hola mundo'), 'nota.txt')).rejects.toMatchObject({
      name: 'ImportExtractError',
      code: 'format_unsupported',
    });
  });
});

describe('BankStatementExtractor · la cascada lo lleva a bank_statement (u2-02 ya no lo difiere)', () => {
  const extractor = new BankStatementExtractor();

  const classified = async (buffer: Buffer, file: string, head: string) => {
    const [chunk] = await chunksOf(extractor, buffer, file);
    const input = tableInput([chunk.headers as string[], ...(chunk.rows as string[][])], { format: 'bank', head_text: head });
    return input;
  };

  it('OFX → bank_statement por regla, con todas las columnas con datos asignadas y sin IA', async () => {
    const input = await classified(Buffer.from(OFX), 'banco.ofx', OFX);
    const outcome = ruleLevel(input, { catalog: catalog(), deferredKinds: AFTER_U3_14 });
    expect(outcome).toMatchObject({ kind: 'target', target: 'bank_statement', decided_by: 'rule' });
    const fields = [...(outcome as { columns: Map<number, string> }).columns.values()];
    // «Fecha valor» viene vacía en este OFX: una columna sin datos no se asigna.
    expect(fields.sort()).toEqual(
      ['counterparty', 'credit', 'debit', 'description', 'external_id', 'reference', 'statement_account', 'transaction_date'],
    );
  });

  it('MT940 → bank_statement', async () => {
    const input = await classified(Buffer.from(MT940), 'mov.sta', MT940);
    expect(ruleLevel(input, { catalog: catalog(), deferredKinds: AFTER_U3_14 })).toMatchObject({
      kind: 'target',
      target: 'bank_statement',
    });
  });

  it('mientras la clave siga en IMPORT_DEFERRED_KINDS el mismo OFX es «aún no se importa aquí»', async () => {
    const input = await classified(Buffer.from(OFX), 'banco.ofx', OFX);
    expect(ruleLevel(input, { catalog: catalog(), deferredKinds: BEFORE_U3_14 })).toMatchObject({
      kind: 'deferred',
      deferred_kind: 'bank_statement',
    });
  });

  it('CSV de banco por el pipeline general → bank_statement por encabezados', () => {
    const input = tableInput(BANK_CSV.split('\n').map((l) => l.split(';')));
    expect(ruleLevel(input, { catalog: catalog(), deferredKinds: AFTER_U3_14 })).toMatchObject({
      kind: 'target',
      target: 'bank_statement',
      decided_by: 'rule',
    });
  });

  it('tabla de un PDF de banco (valor + saldo) → bank_statement', () => {
    const input = tableInput([
      ['FECHA', 'DESCRIPCIÓN', 'DOCUMENTO', 'VALOR', 'SALDO'],
      ['01/12/2026', 'PAGO PSE PROVEEDOR', '1020', '-150.000,00', '850.000,00'],
      ['02/12/2026', 'CONSIGNACION', '', '2.500.000,00', '3.350.000,00'],
    ]);
    expect(ruleLevel(input, { catalog: catalog(), deferredKinds: AFTER_U3_14 })).toMatchObject({
      kind: 'target',
      target: 'bank_statement',
    });
  });
});
