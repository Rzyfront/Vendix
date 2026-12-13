import * as AdmZip from 'adm-zip';
import * as XLSX from 'xlsx';
import {
  detectImportDelimiter,
  detectImportFile,
  detectIngestFile,
  toImportStoredFormat,
} from './ingest-file.detector';

const file = (content: Buffer | string, originalName: string, mimeType?: string) => ({
  buffer: Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'),
  originalName,
  mimeType,
});

function xlsxBuffer(bookType: XLSX.BookType = 'xlsx'): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([
      ['sku', 'nombre'],
      ['A1', 'Camisa'],
    ]),
    'Hoja1',
  );
  return XLSX.write(wb, { type: 'buffer', bookType }) as Buffer;
}

function docxBuffer(): Buffer {
  const zip = new AdmZip();
  zip.addFile('[Content_Types].xml', Buffer.from('<Types/>'));
  zip.addFile(
    'word/document.xml',
    Buffer.from('<w:document><w:body><w:p><w:r><w:t>Hola</w:t></w:r></w:p></w:body></w:document>'),
  );
  return zip.toBuffer();
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

describe('detectImportFile (u1-04, §3.1 etapa 1)', () => {
  it('classifies PDF by content: fonts → pdf_text, only images → pdf_scan', () => {
    const text = detectImportFile(
      file('%PDF-1.7\n1 0 obj << /Type /Font /Subtype /Type1 >>', 'factura.pdf'),
    );
    expect(text).toMatchObject({ detected_class: 'pdf_text', format: 'pdf' });
    const scan = detectImportFile(
      file('%PDF-1.4\n1 0 obj << /Subtype /Image /Width 10 >>', 'escaneo.pdf'),
    );
    expect(scan).toMatchObject({ detected_class: 'pdf_scan', format: 'pdf' });
  });

  it('classifies images by signature whatever the extension', () => {
    expect(detectImportFile(file(PNG, 'foto.bin'))).toMatchObject({
      detected_class: 'image',
      mime: 'image/png',
    });
  });

  it('opens ZIP containers: xlsx, ods and docx by their parts, else zip', () => {
    expect(detectImportFile(file(xlsxBuffer(), 'x.xlsx'))).toMatchObject({
      detected_class: 'sheet',
      sheetFormat: 'xlsx',
    });
    expect(detectImportFile(file(xlsxBuffer('ods'), 'x.ods'))).toMatchObject({
      detected_class: 'sheet',
      sheetFormat: 'ods',
    });
    expect(detectImportFile(file(docxBuffer(), 'carta.docx'))).toMatchObject({
      detected_class: 'docx',
      format: 'text',
    });
    const plain = new AdmZip();
    plain.addFile('clientes.csv', Buffer.from('a,b\n1,2\n'));
    expect(detectImportFile(file(plain.toBuffer(), 'export.zip'))).toMatchObject({
      detected_class: 'zip',
      format: 'zip',
    });
  });

  it('a ZIP of CSV whose content carries `xl/` or `word/document.xml` stays zip (entry names decide)', () => {
    const tricky = new AdmZip();
    // Stored (no compression): the bytes `xl/` and `word/document.xml` are in the file.
    tricky.addFile('clientes.csv', Buffer.from('ruta,nota\nxl/hoja,word/document.xml\n'));
    tricky.getEntry('clientes.csv')!.header.method = 0;
    const buffer = tricky.toBuffer();
    expect(buffer.includes('xl/', 0, 'latin1')).toBe(true);
    expect(detectImportFile(file(buffer, 'export.zip'))).toMatchObject({
      detected_class: 'zip',
    });
    // Random deflate data containing `xl/` by chance.
    const random = new AdmZip();
    const noise = Buffer.alloc(64 * 1024);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 2654435761) >>> 24;
    noise.write('xl/', 1000, 'latin1');
    random.addFile('datos.json', noise);
    random.getEntry('datos.json')!.header.method = 0;
    expect(detectImportFile(file(random.toBuffer(), 'datos.zip'))).toMatchObject({
      detected_class: 'zip',
    });
  });

  it('reads OLE as xls and refuses old Word files', () => {
    const xls = xlsxBuffer('biff8');
    expect(detectImportFile(file(xls, 'reporte.xls'))).toMatchObject({
      detected_class: 'sheet',
      sheetFormat: 'xls',
    });
    expect(detectImportFile(file(xls, 'carta.doc'))).toBeNull();
  });

  it('D19: CSV with `,` or `;`, TSV and delimited txt are sheets with their delimiter', () => {
    const comma = 'sku,nombre,precio\nA1,Camisa,1000\nA2,Pantalón,2000\n';
    const semi = 'Código;Nombre;Precio\nA1;"Camisa; roja";1.000,50\nA2;Pantalón;2.000\nA3;Gorra;300\n';
    expect(detectImportFile(file(comma, 'p.csv'))).toMatchObject({
      detected_class: 'sheet',
      sheetFormat: 'csv',
      delimiter: ',',
    });
    expect(detectImportFile(file(semi, 'siigo.csv'))).toMatchObject({ delimiter: ';' });
    // A World Office / Loggro «txt» export with tabs, no extension help.
    expect(
      detectImportFile(file('sku\tnombre\nA1\tCamisa\nA2\tGorra\n', 'export.txt')),
    ).toMatchObject({ detected_class: 'sheet', delimiter: '\t' });
    expect(
      detectImportFile(file('sku|nombre\nA1|Camisa\nA2|Gorra\n', 'datos.dat')),
    ).toMatchObject({ detected_class: 'sheet', delimiter: '|' });
    expect(detectImportFile(file('a\tb\n', 'x.tsv'))).toMatchObject({ delimiter: '\t' });
  });

  it('Excel XML 2003 and HTML tables saved as .xls are sheets', () => {
    const xml2003 =
      '<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"></Workbook>';
    expect(detectImportFile(file(xml2003, 'alegra.xls'))).toMatchObject({
      detected_class: 'sheet',
      sheetFormat: 'xls',
    });
    expect(
      detectImportFile(file('<html><table><tr><td>1</td></tr></table></html>', 'erp.xls')),
    ).toMatchObject({ detected_class: 'sheet', sheetFormat: 'xls' });
    expect(detectImportFile(file('<html><body>hola</body></html>', 'p.html'))).toBeNull();
  });

  it('an XML export with a `table` element is xml, not an HTML table', () => {
    const pma =
      '<?xml version="1.0" encoding="utf-8"?><pma_xml_export><database name="tienda"><table name="productos"><column name="sku">A1</column></table></database></pma_xml_export>';
    expect(detectImportFile(file(pma, 'productos.xml'))).toMatchObject({ detected_class: 'xml' });
    expect(detectImportFile(file('<table><tr><td>1</td></tr></table>', 'erp.xls'))).toMatchObject({
      detected_class: 'sheet',
      sheetFormat: 'xls',
    });
  });

  it('JSON (array, object, NDJSON) is json', () => {
    expect(detectImportFile(file('[{"sku":"A1"}]', 'p.json'))).toMatchObject({
      detected_class: 'json',
    });
    expect(detectImportFile(file('{"data":[{"sku":"A1"}]}', 'export'))).toMatchObject({
      detected_class: 'json',
    });
    expect(
      detectImportFile(file('{"sku":"A1"}\n{"sku":"A2"}\n', 'p.ndjson')),
    ).toMatchObject({ detected_class: 'json' });
  });

  it('XML: UBL derives to received documents, other XML stays xml', () => {
    const ubl =
      '<?xml version="1.0"?><Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"><cbc:ID>FE1</cbc:ID></Invoice>';
    expect(detectImportFile(file(ubl, 'fe.xml'))).toMatchObject({
      detected_class: 'xml',
      derived_target: 'received_documents_xml',
    });
    const plain = detectImportFile(file('<clientes><cliente/></clientes>', 'c.xml'));
    expect(plain).toMatchObject({ detected_class: 'xml' });
    expect(plain?.derived_target).toBeUndefined();
  });

  it('bank statements: OFX and MT940 by markers', () => {
    expect(
      detectImportFile(file('OFXHEADER:100\nDATA:OFXSGML\n<OFX><BANKMSGSRSV1>', 'e.ofx')),
    ).toMatchObject({ detected_class: 'bank', bankFormat: 'ofx' });
    expect(
      detectImportFile(
        file(':20:REF\n:25:123456\n:28C:1\n:60F:C201201COP1000,00\n', 'extracto.sta'),
      ),
    ).toMatchObject({ detected_class: 'bank', bankFormat: 'mt940' });
  });

  it('prose is free text; binary garbage and empty files are refused', () => {
    expect(
      detectImportFile(
        file('Hola, necesito cargar estos productos.\nCamisa roja talla M a 30 mil', 'nota.txt'),
      ),
    ).toMatchObject({ detected_class: 'text', format: 'text' });
    expect(detectImportFile(file(Buffer.from([0, 1, 2, 3, 0, 0, 255, 254, 0]), 'x.bin'))).toBeNull();
    expect(detectImportFile(file(Buffer.alloc(0), 'vacio.csv'))).toBeNull();
  });

  it('maps every detailed class to the stored ImportFormatClass', () => {
    expect(toImportStoredFormat('pdf_scan')).toBe('pdf');
    expect(toImportStoredFormat('docx')).toBe('text');
    expect(toImportStoredFormat('bank')).toBe('bank');
  });

  it('keeps detectIngestFile (scanners and legacy importers) unchanged', () => {
    expect(detectIngestFile(file('a,b\n1,2\n', 'p.csv'))).toMatchObject({
      kind: 'sheet',
      sheetFormat: 'csv',
    });
    expect(detectIngestFile(file('[{"a":1}]', 'p.json'))).toBeNull();
  });
});

