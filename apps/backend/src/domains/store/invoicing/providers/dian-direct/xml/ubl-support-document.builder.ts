import { create } from 'xmlbuilder2';
import { UBL_NAMESPACES, UBL_CONSTANTS } from './xml-namespaces';
import { UblCommonBuilder } from './ubl-common.builder';
import {
  dianLineExtension,
  dianPriceAmount,
  toDecimal,
} from '../../../utils/dian-money.util';
import {
  DIAN_DOCUMENT_TYPES,
  DIAN_OPERATION_TYPES,
} from '../constants/dian-document-types';
import { dianCountryName } from '../constants/dian-country-names';
import {
  DianCustomerData,
  DianIssuerData,
  DianSoftwareSecurity,
} from '../interfaces/dian-config.interface';
import { ProviderInvoiceData } from '../../invoice-provider.interface';
import {
  DEFAULT_STORE_TIMEZONE,
  localTimeString,
} from '../../../../../../common/utils/store-timezone.util';

const SUPPORT_DOCUMENT_PROFILE_ID =
  'DIAN 2.1: Documento Soporte en adquisiciones efectuadas a sujetos no obligados a expedir factura de venta o documento equivalente';

export class UblSupportDocumentBuilder {
  static buildDocument(params: {
    support_document_data: ProviderInvoiceData;
    buyer: DianIssuerData;
    seller: DianCustomerData;
    software_security: DianSoftwareSecurity;
    cuds: string;
    environment: 'test' | 'production';
  }): string {
    const {
      support_document_data,
      buyer,
      seller,
      software_security,
      cuds,
      environment,
    } = params;
    const currency =
      support_document_data.currency || UBL_CONSTANTS.DEFAULT_CURRENCY;
    const doc = UblSupportDocumentBuilder.createRoot('Invoice');

    UblSupportDocumentBuilder.buildSharedMetadata(doc, {
      data: support_document_data,
      buyer,
      software_security,
      cuds,
      environment,
      document_type_code: DIAN_DOCUMENT_TYPES.SUPPORT_DOCUMENT,
      document_type_element: 'InvoiceTypeCode',
    });

    // `cbc:DueDate` lo emite ahora `buildSharedMetadata`, en su posición de la
    // secuencia. Aquí quedaba detrás de todo el bloque de metadatos.

    if (support_document_data.support_seller) {
      // El vendedor puede estar fuera de Colombia: su dirección se valida como
      // la de una contraparte, no como la del emisor.
      UblCommonBuilder.buildSupplierParty(
        doc,
        UblSupportDocumentBuilder.declaredSeller(seller),
        undefined,
        'adquiriente',
      );
    } else {
      UblCommonBuilder.buildSupplierParty(
        doc,
        UblSupportDocumentBuilder.sellerAsSupplier(seller, buyer),
      );
    }
    UblCommonBuilder.buildCustomerParty(
      doc,
      UblSupportDocumentBuilder.buyerAsCustomer(buyer),
    );
    UblSupportDocumentBuilder.buildPaymentMeans(doc, support_document_data);
    UblCommonBuilder.buildTaxTotals(doc, support_document_data.taxes, currency);
    UblSupportDocumentBuilder.buildLegalMonetaryTotal(
      doc,
      support_document_data,
      currency,
    );
    UblCommonBuilder.buildInvoiceLines(
      doc,
      support_document_data.items,
      support_document_data.taxes,
      currency,
      // DSFC01–DSFC04 (rechazo): cada ítem declara la fecha de compra y la forma
      // de transmisión (tabla 16.1.6). «Por operación» exige que esa fecha sea la
      // de la firma (DSFC02b), que `signXml` ya toma de `cbc:IssueDate`.
      {
        start_date: support_document_data.issue_date,
        code: '1',
        description: 'Por operación',
      },
    );

    return doc.end({ prettyPrint: true });
  }

