import type { ImportDeferredKind } from '../../contracts/imports-contract';
import { ImportParseSemaphore } from './parse-semaphore';
import { UBL_HEADERS, UBL_TABLE_KEY, XmlUblExtractor } from './xml.extractor';
import { collect, escapeForXml, rowsOf } from './tabular.fixtures-spec';

const ctx = { store_id: 1, locale: 'es-CO' };

function input(text: string, file_name = 'factura.xml') {
  const buffer = Buffer.from(text, 'utf8');
  return {
    source_id: 1,
    file_name,
    mime: 'application/xml',
    format: 'xml' as const,
    size_bytes: buffer.length,
    buffer,
  };
}

const CBC = 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2';
const CAC = 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2';

function party(role: string, nit: string, name: string): string {
  return `<cac:${role}><cac:Party><cac:PartyTaxScheme><cbc:RegistrationName>${name}</cbc:RegistrationName><cbc:CompanyID>${nit}</cbc:CompanyID></cac:PartyTaxScheme></cac:Party></cac:${role}>`;
}

const INVOICE = `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cbc="${CBC}" xmlns:cac="${CAC}">
  <cbc:ID>SETP990000002</cbc:ID>
  <cbc:UUID>abc123cufe</cbc:UUID>
  <cbc:IssueDate>2026-12-01</cbc:IssueDate>
  <cbc:DocumentCurrencyCode>COP</cbc:DocumentCurrencyCode>
  ${party('AccountingSupplierParty', '900123456', 'Proveedor SAS')}
  ${party('AccountingCustomerParty', '800999888', 'Mi Tienda')}
  <cac:TaxTotal><cbc:TaxAmount currencyID="COP">19000.00</cbc:TaxAmount></cac:TaxTotal>
  <cac:LegalMonetaryTotal><cbc:PayableAmount currencyID="COP">119000.00</cbc:PayableAmount></cac:LegalMonetaryTotal>
  <cac:InvoiceLine><cbc:ID>1</cbc:ID></cac:InvoiceLine>
  <cac:InvoiceLine><cbc:ID>2</cbc:ID></cac:InvoiceLine>
</Invoice>`;

const EXPECTED_ROW = [
  'invoice',
  'SETP990000002',
  'abc123cufe',
  '2026-12-01',
  'COP',
  '900123456',
  'Proveedor SAS',
  '800999888',
  'Mi Tienda',
  '19000.00',
  '119000.00',
  '2',
];

describe('XmlUblExtractor (u1-04, §3.1 etapa 2, §5.3.3)', () => {
  jest.setTimeout(60_000);
  const semaphore = () => new ImportParseSemaphore(1);

  it('a UBL invoice becomes one header row and derives to received documents', async () => {
    const derived: ImportDeferredKind[] = [];
    const chunks = await collect(
      new XmlUblExtractor({}, { semaphore: semaphore(), onDerived: (t) => derived.push(t) }).extract(
        input(INVOICE),
        ctx,
      ),
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ table_key: UBL_TABLE_KEY, headers: [...UBL_HEADERS] });
    expect(chunks[0].rows).toEqual([EXPECTED_ROW]);
    expect(derived).toEqual(['received_documents_xml']);
  });

  it('reads the invoice wrapped in a DIAN AttachedDocument', async () => {
    const attached = `<?xml version="1.0"?>
<AttachedDocument xmlns="urn:oasis:names:specification:ubl:schema:xsd:AttachedDocument-2" xmlns:cbc="${CBC}" xmlns:cac="${CAC}">
  <cac:Attachment><cac:ExternalReference><cbc:Description>${escapeForXml(INVOICE.replace(/^<\?xml[^>]*\?>\s*/, ''))}</cbc:Description></cac:ExternalReference></cac:Attachment>
</AttachedDocument>`;
    const derived: ImportDeferredKind[] = [];
    const chunks = await collect(
      new XmlUblExtractor({}, { semaphore: semaphore(), onDerived: (t) => derived.push(t) }).extract(
        input(attached),
        ctx,
      ),
    );
    expect(rowsOf(chunks)).toEqual([EXPECTED_ROW]);
    expect(derived).toEqual(['received_documents_xml']);
  });

  it('any other XML is a table of its most repeated element', async () => {
    const xml = `<export sistema="otro"><meta><fecha>2026</fecha></meta><clientes>
      <cliente id="1"><nit>900</nit><nombre>ACME</nombre></cliente>
      <cliente id="2"><nit>800</nit><nombre>Beta</nombre><telefono>300</telefono></cliente>
      <cliente id="3"><nit>700</nit><nombre>Gama</nombre></cliente>
    </clientes></export>`;
    const derived: ImportDeferredKind[] = [];
    const chunks = await collect(
      new XmlUblExtractor({}, { semaphore: semaphore(), onDerived: (t) => derived.push(t) }).extract(
        input(xml, 'clientes.xml'),
        ctx,
      ),
    );
    expect(chunks[0]).toMatchObject({
      table_key: 'x1',
      locator: 'cliente',
      headers: ['@id', 'nit', 'nombre', 'telefono'],
    });
    expect(chunks[0].rows).toEqual([
      ['1', '900', 'ACME'],
      ['2', '800', 'Beta', '300'],
      ['3', '700', 'Gama'],
    ]);
    expect(derived).toEqual([]);
  });

  it('above the run cap raises the row limit with the full count', async () => {
    const xml = `<r>${Array.from({ length: 30 }, (_, i) => `<p><sku>A${i}</sku></p>`).join('')}</r>`;
    await expect(
      collect(
        new XmlUblExtractor({}, { semaphore: semaphore() }).extract(input(xml), {
          ...ctx,
          maxRows: 20,
        }),
      ),
    ).rejects.toMatchObject({ code: 'IMPORT_RUN_ROW_LIMIT', rows: 30 });
  });

  it('a damaged XML is a readable error', async () => {
    await expect(
      collect(new XmlUblExtractor({}, { semaphore: semaphore() }).extract(input('<a><b></a>'), ctx)),
    ).rejects.toMatchObject({ reason: 'unreadable' });
  });

  it('handles only the xml class', () => {
    const extractor = new XmlUblExtractor();
    expect(extractor.canHandle(input('<a/>'))).toBe(true);
    expect(extractor.canHandle({ ...input('<a/>'), format: 'text' })).toBe(false);
  });
  it('decodes a non-UTF-8 XML by its declaration or BOM (exports of local ERPs keep their accents)', async () => {
    const body = '<clientes><cliente><nombre>Ferretería Ñandú</nombre></cliente><cliente><nombre>Café</nombre></cliente></clientes>';
    const latin1 = Buffer.from(`<?xml version="1.0" encoding="ISO-8859-1"?>${body}`, 'latin1');
    const undeclared = Buffer.from(`<?xml version="1.0"?>${body}`, 'latin1');
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`<?xml version="1.0" encoding="UTF-16"?>${body}`, 'utf16le')]);
    for (const buffer of [latin1, undeclared, utf16]) {
      const chunks = await collect(
        new XmlUblExtractor({}, { semaphore: new ImportParseSemaphore(1) }).extract(
          { ...input(''), file_name: 'clientes.xml', buffer, size_bytes: buffer.length },
          ctx,
        ),
      );
      expect(rowsOf(chunks).flat()).toEqual(expect.arrayContaining(['Ferretería Ñandú', 'Café']));
    }
  });
});