describe('detectImportDelimiter', () => {
  it('ignores separators inside quotes and needs two lines', () => {
    expect(detectImportDelimiter('a;b\n"x,y";z\n"p,q";r\n')).toBe(';');
    expect(detectImportDelimiter('una sola línea, con coma')).toBeNull();
  });

  it('D19: `;` with decimal commas (Spanish-locale Excel export) is `;`, not `,`', () => {
    const rows = (header: string, row: (i: number) => string) =>
      [header, ...Array.from({ length: 5 }, (_, i) => row(i + 1))].join('\n') + '\n';
    // One `;` per line and one decimal comma per data row.
    expect(
      detectImportDelimiter(rows('Referencia;Precio', (i) => `REF-${i};1.234,5${i}`)),
    ).toBe(';');
    // Two `;` and two decimal commas per data row.
    expect(
      detectImportDelimiter(
        rows('SKU;Costo;Precio', (i) => `A${i};1.234,50;2.000,7${i}`),
      ),
    ).toBe(';');
    expect(
      detectImportDelimiter(
        rows('SKU;Nombre;Costo;Precio', (i) => `A${i};Camisa;1.234,50;2.000,7${i}`),
      ),
    ).toBe(';');
    // Every column numeric, with and without a header row.
    expect(
      detectImportDelimiter(rows('Costo;Precio;Saldo', (i) => `${i},5;2,25;3,7${i}`)),
    ).toBe(';');
    expect(
      detectImportDelimiter(
        Array.from({ length: 5 }, (_, i) => `${i},5;2,25;3,7${i}`).join('\n'),
      ),
    ).toBe(';');
  });

  it('keeps `,` for comma CSVs, including numeric ones and text with a stray `;`', () => {
    expect(detectImportDelimiter('a,b,c\n1,2,3\n4,5,6\n')).toBe(',');
    expect(
      detectImportDelimiter('sku,nombre\nA1,Camisa; talla M\nA2,Pantalón\nA3,Gorra\n'),
    ).toBe(',');
    expect(detectImportDelimiter('a\tb\n1,5\t2\n3,5\t4\n')).toBe('\t');
  });
});