  static buildAdjustmentNote(params: {
    support_adjustment_data: ProviderInvoiceData;
    buyer: DianIssuerData;
    seller: DianCustomerData;
    software_security: DianSoftwareSecurity;
    cuds: string;
    environment: 'test' | 'production';
    original_support_document_number?: string;
    original_support_document_cuds?: string;
    original_support_document_date?: string;
  }): string {
    const {
      support_adjustment_data,
      buyer,
      seller,
      software_security,
      cuds,
      environment,
      original_support_document_number,
      original_support_document_cuds,
      original_support_document_date,
    } = params;
    const currency =
      support_adjustment_data.currency || UBL_CONSTANTS.DEFAULT_CURRENCY;
    const doc = UblSupportDocumentBuilder.createRoot('CreditNote');

    UblSupportDocumentBuilder.buildSharedMetadata(doc, {
      data: support_adjustment_data,
      buyer,
      software_security,
      cuds,
      environment,
      document_type_code: DIAN_DOCUMENT_TYPES.SUPPORT_ADJUSTMENT_NOTE,
      document_type_element: 'CreditNoteTypeCode',
    });

    const discrepancy = doc.ele(UBL_NAMESPACES.CAC, 'DiscrepancyResponse');
    discrepancy
      .ele(UBL_NAMESPACES.CBC, 'ReferenceID')
      .txt(original_support_document_number || '');
    discrepancy.ele(UBL_NAMESPACES.CBC, 'ResponseCode').txt('5');
    discrepancy
      .ele(UBL_NAMESPACES.CBC, 'Description')
      .txt(support_adjustment_data.notes || 'Nota de ajuste documento soporte');

    if (original_support_document_number) {
      const billing_ref = doc.ele(UBL_NAMESPACES.CAC, 'BillingReference');
      const invoice_ref = billing_ref.ele(
        UBL_NAMESPACES.CAC,
        'InvoiceDocumentReference',
      );
      invoice_ref
        .ele(UBL_NAMESPACES.CBC, 'ID')
        .txt(original_support_document_number);
      if (original_support_document_cuds) {
        invoice_ref
          .ele(UBL_NAMESPACES.CBC, 'UUID')
          .att('schemeName', 'CUDS-SHA384')
          .txt(original_support_document_cuds);
      }
      if (original_support_document_date) {
        invoice_ref
          .ele(UBL_NAMESPACES.CBC, 'IssueDate')
          .txt(original_support_document_date);
      }
    }

    UblCommonBuilder.buildSupplierParty(
      doc,
      UblSupportDocumentBuilder.sellerAsSupplier(seller, buyer),
    );
    UblCommonBuilder.buildCustomerParty(
      doc,
      UblSupportDocumentBuilder.buyerAsCustomer(buyer),
    );
    UblCommonBuilder.buildTaxTotals(
      doc,
      support_adjustment_data.taxes,
      currency,
    );
    UblSupportDocumentBuilder.buildLegalMonetaryTotal(
      doc,
      support_adjustment_data,
      currency,
    );
    UblSupportDocumentBuilder.buildCreditNoteLines(
      doc,
      support_adjustment_data,
      currency,
    );

    return doc.end({ prettyPrint: true });
  }

  private static createRoot(root: 'Invoice' | 'CreditNote') {
    const namespace =
      root === 'Invoice' ? UBL_NAMESPACES.INVOICE : UBL_NAMESPACES.CREDIT_NOTE;

    return create({ version: '1.0', encoding: 'UTF-8' })
      .ele(namespace, root)
      .att('xmlns:cac', UBL_NAMESPACES.CAC)
      .att('xmlns:cbc', UBL_NAMESPACES.CBC)
      .att('xmlns:ext', UBL_NAMESPACES.EXT)
      .att('xmlns:sts', UBL_NAMESPACES.STS)
      .att('xmlns:ds', UBL_NAMESPACES.DS)
      .att('xmlns:xades', UBL_NAMESPACES.XADES)
      .att('xmlns:xades141', UBL_NAMESPACES.XADES141);
  }

