import { computeNitDv } from '../../../../../common/utils/nit.util';
import type {
  DianCustomerData,
  DianInvoiceControl,
  DianIssuerData,
} from '../../providers/dian-direct/interfaces/dian-config.interface';
import { UblCommonBuilder } from '../../providers/dian-direct/xml/ubl-common.builder';
import { UblSupportDocumentBuilder } from '../../providers/dian-direct/xml/ubl-support-document.builder';
import type { ProviderInvoiceData } from '../../providers/invoice-provider.interface';
import { CufeCalculator } from '../../utils/cufe-calculator';
import type { SupportTestSetComposition } from './support-test-set.composition';

/** NIT de ejemplo del propio anexo técnico v1.1 (§14.1.1.2, `NumSNO`). */
const TEST_SELLER_NIT = '900373076';

/** Vendedor inventado: el set no lee proveedores ni compras de la tienda. */
export const SUPPORT_TEST_SELLER: DianCustomerData = {
  // DSAJ24/DSAJ25: un vendedor residente se identifica con NIT y su DV.
  document_type: '31',
  document_number: TEST_SELLER_NIT,
  verification_digit: computeNitDv(TEST_SELLER_NIT),
  legal_name: 'Proveedor de prueba',
  address_line: 'Calle 100 # 10-10',
  city_code: '11001',
  city_name: 'Bogotá, D.C.',
  department_code: '11',
  department_name: 'Bogotá',
  country_code: 'CO',
  postal_code: '110111',
  email: 'pruebas@example.com',
  tax_regime: '49',
  tax_responsibilities: ['R-99-PN'],
  person_type: 'JURIDICA',
  ciiu_code: null,
};

export interface SupportTestSetDocument {
  kind: 'support_document' | 'support_adjustment_note';
  number: string;
  consecutive: number;
  cuds: string;
  xml: string;
  /** Documento soporte que corrige la nota. */
  references?: string;
}

export interface SupportTestSetSource {
  composition: Pick<
    SupportTestSetComposition,
    'support_documents' | 'adjustment_notes'
  >;
  prefix: string;
  first_number: number;
  issue_date: string;
  issue_time: string;
  buyer: DianIssuerData;
  control: DianInvoiceControl;
  software_id: string;
  software_pin: string;
}

/**
 * Documentos soporte y notas de ajuste del set, sin firmar, uno por vez para
 * que quien los firma pueda ceder el turno entre documentos. Usa los mismos
 * generadores que la emisión real; nada se guarda como compra ni se contabiliza.
 */
export function* buildSupportTestSetDocuments(
  source: SupportTestSetSource,
): Generator<SupportTestSetDocument> {
  const { composition, first_number } = source;
  const originals: { number: string; cuds: string }[] = [];

  for (let i = 0; i < composition.support_documents; i++) {
    const document = buildDocument(source, {
      kind: 'support_document',
      consecutive: first_number + i,
      base: 100000 + i * 15000,
      notes: `Documento soporte de prueba ${i + 1}`,
    });
    originals.push({ number: document.number, cuds: document.cuds });
    yield document;
  }

  for (let i = 0; i < composition.adjustment_notes; i++) {
    yield buildDocument(source, {
      kind: 'support_adjustment_note',
      consecutive: first_number + composition.support_documents + i,
      // VLR02: ni 50 notas sobre un mismo documento suman más que él.
      base: 1000,
      notes: `Nota de ajuste de prueba ${i + 1} al documento soporte`,
      original: originals[i % originals.length],
    });
  }
}

function buildDocument(
  source: SupportTestSetSource,
  params: {
    kind: SupportTestSetDocument['kind'];
    consecutive: number;
    base: number;
    notes: string;
    original?: { number: string; cuds: string };
  },
): SupportTestSetDocument {
  const { issue_date, issue_time, buyer, software_id, software_pin } = source;
  const number = `${source.prefix}${params.consecutive}`;
  const subtotal = params.base.toFixed(2);
  const tax = (params.base * 0.19).toFixed(2);
  const total = (params.base * 1.19).toFixed(2);
  const seller = SUPPORT_TEST_SELLER;

  const data: ProviderInvoiceData = {
    invoice_number: number,
    invoice_type: params.kind,
    issue_date,
    issue_time,
    due_date: issue_date,
    subtotal_amount: subtotal,
    discount_amount: '0.00',
    tax_amount: tax,
    withholding_amount: '0.00',
    total_amount: total,
    currency: 'COP',
    payment_form: '1',
    payment_means: '10',
    control: source.control,
    support_seller: { resident: true },
    notes: params.notes,
    items: [
      {
        description: 'Compra de prueba',
        quantity: '1.00',
        unit_price: subtotal,
        discount_amount: '0.00',
        tax_amount: tax,
        total_amount: total,
      },
    ],
    taxes: [
      {
        tax_name: 'IVA',
        tax_type: 'iva',
        tax_rate: '19.00',
        taxable_amount: subtotal,
        tax_amount: tax,
      },
    ],
  };

  const cuds = CufeCalculator.generateSupportDocumentCuds({
    document_number: number,
    issue_date,
    issue_time,
    total_before_tax: subtotal,
    tax_iva: tax,
    total_amount: total,
    seller_id: seller.document_number,
    seller_document_type: seller.document_type,
    buyer_nit: buyer.nit,
    buyer_document_type: buyer.document_type,
    software_pin,
    environment: '2',
  });
  const common = {
    buyer,
    seller,
    cuds,
    environment: 'test' as const,
    software_security: {
      software_id,
      software_pin,
      software_security_code: UblCommonBuilder.generateSoftwareSecurityCode(
        software_id,
        software_pin,
        number,
      ),
    },
  };

  const xml = params.original
    ? UblSupportDocumentBuilder.buildAdjustmentNote({
        ...common,
        support_adjustment_data: {
          ...data,
          // Tabla 16.2.4: «Otros».
          note_concept_code: '5',
        },
        original_support_document_number: params.original.number,
        original_support_document_cuds: params.original.cuds,
        original_support_document_date: issue_date,
      })
    : UblSupportDocumentBuilder.buildDocument({
        ...common,
        support_document_data: data,
      });

  return {
    kind: params.kind,
    number,
    consecutive: params.consecutive,
    cuds,
    xml,
    ...(params.original ? { references: params.original.number } : {}),
  };
}
