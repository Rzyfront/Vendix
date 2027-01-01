import { UblSupportDocumentBuilder } from './ubl-support-document.builder';
import {
  DianCustomerData,
  DianIssuerData,
  DianSoftwareSecurity,
} from '../interfaces/dian-config.interface';
import { ProviderInvoiceData } from '../../invoice-provider.interface';

describe('UblSupportDocumentBuilder', () => {
  const buyer: DianIssuerData = {
    document_type: '31',
    nit: '900123456',
    nit_dv: '7',
    legal_name: 'Vendix SAS',
    trade_name: 'Vendix',
    address_line: 'Calle 1 # 2-3',
    city_code: '11001',
    city_name: 'Bogota',
    department_code: '11',
    department_name: 'Bogota',
    country_code: 'CO',
    postal_code: '110111',
    email: 'contabilidad@vendix.test',
    tax_regime: '1',
    tax_scheme: 'O-48',
  };
  const seller: DianCustomerData = {
    document_type: 'CC',
    document_number: '123456789',
    verification_digit: null,
    legal_name: 'Proveedor No Obligado',
    address_line: 'Carrera 4 # 5-6',
    city_code: '11001',
    city_name: 'Bogota',
    department_code: '11',
    department_name: 'Bogota',
    country_code: 'CO',
    tax_regime: '2',
    tax_responsibilities: ['R-99-PN'],
    person_type: 'NATURAL',
    ciiu_code: null,
  };
  const software_security: DianSoftwareSecurity = {
    software_id: 'software-1',
    software_pin: 'pin',
    software_security_code: 'hash',
  };
  const baseDocument: ProviderInvoiceData = {
    invoice_number: 'DS100',
    invoice_type: 'support_document',
    issue_date: '2026-03-10',
    issue_time: '10:00:00-05:00',
    due_date: '2026-03-20',
    customer_name: seller.legal_name || '',
    customer_tax_id: seller.document_number,
    subtotal_amount: '1000.00',
    discount_amount: '0.00',
    tax_amount: '190.00',
    withholding_amount: '120.00',
    total_amount: '1190.00',
    currency: 'COP',
    items: [
      {
        description: 'Servicio profesional',
        quantity: '1',
        unit_price: '1000.00',
        discount_amount: '0.00',
        tax_amount: '190.00',
        total_amount: '1190.00',
      },
    ],
    taxes: [
      {
        tax_name: 'IVA',
        tax_rate: '19',
        taxable_amount: '1000.00',
        tax_amount: '190.00',
      },
    ],
    notes: 'Documento soporte compra a no obligado',
  };

  it('builds support document XML with DIAN type 05 and CUDS scheme', () => {
    const xml = UblSupportDocumentBuilder.buildDocument({
      support_document_data: baseDocument,
      buyer,
      seller,
      software_security,
      cuds: 'cuds-hash',
      environment: 'test',
    });

    expect(xml).toContain('<cbc:CustomizationID>10</cbc:CustomizationID>');
    expect(xml).toContain('<cbc:InvoiceTypeCode>05</cbc:InvoiceTypeCode>');
    expect(xml).toContain('schemeName="CUDS-SHA384"');
    expect(xml).toContain('<cbc:CompanyID schemeAgencyID="195"');
    expect(xml).toContain('>123456789</cbc:CompanyID>');
    // El DV viaja en `@schemeID`, nunca pegado al número: §11.2 toma el
    // identificador de este XPath para el hash y lo exige desnudo.
    expect(xml).toContain('>900123456</cbc:CompanyID>');
    expect(xml).not.toContain('900123456-7');
  });

  describe('proveedor con datos propios (documento soporte de la plataforma)', () => {
    const build = (seller_change: Partial<DianCustomerData>, resident: boolean) =>
      UblSupportDocumentBuilder.buildDocument({
        support_document_data: { ...baseDocument, support_seller: { resident } },
        buyer,
        seller: { ...seller, ...seller_change },
        software_security,
        cuds: 'cuds-hash',
        environment: 'test',
      }).split('<cac:AccountingCustomerParty>')[0];

    it('declara su ciudad y persona natural, sin tomar nada del comprador', () => {
      const xml = build({ city_code: '05001', city_name: 'Medellín', department_code: '05' }, true);
      const party = xml.slice(xml.indexOf('<cac:AccountingSupplierParty>'));
      expect(xml).toContain('<cbc:CustomizationID>10</cbc:CustomizationID>');
      expect(party).toContain('<cbc:AdditionalAccountID>2</cbc:AdditionalAccountID>');
      expect(party).toContain('<cbc:ID>05001</cbc:ID>');
      expect(party).not.toContain(buyer.email);
      expect(party).not.toContain('110111');
    });

    it('un proveedor del exterior sale como no residente y con su país', () => {
      const xml = build(
        {
          document_type: '50',
          country_code: 'US',
          city_code: undefined,
          city_name: 'Miami',
          department_code: undefined,
          department_name: 'Florida',
        },
        false,
      );
      expect(xml).toContain('<cbc:CustomizationID>11</cbc:CustomizationID>');
      expect(xml).toContain('<cbc:IdentificationCode>US</cbc:IdentificationCode>');
      expect(xml).toContain('<cbc:CityName>Miami</cbc:CityName>');
      // DSAJ17b (rechazo): el nombre es el de la tabla 16.4.1.
      expect(xml).toMatch(
        /<cbc:IdentificationCode>US<\/cbc:IdentificationCode>\s*<cbc:Name languageID="es">Estados Unidos<\/cbc:Name>/,
      );
      expect(xml).not.toContain('Colombia</cbc:Name>');
    });

    it('un no residente con dirección en Colombia declara su municipio y Colombia', () => {
      const xml = build({ document_type: '41' }, false);
      expect(xml).toContain('<cbc:CustomizationID>11</cbc:CustomizationID>');
      expect(xml).toContain('schemeName="41"');
      expect(xml).toContain('<cbc:ID>11001</cbc:ID>');
      expect(xml).toContain('<cbc:Name languageID="es">Colombia</cbc:Name>');
    });

    it('sin esos datos (tiendas) conserva el respaldo de siempre', () => {
      const xml = UblSupportDocumentBuilder.buildDocument({
        support_document_data: baseDocument,
        buyer,
        seller,
        software_security,
        cuds: 'cuds-hash',
        environment: 'test',
      }).split('<cac:AccountingCustomerParty>')[0];
      expect(xml).toContain('<cbc:AdditionalAccountID>1</cbc:AdditionalAccountID>');
      expect(xml).toContain(buyer.email);
    });
  });

  /**
   * DSFC01–DSFC04 son de RECHAZO: cada ítem declara fecha de compra y forma de
   * transmisión. DSFC02b exige que esa fecha sea la de la firma, que sale de
   * `cbc:IssueDate`.
   */
  it('cada ítem declara la fecha de compra y «Por operación»', () => {
    const xml = UblSupportDocumentBuilder.buildDocument({
      support_document_data: {
        ...baseDocument,
        items: [baseDocument.items[0], baseDocument.items[0]],
      },
      buyer,
      seller,
      software_security,
      cuds: 'cuds-hash',
      environment: 'test',
    });
    const lines = xml.split('<cac:InvoiceLine>').slice(1);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).toMatch(
        /<\/cbc:LineExtensionAmount>\s*<cac:InvoicePeriod>\s*<cbc:StartDate>2026-03-10<\/cbc:StartDate>\s*<cbc:DescriptionCode>1<\/cbc:DescriptionCode>\s*<cbc:Description>Por operación<\/cbc:Description>\s*<\/cac:InvoicePeriod>/,
      );
    }
  });

  it('builds support adjustment note XML with DIAN type 95 and original CUDS reference', () => {
    const xml = UblSupportDocumentBuilder.buildAdjustmentNote({
      support_adjustment_data: {
        ...baseDocument,
        invoice_number: 'NADS100',
        invoice_type: 'support_adjustment_note',
        original_invoice_number: 'DS100',
        original_invoice_cufe: 'original-cuds',
        original_invoice_issue_date: '2026-03-10',
      },
      buyer,
      seller,
      software_security,
      cuds: 'adjustment-cuds',
      environment: 'test',
      original_support_document_number: 'DS100',
      original_support_document_cuds: 'original-cuds',
      original_support_document_date: '2026-03-10',
    });

    expect(xml).toContain(
      '<cbc:CreditNoteTypeCode>95</cbc:CreditNoteTypeCode>',
    );
    expect(xml).toContain('schemeName="CUDS-SHA384"');
    expect(xml).toContain('<cbc:ID>DS100</cbc:ID>');
    expect(xml).toContain(
      '<cbc:UUID schemeName="CUDS-SHA384">original-cuds</cbc:UUID>',
    );
  });

  /**
   * Anexo Técnico 19 — the support document's `cac:AccountingCustomerParty`
   * (the buyer side) follows the same structural branch as the invoice. The
   * buyer is always JURIDICA in practice (an organization buying from a no-
   * obligado), but the builder must accept both branches to round out the
   * customer-side coverage.
   */
  describe('DianExtensions — Res. 000167/2021 DSAB04–DSAB12, DSAB19, DSAB36', () => {
    const control = {
      invoice_authorization: '18764000001234',
      authorization_start_date: '2026-01-01',
      authorization_end_date: '2027-01-01',
      prefix: 'DS',
      range_from: '1',
      range_to: '5000',
    };
    const between = (xml: string, tag: string) =>
      xml.slice(xml.indexOf(`<${tag}`), xml.indexOf(`</${tag}>`));

    it('declares the authorized numbering, the issuer as ProviderID and the QR on the support document', () => {
      const xml = UblSupportDocumentBuilder.buildDocument({
        support_document_data: { ...baseDocument, control },
        buyer,
        seller,
        software_security,
        cuds: 'cuds-hash',
        environment: 'test',
      });

      const invoice_control = between(xml, 'sts:InvoiceControl');
      expect(invoice_control).toContain(
        '<sts:InvoiceAuthorization>18764000001234</sts:InvoiceAuthorization>',
      );
      expect(invoice_control).toContain('<cbc:StartDate>2026-01-01</cbc:StartDate>');
      expect(invoice_control).toContain('<cbc:EndDate>2027-01-01</cbc:EndDate>');
      expect(invoice_control).toContain('<sts:Prefix>DS</sts:Prefix>');
      expect(invoice_control).toContain('<sts:From>1</sts:From>');
      expect(invoice_control).toContain('<sts:To>5000</sts:To>');
      expect(between(xml, 'sts:ProviderID')).toContain('schemeID="7"');
      expect(xml).toMatch(/<sts:ProviderID[^>]*>900123456<\/sts:ProviderID>/);
      expect(xml).toContain(
        '<sts:QRCode>https://catalogo-vpfe-hab.dian.gov.co/document/searchqr?documentkey=cuds-hash</sts:QRCode>',
      );
    });

    it('omits InvoiceControl on the adjustment note but keeps ProviderID and QR', () => {
      const xml = UblSupportDocumentBuilder.buildAdjustmentNote({
        support_adjustment_data: {
          ...baseDocument,
          invoice_number: 'NASVS1',
          invoice_type: 'support_adjustment_note',
          control,
        },
        buyer,
        seller,
        software_security,
        cuds: 'nas-cuds',
        environment: 'production',
        original_support_document_number: 'DS100',
        original_support_document_cuds: 'cuds-original',
        original_support_document_date: '2026-03-10',
      });

      expect(xml).not.toContain('sts:InvoiceControl');
      expect(xml).toMatch(/<sts:ProviderID[^>]*>900123456<\/sts:ProviderID>/);
      expect(xml).toContain(
        '<sts:QRCode>https://catalogo-vpfe.dian.gov.co/document/searchqr?documentkey=nas-cuds</sts:QRCode>',
      );
    });
  });

  describe('buildCustomerParty — Anexo 19 customer branch (buyer)', () => {
    it('persona jurídica buyer → cac:PartyLegalEntity + CompanyID@schemeID=NIT', () => {
      const xml = UblSupportDocumentBuilder.buildDocument({
        support_document_data: baseDocument,
        buyer,
        seller,
        software_security,
        cuds: 'cuds-hash',
        environment: 'test',
      });
      const customer_block = xml.slice(
        xml.indexOf('<cac:AccountingCustomerParty>'),
        xml.indexOf('</cac:AccountingCustomerParty>') +
          '</cac:AccountingCustomerParty>'.length,
      );
      // The buyer's `cac:AccountingCustomerParty` is JURIDICA because the
      // support document maps the buyer (legal entity) to the customer role;
      // `buildCustomerParty` emits `cac:PartyLegalEntity` with CompanyID +
      // RegistrationName.
      expect(customer_block).toContain('<cac:PartyLegalEntity>');
      // The buyer's NIT-DV value lands at cac:CompanyID as `<NIT>-<DV>`
      // (canonical Anexo 19 form).
      expect(customer_block).toMatch(
        /schemeID="7"[^>]*>900123456<\/cbc:CompanyID>/,
      );
    });
  });

  /**
   * `sellerAsSupplier` — el vendedor NO OBLIGADO a facturar viaja por la ruta
   * del emisor (`buildSupplierParty`), así que su `cac:PartyTaxScheme` sale del
   * mismo resolvedor que el de una factura normal. Tenía dos defectos.
   */
  describe('sellerAsSupplier — el vendedor no obligado no puede salir como responsable de IVA', () => {
    function supplierBlockOf(seller_override: Partial<DianCustomerData>): string {
      const xml = UblSupportDocumentBuilder.buildDocument({
        support_document_data: baseDocument,
        buyer,
        seller: { ...seller, ...seller_override },
        software_security,
        cuds: 'cuds-hash',
        environment: 'test',
      });
      return xml.slice(
        xml.indexOf('<cac:AccountingSupplierParty>'),
        xml.indexOf('</cac:AccountingSupplierParty>') +
          '</cac:AccountingSupplierParty>'.length,
      );
    }

    it('sin tax_regime declarado el vendedor sale ZZ / No aplica, no IVA', () => {
      // DEFECTO 1: el default era `seller.tax_regime || '2'`, y el constructor
      // decidía con `tax_regime !== '49'`. Como '2' no es '49', TODO vendedor
      // sin régimen — el caso normal de un no obligado a facturar — quedaba
      // declarado responsable de IVA. El respaldo correcto es el contrario:
      // sólo '48' afirma responsabilidad.
      const block = supplierBlockOf({ tax_regime: undefined });

      expect(block).toMatch(
        /<cac:TaxScheme>\s*<cbc:ID>ZZ<\/cbc:ID>\s*<cbc:Name>No aplica<\/cbc:Name>/,
      );
      expect(block).not.toContain('<cbc:Name>IVA</cbc:Name>');
    });

    it("tax_regime '2' tampoco afirma IVA", () => {
      expect(supplierBlockOf({ tax_regime: '2' })).toMatch(
        /<cac:TaxScheme>\s*<cbc:ID>ZZ<\/cbc:ID>/,
      );
    });

    it('conserva TODAS las responsabilidades, no sólo la primera', () => {
      // DEFECTO 2: `seller.tax_responsibilities?.[0]` descartaba el resto. El
      // anexo permite varias separadas por ';' y el ejemplo canónico es
      // 'O-13;O-15'; quedarse con la primera pierde declaraciones reales.
      const block = supplierBlockOf({
        tax_responsibilities: ['O-13', 'O-15', 'O-23'],
      });

      expect(block).toMatch(/TaxLevelCode[^>]*>O-13;O-15;O-23</);
    });

    it('un vendedor responsable de IVA (O-48) sí declara 01 / IVA', () => {
      const block = supplierBlockOf({ tax_responsibilities: ['O-48'] });

      expect(block).toMatch(
        /<cac:TaxScheme>\s*<cbc:ID>01<\/cbc:ID>\s*<cbc:Name>IVA<\/cbc:Name>/,
      );
    });

    it('un vendedor responsable de INC (O-33) declara 04 / INC', () => {
      const block = supplierBlockOf({ tax_responsibilities: ['O-33'] });

      expect(block).toMatch(
        /<cac:TaxScheme>\s*<cbc:ID>04<\/cbc:ID>\s*<cbc:Name>INC<\/cbc:Name>/,
      );
    });
  });

  it('support adjustment note emits the line AllowanceCharge with ID and factor (FBE01)', () => {
    const xml = UblSupportDocumentBuilder.buildAdjustmentNote({
      support_adjustment_data: {
        ...baseDocument,
        invoice_number: 'NADS101',
        invoice_type: 'support_adjustment_note',
        original_invoice_number: 'DS100',
        original_invoice_cufe: 'original-cuds',
        original_invoice_issue_date: '2026-03-10',
        items: [{ ...baseDocument.items[0], discount_amount: '100.00' }],
      },
      buyer,
      seller,
      software_security,
      cuds: 'adjustment-cuds',
      environment: 'test',
      original_support_document_number: 'DS100',
      original_support_document_cuds: 'original-cuds',
      original_support_document_date: '2026-03-10',
    });
    const group = xml.match(
      /<cac:CreditNoteLine>[\s\S]*?<cac:AllowanceCharge>([\s\S]*?)<\/cac:AllowanceCharge>/,
    )![1];

    expect(group).toContain('<cbc:ID>1</cbc:ID>');
    expect(group).toContain(
      '<cbc:MultiplierFactorNumeric>10.00</cbc:MultiplierFactorNumeric>',
    );
    expect(group.indexOf('<cbc:MultiplierFactorNumeric>')).toBeLessThan(
      group.indexOf('<cbc:Amount '),
    );
    expect(group).toContain('<cbc:BaseAmount');
  });

  /** Reglas de rechazo del anexo (Res. 000167/2021 v1.1) para la nota de ajuste. */
  describe('nota de ajuste (QUI-1381)', () => {
    const build = (over: Partial<ProviderInvoiceData> = {}) =>
      UblSupportDocumentBuilder.buildAdjustmentNote({
        support_adjustment_data: {
          ...baseDocument,
          invoice_number: 'NASV1',
          invoice_type: 'support_adjustment_note',
          notes: 'Rebaja o descuento: acordado con el proveedor',
          ...over,
        },
        buyer,
        seller,
        software_security,
        cuds: 'cuds-nota',
        environment: 'test',
        original_support_document_number: 'DS100',
        original_support_document_cuds: 'cuds-original',
        original_support_document_date: '2026-03-10',
      });

    it('NSAD03: lleva el nombre de perfil propio de la nota', () => {
      expect(build()).toContain(
        '<cbc:ProfileID>DIAN 2.1: Nota de ajuste al documento soporte en adquisiciones efectuadas a sujetos no obligados a expedir factura o documento equivalente</cbc:ProfileID>',
      );
    });

    it('NSAN01–NSAN04: declara los medios de pago antes de los impuestos', () => {
      const xml = build();
      expect(xml).toContain('<cbc:PaymentDueDate>2026-03-20</cbc:PaymentDueDate>');
      expect(xml.indexOf('<cac:PaymentMeans>')).toBeGreaterThan(
        xml.indexOf('</cac:AccountingCustomerParty>'),
      );
      expect(xml.indexOf('<cac:PaymentMeans>')).toBeLessThan(
        xml.indexOf('<cac:TaxTotal>'),
      );
    });

    it('NSAS01, NSAU04 y NSAZ09: cada línea lleva su IVA y su identificación', () => {
      const xml = build();
      const line = xml.slice(xml.indexOf('<cac:CreditNoteLine>'));
      expect(line).toContain('<cac:TaxTotal>');
      expect(line).toContain('<cbc:Percent>19.00</cbc:Percent>');
      expect(line).toContain('<cac:StandardItemIdentification>');
      expect(line).toContain('<cbc:CreditedQuantity unitCode="EA">1</cbc:CreditedQuantity>');
    });

    it.each([
      ['2', '2'],
      [undefined, '5'],
      ['6', '5'],
    ])('concepto %s sale como %s', (note_concept_code, expected) => {
      expect(build({ note_concept_code })).toContain(
        `<cbc:ResponseCode>${expected}</cbc:ResponseCode>`,
      );
    });

    it('con los datos propios del proveedor no toma los del comprador', () => {
      const party = build({ support_seller: { resident: true } }).split(
        '<cac:AccountingCustomerParty>',
      )[0];
      expect(party.slice(party.indexOf('<cac:AccountingSupplierParty>'))).not.toContain(
        buyer.email,
      );
    });
  });

  /** Caso real de QUI-1549: persona natural residente, rechazada con 4 reglas. */
  it('QUI-1549: cumple DSAZ13, DSAD03 y DSAJ08a para una persona natural', () => {
    const xml = UblSupportDocumentBuilder.buildDocument({
      support_document_data: {
        ...baseDocument,
        support_seller: { resident: true },
      },
      buyer,
      seller: {
        ...seller,
        document_type: '31',
        document_number: '1006582204',
        verification_digit: '5',
        address_line: 'Carrera 36 # 14 f - 16',
        city_code: '44001',
        city_name: 'Riohacha',
        department_code: '44',
        department_name: 'La Guajira',
        postal_code: '440001',
      },
      software_security,
      cuds: 'cuds',
      environment: 'test',
    });

    expect(xml).toContain(
      '<cbc:ProfileID>DIAN 2.1: documento soporte en adquisiciones efectuadas a no obligados a facturar.</cbc:ProfileID>',
    );
    expect(xml).toContain(
      '<cbc:ID schemeID="999" schemeName="Estándar de adopción del contribuyente">1</cbc:ID>',
    );
    const party = xml.slice(
      xml.indexOf('<cac:AccountingSupplierParty>'),
      xml.indexOf('</cac:AccountingSupplierParty>'),
    );
    const address = party.slice(
      party.indexOf('<cac:PhysicalLocation>'),
      party.indexOf('</cac:PhysicalLocation>'),
    );
    for (const element of [
      '<cbc:ID>44001</cbc:ID>',
      '<cbc:CityName>',
      '<cbc:PostalZone>440001</cbc:PostalZone>',
      '<cbc:CountrySubentity>',
      '<cbc:CountrySubentityCode>44</cbc:CountrySubentityCode>',
      '<cbc:Line>Carrera 36 # 14 f - 16</cbc:Line>',
      '<cbc:IdentificationCode>CO</cbc:IdentificationCode>',
    ]) {
      expect(address).toContain(element);
    }
    expect(party).toContain('<cbc:AdditionalAccountID>2</cbc:AdditionalAccountID>');
    expect(party).toContain('schemeID="5" schemeName="31">1006582204<');
  });
});