  private static buildSharedMetadata(
    doc: any,
    params: {
      data: ProviderInvoiceData;
      buyer: DianIssuerData;
      software_security: DianSoftwareSecurity;
      cuds: string;
      environment: 'test' | 'production';
      document_type_code: string;
      document_type_element: 'InvoiceTypeCode' | 'CreditNoteTypeCode';
    },
  ): void {
    const {
      data,
      buyer,
      software_security,
      cuds,
      environment,
      document_type_code,
      document_type_element,
    } = params;
    const profile_execution_id =
      environment === 'production'
        ? UBL_CONSTANTS.PROFILE_EXECUTION_ID_PROD
        : UBL_CONSTANTS.PROFILE_EXECUTION_ID_TEST;

    // Res. 000167/2021: el documento soporte exige `sts:InvoiceControl`
    // (DSAB04–DSAB12, 1..1 — su numeración la autoriza la DIAN), y ambos
    // documentos exigen `sts:ProviderID` con el NIT de quien expide
    // (DSAB19/NSAB19) y `sts:QRCode` (DSAB36/NSAB36). Llamar sin opciones
    // dejaba los tres vacíos o ausentes: rechazo seguro de la DIAN.
    const is_adjustment_note = document_type_element === 'CreditNoteTypeCode';
    UblCommonBuilder.buildExtensions(doc, software_security, {
      control: is_adjustment_note ? undefined : data.control,
      omit_invoice_control: is_adjustment_note,
      issuer_nit: buyer.nit,
      issuer_nit_dv: buyer.nit_dv,
      qr_code: UblCommonBuilder.buildQrUrl(environment, cuds),
    });
    doc.ele(UBL_NAMESPACES.CBC, 'UBLVersionID').txt(UBL_CONSTANTS.UBL_VERSION);
    doc
      .ele(UBL_NAMESPACES.CBC, 'CustomizationID')
      .txt(
        data.support_seller?.resident === false
          ? DIAN_OPERATION_TYPES.SUPPORT_DOCUMENT_NON_RESIDENT_SELLER
          : DIAN_OPERATION_TYPES.SUPPORT_DOCUMENT_RESIDENT_SELLER,
      );
    doc.ele(UBL_NAMESPACES.CBC, 'ProfileID').txt(SUPPORT_DOCUMENT_PROFILE_ID);
    doc.ele(UBL_NAMESPACES.CBC, 'ProfileExecutionID').txt(profile_execution_id);
    doc.ele(UBL_NAMESPACES.CBC, 'ID').txt(data.invoice_number);
    doc
      .ele(UBL_NAMESPACES.CBC, 'UUID')
      .att('schemeID', environment === 'production' ? '1' : '2')
      .att('schemeName', 'CUDS-SHA384')
      .txt(cuds);
    doc.ele(UBL_NAMESPACES.CBC, 'IssueDate').txt(data.issue_date);
    doc
      .ele(UBL_NAMESPACES.CBC, 'IssueTime')
      .txt(data.issue_time || UblSupportDocumentBuilder.defaultIssueTime());

    // `cbc:DueDate` va aquí —entre `IssueTime` y el código de tipo— y sólo en la
    // raíz `Invoice`.
    //
    // Se emitía en `buildDocument`, DESPUÉS de este bloque completo, o sea
    // detrás de `cbc:LineCountNumeric`: la secuencia de `InvoiceType` lo ubica en
    // la posición 10 y allí quedaba en la 22, así que todo documento soporte con
    // fecha de vencimiento salía inválido por estructura. `CreditNoteType` —la
    // raíz de la nota de ajuste— NO declara `DueDate` en absoluto, y por eso la
    // condición se ata a `document_type_element`, que es el discriminante que
    // este método ya usa para distinguir las dos raíces.
    if (data.due_date && document_type_element === 'InvoiceTypeCode') {
      doc.ele(UBL_NAMESPACES.CBC, 'DueDate').txt(data.due_date);
    }

    doc.ele(UBL_NAMESPACES.CBC, document_type_element).txt(document_type_code);
    if (data.notes) {
      doc.ele(UBL_NAMESPACES.CBC, 'Note').txt(data.notes);
    }
    doc
      .ele(UBL_NAMESPACES.CBC, 'DocumentCurrencyCode')
      .txt(data.currency || UBL_CONSTANTS.DEFAULT_CURRENCY);
    doc
      .ele(UBL_NAMESPACES.CBC, 'LineCountNumeric')
      .txt(String(data.items.length));
  }

  /** El vendedor con sus propios datos: lo que no declaró queda vacío. */
  private static declaredSeller(seller: DianCustomerData): DianIssuerData {
    return {
      ...UblSupportDocumentBuilder.sellerAsSupplier(
        seller,
        {} as DianIssuerData,
      ),
      person_type: seller.person_type === 'NATURAL' ? '2' : '1',
      country_name: dianCountryName(seller.country_code),
    };
  }

  private static sellerAsSupplier(
    seller: DianCustomerData,
    buyer: DianIssuerData,
  ): DianIssuerData {
    return {
      document_type: seller.document_type,
      nit: seller.document_number,
      nit_dv: seller.verification_digit || '',
      legal_name: seller.legal_name || '',
      trade_name: seller.trade_name,
      address_line: seller.address_line || buyer.address_line,
      city_code: seller.city_code || buyer.city_code,
      city_name: seller.city_name || buyer.city_name,
      department_code: seller.department_code || buyer.department_code,
      department_name: seller.department_name || buyer.department_name,
      country_code: seller.country_code || buyer.country_code,
      postal_code: seller.postal_code || buyer.postal_code,
      phone: seller.phone,
      email: seller.email || buyer.email,
      // DOS DEFECTOS CORREGIDOS AQUÍ.
      //
      // 1) El default era `'2'`. El consumidor de este campo comparaba
      //    `tax_regime !== '49'`, y `'2' !== '49'` es verdadero: todo vendedor
      //    sin régimen declarado caía del lado «responsable de IVA». El `'2'`
      //    venía de confundir este campo con el TIPO DE PERSONA de
      //    `cbc:AdditionalAccountID` ('1' jurídica / '2' natural), que es otro
      //    elemento. El default correcto es `'49'`: un documento soporte se le
      //    expide justamente a quien NO está obligado a facturar, y atribuirle
      //    responsabilidad de IVA sin que la haya declarado es la afirmación
      //    que hay que evitar. Fail-closed, igual que `resolveVatResponsibility`.
      tax_regime: seller.tax_regime === '48' ? '48' : '49',
      // 2) Se enviaba `tax_responsibilities?.[0]` — la PRIMERA responsabilidad y
      //    sólo esa. Un vendedor con `['O-05','O-33','O-42']` declaraba 'O-05' y
      //    el resto desaparecía, incluido el código que dice cuál es su tributo.
      //    El anexo pide todas separadas por `;` y `toDianTaxLevelCode` ya filtra
      //    contra la enumeración cerrada aguas abajo, así que recortar aquí sólo
      //    puede perder información: nunca puede salvar un rechazo.
      tax_scheme: seller.tax_responsibilities?.length
        ? seller.tax_responsibilities.join(';')
        : 'R-99-PN',
    };
  }

  private static buyerAsCustomer(buyer: DianIssuerData): DianCustomerData {
    return {
      document_type: buyer.document_type || 'NIT',
      document_number: buyer.nit,
      verification_digit: buyer.nit_dv ?? null,
      legal_name: buyer.legal_name,
      trade_name: buyer.trade_name,
      address_line: buyer.address_line,
      city_code: buyer.city_code,
      city_name: buyer.city_name,
      department_code: buyer.department_code,
      department_name: buyer.department_name,
      country_code: buyer.country_code,
      postal_code: buyer.postal_code,
      phone: buyer.phone,
      email: buyer.email,
      tax_regime: buyer.tax_regime,
      tax_responsibilities: [buyer.tax_scheme],
      person_type: 'JURIDICA',
      ciiu_code: null,
    };
  }

  private static buildPaymentMeans(doc: any, data: ProviderInvoiceData): void {
    const payment_means = doc.ele(UBL_NAMESPACES.CAC, 'PaymentMeans');
    payment_means.ele(UBL_NAMESPACES.CBC, 'ID').txt(data.payment_form || '1');
    payment_means
      .ele(UBL_NAMESPACES.CBC, 'PaymentMeansCode')
      .txt(data.payment_means || '10');
    payment_means
      .ele(UBL_NAMESPACES.CBC, 'PaymentDueDate')
      .txt(data.due_date || data.issue_date);
  }

  private static buildLegalMonetaryTotal(
    doc: any,
    data: ProviderInvoiceData,
    currency: string,
  ): void {
    UblCommonBuilder.buildLegalMonetaryTotal(doc, data, currency);
  }

  private static buildCreditNoteLines(
    doc: any,
    data: ProviderInvoiceData,
    currency: string,
  ): void {
    let allowance_id = 0;
    data.items.forEach((item, index) => {
      const line = doc.ele(UBL_NAMESPACES.CAC, 'CreditNoteLine');
      line.ele(UBL_NAMESPACES.CBC, 'ID').txt(String(index + 1));
      line
        .ele(UBL_NAMESPACES.CBC, 'CreditedQuantity')
        .att('unitCode', item.unit_code || 'EA')
        .txt(item.quantity);
      line
        .ele(UBL_NAMESPACES.CBC, 'LineExtensionAmount')
        .att('currencyID', currency)
        .txt(dianLineExtension(item));
      if (!toDecimal(item.discount_amount).isZero()) {
        allowance_id += 1;
        UblCommonBuilder.buildLineAllowanceCharge(
          line,
          item,
          currency,
          allowance_id,
        );
      }
      const ubl_item = line.ele(UBL_NAMESPACES.CAC, 'Item');
      ubl_item.ele(UBL_NAMESPACES.CBC, 'Description').txt(item.description);
      const price = line.ele(UBL_NAMESPACES.CAC, 'Price');
      price
        .ele(UBL_NAMESPACES.CBC, 'PriceAmount')
        .att('currencyID', currency)
        .txt(dianPriceAmount(item));
      // Misma regla que la factura: `BaseQuantity` ES la cantidad facturada, no
      // una escala de precio, y la igualdad que valida la DIAN es
      // `PriceAmount × BaseQuantity − descuentos = LineExtensionAmount`. La
      // evidencia completa está en `UblCommonBuilder.resolveBaseQuantity`. El
      // documento soporte declara compras a proveedores no obligados a facturar
      // y comparte el contrato de línea, así que comparte también la fórmula.
      price
        .ele(UBL_NAMESPACES.CBC, 'BaseQuantity')
        .att('unitCode', item.unit_code || 'EA')
        .txt(UblCommonBuilder.resolveBaseQuantity(item));
    });
  }

  /**
   * Fallback only — see UblInvoiceBuilder. The offset is derived from the zone,
   * never concatenated to a UTC clock, which would declare a future instant.
   */
  private static defaultIssueTime(): string {
    return localTimeString(new Date(), DEFAULT_STORE_TIMEZONE);
  }
}
