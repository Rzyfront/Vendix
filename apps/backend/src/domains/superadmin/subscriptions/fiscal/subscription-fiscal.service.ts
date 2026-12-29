import {
  PlatformInvoicePaymentsService,
  derivePlatformInvoiceState,
  normalizeDueDate,
} from './platform-invoice-payments.service';
import {
  redactDianConfigForHttp,
  stripNotePhase,
} from '../../../store/invoicing/dian-config/dian-config-redaction.util';
import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import {
  dianAmount,
  dianLineExtension,
  dianLineExtensionTotal,
  dianRate,
  dianSum,
  clearInclusiveLine,
  toDecimal,
  describeInvalidLineInput,
} from '../../../store/invoicing/utils/dian-money.util';
import { create as xmlCreate } from 'xmlbuilder2';
import {
  TaxBreakdownItem,
  TaxFiscalTypeValue,
} from '../../../../common/interfaces/tax-breakdown.interface';
import { InvoiceCalculatorService } from '../../../store/invoicing/services/invoice-calculator.service';
import { DianTotalsValidator } from '../../../store/invoicing/providers/dian-direct/xml/dian-totals.validator';
import { UBL_NAMESPACES } from '../../../store/invoicing/providers/dian-direct/xml/xml-namespaces';
import { assertTechnicalKeyShape } from '../../../store/invoicing/utils/technical-key.util';
import { toPublicResolution } from '../../../store/invoicing/resolutions/resolutions.service';
import { assertTestNumberingStaysTest } from '../../../store/invoicing/utils/test-numbering.util';
import { assertNoCrossTenantNumberingOverlap } from '../../../store/invoicing/utils/cross-tenant-numbering-guard.util';
import { lockSameIssuerNumbering } from '../../../store/invoicing/utils/same-issuer-numbering.util';
import { CheckNotePrefixQueryDto } from '../../../store/invoicing/resolutions/dto/check-note-prefix-query.dto';
import { buildResolutionsInUse } from '../../../store/invoicing/utils/resolutions-in-use.util';
import {
  checkNotePrefix,
  deactivateOtherActiveSeries,
  findActiveResolution,
  isSingleActiveDocumentType,
  lockResolutionSeries,
} from '../../../store/invoicing/utils/resolution-selection.util';
import {
  INTERNAL_SERIES_VALIDITY_YEARS,
  internalSeriesResolutionNumber,
  internalSeriesValidTo,
} from '../../../store/invoicing/utils/invoice-number-generator';
import { CORRECCION_POR_VIOLACION } from '../../../store/invoicing/resolutions/resolutions.service';
import { archiveResolutionInTx } from '../../../store/invoicing/utils/resolution-archive.util';
import { ArchiveResolutionDto } from '../../../store/invoicing/resolutions/dto/archive-resolution.dto';
// Mismas funciones que el generador de numeración de tiendas, sin copia local:
// la forma de una ClTec no puede tener dos definiciones, o el carril que valida
// con la laxa emite lo que el otro rechaza.
import {
  isWellFormedTechnicalKey,
  normalizeTechnicalKey,
  requirementsFor,
  validateResolutionDraft,
  type FiscalDocumentType,
  TECHNICAL_KEY_LENGTHS,
  TECHNICAL_KEY_LENGTHS_LABEL,
} from '../../../store/invoicing/fiscal-document-requirements';
import { createHash } from 'crypto';

import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { SubscriptionFiscalAlertsService } from './subscription-fiscal-alerts.service';
import { EncryptionService } from '../../../../common/services/encryption.service';
import { TechnicalKeyVaultService } from '../../../../common/services/technical-key-vault.service';
import { S3Service } from '../../../../common/services/s3.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import {
  PLATFORM_FISCAL_SETTINGS_KEY,
  PLATFORM_TIMEZONE,
} from '../../../../common/constants/platform-fiscal.constants';
import { normalizeNit } from '../../../../common/utils/nit.util';
import {
  readOwnerIdentityNit,
  resolveDianConfigNitFromIdentity,
  resolveIdentityNit,
} from '../../../../common/helpers/fiscal-identity.helper';
import {
  resolveVatResponsibility,
  type VatFiscalDataInput,
} from '../../../../common/helpers/vat-responsibility.helper';
import {
  normalizeAcquirerTaxRegime,
  normalizePersonType,
} from '../../../../common/utils/dian-party-vocabulary.util';
import {
  PlatformOrgService,
  PlatformOrgContext,
} from '../../../../common/services/platform-org.service';
import {
  localDateString,
  localTimeString,
} from '../../../../common/utils/store-timezone.util';
import {
  resolveInvoiceControl,
  InvoiceControlSource,
} from '../../../../common/helpers/invoice-control.helper';
import { DianDirectProvider } from '../../../store/invoicing/providers/dian-direct/dian-direct.provider';
import {
  DianSoapClient,
  WsSecurityCredentials,
} from '../../../store/invoicing/providers/dian-direct/dian-soap.client';
import { DianXmlSignerService } from '../../../store/invoicing/providers/dian-direct/dian-xml-signer.service';
import {
  ProviderInvoiceData,
  ProviderInvoiceTax,
  ProviderResponse,
} from '../../../store/invoicing/providers/invoice-provider.interface';
import { CreatePlatformInvoiceDto } from './dto/subscription-fiscal.dto';
import { ManualCertificateIssuerAdapter } from '../../../store/invoicing/dian-config/certificates/manual-certificate-issuer.adapter';
import { DianTestService } from '../../../store/invoicing/dian-config/dian-test.service';
import { DianConfigService } from '../../../store/invoicing/dian-config/dian-config.service';
// Mismo servicio que el riel de tiendas, sin variantes: la consulta a
// `GetNumberingRange` y el cruce contra `invoice_resolutions` tienen que dar el
// MISMO veredicto para la plataforma que para un tenant, `technical_key_matches`
// incluido.
import {
  ApplyNumberingRangesResult,
  DianNumberingRangeService,
  NumberingRangeReport,
} from '../../../store/invoicing/dian-config/dian-numbering-range.service';
import { ApplyNumberingRangesDto } from '../../../store/invoicing/dian-config/dto/apply-numbering-range.dto';
// LOS DOS PREVALIDADORES DEL CARRIL DE TIENDAS, sin copia ni variante.
//
// Ambos son `@Injectable()` PUROS —no tocan Prisma, no conocen la tienda— así
// que la plataforma los usa tal cual. Tener reglas propias acá es exactamente
// cómo se llega a que un carril emita lo que el otro rechaza, y el 17/08/2026
// costó el rechazo de la primera factura de suscripción: el carril de plataforma
// no tenía ninguna de las 48 reglas aritméticas ni las 40 de identidad.
import {
  CustomerFiscalIdentityInput,
  CustomerFiscalIdentityValidator,
} from '../../../store/invoicing/validators/customer-fiscal-identity.validator';
import {
  FiscalDocumentComputedTotals,
  FiscalDocumentValidationInput,
  FiscalDocumentValidator,
} from '../../../store/invoicing/validators/fiscal-document.validator';
import { resolveTestSetWait } from '../../../store/invoicing/dian-config/test-set-wait.util';
import {
  buildNotePhaseView,
  canWriteEnablementStatus,
} from '../../../store/invoicing/dian-config/note-phase-gate.util';
import { assertPlausibleFiscalDate } from '../../../../common/utils/fiscal-date.util';
import { buildTestSetCompositionView } from '../../../store/invoicing/dian-config/dian-test-set-composition';
import {
  FiscalProductionReadinessService,
  ProductionReadinessCheck,
} from '../../../store/invoicing/providers/fiscal-production-readiness.service';
// CONTRATO FISCAL DE LA FACTURA DE SUSCRIPCIÓN — la forma fiscal del documento
// (descripción, código de ítem, unidad, forma y medio de pago, leyenda de
// exclusión del IVA y descuento de documento) vive en UN solo módulo compartido
// con el riel de tienda. Acá se CONSUME; escribir cualquiera de esos literales de
// nuevo es cómo la factura terminó con descripciones en inglés y sin leyenda.
import {
  InvoiceLineItem,
  SubscriptionInvoiceMetadata,
} from '../../../store/subscriptions/types/billing.types';
import { PlatformInvoicingPersistenceService } from './platform-invoicing-persistence.service';
import {
  NoteSnapshotLine,
  PLATFORM_NOTE_SOURCE,
  PLATFORM_NOTE_SOURCE_TYPES,
  PlatformNoteIssueInput,
  PlatformNoteOriginal,
  PlatformNoteResult,
  PlatformNoteType,
  creditBalance,
} from './platform-note.helpers';
import { isDianUnitCode } from '../../../store/invoicing/providers/dian-direct/constants/dian-unit-codes';
import {
  buildSubscriptionItemCode,
  buildSubscriptionInvoiceNotes,
  buildSubscriptionLineDescription,
  dianUnitCodeForBillingCycle,
  resolveSubscriptionDocumentDiscount,
  resolveSubscriptionPaymentForm,
  resolveSubscriptionPaymentMeans,
} from '../../../store/subscriptions/types/subscription-invoice-fiscal.contract';
// MISMA cascada de dirección del adquiriente que usa la emisión de tienda. No se
// reimplementa: una segunda política de «cuál dirección declaro» se desincroniza
// de la del emisor, y la forma de desincronizarse es la peor —elegir acá un
// candidato que el builder rechaza después, ya dentro del camino que gasta el
// consecutivo—.
import {
  AcquirerAddressCandidate,
  ResolvedAcquirerAddress,
  resolveAcquirerAddress,
} from '../../../store/invoicing/providers/dian-direct/acquirer-address.resolver';
import {
  DianAddressFields,
  DianDocumentExtras,
  DianExchangeRateDeclaration,
  ProviderInvoiceWithholding,
  UblCommonBuilder,
  UblDocumentLine,
} from '../../../store/invoicing/providers/dian-direct/xml/ubl-common.builder';

/**
 * El payload que firma el emisor DIAN para el carril de PLATAFORMA.
 *
 * Es el mismo alias que el carril de tiendas declara en
 * `invoice-flow.service.ts` (`DianProviderInvoiceData`): el contrato de
 * CUALQUIER proveedor (`ProviderInvoiceData`) más lo que el Anexo Técnico
 * exige de más (`DianDocumentExtras`: tipo de operación, tasa de cambio,
 * retenciones) y las líneas con su desglose de tributos propio
 * (`UblDocumentLine`).
 *
 * Existe porque `buildPlatformProviderData` cerraba con una aserción de tipo
 * (`as unknown as …`) al contrato del proveedor, y esa aserción apagaba el
 * compilador justo donde el payload dejó de cumplirlo: los impuestos viajaban
 * con `rate` (fracción) en vez de `tax_rate` (porcentaje) y sin
 * `taxable_amount`, así que el emisor leía `undefined` y el prevalidador
 * bloqueaba TODA factura con impuestos. Con el tipo puesto, ese desajuste es
 * un error de compilación y no un 400 en producción.
 */
type PlatformProviderInvoiceData = ProviderInvoiceData &
  DianDocumentExtras & { items: UblDocumentLine[] };

/**
 * Una fila del desglose de impuestos DEL SNAPSHOT CONTABLE — no del XML.
 *
 * Conserva las dos cosas que el contrato del proveedor no lleva: la tarifa en
 * FRACCIÓN (como la manda el DTO y como la multiplica el cálculo) y
 * `is_inclusive`. Sin este registro, después de firmar no quedaría rastro de
 * si el precio traía el impuesto dentro.
 */
export interface PlatformTaxBreakdownRow {
  tax_type: string;
  /** Tarifa en FRACCIÓN (0,19), NO en porcentaje. */
  rate: number;
  tax_amount: number;
  is_inclusive: boolean;
  /** Base gravable calculada por el servidor, la misma que declara el XML. */
  taxable_amount: number;
}

/**
 * Una línea del snapshot contable (`fiscal_evidences.metadata.items`), que es
 * una forma DISTINTA de la que se firma: lleva ordinal, importes numéricos, la
 * cuenta PUC de la línea y el desglose con `is_inclusive`. La lee
 * `emitInvoiceAccepted` para el asiento y `platform-invoice-pdf.service.ts`
 * para el PDF.
 */
interface PlatformSnapshotLine {
  position: number;
  description: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  discount_amount: number;
  unit_code: string;
  taxes: PlatformTaxBreakdownRow[];
  account_code: string | null;
}

/**
 * Resultado del cálculo PURO de la factura de plataforma
 * (`computePlatformInvoiceTotals`): lo que se firma (`lineItems`), lo que se
 * persiste (`snapshotItems`) y los totales de cabecera como CADENAS DIAN.
 */
export interface PlatformInvoiceComputation {
  lineItems: UblDocumentLine[];
  snapshotItems: PlatformSnapshotLine[];
  /** `LegalMonetaryTotal/LineExtensionAmount` = ValFac del CUFE. */
  subtotal: string;
  /** Σ de los impuestos de línea = `TaxTotal/TaxAmount`. */
  taxTotal: string;
  /** Σ de los descuentos que las líneas EMITEN. */
  discountTotal: string;
  /** `PayableAmount` = ValTot del CUFE. */
  payable: string;
  hasAnyTax: boolean;
  /** Alguna línea declara un impuesto a tarifa 0 % (EXENTO, art. 477 ET). */
  hasExemptLine: boolean;
  taxBreakdown: Array<{
    tax_type: string;
    code: string;
    rate: number;
    base: string;
    amount: string;
  }>;
}

/**
 * A platform habilitación check. Same fields as the tenant
 * `ProductionReadinessCheck` so both surfaces render from ONE contract, plus
 * `issued_by_dian` kept as a derived mirror of `blocked_by` for the superadmin UI
 * that predates the unification.
 */
export interface PlatformHabilitationCheck {
  key: string;
  label: string;
  satisfied: boolean;
  action: string;
  /** Derived: `blocked_by === 'dian'`. */
  issued_by_dian: boolean;
  severity: 'blocking' | 'warning';
  owner: 'tenant' | 'platform';
  blocked_by: 'vendix' | 'dian';
  days_remaining?: number;
  percent_remaining?: number;
}
import {
  CreatePlatformResolutionDto,
  ListPlatformResolutionsQueryDto,
  PLATFORM_RESOLUTION_DOCUMENT_TYPES,
  PlatformResolutionDocumentType,
  SubscriptionFiscalEnvironment,
  SubscriptionFiscalQueryDto,
  UpdatePlatformResolutionDto,
  UpsertSubscriptionFiscalConfigDto,
} from './dto/subscription-fiscal.dto';

const SETTINGS_KEY = PLATFORM_FISCAL_SETTINGS_KEY;
/**
 * The vendor documento-soporte switch lives in its own `platform_settings` row
 * and can also point at a resolution. Destructive resolution changes must check
 * both, otherwise deleting a resolution would break documento soporte with no
 * warning. Kept local to avoid importing the whole vendor-support service just
 * for a string.
 */
const VENDOR_SUPPORT_SETTINGS_KEY = 'vendor_support_fiscal';
const PRODUCTION_TEST_FRESHNESS_MS = 60 * 60 * 1000;
const DECIMAL_ZERO = new Prisma.Decimal(0);

/**
 * `tax_type` de retención (`RETE_FUENTE`, `RETE_IVA`, `RETE_ICA`, `WITHHOLDING`…):
 * no es un impuesto de línea, viaja en `withholdings`.
 */
function isWithholdingTaxType(taxType: unknown): boolean {
  return /^(rete|withholding)/i.test(String(taxType ?? '').trim());
}

/** Importe de una retención calculado por el servidor (no se confía en el cliente). */
function platformWithholdingAmount(w: {
  base_amount: number;
  rate: number;
}): number {
  return Math.round((Number(w.base_amount) || 0) * (Number(w.rate) || 0) * 100) / 100;
}

interface PlatformWithholdingConcept {
  id: number;
  code: string;
  withholding_type: 'retefuente' | 'reteiva' | 'reteica';
  account_code: string | null;
}

/**
 * Retenciones tal como viajan a `cac:WithholdingTaxTotal`, con el MISMO
 * contrato que `InvoiceFlowService.toProviderWithholdings` del riel tienda:
 * tarifa FRACCIÓN → PORCENTAJE formateado, base e importe a 2 decimales, y se
 * descartan las de importe 0. Un concepto no resuelto se omite del XML.
 */
function buildPlatformXmlWithholdings(
  withholdings: Array<{ concept_id: number; base_amount: number; rate: number }>,
  concepts: Map<number, PlatformWithholdingConcept>,
): ProviderInvoiceWithholding[] {
  const out: ProviderInvoiceWithholding[] = [];
  for (const w of withholdings) {
    const concept = concepts.get(Number(w.concept_id));
    const amount = platformWithholdingAmount(w as any);
    if (!concept || !(amount > 0)) continue;
    out.push({
      withholding_type: concept.withholding_type,
      concept_code: concept.code,
      rate: dianRate(toDecimal(w.rate).times(100)),
      base: dianAmount(w.base_amount),
      amount: dianAmount(amount),
    });
  }
  return out;
}

/**
 * Unidad de medida de una línea: default `NIU`; `MON` (que perfiles guardados
 * arrastran) es el mes en UN/ECE pero la DIAN publicó `LUN`, así que se mapea;
 * cualquier otro código fuera del catálogo DIAN es un 400 legible, ANTES de
 * reservar consecutivo.
 */
function resolvePlatformUnitCode(raw: string | undefined | null, index: number): string {
  const code = String(raw ?? '').trim();
  if (!code) return 'NIU';
  if (code.toUpperCase() === 'MON') return 'LUN';
  if (!isDianUnitCode(code)) {
    throw new BadRequestException(
      `Línea ${index + 1}: la unidad de medida «${code}» no pertenece al catálogo DIAN ` +
        '(ej. NIU unidad, LUN mes, ANA año, HUR hora).',
    );
  }
  return code;
}
/**
 * Respaldo cuando `organizations.is_platform` no está sembrado todavía. NO es la
 * fuente de verdad: el id se deriva vía `PlatformOrgService`, que lee la fila
 * marcada como plataforma. Dejarlo como literal en cada `where` era otro
 * resolutor paralelo, y dos resolutores del mismo hecho terminan discrepando.
 */
const PLATFORM_ORGANIZATION_ID_FALLBACK = 1;
/**
 * Cuántas direcciones de la organización entran a la cascada del adquiriente.
 *
 * Mismo tope que usa la lectura del perfil de checkout: la cascada necesita
 * VARIAS candidatas para poder preferir la fiscal, y un tenant con decenas de
 * direcciones de envío no debe convertir la emisión en una consulta pesada.
 */
const ACQUIRER_ADDRESS_CANDIDATE_LIMIT = 10;

/** What the emission reads of the organization that buys. */
const ACQUIRER_ORGANIZATION_SELECT = {
  id: true,
  name: true,
  legal_name: true,
  tax_id: true,
  email: true,
  document_type: true,
  verification_digit: true,
  person_type: true,
  tax_regime: true,
  fiscal_responsibilities: true,
  // TODAS las direcciones de la organización, no sólo las de tipo `billing`: la
  // cascada de la emisión agota primero las fiscales (`billing` / `legal`) y
  // después cualquier otra, y no puede elegir entre candidatas que la consulta
  // filtró. El orden de la base entra tal cual —la principal primero—; la
  // POLÍTICA la aplica `resolveAcquirerAddress`.
  addresses: {
    orderBy: [{ is_primary: 'desc' }, { id: 'asc' }],
    take: ACQUIRER_ADDRESS_CANDIDATE_LIMIT,
    select: {
      address_line1: true,
      address_line2: true,
      city: true,
      state_province: true,
      country_code: true,
      postal_code: true,
      municipality_code: true,
      is_primary: true,
      type: true,
    },
  },
} satisfies Prisma.organizationsSelect;

interface SubscriptionFiscalSettings {
  is_enabled: boolean;
  auto_issue: boolean;
  environment: SubscriptionFiscalEnvironment;
  platform_organization_id: number | null;
  accounting_entity_id: number | null;
  dian_configuration_id: number | null;
  invoice_resolution_id: number | null;
  last_tested_at: string | null;
  last_test_result: {
    ok: boolean;
    message?: string;
    dian_status?: string;
    environment: SubscriptionFiscalEnvironment;
    config_fingerprint: string;
    tested_at: string;
  } | null;
  updated_by_user_id?: number | null;
  updated_at?: string | null;
}

type AcquirerOrganization = NonNullable<
  SubscriptionInvoiceForFiscal['store_subscription']['store']['organizations']
>;

interface SubscriptionInvoiceForFiscal {
  id: number;
  invoice_number: string;
  state: string;
  issued_at: Date | null;
  due_at: Date;
  period_start: Date;
  period_end: Date;
  subtotal: Prisma.Decimal;
  tax_amount: Prisma.Decimal;
  total: Prisma.Decimal;
  currency: string;
  line_items: Prisma.JsonValue;
  /**
   * `subscription_invoices.metadata`. Es JSON sin tipar en la base: se lee SOLO
   * por los resolvedores del contrato fiscal (`resolveSubscriptionDocumentDiscount`),
   * nunca indexando la llave a mano. Ahí vive el descuento de documento —el
   * crédito por cambio a plan inferior—, que antes viajaba como línea negativa.
   */
  metadata: Prisma.JsonValue;
  store_id: number;
  store_subscription_id: number;
  payments: Array<{
    id: number;
    state: string;
    payment_method: string | null;
    paid_at: Date | null;
    created_at: Date;
  }>;
  store_subscription: {
    plan: {
      name: string | null;
      code: string | null;
      /**
       * Califica la CANTIDAD de la línea: el ciclo decide la unidad de medida
       * DIAN (`LUN` mes / `ANA` año). Sin él la línea declara «1 unidad» de un
       * servicio que se prestó por un mes.
       */
      billing_cycle: string | null;
    } | null;
    store: {
      id: number;
      name: string;
      organizations: {
        id: number;
        name: string;
        legal_name: string | null;
        tax_id: string | null;
        email: string | null;
        document_type: string | null;
        verification_digit: string | null;
        person_type: string | null;
        tax_regime: string | null;
        fiscal_responsibilities: string[];
        /**
         * CANDIDATAS a dirección del adquiriente, no la dirección ya elegida.
         *
         * Antes se leía UNA sola fila con `where: { type: 'billing' }`, sin
         * respaldo: un tenant que guardó su domicilio fiscal con tipo `legal`
         * —o con cualquier otro— emitía la factura SIN dirección de adquiriente,
         * aunque el dato existiera en la base.
         *
         * Quién gana lo decide `resolveAcquirerAddress` (la MISMA cascada de la
         * emisión de tienda), y para eso necesita `type`: es lo único que separa
         * el escalón fiscal (`billing` / `legal`) del resto.
         */
        addresses: Array<{
          address_line1: string;
          address_line2: string | null;
          city: string;
          state_province: string | null;
          country_code: string;
          postal_code: string | null;
          municipality_code: string | null;
          is_primary: boolean;
          type: string;
        }>;
      } | null;
    };
  };
}

/**
 * Fila de `invoice_resolutions` que la emisión de la plataforma necesita.
 *
 * Se declara sobre `InvoiceControlSource` para que el resolvedor único la acepte
 * tal cual, y se le añade lo que el XML pide aparte del bloque de control: la
 * clave técnica (`ClTec`, que alimenta el CUFE) y el número de resolución.
 *
 * `current_number` NO está en `InvoiceControlSource` porque aquel helper solo
 * valida la coherencia del rango y de la vigencia — el cursor no le hace falta.
 * Acá sí: lo leen el suelo del sondeo (`evaluateEmitReadiness`) y el informe de
 * `emit-readiness`, ambos para anticipar qué número se asignaría sin escribirlo.
 * La fila de Prisma se carga entera (sin `select`), así que el campo siempre
 * viene; declararlo es lo que hace que `tsc` lo vea, porque swc no typechequea
 * y el watch de Docker no lo habría delatado.
 */
type PlatformInvoiceResolution = InvoiceControlSource & {
  id: number;
  technical_key: string | null;
  document_type: string;
  current_number: number;
};

/**
 * Un motivo por el que la factura no puede emitirse todavía, o un aviso de que
 * se emitiría diciendo menos de lo que debería.
 *
 * `source` existe para que quien lea el informe sepa DÓNDE se arregla sin tener
 * que reconocer el código: `completeness` y `identity` mandan a los datos
 * fiscales de la organización; `document` manda a la factura o a la resolución.
 */
export interface SubscriptionEmitBlocker {
  source: 'completeness' | 'identity' | 'document';
  code: string;
  field: string;
  problem: string;
  fix: string;
  details?: Record<string, unknown>;
  /** Regla del Anexo Técnico que este hallazgo anticipa, si la hay. */
  dian_rule?: string | null;
}

/**
 * Veredicto sobre si una factura de suscripción puede emitirse, SIN emitirla.
 *
 * `computed` son los importes que el XML va a declarar, recomputados con las
 * mismas funciones que los escriben. Sin ellos, un descuadre obliga a
 * reconstruir a mano la aritmética del emisor.
 */
export interface SubscriptionEmitReadiness {
  emittable: boolean;
  subscription_invoice_id: number;
  /**
   * El consecutivo que se asignaría. Es un SONDEO: leerlo no lo consume, y esa
   * es la diferencia entre este informe y emitir para ver qué pasa.
   */
  document_number_preview: string;
  resolution_id: number;
  blockers: SubscriptionEmitBlocker[];
  warnings: SubscriptionEmitBlocker[];
  computed: FiscalDocumentComputedTotals;
}

@Injectable()
export class SubscriptionFiscalService {
  private readonly logger = new Logger(SubscriptionFiscalService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly encryption: EncryptionService,
    private readonly s3Service: S3Service,
    private readonly dianProvider: DianDirectProvider,
    private readonly dianSoapClient: DianSoapClient,
    private readonly dianXmlSigner: DianXmlSignerService,
    private readonly certificateAdapter: ManualCertificateIssuerAdapter,
    private readonly dianTestService: DianTestService,
    private readonly platformOrg: PlatformOrgService,
    // Reused so the platform checklist raises the SAME early alerts, with the
    // same thresholds and copy, as the tenant one.
    private readonly readiness: FiscalProductionReadinessService,
    // Reutilizado tal cual bajo contexto de plataforma, igual que
    // `DianTestService`: el reporte de readiness y la guarda de promoción tienen
    // que ser LOS MISMOS que ve un tenant.
    private readonly dianConfigService: DianConfigService,
    // Mismo criterio: la consulta de rangos autorizados y la sincronización de la
    // ClTec son las de tienda, ejecutadas bajo contexto de plataforma. Sin esto la
    // resolución y la clave técnica de la plataforma se teclean a mano, que es la
    // causa raíz del FAD06 que este servicio existe para cerrar.
    private readonly dianNumberingRangeService: DianNumberingRangeService,
    // La ClTec se persiste en TRES columnas (plana, cifrada y huella) y
    // `reveal()` prefiere la cifrada. Escribir sólo la plana desde acá dejaría
    // la cifrada ANTERIOR al mando: el super admin vería su corrección
    // guardada y el CUFE se seguiría hashando con la clave vieja. Llega por
    // `EncryptionModule`, que es @Global.
    private readonly technicalKeyVault: TechnicalKeyVaultService,
    // Los dos prevalidadores del carril de tiendas. Puros y sin estado: la única
    // razón de inyectarlos en vez de instanciarlos es que Nest los comparta con
    // el otro carril, para que actualizar una regla actualice los dos.
    private readonly identityValidator: CustomerFiscalIdentityValidator,
    private readonly documentValidator: FiscalDocumentValidator,
    // Para releer el snapshot del documento (kind='platform_invoice_snapshot')
    // tras la aceptación y emitir `invoice.accepted` con los totales e importes
    // que la DIAN acaba de firmar. LaDIAN ya aceptó: el evento es el contrato
    // que dispara el asiento contable automático contra el accounting_entity de
    // la plataforma, igual que el riel de tienda pero con `store_id` ausente.
    private readonly persistence: PlatformInvoicingPersistenceService,
    // Único bus de eventos de Nest. La factura de plataforma emite
    // `invoice.accepted` y `AccountingEventsListener` resuelve el subflujo
    // `invoicing` + las cuentas PUC; no usamos el `EventEmitter` de Node.
    private readonly eventEmitter: EventEmitter2,
    // Cartera de la factura (pagos, saldo, estado de cobro) para el detalle.
    // El servicio de pagos NO depende de este: sin ciclo de inyección.
    private readonly platformPayments: PlatformInvoicePaymentsService,
    // Solo observabilidad: alertas en `platform_alerts` cuando una factura de
    // suscripción se salta, falla o agota reintentos, o cuando la entidad
    // fiscal derivada no es la configurada. Opcional para no romper los specs
    // que construyen el servicio por posición.
    @Optional()
    private readonly fiscalAlerts?: SubscriptionFiscalAlertsService,
  ) {}

  async getStatus() {
    const settings = await this.getSettings();
    const config = settings.dian_configuration_id
      ? await this.prisma.withoutScope().dian_configurations.findUnique({
          where: { id: settings.dian_configuration_id },
        })
      : null;
    const resolution = settings.invoice_resolution_id
      ? await this.prisma.withoutScope().invoice_resolutions.findUnique({
          where: { id: settings.invoice_resolution_id },
        })
      : null;

    const [accepted, errors, pending] = await Promise.all([
      this.countTransmissions(['accepted']),
      this.countTransmissions(['error', 'rejected']),
      this.countTransmissions(['queued', 'retrying', 'submitted', 'signing', 'signed']),
    ]);

    return {
      settings,
      dian_config: config ? this.maskConfig(config) : null,
      resolution: resolution ? toPublicResolution(resolution) : null,
      stats: { accepted, errors, pending },
      suggested: await this.buildSuggestedConfig(),
      // Bounded reading of the habilitación batch, so the page shows the current
      // state on load instead of only after the superadmin presses a button.
      // Without it a queued batch is invisible and the habilitación looks hung.
      test_set: config
        ? {
            enablement_status: config.enablement_status,
            test_set_id: config.test_set_id,
            environment: config.environment,
            // SIN el `note_phase` crudo: lleva cada nota retenida ENTERA, con su
            // XML firmado. Este panel sondea el estado, así que un lote diferido
            // mandaba 20 documentos firmados al navegador en cada consulta —datos
            // que la UI no puede usar y que no deberían salir del servidor.
            //
            // El recuento y la razón van abajo, en la vista.
            last_test_result: this.stripNotePhase(config.last_test_result),
            // Generados ≠ transmitidos con el envío en dos fases: si las notas se
            // difieren se generan 50 y salen 30. Sin estos tres campos la UI decía
            // «50 documentos» sobre un lote del que salieron 30, y las notas
            // retenidas eran invisibles.
            note_phase: buildNotePhaseView(
              (config.last_test_result as Record<string, any> | null)
                ?.note_phase,
            ),
            // Sobre la prueba DURABLE, no sobre el último lote. Un reenvío
            // posterior sobrescribe `last_test_result`, así que este panel decía
            // «habilitación pendiente» sobre una config que la DIAN había
            // habilitado catorce horas antes. Ver `resolveTestSetProof`.
            wait: resolveTestSetWait(config),
            // Viaja al cliente porque la UI imprimía "50 documentos", la
            // composición de 2019, y con eso desinformaba sobre cuántos
            // consecutivos de la resolución consume cada envío.
            composition: buildTestSetCompositionView(config.operation_mode),
          }
        : null,
      habilitation_readiness: this.buildHabilitationReadiness(
        settings,
        config,
        resolution,
      ),
    };
  }

  /**
   * What is still missing before the platform can submit its habilitación set.
   *
   * The production-readiness report answers "can I go live?"; this answers the
   * earlier question "can I even start?". Without it a superadmin faces a page
   * whose only feedback is a 412 after pressing a button, with no way to see that
   * the blocker is, say, a `software_id` the DIAN has not issued yet — data no
   * amount of code can invent.
   */
  private buildHabilitationReadiness(
    settings: SubscriptionFiscalSettings,
    config: {
      software_id: string | null;
      software_pin_encrypted: string | null;
      test_set_id: string | null;
      certificate_s3_key: string | null;
      certificate_password_encrypted: string | null;
      certificate_expiry: Date | null;
      nit: string | null;
    } | null,
    resolution: {
      id: number;
      prefix: string | null;
      range_from: number;
      range_to: number;
      current_number: number;
    } | null,
  ): {
    ready: boolean;
    checks: PlatformHabilitationCheck[];
    /** Blocking, actionable now (Vendix operations can supply the value). */
    actionable: PlatformHabilitationCheck[];
    /** Blocking, waiting on the DIAN to issue or rule. */
    waiting_on_dian: PlatformHabilitationCheck[];
    /** Early alerts. Never affect `ready`. */
    warnings: PlatformHabilitationCheck[];
  } {
    // 'PENDING' is what the platform seed writes as a placeholder. Treating it as
    // present would make the checklist claim a software_id Vendix does not have.
    const placeholder = (value: string | null | undefined) =>
      !value || value.trim().toUpperCase() === 'PENDING';

    const certificateValid =
      !!config?.certificate_expiry &&
      config.certificate_expiry.getTime() > Date.now();

    const checks = [
      {
        key: 'settings_configured',
        label: 'Identidad fiscal de la plataforma registrada',
        satisfied:
          !!settings.platform_organization_id && !!settings.accounting_entity_id,
        action:
          'Guarda la configuración con la organización plataforma y su entidad contable.',
        issued_by_dian: false,
      },
      {
        key: 'dian_configuration',
        label: 'Configuración DIAN de facturación creada',
        satisfied: !!settings.dian_configuration_id && !!config,
        action: 'Guarda la configuración DIAN de la plataforma.',
        issued_by_dian: false,
      },
      {
        key: 'software_id',
        label: 'Software ID emitido por la DIAN',
        satisfied: !placeholder(config?.software_id),
        action:
          'Registra el Software ID que la DIAN entrega al inscribir el software de facturación.',
        issued_by_dian: true,
      },
      {
        key: 'software_pin',
        label: 'PIN del software guardado',
        satisfied: !!config?.software_pin_encrypted,
        action: 'Registra el PIN que definiste al inscribir el software en la DIAN.',
        issued_by_dian: true,
      },
      {
        key: 'test_set_id',
        label: 'Test Set ID de habilitación',
        satisfied: !placeholder(config?.test_set_id),
        action:
          'Registra el TestSetId que la DIAN asigna al solicitar el set de pruebas.',
        issued_by_dian: true,
      },
      {
        key: 'certificate',
        label: 'Certificado de firma digital cargado',
        satisfied: !!config?.certificate_s3_key,
        action: 'Sube el archivo .p12 del certificado de firma.',
        issued_by_dian: false,
      },
      {
        key: 'certificate_password',
        label: 'Contraseña del certificado guardada',
        satisfied: !!config?.certificate_password_encrypted,
        action: 'Vuelve a subir el certificado indicando su contraseña.',
        issued_by_dian: false,
      },
      {
        key: 'certificate_valid',
        label: 'Certificado vigente',
        satisfied: certificateValid,
        action:
          'El certificado está vencido o sin fecha de expiración: sube uno vigente.',
        issued_by_dian: false,
      },
      {
        key: 'invoice_resolution',
        label: 'Resolución de numeración asignada',
        satisfied: !!settings.invoice_resolution_id && !!resolution,
        action:
          'Crea la resolución de factura de venta y apúntala en la configuración.',
        issued_by_dian: false,
      },
      {
        key: 'resolution_cursor',
        label: 'Numeración dentro del rango autorizado',
        // A cursor below the floor emits numbers outside the authorized range and
        // the DIAN rejects every one of them, so it belongs in the checklist even
        // though nothing about it is "missing".
        satisfied:
          !resolution || resolution.current_number >= resolution.range_from - 1,
        action:
          'El consecutivo de la resolución quedó por debajo de su rango: se corrige al emitir, pero revísalo antes de enviar el set.',
        issued_by_dian: false,
      },
    ];

    // Same two early alerts the tenant checklist raises, from the same helpers:
    // a platform certificate 5 days from expiry or a platform range at 3% is the
    // identical outage, and duplicating the thresholds here is how the two
    // surfaces end up warning on different days.
    const warning_checks: PlatformHabilitationCheck[] = [
      this.toPlatformCheck(
        this.readiness.buildCertificateExpiryWarning(
          config?.certificate_expiry ?? null,
        ),
      ),
      ...(resolution
        ? [
            this.toPlatformCheck(
              this.readiness.buildResolutionRangeWarning(resolution),
            ),
          ]
        : []),
    ];

    const all_checks: PlatformHabilitationCheck[] = [
      ...checks.map((check) => ({
        ...check,
        severity: 'blocking' as const,
        owner: 'platform' as const,
        blocked_by: check.issued_by_dian
          ? ('dian' as const)
          : ('vendix' as const),
      })),
      ...warning_checks,
    ];

    const unsatisfied = all_checks.filter((c) => !c.satisfied);
    const blocking = unsatisfied.filter((c) => c.severity !== 'warning');

    return {
      // `ready` counts BLOCKING checks only: an expiring certificate still signs
      // today, so it must not stop the habilitación from being submitted.
      ready: blocking.length === 0,
      checks: all_checks,
      actionable: blocking.filter((c) => c.blocked_by !== 'dian'),
      waiting_on_dian: blocking.filter((c) => c.blocked_by === 'dian'),
      warnings: unsatisfied.filter((c) => c.severity === 'warning'),
    };
  }

  /**
   * Adapts a tenant-shaped `ProductionReadinessCheck` to the platform checklist.
   *
   * `issued_by_dian` is kept as a derived mirror of `blocked_by` so the existing
   * superadmin UI keeps compiling while it migrates to the unified field.
   */
  private toPlatformCheck(
    check: ProductionReadinessCheck,
  ): PlatformHabilitationCheck {
    const blocked_by = check.blocked_by ?? 'vendix';
    return {
      key: check.key,
      label: check.label,
      satisfied: check.satisfied,
      action: check.action,
      issued_by_dian: blocked_by === 'dian',
      severity: check.severity ?? 'blocking',
      owner: 'platform',
      blocked_by,
      days_remaining: check.days_remaining,
      percent_remaining: check.percent_remaining,
    };
  }

  /**
   * Identidad fiscal de la plataforma resuelta server-side, para prellenar el
   * formulario en vez de pedirle al superadmin que reteclee lo que Vendix ya
   * sabe. Cinco de los ocho campos del formulario son datos derivables; los
   * tres restantes (`software_id`, `software_pin`, `test_set_id`) los emite la
   * DIAN y no hay forma de inferirlos.
   *
   * Va en el backend y no en el front porque el superadmin no tiene contexto de
   * tenant: `PlatformOrgService` es el único que sabe cuál de todas las
   * organizaciones es Vendix.
   *
   * Best-effort por diseño: una plataforma a medio bootstrapear devuelve nulls,
   * nunca rompe la carga de la página.
   */
  /**
   * Entidad contable a la que se adscribe una resolución de plataforma.
   *
   * Precedencia: lo guardado en `platform_settings` primero; si aún no existe
   * esa fila, el contexto de plataforma, que resuelve la entidad contable activa
   * de la organización 1.
   *
   * El respaldo existe porque exigir `platform_settings` creaba un bloqueo
   * circular real: esa fila solo la escribe `PATCH /config`, que a su vez exige
   * `software_id` y `software_pin` — datos que **emite la DIAN**. Resultado: no
   * se podía registrar una resolución de numeración hasta tener credenciales de
   * software, cuando la entidad contable es un hecho propio de Vendix (qué
   * persona jurídica es dueña del NIT) y no depende de la DIAN en absoluto.
   */
  /**
   * The platform organization id, derived from `organizations.is_platform`.
   *
   * Falls back to the literal only when the platform row is not seeded yet, so a
   * fresh environment still boots instead of failing every fiscal read.
   */
  private async resolvePlatformOrganizationId(): Promise<number> {
    const resolved = await this.platformOrg.getPlatformOrganizationId();
    return resolved ?? PLATFORM_ORGANIZATION_ID_FALLBACK;
  }

  /**
   * The platform's identity ids, derived — never read from the settings row.
   *
   * Returns nulls instead of throwing so `getSettings()` stays readable on an
   * un-bootstrapped environment; the callers that need a real id go through
   * {@link resolvePlatformAccountingEntityId}, which does throw.
   */
  private async derivePlatformIdentity(): Promise<{
    platform_organization_id: number | null;
    accounting_entity_id: number | null;
  }> {
    try {
      const context = await this.platformOrg.getPlatformContext();
      return {
        platform_organization_id: context?.organization_id ?? null,
        accounting_entity_id: context?.accounting_entity_id ?? null,
      };
    } catch (err) {
      // getPlatformContext throws when the org exists but its fiscal entity is
      // missing or inconsistent with its fiscal_scope. That is worth surfacing
      // once, not on every read.
      this.logger.warn(
        `No se pudo derivar la identidad fiscal de plataforma: ${(err as Error).message}`,
      );
      return { platform_organization_id: null, accounting_entity_id: null };
    }
  }

  /**
   * The accounting entity every platform fiscal write must use.
   *
   * Derived, with no settings fallback: the stored value is a mirror of this one
   * (see {@link getSettings}) and preferring it is what let a STORE entity leak
   * into a platform whose scope only resolves the consolidated entity.
   */
  private async resolvePlatformAccountingEntityId(): Promise<number> {
    let platformContext: PlatformOrgContext | null = null;
    let failure: string | null = null;
    try {
      platformContext = await this.platformOrg.getPlatformContext();
    } catch (err) {
      failure = (err as Error).message;
      this.logger.warn(
        `No se pudo resolver la entidad contable de plataforma: ${failure}`,
      );
    }

    if (!platformContext?.accounting_entity_id) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_RESOLUTION_006,
        failure ??
          'La organización plataforma no tiene una entidad contable activa. Regístrala en Identidad fiscal antes de crear resoluciones de numeración.',
      );
    }
    return platformContext.accounting_entity_id;
  }

  private async buildSuggestedConfig(): Promise<{
    platform_organization_id: number | null;
    accounting_entity_id: number | null;
    name: string | null;
    nit: string | null;
    nit_dv: string | null;
  }> {
    const empty = {
      platform_organization_id: null,
      accounting_entity_id: null,
      name: null,
      nit: null,
      nit_dv: null,
    };

    let platformContext: PlatformOrgContext | null = null;
    try {
      platformContext = await this.platformOrg.getPlatformContext();
    } catch (err) {
      // getPlatformContext() lanza cuando la org existe pero no tiene entidad
      // contable activa. Es un estado real e informativo, pero degradar una
      // sugerencia no justifica tumbar el endpoint de estado.
      this.logger.warn(
        `No se pudo resolver el contexto de plataforma para sugerencias: ${(err as Error).message}`,
      );
      return empty;
    }
    if (!platformContext) return empty;

    const org = await this.prisma.withoutScope().organizations.findUnique({
      where: { id: platformContext.organization_id },
      select: { name: true, legal_name: true, tax_id: true },
    });
    if (!org) return empty;

    // Misma precedencia que el helper de identidad (C7): el par de
    // `settings.fiscal_data` gana y la columna `tax_id` es respaldo.
    const fiscalData = await this.readPlatformFiscalData(
      platformContext.organization_id,
    );

    const rawNit = resolveIdentityNit(fiscalData, org.tax_id) ?? null;
    // `normalizeNit` y no `computeNitDv`: hay filas históricas donde `tax_id`
    // guarda el NIT con su DV pegado (`900123456-7`). Calcular el módulo 11
    // sobre esa cadena incluye el DV como dígito y devuelve un valor incorrecto.
    const { number: nit, dv: nitDv } = normalizeNit(rawNit);
    const name =
      org.legal_name?.trim() ||
      (typeof fiscalData?.legal_name === 'string' &&
        fiscalData.legal_name.trim()) ||
      org.name?.trim() ||
      null;

    return {
      platform_organization_id: platformContext.organization_id,
      accounting_entity_id: platformContext.accounting_entity_id,
      name,
      // El NIT se sugiere sin DV; el DV va en su propio campo. Derivado, nunca
      // leído: un DV almacenado que discrepe es por definición incorrecto.
      nit: nit || null,
      nit_dv: nit ? nitDv || null : null,
    };
  }

  private async readPlatformFiscalData(
    organization_id: number,
  ): Promise<Record<string, unknown> | null> {
    const row = await this.prisma
      .withoutScope()
      .organization_settings.findFirst({
        where: { organization_id },
        select: { settings: true },
      });
    const settings = (row?.settings ?? null) as Record<string, unknown> | null;
    const fiscalData = settings?.fiscal_data;
    return fiscalData && typeof fiscalData === 'object'
      ? (fiscalData as Record<string, unknown>)
      : null;
  }

  async upsertConfig(
    dto: UpsertSubscriptionFiscalConfigDto,
    userId: number | null,
  ) {
    const previous = await this.getSettings();
    // El DV es un checksum, no un dato: se deriva del NIT y se ignora lo que
    // haya llegado en el DTO. Un DV tecleado con typo no falla aquí — falla
    // después, al validar el certificado P12 contra `expected_dv`, con un error
    // que culpa al certificado en vez de al dígito.
    const { number: normalizedNit, dv: derivedDv } = normalizeNit(dto.nit);
    dto.nit = normalizedNit || dto.nit;
    dto.nit_dv = derivedDv || undefined;

    // La identidad de la plataforma se DERIVA. El DTO ya no la transporta: hay una
    // sola configuración de plataforma y una sola entidad fiscal, y pedirlas como
    // ids obligaba a acertar el valor que el cliente scopeado ya calcula solo.
    const platform_organization_id = await this.resolvePlatformOrganizationId();
    const accounting_entity_id = await this.resolvePlatformAccountingEntityId();

    // C7 (r5 H8): igual que tienda y organización, la Config DIAN de la
    // plataforma toma el NIT de la identidad fiscal del emisor Vendix y rechaza
    // uno distinto. Decisión conservadora: si la identidad de plataforma aún no
    // tiene NIT no se bloquea el flujo (el emisor Vendix puede configurarse antes
    // de completar su identidad); se conserva el NIT normalizado del payload.
    const identity = await readOwnerIdentityNit(this.prisma.withoutScope(), {
      organization_id: platform_organization_id,
      store_id: null,
    });
    if (identity.nit) {
      const owner = await resolveDianConfigNitFromIdentity(
        this.prisma.withoutScope(),
        { organization_id: platform_organization_id, store_id: null },
        dto.nit,
      );
      dto.nit = owner.nit;
      dto.nit_dv = owner.nit_dv || undefined;
    }

    await this.assertFiscalContext(platform_organization_id, accounting_entity_id);
    if (dto.invoice_resolution_id) {
      await this.assertResolution(dto.invoice_resolution_id, accounting_entity_id);
    }

    const existingConfig = await this.findPlatformInvoicingConfig({
      organization_id: platform_organization_id,
      nit: dto.nit,
      preferred_id:
        dto.dian_configuration_id ?? previous.dian_configuration_id ?? null,
    });

    if (!existingConfig && !dto.software_pin) {
      throw new BadRequestException(
        'software_pin is required when creating the platform DIAN configuration',
      );
    }

    const config = existingConfig
      ? await this.updateDianConfig(existingConfig.id, dto, {
          previous,
          // Si la fila quedó colgada de otra entidad contable, se realinea en la
          // escritura que el operador ya está haciendo. Normalizar al escribir
          // evita una migración de datos para un desajuste que solo existe
          // mientras nadie vuelve a guardar.
          realign_accounting_entity_id:
            existingConfig.accounting_entity_id === accounting_entity_id
              ? null
              : accounting_entity_id,
        })
      : await this.createDianConfig(dto, {
          organization_id: platform_organization_id,
          accounting_entity_id,
        });
    await this.ensureSingleDefault(config.id, config.organization_id, config.accounting_entity_id);

    const nextSettings: SubscriptionFiscalSettings = {
      ...previous,
      is_enabled: dto.is_enabled,
      auto_issue: dto.auto_issue,
      // `environment` se omite en edición normal; cuando no viene, conservamos
      // el ambiente vigente. La guarda de transición de más abajo se evalúa
      // contra `previous.environment` y rechaza la transición test→production
      // y la degradación production→test.
      environment: dto.environment ?? previous.environment,
      platform_organization_id,
      accounting_entity_id,
      dian_configuration_id: config.id,
      invoice_resolution_id: dto.invoice_resolution_id ?? null,
      updated_by_user_id: userId,
      updated_at: new Date().toISOString(),
    };

    const fingerprint = this.configFingerprint(config);
    const previousFingerprint =
      previous.last_test_result?.config_fingerprint ?? null;
    if (previousFingerprint !== fingerprint) {
      nextSettings.last_tested_at = null;
      nextSettings.last_test_result = null;
    }

    // ESTE `PATCH` YA NO ACTIVA PRODUCCIÓN. LA VÍA ES `promote-to-production`.
    //
    // Aquí vivía la única guarda de la promoción de la plataforma: certificado
    // presente + confirmación explícita + una prueba de CONEXIÓN de producción de
    // la última hora. Ninguna de las tres mira `enablement_status`, así que este
    // endpoint podía poner la plataforma a emitir en producción —y escribir
    // `enablement_status: 'enabled'` de paso— sin que la DIAN hubiera aprobado su
    // set de habilitación.
    //
    // El riel de tienda nunca permitió eso: su promoción exige `readiness.ready`,
    // que incluye `test_set_evidence`. Cerrar esta vía es lo que hace que las dos
    // tengan la misma guarda, en vez de que la de plataforma dependa de que la
    // DIAN rechace por su cuenta una conexión de software no habilitado —un
    // control real, pero externo y que no controlamos.
    //
    // Se bloquea la *TRANSICIÓN* (test→production), no la edición de una config
    // ya en producción. La guarda anterior rechazaba `environment:'production'`
    // de manera incondicional, y como `environment` es obligatorio en el DTO,
    // eso dejó al panel sin poder editar `name`, `auto_issue`, etc. estando
    // ya en producción. También rechaza la degradación producción→test: por
    // simetría, la única vía entre ambientes es `promote-to-production`.
    if (dto.environment === 'production' && previous.environment !== 'production') {
      throw new BadRequestException(
        'El paso a producción no se hace por este endpoint: usa POST ' +
          'superadmin/subscriptions/fiscal/promote-to-production, que exige el ' +
          'reporte de readiness completo (incluida la aprobación del set de ' +
          'pruebas por la DIAN). Consúltalo en GET ' +
          'superadmin/subscriptions/fiscal/production-readiness.',
      );
    }
    if (dto.environment === 'test' && previous.environment === 'production') {
      throw new BadRequestException(
        'No se puede degradar producción desde este endpoint: la única vía ' +
          'entre ambientes es promote-to-production, en sentido contrario. ' +
          'Si necesitas sacar la plataforma de producción, abre una incidencia.',
      );
    }

    await this.saveSettings(nextSettings);
    return this.getStatus();
  }

  async uploadCertificate(params: {
    file: Express.Multer.File;
    password: string;
    userId: number | null;
  }) {
    if (!params.file?.buffer?.length) {
      throw new BadRequestException('Certificate file is required');
    }
    if (!params.password?.trim()) {
      throw new BadRequestException('Certificate password is required');
    }

    const settings = await this.requireConfiguredSettings();
    if (!settings.dian_configuration_id) {
      throw new BadRequestException('DIAN configuration is required before uploading a certificate');
    }
    const config = await this.prisma.withoutScope().dian_configurations.findUnique({
      where: { id: settings.dian_configuration_id },
    });
    if (!config) {
      throw new BadRequestException('DIAN configuration not found');
    }

    const validation = await this.certificateAdapter.validateCertificate({
      p12_buffer: params.file.buffer,
      password: params.password.trim(),
      expected_tax_id: config.nit,
      expected_dv: config.nit_dv,
    });
    if (!validation.valid) {
      throw new BadRequestException(validation.error ?? 'Invalid certificate');
    }

    const key = `dian/platform/${config.id}/certificate-${Date.now()}.p12`;
    await this.s3Service.uploadFile(
      params.file.buffer,
      key,
      params.file.mimetype || 'application/x-pkcs12',
    );

    const updated = await this.prisma.withoutScope().dian_configurations.update({
      where: { id: config.id },
      data: {
        certificate_s3_key: key,
        certificate_password_encrypted: this.encryption.encrypt(
          params.password.trim(),
        ),
        certificate_expiry: validation.expires ?? null,
        certificate_fingerprint: validation.fingerprint ?? null,
        certificate_subject: validation.subject ?? null,
        certificate_issuer: validation.issuer ?? null,
        certificate_serial_number: validation.serial_number ?? null,
        certificate_nit: validation.tax_id ?? null,
        certificate_source: 'manual_upload_validated',
        certificate_uploaded_at: new Date(),
        updated_at: new Date(),
      },
    });

    const nextSettings = {
      ...settings,
      last_tested_at: null,
      last_test_result: null,
      updated_by_user_id: params.userId,
      updated_at: new Date().toISOString(),
    };
    await this.saveSettings(nextSettings);

    return this.maskConfig(updated);
  }

  async testConnection(
    userId: number | null,
  ): Promise<NonNullable<SubscriptionFiscalSettings['last_test_result']>> {
    const settings = await this.requireConfiguredSettings();
    const config = await this.getActiveConfig(settings);
    const fingerprint = this.configFingerprint(config);
    const environment = config.environment as SubscriptionFiscalEnvironment;

    let wsCredentials: WsSecurityCredentials | undefined;
    if (config.certificate_s3_key && config.certificate_password_encrypted) {
      const certPassword = this.encryption.decrypt(
        config.certificate_password_encrypted,
      );
      const p12Buffer = await this.s3Service.downloadImage(config.certificate_s3_key);
      wsCredentials = this.dianXmlSigner.buildWsCredentials(
        p12Buffer,
        certPassword,
        config.certificate_kms_key_id,
      );
    }

    const response = await this.dianSoapClient.getStatus(
      '00000000-0000-0000-0000-000000000000',
      environment,
      wsCredentials,
    );
    const ok =
      response.success ||
      response.is_soap_fault === true ||
      (response.status_code !== 'NETWORK_ERROR' &&
        response.status_code !== 'TIMEOUT' &&
        (response.raw_response ?? '').includes('Envelope'));
    const message = ok
      ? 'Conexión exitosa con los servicios DIAN'
      : 'No se pudo conectar con los servicios DIAN';

    const testedAt = new Date().toISOString();
    const testResult: NonNullable<SubscriptionFiscalSettings['last_test_result']> = {
      ok,
      message,
      dian_status: response.status_code,
      environment,
      config_fingerprint: fingerprint,
      tested_at: testedAt,
    };
    const nextSettings: SubscriptionFiscalSettings = {
      ...settings,
      last_tested_at: testedAt,
      last_test_result: testResult,
      updated_by_user_id: userId,
      updated_at: testedAt,
    };
    await this.saveSettings(nextSettings);
    await this.prisma.withoutScope().dian_configurations.update({
      where: { id: config.id },
      data: {
        last_test_result: nextSettings.last_test_result as Prisma.InputJsonValue,
        enablement_status: environment === 'test' ? 'testing' : config.enablement_status,
        updated_at: new Date(),
      },
    });

    return testResult;
  }

  // ─────────────────────────────────────────────────────────
  // DIAN test set (habilitación) for the platform's own NIT
  // ─────────────────────────────────────────────────────────

  /**
   * Runs `DianTestService` — the same, already-hardened store implementation —
   * under a platform request context.
   *
   * `DianTestService` reads through the scoped `StorePrismaService`, so it needs
   * a context to exist. The platform has an organization but no store, and that
   * is exactly the shape the scopes already handle: `dian_configurations` scopes
   * as `organization_id` + `OR[store_id = ctx.store_id, store_id IS NULL]`
   * (with `store_id` undefined the OR is satisfied by the NULL branch), and
   * fiscal-entity models fall back to `store_id IS NULL`, which is where the
   * platform's resolution lives.
   *
   * Without this, Vendix could store DIAN credentials for its own NIT but had no
   * way to submit the 50-document test set that DIAN requires before enabling
   * production — the platform rail stopped one step short of usable.
   */
  /**
   * Quita `note_phase` del registro del lote antes de mandarlo al cliente.
   *
   * `note_phase.deferred[]` guarda cada nota retenida con su XML FIRMADO, porque su
   * consecutivo ya está reservado dentro de ese XML y regenerarla daría otro CUDE.
   * Imprescindible en base, y pésimo en una respuesta que el panel sondea: 20
   * documentos firmados por consulta, que la UI no puede usar.
   *
   * El recuento y la razón viajan aparte, vía `buildNotePhaseView`.
   */
  private stripNotePhase(last_test_result: unknown): unknown {
    return stripNotePhase(last_test_result);
  }

  private async runInPlatformContext<T>(
    settings: SubscriptionFiscalSettings,
    fn: () => Promise<T>,
  ): Promise<T> {
    return RequestContextService.runIsolated(
      {
        organization_id: settings.platform_organization_id!,
        store_id: undefined,
        user_id: RequestContextService.getUserId(),
        is_super_admin: true,
        is_owner: false,
        roles: ['super_admin'],
        permissions: [],
        app_type: 'VENDIX_ADMIN',
      },
      fn,
    );
  }

  /** Config + resolution ids the test set needs, or a 412 naming what is missing. */
  private async requireTestSetTargets(): Promise<{
    settings: SubscriptionFiscalSettings;
    configId: number;
    resolutionId: number;
  }> {
    const settings = await this.requireConfiguredSettings();
    const config = await this.getActiveConfig(settings);
    if (!settings.invoice_resolution_id) {
      throw new VendixHttpException(
        ErrorCodes.SUBSCRIPTION_FISCAL_001,
        'Registra la resolución de numeración de la plataforma antes de enviar el set de pruebas.',
        { field: 'invoice_resolution_id' },
      );
    }
    return {
      settings,
      configId: config.id,
      resolutionId: settings.invoice_resolution_id,
    };
  }

  /**
   * Encola el set de pruebas de la plataforma y devuelve el id del job.
   *
   * El encolado ocurre DENTRO de `runInPlatformContext` a propósito: ahí es donde
   * existe el contexto de plataforma (`store_id: undefined`, la organización como
   * identidad fiscal), y `enqueueTestSet` lo fotografía en el payload para que el
   * worker lo restaure. Encolar fuera guardaría el contexto del superadmin y el
   * worker resolvería otra entidad fiscal — o ninguna.
   */
  async runTestSet(
    options: { smoke?: boolean; validate_only?: boolean } = {},
  ): Promise<{ job_id: string }> {
    const { settings, configId, resolutionId } =
      await this.requireTestSetTargets();
    return this.runInPlatformContext(settings, () =>
      this.dianTestService.enqueueTestSet(configId, resolutionId, options),
    );
  }

  /**
   * Estado del job encolado. La `configId` que autoriza la lectura la resuelve
   * `requireTestSetTargets` desde los ajustes de plataforma, no el llamador, así
   * que un id de job ajeno no puede colarse por la ruta.
   */
  async getTestSetJobStatus(jobId: string) {
    const { settings, configId } = await this.requireTestSetTargets();
    return this.runInPlatformContext(settings, () =>
      this.dianTestService.getTestSetJobStatus(jobId, configId),
    );
  }

  async checkTestSetStatus() {
    const { settings, configId } = await this.requireTestSetTargets();
    return this.runInPlatformContext(settings, () =>
      this.dianTestService.checkTestSetStatus(configId),
    );
  }

  async getTestSetDocuments(sampleSize?: number) {
    const { settings, configId } = await this.requireTestSetTargets();
    return this.runInPlatformContext(settings, () =>
      this.dianTestService.getTestSetDocumentStatus(configId, sampleSize),
    );
  }

  async abandonTestSet() {
    const { settings, configId } = await this.requireTestSetTargets();
    return this.runInPlatformContext(settings, () =>
      this.dianTestService.abandonTestSet(configId),
    );
  }

  // ─────────────────────────────────────────────────────────
  // Numeración autorizada — la MISMA consulta que ve un tenant
  // ─────────────────────────────────────────────────────────

  /**
   * Comprueba que el id que llegó por ruta es LA configuración de la plataforma.
   *
   * ── POR QUÉ SE VALIDA Y NO SE IGNORA EL PARÁMETRO ──────────────────────────
   *
   * La plataforma tiene UNA sola configuración DIAN, y el `configId` autorizado
   * lo resuelven los ajustes, no el llamador — igual que en
   * `requireTestSetTargets`. Aceptar el id de la ruta tal cual convertiría estas
   * dos rutas en una vía para consultar y, peor, ESCRIBIR la clave técnica de la
   * configuración de cualquier tenant desde el riel de plataforma: el contexto
   * que se monta abajo es el de la organización 1, así que la escritura caería en
   * la entidad fiscal equivocada sin que nada la rechace.
   *
   * Se rechaza en vez de sustituirse en silencio: si la pantalla pidió otro id es
   * porque su estado no es el que cree, y responderle sobre una configuración que
   * no pidió le haría atribuir a la suya un veredicto ajeno.
   *
   * ── POR QUÉ NO SE EXIGE LA RESOLUCIÓN ──────────────────────────────────────
   *
   * `requireTestSetTargets` reclama `invoice_resolution_id` porque sin resolución
   * no hay consecutivo que numerar. Aquí sería contradictorio: estas rutas
   * existen precisamente para TRAER la resolución de la DIAN, así que exigirla
   * las volvería inalcanzables justo cuando sirven. Mismo criterio que
   * `getProductionReadiness`.
   */
  private async requirePlatformDianConfig(configId: number): Promise<{
    settings: SubscriptionFiscalSettings;
    configId: number;
  }> {
    const settings = await this.requireConfiguredSettings();
    const config = await this.getActiveConfig(settings);

    if (config.id !== configId) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_CONFIG_001,
        `La configuración DIAN ${configId} no es la de la plataforma. Este riel opera sobre una sola configuración: recarga la pantalla para leer la que está vigente.`,
        {
          dian_configuration_id: configId,
          platform_dian_configuration_id: config.id,
        },
      );
    }

    return { settings, configId: config.id };
  }

  /**
   * Rangos que la DIAN tiene AUTORIZADOS para el NIT de la plataforma, cruzados
   * con las resoluciones guardadas. NO escribe nada.
   *
   * ── POR QUÉ ESTE ENDPOINT NO EXISTÍA Y POR QUÉ IMPORTA ─────────────────────
   *
   * El riel de tiendas ya expone `GetNumberingRange`; el de plataforma no, así
   * que la resolución y la clave técnica con las que Vendix factura sus propias
   * suscripciones se teclean del portal MUISCA. Esa es la causa raíz exacta del
   * FAD06: la «clave actual vigente» que muestra el portal es la que se usaría
   * para una resolución NUEVA, y la DIAN recomputa el CUFE con la clave LIGADA a
   * la resolución. Los dos chequeos de ClTec del readiness sólo leen nuestra
   * propia base, así que ninguno puede detectarlo: `technical_key_matches` —que
   * el servicio calcula EN EL SERVIDOR vía `technicalKeyVault.reveal()` y del que
   * sólo sale un booleano— es el único dato que confronta lo guardado con lo que
   * la DIAN tiene ligado a la resolución.
   *
   * La ClTec NO viaja al cliente en ninguna de las dos rutas.
   *
   * ── POR QUÉ EL AMBIENTE SE PROPAGA Y NO SE HEREDA ──────────────────────────
   *
   * Ausente ⇒ el de la configuración, igual que antes. Se puede pedir el
   * contrario porque heredarlo cerraba un ciclo: una configuración en
   * habilitación preguntaba a `vpfe-hab`, donde las autorizaciones de producción
   * no viven, y sin rango no había resolución, sin resolución no había readiness
   * y sin readiness no había promoción a producción. Este riel lo sufre igual
   * que el de tiendas —es el MISMO servicio—, y aquí el afectado es el NIT con
   * el que Vendix factura sus propias suscripciones.
   *
   * Consultar no emite, no reserva consecutivo y no promueve nada.
   */
  async queryPlatformNumberingRanges(
    configId: number,
    environment?: 'test' | 'production' | null,
  ): Promise<NumberingRangeReport> {
    const { settings, configId: target } =
      await this.requirePlatformDianConfig(configId);
    return this.runInPlatformContext(settings, () =>
      this.dianNumberingRangeService.queryRanges(target, environment),
    );
  }

  /**
   * Trae a `invoice_resolutions` los rangos SELECCIONADOS de la DIAN.
   *
   * El cuerpo sólo SELECCIONA por el par `(resolution_number, prefix)`: los
   * valores —clave técnica incluida— salen de la respuesta de la DIAN, nunca del
   * payload. Cada elemento se resuelve por su cuenta, así que un lote
   * parcialmente aplicado es un desenlace legítimo y viaja en `results[]`.
   *
   * Va DENTRO de `runInPlatformContext` por lo mismo que `runTestSet`: la
   * escritura resuelve su entidad fiscal desde el contexto, y fuera de él sería
   * la del super admin —o ninguna—, dejando la resolución colgada de la entidad
   * equivocada o invisible en los listados.
   *
   * El ambiente sale del CUERPO, que es donde lo pone el panel compartido, y por
   * eso no se le pasa como tercer argumento: aquí no hay otra vía que lo haya
   * resuelto antes. Ausente ⇒ el de la configuración. Escribir la fila no
   * habilita nada: `assertElectronicEmissionLive` sigue exigiendo
   * `environment === 'production' && enablement_status === 'enabled'` sobre la
   * CONFIGURACIÓN, y ninguna de esas dos columnas se toca aquí.
   */
  async applyPlatformNumberingRanges(
    configId: number,
    dto: ApplyNumberingRangesDto,
  ): Promise<ApplyNumberingRangesResult> {
    const { settings, configId: target } =
      await this.requirePlatformDianConfig(configId);
    return this.runInPlatformContext(settings, () =>
      this.dianNumberingRangeService.applyRanges(target, dto),
    );
  }

  // ─────────────────────────────────────────────────────────
  // Paso a producción — el mismo reporte y la misma guarda que un tenant
  // ─────────────────────────────────────────────────────────

  /**
   * Qué falta para que la PLATAFORMA pueda emitir en producción.
   *
   * POR QUÉ ESTE ENDPOINT NO EXISTÍA Y POR QUÉ IMPORTA
   *
   * Este riel tenía `habilitation_readiness` —«¿puedo siquiera empezar?»— y no el
   * reporte de producción —«¿puedo salir a producción?»—, que es el que contiene
   * el chequeo `test_set_evidence`. Sin él, la única guarda de la promoción era
   * una prueba de conexión reciente, que no dice nada sobre si la DIAN aprobó el
   * set de habilitación.
   *
   * Delega en la implementación de tienda bajo contexto de plataforma, igual que
   * `runTestSet` delega en `DianTestService`. Un segundo reporte se habría
   * desviado del primero, que es exactamente el defecto que este método cierra.
   *
   * NO exige la resolución de numeración por adelantado: este reporte existe para
   * DECIR qué falta, y su chequeo `production_resolution` ya lo cubre con un texto
   * que explica el trámite en Muisca. Pedirla antes lo haría inalcanzable justo
   * cuando más sirve.
   */
  async getProductionReadiness() {
    const settings = await this.requireConfiguredSettings();
    const config = await this.getActiveConfig(settings);
    return this.runInPlatformContext(settings, () =>
      this.dianConfigService.getProductionReadiness(config.id),
    );
  }

  /**
   * Pasa la plataforma a producción, con la guarda completa de readiness.
   *
   * EL AMBIENTE DE LA PLATAFORMA VIVE EN DOS SITIOS, Y LOS DOS SE ESCRIBEN
   *
   * `dian_configurations.environment` es el que lee el proveedor DIAN al firmar y
   * transmitir; `platform_settings.value.environment` es el que lee este riel para
   * decidir si emite factura de suscripción. Escribir solo uno deja la plataforma
   * firmando contra producción mientras su propio panel se cree en sandbox, o al
   * revés. `promoteToProduction` de tienda cubre el primero; el segundo es propio
   * de este riel y se escribe acá.
   */
  async promoteToProduction() {
    const settings = await this.requireConfiguredSettings();
    const config = await this.getActiveConfig(settings);

    // La guarda vive en la implementación de tienda: lanza con la lista completa
    // de faltantes si el readiness no está listo, así que acá no se repite ninguna
    // condición. Si esto devuelve, la promoción de la configuración ya ocurrió.
    const promoted = await this.runInPlatformContext(settings, () =>
      this.dianConfigService.promoteToProduction(config.id),
    );

    await this.saveSettings({
      ...settings,
      environment: 'production',
      // La promoción es la afirmación de que la plataforma emite: dejar
      // `is_enabled` en falso produciría una configuración en producción que este
      // riel no usa, y el operador no tendría dónde ver la contradicción.
      is_enabled: true,
      updated_by_user_id: RequestContextService.getUserId() ?? null,
      updated_at: new Date().toISOString(),
    });

    this.logger.log(
      `Platform DIAN config ${config.id} promoted to production via promote-to-production`,
    );

    return { promoted, status: await this.getStatus() };
  }

  async listTransmissions(query: SubscriptionFiscalQueryDto) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(Math.max(1, query.limit ?? 20), 100);
    // LOS DOS RIELES, no sólo el de suscripciones.
    //
    // Este filtro estaba clavado en `subscription_invoice`, así que una factura
    // emitida desde «Facturación → Nueva» —el riel plataforma— no aparecía
    // NUNCA en la lista de esa misma pantalla: el operador la emitía, recibía
    // el número, y la lista seguía diciendo «Sin facturas ni transmisiones».
    // El filtro «Origen» de la UI ya ofrecía los tres valores sin que nadie los
    // enviara, o sea que la capacidad estaba a medio construir de los dos
    // lados.
    //
    // Ausencia de `source_type` = los dos rieles. Se enumeran en vez de omitir
    // la condición porque `fiscal_transmissions` también guarda documentos
    // soporte de proveedor (`vendor-support-fiscal.service.ts`), que no son
    // facturas y no pertenecen a esta pantalla.
    const where: Prisma.fiscal_transmissionsWhereInput = {
      source_type: query.source_type ?? {
        in: ['subscription_invoice', 'platform_invoice'],
      },
    };
    if (query.status) {
      where.transmission_status = query.status as any;
    }
    if (query.environment) {
      where.dian_configuration = { environment: query.environment };
    }
    if (query.search?.trim()) {
      const search = query.search.trim();
      where.OR = [
        { document_number: { contains: search, mode: 'insensitive' } },
        { cufe: { contains: search, mode: 'insensitive' } },
        { error_message: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [rows, total] = await Promise.all([
      this.prisma.withoutScope().fiscal_transmissions.findMany({
        where,
        orderBy: { created_at: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          dian_configuration: {
            select: { id: true, name: true, environment: true, enablement_status: true },
          },
        },
      }),
      this.prisma.withoutScope().fiscal_transmissions.count({ where }),
    ]);

    // Sólo el riel SaaS tiene fila en `subscription_invoices`. El de
    // plataforma escribe `source_id: 0` y su contenido vive en la evidencia
    // `manual_support`, así que pedir ese id devolvería siempre vacío.
    const invoiceIds = rows
      .filter((row) => row.source_type === 'subscription_invoice')
      .map((row) => row.source_id);
    const invoices = invoiceIds.length
      ? await this.prisma.withoutScope().subscription_invoices.findMany({
          where: { id: { in: invoiceIds } },
          select: {
            id: true,
            invoice_number: true,
            state: true,
            total: true,
            amount_paid: true,
            due_at: true,
            currency: true,
            store_id: true,
            issued_at: true,
            created_at: true,
          },
        })
      : [];
    const invoiceById = new Map(invoices.map((invoice) => [invoice.id, invoice]));

    return {
      data: rows.map((row) => ({
        ...row,
        subscription_invoice: invoiceById.get(row.source_id) ?? null,
      })),
      total,
      page,
      limit,
    };
  }

  async issueForInvoice(
    invoiceId: number,
    opts: { manual?: boolean; source?: string } = {},
  ) {
    const settings = await this.getSettings();
    if (!settings.is_enabled) {
      // F-R2-9: el log es JSON estructurado para que Loki/Datadog pueda
      // filtrar por `event`, `reason` o `subscription_invoice_id` sin regex.
      this.logger.warn({
        event: 'fiscal.issue.skipped',
        reason: 'subscription_fiscal_billing_disabled',
        subscription_invoice_id: invoiceId,
        source: opts.source ?? 'auto',
        manual: opts.manual ?? false,
      });
      this.fiscalAlerts?.invoiceSkipped({
        invoiceId,
        reason: 'subscription_fiscal_billing_disabled',
        source: opts.source ?? 'auto',
        billingNeverEnabled: await this.isBillingNeverEnabled(),
      });
      return {
        skipped: true,
        reason: 'subscription_fiscal_billing_disabled',
      };
    }
    if (!settings.auto_issue && !opts.manual) {
      this.logger.warn({
        event: 'fiscal.issue.skipped',
        reason: 'subscription_fiscal_auto_issue_disabled',
        subscription_invoice_id: invoiceId,
        source: opts.source ?? 'auto',
        manual: opts.manual ?? false,
      });
      this.fiscalAlerts?.invoiceSkipped({
        invoiceId,
        reason: 'subscription_fiscal_auto_issue_disabled',
        source: opts.source ?? 'auto',
      });
      return {
        skipped: true,
        reason: 'subscription_fiscal_auto_issue_disabled',
      };
    }

    const invoice = await this.loadSubscriptionInvoice(invoiceId);
    if (invoice.state !== 'paid') {
      if (opts.manual) {
        throw new BadRequestException('Only paid subscription invoices can be issued electronically');
      }
      this.logger.warn({
        event: 'fiscal.issue.skipped',
        reason: 'subscription_invoice_not_paid',
        subscription_invoice_id: invoiceId,
        source: opts.source ?? 'auto',
        state: invoice.state,
      });
      return { skipped: true, reason: 'subscription_invoice_not_paid' };
    }

    // Completeness gate BEFORE ensureTransmission — that call allocates the
    // fiscal consecutive, and a rejected document still burns its number.
    const missing = this.missingCustomerFiscalData(invoice);
    if (missing.length > 0) {
      const detail = {
        subscription_invoice_id: invoiceId,
        organization_id:
          invoice.store_subscription.store.organizations?.id ?? null,
        missing_fields: missing,
      };
      if (opts.manual) {
        throw new VendixHttpException(
          ErrorCodes.SUBSCRIPTION_FISCAL_001,
          `The organization is missing fiscal data required by DIAN: ${missing.join(', ')}`,
          detail,
        );
      }
      this.logger.warn(
        `Subscription fiscal issue skipped invoice=${invoiceId} source=${opts.source ?? 'auto'}: subscription_customer_fiscal_data_incomplete (missing=${missing.join(', ')})`,
      );
      this.fiscalAlerts?.invoiceSkipped({
        invoiceId,
        reason: 'subscription_customer_fiscal_data_incomplete',
        organizationId: detail.organization_id,
        detail: `Faltan: ${missing.join(', ')}`,
        source: opts.source ?? 'auto',
      });
      return {
        skipped: true,
        reason: 'subscription_customer_fiscal_data_incomplete',
        missing_fields: missing,
      };
    }

    const config = await this.getActiveConfig(settings);

    // La resolución que respalda el consecutivo de esta transmisión. Se carga aquí
    // y no dentro de `buildProviderData` porque esa función es sincrónica y debe
    // seguir siéndolo: armar el payload no debe poder tocar la base.
    //
    // SUBIÓ de después de `ensureTransmission` a antes, y no es cosmético: la
    // prevalidación de abajo necesita la resolución para juzgar el número, el
    // rango y la ClTec, y toda comprobación que ocurra DESPUÉS de
    // `ensureTransmission` llega tarde — ahí el consecutivo ya está gastado. La
    // llamada es de sólo lectura, así que adelantarla no tiene efectos.
    const resolution = await this.loadInvoiceResolution(settings);

    // ── PREVALIDACIÓN, Y VA AQUÍ POR UNA RAZÓN CONCRETA ──────────────────────
    //
    // El carril de tiendas lo dice literal en `invoice-flow.service.ts:1274-1278`:
    // «va acá y no en `send()` porque después de `send()` el consecutivo ya se
    // gastó: el 14/08/2026 una ClTec de 38 caracteres hizo rechazar una factura
    // real y quemó un consecutivo autorizado que no se recupera».
    //
    // El carril de plataforma no tenía NADA de esto. Entre la única comprobación
    // que existía (`missingCustomerFiscalData`, seis campos y sólo por presencia)
    // y el envío a la DIAN mediaban `ensureTransmission` —que consume el
    // consecutivo— y nada más. El 17/08/2026 eso costó el rechazo de la primera
    // factura de suscripción emitida.
    //
    // Los dos validadores que se corren son los MISMOS del carril de tiendas, sin
    // copia ni variante: son `@Injectable()` puros, sin Prisma, y el precedente de
    // reuso cross-carril ya está establecido en este archivo con
    // `DianNumberingRangeService`. Que la plataforma juzgue con reglas propias es
    // exactamente cómo se llega a que un carril emita lo que el otro rechaza.
    const readiness = this.evaluateEmitReadiness(invoice, resolution);
    if (!readiness.emittable) {
      const detail = {
        subscription_invoice_id: invoiceId,
        document_number_preview: readiness.document_number_preview,
        blockers: readiness.blockers,
        warnings: readiness.warnings,
        computed: readiness.computed,
      };
      if (opts.manual) {
        throw new VendixHttpException(
          ErrorCodes.SUBSCRIPTION_FISCAL_001,
          `La factura no se puede emitir todavía: ${readiness.blockers[0]?.problem ?? 'hay datos fiscales incompletos'} ${
            readiness.blockers[0]?.fix ?? ''
          }`.trim(),
          detail,
        );
      }
      this.logger.warn(
        `Subscription fiscal issue skipped invoice=${invoiceId} source=${opts.source ?? 'auto'}: prevalidation_failed (blockers=${readiness.blockers
          .map((b) => b.code)
          .join(', ')})`,
      );
      this.fiscalAlerts?.invoiceSkipped({
        invoiceId,
        reason: 'prevalidation_failed',
        detail: `Bloqueos: ${readiness.blockers.map((b) => b.code).join(', ')}`,
        source: opts.source ?? 'auto',
      });
      return {
        skipped: true,
        reason: 'prevalidation_failed',
        blockers: readiness.blockers,
        warnings: readiness.warnings,
      };
    }

    // Los avisos no bloquean —son ausencias que hacen al documento decir menos,
    // no decir algo falso— pero sí se registran: son la lista de lo que hoy se
    // emite a medias.
    for (const warning of readiness.warnings) {
      this.logger.warn(
        `Subscription invoice #${invoiceId} — ${warning.code} (${warning.field}): ${warning.problem}`,
      );
    }

    const transmission = await this.ensureTransmission(invoice, settings, config);
    if (transmission.transmission_status === 'accepted') {
      return { skipped: false, transmission, already_accepted: true };
    }

    // FUERA del `try` a propósito. `markSubmitted` ahora lanza cuando la
    // transmisión ya es terminal (`accepted` / `cancelled`), y dentro del `try`
    // ese throw caería en el `catch` de abajo, que llama a `markError`: la
    // transmisión ACEPTADA quedaría reescrita como fallida por el mismo guardián
    // que existe para protegerla. El error tiene que salir crudo.
    await this.markSubmitted(transmission.id);

    try {
      const response = await RequestContextService.runIsolated(
        {
          organization_id: settings.platform_organization_id!,
          store_id: undefined,
          user_id: RequestContextService.getUserId(),
          is_super_admin: true,
          is_owner: false,
          roles: ['super_admin'],
          permissions: [],
          app_type: 'VENDIX_ADMIN',
        },
        () =>
          this.dianProvider.sendInvoice(
            this.buildProviderData(
              invoice,
              transmission.document_number,
              resolution,
            ),
          ),
      );

      if (response.success) {
        await this.markAccepted(transmission.id, response);
      } else {
        await this.markRejected(transmission.id, response);
      }
    } catch (error) {
      await this.markError(transmission.id, error);
      this.logger.warn(
        `Subscription fiscal issue failed invoice=${invoiceId} transmission=${transmission.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const finalTransmission = await this.prisma
      .withoutScope()
      .fiscal_transmissions.findUnique({
        where: { id: transmission.id },
      });
    // Rechazo de la DIAN o error de envío: la factura sigue sin emitir.
    const finalStatus = finalTransmission?.transmission_status;
    if (finalStatus === 'rejected' || finalStatus === 'error') {
      this.fiscalAlerts?.emissionFailed({
        invoiceId,
        reason: finalStatus,
        error: finalTransmission?.error_message ?? null,
        transmissionId: transmission.id,
        source: opts.source ?? 'auto',
      });
    }
    return finalTransmission;
  }

  /**
   * ¿Puede emitirse esta factura de suscripción, SIN emitirla?
   *
   * Espejo de `GET /store/invoicing/:id/emit-readiness`
   * (`invoicing.controller.ts:285`), que el carril de tiendas expone para que
   * nadie tenga que gastar un consecutivo para descubrir que faltaba un dato.
   *
   * No escribe nada: ni transmisión, ni número, ni estado. Corre exactamente las
   * mismas comprobaciones que `issueForInvoice` corre antes de numerar, con un
   * número de SONDEO —el que se asignaría— para que las reglas de rango y de
   * formato se juzguen sobre el valor real y no sobre un hueco.
   */
  async getEmitReadiness(invoiceId: number): Promise<SubscriptionEmitReadiness> {
    const settings = await this.getSettings();
    const invoice = await this.loadSubscriptionInvoice(invoiceId);
    const resolution = await this.loadInvoiceResolution(settings);
    return this.evaluateEmitReadiness(invoice, resolution);
  }

  /**
   * El motor de la prevalidación, compartido por la puerta de emisión y por el
   * endpoint de sólo lectura.
   *
   * Sincrónico y sin base de datos a propósito: quien lo llama ya cargó factura y
   * resolución, y así el mismo veredicto se puede ejercitar en un test con
   * literales. Si tocara la base, el endpoint de consulta y la puerta de emisión
   * acabarían leyendo estados distintos y dando respuestas distintas — que es
   * justo la divergencia que esto existe para cerrar.
   */
  private evaluateEmitReadiness(
    invoice: SubscriptionInvoiceForFiscal,
    resolution: PlatformInvoiceResolution,
  ): SubscriptionEmitReadiness {
    const blockers: SubscriptionEmitBlocker[] = [];
    const warnings: SubscriptionEmitBlocker[] = [];

    // 1. Completitud — la comprobación que ya existía. Se conserva porque nombra
    //    los campos por su nombre de negocio («tax_id», «address»), que es lo que
    //    quien tiene que arreglarlos reconoce.
    const missing = this.missingCustomerFiscalData(invoice);
    for (const field of missing) {
      blockers.push({
        source: 'completeness',
        code: 'CUSTOMER_FISCAL_DATA_MISSING',
        field,
        problem: `La organización no tiene «${field}», y la DIAN lo exige para identificar al adquiriente.`,
        fix: 'Complétalo en los datos fiscales de la organización antes de emitir.',
      });
    }

    // 2. Número de SONDEO — el que se asignaría, con el mismo suelo que aplica
    //    `allocateFiscalNumber`. Sin nivelar, una resolución cuyo cursor derivó a
    //    cero sondearía el número 1 y la regla de rango lo denunciaría por un
    //    motivo que la asignación real ya corrige: un falso positivo.
    const floor = resolution.range_from - 1;
    const cursor =
      resolution.current_number < floor ? floor : resolution.current_number;
    const document_number_preview = `${resolution.prefix}${cursor + 1}`;

    // 3. Identidad del adquiriente. `nominative` sin discusión: una factura de
    //    suscripción se emite A NOMBRE del cliente que la paga; el Consumidor
    //    Final es la venta de mostrador a quien no pide factura nominativa, y no
    //    existe en este riel.
    const identity = this.identityValidator.validate(
      this.buildCustomerIdentityInput(invoice),
    );
    for (const finding of identity.findings) {
      const entry: SubscriptionEmitBlocker = {
        source: 'identity',
        code: finding.code,
        field: finding.field,
        problem: finding.problem,
        fix: finding.fix,
        details: finding.details,
      };
      if (finding.severity === 'blocker') blockers.push(entry);
      else warnings.push(entry);
    }

    // 4. El documento completo, armado EXACTAMENTE como se va a emitir. Se usa el
    //    mismo `buildProviderData` que alimenta al proveedor: prevalidar un
    //    payload distinto del que viaja es aprobar un documento que no existe.
    const provider_data = this.buildProviderData(
      invoice,
      document_number_preview,
      resolution,
    );
    const document = this.documentValidator.validate(
      this.buildFiscalDocumentInput(provider_data, resolution),
    );
    for (const finding of document.findings) {
      const entry: SubscriptionEmitBlocker = {
        source: 'document',
        code: finding.code,
        field: finding.field,
        problem: finding.problem,
        fix: finding.fix,
        details: finding.details,
        dian_rule: finding.dian_rule?.id ?? null,
      };
      if (finding.severity === 'blocker') blockers.push(entry);
      else warnings.push(entry);
    }

    return {
      emittable: blockers.length === 0,
      subscription_invoice_id: invoice.id,
      document_number_preview,
      resolution_id: resolution.id,
      blockers,
      warnings,
      computed: document.computed,
    };
  }

  /**
   * El adquiriente, en el contrato que juzga `CustomerFiscalIdentityValidator`.
   *
   * Se compone desde `buildProviderData` y no desde la fila de organización
   * directamente, para que el validador juzgue los MISMOS valores que el emisor
   * va a escribir —incluida la partición NIT/DV, que no es trivial: la mayoría de
   * filas guardan el NIT con el DV incrustado, y concatenarlos produce un número
   * que no es de nadie.
   */
  private buildCustomerIdentityInput(
    invoice: SubscriptionInvoiceForFiscal,
  ): CustomerFiscalIdentityInput {
    const org = invoice.store_subscription.store.organizations;
    const { number, dv } = org
      ? this.splitCustomerNit(org)
      : { number: undefined, dv: undefined };
    const address = this.buildCustomerAddress(org);

    const documentType = org?.document_type ?? (org?.tax_id ? '31' : '13');
    const isNit = documentType === '31' || documentType === 'NIT';

    return {
      identification_mode: 'nominative',
      document_type: documentType,
      document_number: number ?? null,
      verification_digit: isNit ? (dv ?? null) : null,
      // `organizations.person_type` guarda el CÓDIGO DIAN (`'1'`/`'2'`), no el
      // enum del validador. Sin traducir, cada factura de suscripción levantaba
      // un `PERSON_TYPE_UNKNOWN` sobre un dato correcto, y una advertencia que
      // siempre aparece deja de leerse.
      person_type: normalizePersonType(org?.person_type),
      legal_name:
        org?.legal_name ??
        org?.name ??
        invoice.store_subscription.store.name ??
        null,
      tax_regime: normalizeAcquirerTaxRegime(org?.tax_regime),
      tax_responsibilities: org?.fiscal_responsibilities?.length
        ? org.fiscal_responsibilities
        : null,
      email: org?.email ?? null,
      address: address
        ? {
            address_line: address.address_line ?? null,
            city_code: address.city_code ?? null,
            city_name: address.city_name ?? null,
            department_code: address.department_code ?? null,
            department_name: address.department_name ?? null,
            country_code: address.country_code ?? null,
            postal_code: address.postal_code ?? null,
          }
        : null,
    };
  }

  /**
   * El documento, en el contrato que juzga `FiscalDocumentValidator`.
   *
   * `operation_type` viaja como `null` porque `ProviderInvoiceData` no lo lleva:
   * la factura de suscripción es una operación estándar y el builder emite el
   * `cbc:CustomizationID` por defecto. Declarar aquí un valor inventado activaría
   * `OPERATION_TYPE_UNKNOWN` sobre un campo que el XML no publica.
   */
  private buildFiscalDocumentInput(
    provider_data: ProviderInvoiceData,
    resolution: PlatformInvoiceResolution,
  ): FiscalDocumentValidationInput {
    return {
      document_type: 'sales_invoice',
      invoice_number: provider_data.invoice_number,
      issue_date: provider_data.issue_date,
      timezone: PLATFORM_TIMEZONE,
      currency: provider_data.currency,
      operation_type: null,
      subtotal_amount: provider_data.subtotal_amount,
      discount_amount: provider_data.discount_amount,
      tax_amount: provider_data.tax_amount,
      withholding_amount: provider_data.withholding_amount,
      total_amount: provider_data.total_amount,
      items: provider_data.items.map((item, index) => ({
        line_number: index + 1,
        description: item.description,
        quantity: item.quantity,
        unit_price: item.unit_price,
        discount_amount: item.discount_amount,
        tax_amount: item.tax_amount,
        unit_code: item.unit_code ?? null,
      })),
      taxes: provider_data.taxes.map((tax) => ({
        tax_name: tax.tax_name,
        tax_type: tax.tax_type ?? null,
        tax_rate: tax.tax_rate,
        taxable_amount: tax.taxable_amount,
        tax_amount: tax.tax_amount,
      })),
      resolution: {
        id: resolution.id,
        resolution_number: resolution.resolution_number,
        prefix: resolution.prefix,
        range_from: resolution.range_from,
        range_to: resolution.range_to,
        current_number: resolution.current_number,
        valid_from: resolution.valid_from,
        valid_to: resolution.valid_to,
        is_active: resolution.is_active,
        // Por la BÓVEDA, la misma lectura que hashea el CUFE. Leer aquí la plana
        // sería validar una clave distinta de la que se va a firmar.
        technical_key: this.technicalKeyVault.reveal(resolution) ?? null,
      },
    };
  }

  /**
   * Adquiriente en el contrato de `CustomerFiscalIdentityValidator`, desde el
   * `dto.customer` de `createPlatformInvoice`. Espejo de
   * `buildCustomerIdentityInput` (que lee de `organizations`): mismos campos,
   * misma coerción de tipos. La rama del frontend manda lo que el riel tienda
   * lee de la organización, así que el contrato que valida el validador es
   * el MISMO.
   */
  private buildPlatformCustomerIdentityInput(
    dto: CreatePlatformInvoiceDto,
  ): CustomerFiscalIdentityInput {
    const documentType = dto.customer.document_type ?? '31';
    const isNit = documentType === '31' || documentType === 'NIT';

    return {
      identification_mode: 'nominative',
      document_type: documentType,
      document_number: dto.customer.tax_id ?? null,
      // El DV sólo es relevante para NIT (Anexo 19). Cédula, CE y Pasaporte
      // NO llevan DV — pasarlo aunque sea undefined dispara falsos positivos.
      verification_digit: isNit ? (dto.customer.tax_id_dv ?? null) : null,
      // `customer.person_type` guarda el CÓDIGO DIAN (`'1'`/`'2'`), no la
      // etiqueta del validador. Sin traducir, cada factura legítima
      // levantaba un `PERSON_TYPE_UNKNOWN` sobre un dato correcto.
      person_type: normalizePersonType(dto.customer.person_type),
      legal_name: dto.customer.legal_name ?? null,
      tax_regime: normalizeAcquirerTaxRegime(dto.customer.tax_regime_code),
      tax_responsibilities: dto.customer.fiscal_responsibilities?.length
        ? dto.customer.fiscal_responsibilities
        : null,
      email: dto.customer.email ?? null,
      address: dto.customer.address_line
        ? {
            address_line: dto.customer.address_line,
            city_code: dto.customer.city_code ?? null,
            city_name: dto.customer.city ?? null,
            department_code: dto.customer.department_code ?? null,
            department_name: null,
            country_code: 'CO',
            postal_code: null,
          }
        : null,
    };
  }

  /**
   * Arma el `ProviderInvoiceData` que firma el emisor DIAN. Vive como helper
   * para que los pre-validadores (F4) puedan correr ANTES de
   * `allocateFiscalNumber` con el NÚMERO DE SONDEO, y después —ya con la
   * numeración real bajo el lock consultivo— se mutan sólo
   * `invoice_number` y `control.resolution_id`. Items, totales, taxes,
   * withholdings y todo lo que validan los pre-validadores se mantiene
   * idéntico entre el sondeo y la asignación real.
   */
  private buildPlatformProviderData(
    dto: CreatePlatformInvoiceDto,
    fiscalNumber: string,
    resolution: PlatformInvoiceResolution,
    issuedAt: Date,
    issuedAtTime: string,
    dueAt: string,
    issueAtLocal: string,
    lineItems: UblDocumentLine[],
    subtotal: string,
    taxAmount: string,
    total: string,
    withholdingAmount: number,
    hasAnyTax: boolean,
    notesText: string,
    xmlWithholdings: ProviderInvoiceWithholding[] = [],
  ): PlatformProviderInvoiceData {
    const customerDocumentType = dto.customer.document_type ?? '31';
    const customerPersonType = dto.customer.person_type ?? '2';
    const customerRegime = dto.customer.tax_regime_code ?? '49';
    const customerResponsibilities =
      dto.customer.fiscal_responsibilities ??
      (customerRegime === '49' ? ['O-13'] : [customerRegime]);

    return {
      invoice_number: fiscalNumber,
      invoice_type: 'sales_invoice',
      issue_date: issueAtLocal,
      issue_time: issuedAtTime,
      due_date: dueAt,
      invoice_period: {
        start_date: dto.period_start
          ? this.toCivilDate(dto.period_start, 'period_start')
          : issueAtLocal,
        end_date: dto.period_end
          ? this.toCivilDate(dto.period_end, 'period_end')
          : issueAtLocal,
      },
      customer_name: dto.customer.legal_name,
      customer_tax_id: dto.customer.tax_id,
      // `undefined` y no `null`: el contrato declara estos campos OPCIONALES,
      // y el emisor pregunta por ausencia (`?? …`), no por nulidad.
      customer_email: dto.customer.email ?? undefined,
      customer_address: dto.customer.address_line
        ? {
            line: dto.customer.address_line,
            city: dto.customer.city ?? null,
            city_code: dto.customer.city_code ?? null,
            department_code: dto.customer.department_code ?? null,
            country_code: 'CO',
          }
        : null,
      customer_document_type: customerDocumentType,
      customer_verification_digit: dto.customer.tax_id_dv ?? undefined,
      customer_person_type: customerPersonType,
      customer_regime: customerRegime,
      customer_tax_responsibilities: customerResponsibilities,
      subtotal_amount: subtotal,
      // Σ de los descuentos que las LÍNEAS EMITEN, no de los capturados en el
      // DTO. En una línea con impuesto incluido el descuento se despeja junto
      // con el precio (`clearInclusiveLine`): 10.000 capturados viajan como
      // 8.403,36. Sumar el capturado dejaba un remanente de 1.596,64 que
      // `UblCommonBuilder.documentDiscount` leía como descuento DE PIE: el XML
      // descontaba dos veces y el prevalidador cortaba con
      // `PAYABLE_AMOUNT_MISMATCH`. El riel tienda no tiene remanente porque
      // sus descuentos nacen por línea; con esto la plataforma tampoco.
      discount_amount: dianSum(lineItems.map((it) => it.discount_amount)),
      tax_amount: taxAmount,
      withholding_amount: withholdingAmount.toFixed(2),
      // Vacío ⇒ el grupo no se emite (igual que el riel tienda).
      ...(xmlWithholdings.length > 0 ? { withholdings: xmlWithholdings } : {}),
      total_amount: total,
      currency: 'COP',
      ...((): {
        exchange_rate?: DianExchangeRateDeclaration;
      } => {
        const cur = dto.exchange_rate_payload;
        if (!cur) return {};
        const foreign = cur.iso_4217;
        if (!foreign || foreign.toUpperCase() === 'COP') return {};
        const rateRaw = Number(cur.exchange_rate);
        if (!Number.isFinite(rateRaw) || rateRaw <= 0) return {};
        return {
          exchange_rate: {
            foreign_currency: foreign.toUpperCase(),
            rate: dianAmount(rateRaw),
            date: cur.exchange_rate_date
              ? this.toCivilDate(cur.exchange_rate_date, 'exchange_rate_date')
              : issueAtLocal,
          },
        };
      })(),
      items: lineItems,
      taxes: hasAnyTax ? lineItems.flatMap((l) => l.taxes ?? []) : [],
      notes: notesText,
      // `order_reference` y `payment_method` se emitían en `null`: el emisor de
      // FACTURA DE VENTA no lee ninguno de los dos (`order_reference` sólo lo
      // consultan las notas y el ajuste al documento soporte; `payment_method`
      // no lo lee nadie). Declararlos en null era residuo del payload legado.
      // `resolution_number` es `string | null` en la fila y el contrato lo
      // declara OPCIONAL: otro null que la aserción de tipo ocultaba.
      resolution_number: resolution.resolution_number ?? undefined,
      // `reveal()` devuelve `string | null`; el contrato declara el campo
      // opcional. Sin la conversión el `null` viajaba oculto tras la aserción.
      technical_key: this.technicalKeyVault.reveal(resolution) ?? undefined,
      control: resolveInvoiceControl(resolution, PLATFORM_TIMEZONE, issuedAt, {
        resolution_id: resolution.id,
        document_type: 'sales_invoice',
      }),
      payment_form: dto.payment_form ?? '1',
      payment_means: dto.payment_means_code ?? '42',
    };
  }


  // ───────────────────────────────────────────────────────────────────────
  // Notas crédito / débito de plataforma
  //
  // Una nota es una fila NUEVA de `fiscal_transmissions` (document_type
  // credit_note|debit_note, source_type platform_credit_note|platform_debit_note,
  // related_transmission_id = factura original). Su snapshot usa el mismo
  // `platform_invoice_snapshot` que la factura, de modo que PDF, correo,
  // asiento y detalle lo leen sin ramas nuevas.
  // ───────────────────────────────────────────────────────────────────────

  /** Totals of the credit notes that still count against the original (not rejected). */
  async sumCreditedNotes(
    originalId: number,
    opts: { client?: any; excludeId?: number } = {},
  ): Promise<string[]> {
    const snapshots = await this.creditedNoteSnapshots(originalId, opts);
    return snapshots.map((m) => String(m?.totals?.total ?? 0));
  }

  /** Lines of those same notes: what each one already took from the invoice. */
  async listCreditedNoteLines(originalId: number): Promise<NoteSnapshotLine[]> {
    const snapshots = await this.creditedNoteSnapshots(originalId);
    return snapshots.flatMap((m) => (Array.isArray(m?.items) ? m.items : []));
  }

  /** Snapshot of every credit note not rejected; null when it has none. */
  private async creditedNoteSnapshots(
    originalId: number,
    opts: { client?: any; excludeId?: number } = {},
  ): Promise<any[]> {
    const db = opts.client ?? this.prisma.withoutScope();
    const notes: Array<{ id: number }> = await db.fiscal_transmissions.findMany({
      where: {
        related_transmission_id: originalId,
        document_type: 'credit_note',
        dian_status: { not: 'rejected' },
        ...(opts.excludeId ? { id: { not: opts.excludeId } } : {}),
      },
      select: { id: true },
    });
    if (notes.length === 0) return [];
    const rows: Array<{ fiscal_transmission_id: number | null; metadata: any }> =
      await db.fiscal_evidences.findMany({
        where: {
          fiscal_transmission_id: { in: notes.map((n) => n.id) },
          evidence_type: 'manual_support',
        },
        orderBy: { id: 'asc' },
        select: { fiscal_transmission_id: true, metadata: true },
      });
    const snapshots = new Map<number, any>();
    for (const r of rows) {
      if (r.metadata?.kind === 'platform_invoice_snapshot') {
        snapshots.set(r.fiscal_transmission_id as number, r.metadata);
      }
    }
    return notes.map((n) => snapshots.get(n.id) ?? null);
  }

  /** Notes linked to an invoice, newest first, in the shape the detail screen lists. */
  async listPlatformNotes(originalId: number): Promise<unknown[]> {
    const db = this.prisma.withoutScope();
    const notes = await db.fiscal_transmissions.findMany({
      where: { related_transmission_id: originalId },
      orderBy: { id: 'desc' },
      select: {
        id: true,
        document_type: true,
        document_number: true,
        dian_status: true,
        created_at: true,
      },
    });
    if (notes.length === 0) return [];
    const evidences: Array<{ fiscal_transmission_id: number | null; metadata: any }> =
      await db.fiscal_evidences.findMany({
        where: {
          fiscal_transmission_id: { in: notes.map((n) => n.id) },
          evidence_type: 'manual_support',
        },
        orderBy: { id: 'asc' },
        select: { fiscal_transmission_id: true, metadata: true },
      });
    const snaps = new Map<number, any>();
    for (const e of evidences) {
      if (e.metadata?.kind === 'platform_invoice_snapshot') {
        snaps.set(e.fiscal_transmission_id as number, e.metadata);
      }
    }
    return notes.map((n) => ({
      id: n.id,
      document_type: n.document_type,
      document_number: n.document_number,
      dian_status: n.dian_status,
      total: String(snaps.get(n.id)?.totals?.total ?? '0.00'),
      note_concept_code: snaps.get(n.id)?.note?.concept_code ?? null,
      reason: snaps.get(n.id)?.note?.reason ?? null,
      created_at: n.created_at,
    }));
  }

  /**
   * What a note needs from the invoice it corrects: customer, signed lines,
   * taxes, totals and issue date. `platform_invoice` keeps the exact signed
   * payload in its snapshot; `subscription_invoice` has none, so its payload is
   * rebuilt from the subscription invoice (same builder that signed it).
   */
  async loadPlatformNoteOriginal(transmission: {
    id: number;
    source_type: string;
    source_id: number;
    document_number: string;
    cufe: string | null;
    sent_at?: Date | null;
    accepted_at?: Date | null;
    created_at?: Date | null;
  }): Promise<PlatformNoteOriginal> {
    const db = this.prisma.withoutScope();
    const civil = (d?: Date | null): string =>
      localDateString(d ?? new Date(), PLATFORM_TIMEZONE);

    if (transmission.source_type === 'platform_invoice') {
      const snap = await db.fiscal_evidences.findFirst({
        where: {
          fiscal_transmission_id: transmission.id,
          evidence_type: 'manual_support',
        },
        orderBy: { created_at: 'desc' },
      });
      const m: any = snap?.metadata ?? null;
      if (!m || m.kind !== 'platform_invoice_snapshot' || !m.provider_data) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_VALIDATE_001,
          `La factura ${transmission.document_number} no guarda el payload firmado (se emitió antes de que se persistiera): no se puede derivar una nota de ella.`,
          { related_invoice_id: transmission.id },
        );
      }
      return {
        id: transmission.id,
        document_number: transmission.document_number,
        cufe: transmission.cufe,
        issue_date:
          m.issue_date ?? civil(transmission.sent_at ?? transmission.accepted_at ?? transmission.created_at),
        total: String(m.totals?.total ?? m.provider_data.total_amount ?? '0.00'),
        currency: String(m.currency ?? 'COP'),
        provider_data: m.provider_data,
        lines: (Array.isArray(m.items) ? m.items : []) as NoteSnapshotLine[],
        customer: m.customer ?? null,
        tax_breakdown: Array.isArray(m.tax_breakdown) ? m.tax_breakdown : [],
        counterpart_account_code: m.counterpart_account_code ?? null,
      };
    }

    if (transmission.source_type === 'subscription_invoice') {
      const settings = await this.getSettings();
      const invoice = await this.loadSubscriptionInvoice(transmission.source_id);
      const resolution = await this.loadInvoiceResolution(settings);
      const {
        control: _c,
        technical_key: _t,
        resolution_number: _r,
        ...pd
      } = this.buildProviderData(
        invoice,
        transmission.document_number,
        resolution,
      ) as ProviderInvoiceData & Record<string, any>;
      const lines: NoteSnapshotLine[] = (pd.items ?? []).map((it: any) => ({
        description: String(it.description),
        quantity: Number(it.quantity),
        unit_price: Number(it.unit_price),
        line_total: Number(it.quantity) * Number(it.unit_price),
        unit_code: String(it.unit_code ?? 'NIU'),
        taxes: [],
      }));
      return {
        id: transmission.id,
        document_number: transmission.document_number,
        cufe: transmission.cufe,
        issue_date: civil(transmission.sent_at ?? transmission.accepted_at ?? transmission.created_at),
        total: String(pd.total_amount),
        currency: String(pd.currency ?? 'COP'),
        provider_data: pd,
        lines,
        customer: {
          legal_name: pd.customer_name,
          tax_id: pd.customer_tax_id,
          email: pd.customer_email ?? null,
        },
        tax_breakdown: [],
        counterpart_account_code: null,
      };
    }

    throw new VendixHttpException(
      ErrorCodes.FISCAL_DOCUMENT_UNSUPPORTED,
      `El documento ${transmission.document_number} no admite notas crédito o débito.`,
    );
  }

  /** Payload the DIAN signs for a note: original customer, note lines, reference. */
  private buildPlatformNoteProviderData(args: {
    type: PlatformNoteType;
    input: PlatformNoteIssueInput;
    number: string;
    resolution: PlatformInvoiceResolution;
    issuedAt: Date;
  }): PlatformProviderInvoiceData {
    const { type, input, number, resolution, issuedAt } = args;
    const { original, computation: c } = input;
    const pd = original.provider_data;
    const customerFields = Object.fromEntries(
      Object.entries(pd).filter(([k]) => k.startsWith('customer_')),
    );
    const issueDate = localDateString(issuedAt, PLATFORM_TIMEZONE);
    return {
      ...customerFields,
      invoice_number: number,
      invoice_type: type,
      issue_date: issueDate,
      issue_time: localTimeString(issuedAt, PLATFORM_TIMEZONE),
      due_date: issueDate,
      subtotal_amount: c.subtotal,
      discount_amount: c.discountTotal,
      tax_amount: c.taxTotal,
      withholding_amount: '0.00',
      total_amount: c.payable,
      currency: original.currency,
      items: c.lineItems,
      taxes: c.hasAnyTax ? c.lineItems.flatMap((l: any) => l.taxes ?? []) : [],
      notes: input.reason,
      payment_form: pd['payment_form'] ?? '1',
      payment_means: pd['payment_means'] ?? '42',
      order_reference: original.document_number,
      original_invoice_number: original.document_number,
      original_invoice_cufe: original.cufe ?? undefined,
      original_invoice_issue_date: original.issue_date,
      note_concept_code: input.note_concept_code,
      resolution_number: resolution.resolution_number ?? undefined,
      technical_key: this.technicalKeyVault.reveal(resolution) ?? undefined,
      control: resolveInvoiceControl(resolution, PLATFORM_TIMEZONE, issuedAt, {
        resolution_id: resolution.id,
        document_type: type,
      }),
    } as unknown as PlatformProviderInvoiceData;
  }

  private async platformNoteResult(
    transmissionId: number,
    replay = false,
  ): Promise<PlatformNoteResult> {
    const db = this.prisma.withoutScope();
    const row: any = await db.fiscal_transmissions.findUnique({
      where: { id: transmissionId },
    });
    const original: any = row?.related_transmission_id
      ? await db.fiscal_transmissions.findFirst({
          where: { id: row.related_transmission_id },
          select: { document_number: true },
        })
      : null;
    const snap = await db.fiscal_evidences.findFirst({
      where: { fiscal_transmission_id: transmissionId, evidence_type: 'manual_support' },
      orderBy: { created_at: 'desc' },
    });
    const total = (snap?.metadata as any)?.totals?.total;
    return {
      transmission_id: transmissionId,
      document_type: row?.document_type,
      document_number: row?.document_number,
      related_transmission_id: row?.related_transmission_id,
      related_document_number: original?.document_number ?? '',
      dian_status: row?.dian_status ?? 'unknown',
      transmission_status: row?.transmission_status ?? 'unknown',
      cude: row?.cude ?? null,
      total: total !== undefined ? Number(total).toFixed(2) : '0.00',
      error_code: row?.error_code ?? null,
      error_message: row?.error_message ?? null,
      ...(replay ? { idempotent_replay: true } : {}),
    };
  }

  private async sendPlatformNote(type: PlatformNoteType, data: PlatformProviderInvoiceData) {
    return type === 'credit_note'
      ? this.dianProvider.sendCreditNote(data)
      : this.dianProvider.sendDebitNote(data);
  }

  /**
   * Emite una nota crédito/débito de plataforma: bajo un candado por factura
   * original verifica el saldo (solo crédito), asigna el número de la serie del
   * tipo, persiste la fila + snapshot, y fuera de la transacción firma y
   * transmite. La aceptación emite el asiento y el correo.
   */
  async issuePlatformNote(input: PlatformNoteIssueInput): Promise<PlatformNoteResult> {
    const settings = await this.getSettings();
    if (!settings.is_enabled) {
      throw new BadRequestException('La facturación de plataforma está desactivada');
    }
    if (!settings.accounting_entity_id) {
      throw new BadRequestException('La plataforma no tiene una entidad contable activa');
    }
    if (!settings.dian_configuration_id) {
      throw new BadRequestException('La plataforma no tiene una configuración DIAN activa');
    }
    const type = input.note_type;
    const { original, computation: c } = input;

    return this.runInPlatformContext(settings, async () => {
      await this.assertPlatformSigningReady(settings);
      const issuedAt = new Date();
      // Lo que pidió la persona, no lo calculado: el centavo de cierre depende
      // de las notas anteriores y un reintento dejaría de reconocerse.
      const contentHash = this.hash({
        kind: PLATFORM_NOTE_SOURCE[type],
        original_id: original.id,
        concept: input.note_concept_code,
        reason: input.reason,
        is_total: input.is_total,
        items: input.request_items.map((i) => [
          i.description,
          i.quantity,
          i.unit_price ?? null,
          i.unit_code ?? null,
          i.source_position ?? null,
        ]),
      });
      const idempotencyKey = input.request_key
        ? this.hash({ content: contentHash, request_key: input.request_key })
        : contentHash;

      let result;
      try {
        result = await this.prisma.$transaction(async (tx: any) => {
          // Candado por factura original: serializa el cálculo del saldo con la
          // inserción, y siempre ANTES del candado de numeración (mismo orden
          // en todos los llamadores, sin interbloqueo).
          await tx.$executeRawUnsafe(
            'SELECT pg_advisory_xact_lock(hashtext($1))',
            `platform_note_balance:${original.id}`,
          );
          const prior =
            (await tx.fiscal_transmissions.findFirst({
              where: {
                accounting_entity_id: settings.accounting_entity_id!,
                document_type: type,
                idempotency_key: idempotencyKey,
              },
            })) ??
            // Otra apertura del formulario sólo emite una nota igual si la
            // anterior ya quedó aceptada; si no, se reintenta desde el listado.
            (await tx.fiscal_transmissions.findFirst({
              where: {
                accounting_entity_id: settings.accounting_entity_id!,
                document_type: type,
                related_transmission_id: original.id,
                dian_status: { not: 'accepted' },
                evidences: {
                  some: { evidence_type: 'manual_support', content_hash: contentHash },
                },
              },
            }));
          if (prior) return { replay: true as const, transmission: prior };

          if (type === 'credit_note') {
            const credited = await this.sumCreditedNotes(original.id, { client: tx });
            const balance = creditBalance(original.total, credited);
            if (Number(c.payable) > Number(balance)) {
              throw new VendixHttpException(
                ErrorCodes.INVOICING_CREDIT_NOTE_001,
                `El valor de la nota crédito (${c.payable}) supera el saldo acreditable de la factura (${balance}).`,
                { total: c.payable, balance },
              );
            }
          }

          const allocated = await this.allocateFiscalNumber(tx, settings, undefined, type);
          const providerData = this.buildPlatformNoteProviderData({
            type,
            input,
            number: allocated.invoice_number,
            resolution: allocated.resolution,
            issuedAt,
          });
          const transmission = await tx.fiscal_transmissions.create({
            data: {
              organization_id: settings.platform_organization_id!,
              store_id: null,
              accounting_entity_id: settings.accounting_entity_id!,
              dian_configuration_id: settings.dian_configuration_id!,
              source_type: PLATFORM_NOTE_SOURCE[type],
              source_id: original.id,
              document_type: type,
              related_transmission_id: original.id,
              document_number: allocated.invoice_number,
              transmission_status: 'queued',
              dian_status: 'pending',
              accounting_status: 'provisional',
              idempotency_key: idempotencyKey,
              request_hash: this.hash(providerData),
              created_by_user_id: input.actor_user_id > 0 ? input.actor_user_id : null,
            },
          });
          await tx.fiscal_evidences.create({
            data: {
              organization_id: settings.platform_organization_id!,
              store_id: null,
              accounting_entity_id: settings.accounting_entity_id!,
              fiscal_transmission_id: transmission.id,
              evidence_type: 'manual_support',
              storage_key: null,
              content_hash: contentHash,
              metadata: {
                kind: 'platform_invoice_snapshot',
                customer: original.customer,
                items: c.snapshotItems,
                totals: {
                  subtotal: Number(c.subtotal),
                  tax_amount: Number(c.taxTotal),
                  total: Number(c.payable),
                  discount_total: Number(c.discountTotal),
                },
                currency: original.currency,
                withholdings: [],
                counterpart_account_code: original.counterpart_account_code,
                resolution_id: allocated.resolution.id,
                issue_date: providerData.issue_date,
                issue_time: providerData.issue_time,
                payment_form: providerData.payment_form,
                payment_means_code: providerData.payment_means,
                due_date: providerData.due_date,
                notes: providerData.notes,
                tax_breakdown: c.taxBreakdown,
                provider_data: this.serializablePlatformProviderData(providerData),
                note: {
                  type,
                  is_total: input.is_total,
                  concept_code: input.note_concept_code,
                  reason: input.reason,
                  original_transmission_id: original.id,
                  original_document_number: original.document_number,
                  original_cufe: original.cufe,
                },
                created_by: 'issuePlatformNote',
              },
            },
          });
          return { replay: false as const, transmission, providerData };
        });
      } catch (error: any) {
        if (error?.code === 'P2002') {
          const winner = await this.prisma.withoutScope().fiscal_transmissions.findFirst({
            where: {
              accounting_entity_id: settings.accounting_entity_id!,
              document_type: type,
              idempotency_key: idempotencyKey,
            },
          });
          if (winner) return this.platformNoteResult(winner.id, true);
        }
        throw error;
      }

      if (result.replay) {
        return this.platformNoteResult(result.transmission.id, true);
      }

      const { transmission, providerData } = result;
      await this.markSubmitted(transmission.id);
      try {
        const response = await this.sendPlatformNote(type, providerData);
        if (response.success) {
          await this.markAccepted(transmission.id, response);
        } else {
          await this.markRejected(transmission.id, response);
        }
      } catch (error) {
        await this.markError(transmission.id, error);
        throw error;
      }
      return this.platformNoteResult(transmission.id);
    });
  }

  /**
   * Re-firma y re-envía una nota YA numerada (rechazada o con error). Conserva
   * número y payload del primer intento; para crédito vuelve a comprobar el
   * saldo sin contarse a sí misma.
   */
  async resendPlatformNote(transmissionId: number): Promise<PlatformNoteResult> {
    const settings = await this.getSettings();
    if (!settings.is_enabled || !settings.accounting_entity_id || !settings.dian_configuration_id) {
      throw new BadRequestException('La facturación de plataforma no está configurada');
    }
    return this.runInPlatformContext(settings, async () => {
      const db = this.prisma.withoutScope();
      const transmission: any = await db.fiscal_transmissions.findFirst({
        where: {
          id: transmissionId,
          source_type: { in: PLATFORM_NOTE_SOURCE_TYPES },
          accounting_entity_id: settings.accounting_entity_id!,
        },
      });
      if (!transmission) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_FIND_001,
          `No se encontró la nota ${transmissionId}.`,
        );
      }
      if (transmission.dian_status === 'accepted') {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_STATUS_002,
          `La nota ${transmission.document_number} ya fue aceptada por la DIAN; no se reintenta.`,
          { transmission_id: transmission.id, dian_status: transmission.dian_status },
        );
      }
      const type = transmission.document_type as PlatformNoteType;
      const snap = await db.fiscal_evidences.findFirst({
        where: { fiscal_transmission_id: transmission.id, evidence_type: 'manual_support' },
        orderBy: { created_at: 'desc' },
      });
      const m: any = snap?.metadata ?? null;
      if (!m?.provider_data) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_VALIDATE_001,
          `La nota ${transmission.document_number} no guarda el payload firmado; no se puede reintentar.`,
        );
      }
      if (type === 'credit_note') {
        const originalId: number = transmission.related_transmission_id;
        const origSnap: any = (
          await db.fiscal_evidences.findFirst({
            where: { fiscal_transmission_id: originalId, evidence_type: 'manual_support' },
            orderBy: { created_at: 'desc' },
          })
        )?.metadata;
        // Same balance lock as issuePlatformNote: the re-check and the move
        // back to 'pending' happen atomically, so a concurrent new credit note
        // counts this one (rejected notes are excluded from the balance).
        await this.prisma.$transaction(async (tx: any) => {
          await tx.$executeRawUnsafe(
            'SELECT pg_advisory_xact_lock(hashtext($1))',
            `platform_note_balance:${originalId}`,
          );
          if (origSnap?.totals?.total !== undefined) {
            const credited = await this.sumCreditedNotes(originalId, {
              client: tx,
              excludeId: transmission.id,
            });
            const balance = creditBalance(origSnap.totals.total, credited);
            if (Number(m.totals.total) > Number(balance)) {
              throw new VendixHttpException(
                ErrorCodes.INVOICING_CREDIT_NOTE_001,
                `La nota crédito ${transmission.document_number} (${Number(m.totals.total).toFixed(2)}) ya no cabe en el saldo acreditable de la factura (${balance}).`,
                { balance },
              );
            }
          }
          await tx.fiscal_transmissions.updateMany({
            where: { id: transmission.id, dian_status: { not: 'accepted' } },
            data: { dian_status: 'pending', updated_at: new Date() },
          });
        });
      }
      const resolution = await db.invoice_resolutions.findFirst({
        where: { id: m.resolution_id, accounting_entity_id: settings.accounting_entity_id!, document_type: type },
      });
      if (!resolution) {
        throw new BadRequestException(
          `No se encontró la serie #${m.resolution_id} que usó la nota; el reintento no puede firmar contra otra autorización.`,
        );
      }
      const providerData = {
        ...(m.provider_data as PlatformProviderInvoiceData),
        invoice_number: transmission.document_number,
        resolution_number: resolution.resolution_number ?? undefined,
        technical_key: this.technicalKeyVault.reveal(resolution) ?? undefined,
        control: resolveInvoiceControl(resolution, PLATFORM_TIMEZONE, transmission.created_at ?? new Date(), {
          resolution_id: resolution.id,
          document_type: type,
        }),
      } as PlatformProviderInvoiceData;

      await this.assertPlatformSigningReady(settings);
      await this.markSubmitted(transmission.id);
      try {
        const response = await this.sendPlatformNote(type, providerData);
        if (response.success || (await this.dianAlreadyHasIt(response))) {
          await this.markAccepted(transmission.id, response);
        } else {
          await this.markRejected(transmission.id, response);
        }
      } catch (error) {
        await this.markError(transmission.id, error);
        throw error;
      }
      return this.platformNoteResult(transmission.id);
    });
  }

  /**
   * A resend answered with rule 90 («procesado anteriormente»): the first try
   * did arrive. Only DIAN's own status query turns that into an acceptance.
   */
  private async dianAlreadyHasIt(response: ProviderResponse): Promise<boolean> {
    if (response.provider_data?.already_processed !== true) return false;
    const key = response.cufe ?? response.cude ?? response.tracking_id;
    if (!key) return false;
    try {
      return (await this.dianProvider.checkStatus(key)).status === 'accepted';
    } catch (error) {
      this.logger.warn(
        `DIAN status query failed after rule 90: ${error instanceof Error ? error.message : error}`,
      );
      return false;
    }
  }

  async retryTransmission(transmissionId: number) {
    const transmission = await this.prisma.withoutScope().fiscal_transmissions.findUnique({
      where: { id: transmissionId },
    });
    if (!transmission) {
      throw new BadRequestException('Fiscal transmission not found');
    }
    if (transmission.transmission_status === 'accepted') {
      throw new BadRequestException('Accepted fiscal transmissions cannot be retried');
    }
    if (transmission.source_type === 'subscription_invoice') {
      return this.issueForInvoice(transmission.source_id, { manual: true, source: 'retry' });
    }
    if (transmission.source_type === 'platform_invoice') {
      return this.resendPlatformTransmission(transmissionId);
    }
    if (PLATFORM_NOTE_SOURCE_TYPES.includes(transmission.source_type)) {
      return this.resendPlatformNote(transmissionId);
    }
    throw new BadRequestException(
      `Retransmisión no soportada para source_type='${transmission.source_type}'`,
    );
  }

  /**
   * Re-firma y re-envía una platform-invoice YA existente. Sin reasignar
   * número: la DIAN quemó el consecutivo en el intento original y no se
   * recupera, así que el `document_number` y `issue_date` del primer intento
   * se preservan (de otra forma el CUFE volvería a calcularse con datos
   * diferentes y la DIAN rechazaría). El snapshot en `fiscal_evidences` con
   * `metadata.kind='platform_invoice_snapshot'` provee el payload original.
   *
   * Si la DIAN rechaza otra vez, `dian_status` queda `'rejected'` y la
   * factura nunca entra al XML firmado — el siguiente paso es la
   * corrección administrativa (anular + nueva factura en otra resolución),
   * NO un tercer retry que tampoco va a pasar.
   */
  async resendPlatformTransmission(transmissionId: number) {
    const settings = await this.getSettings();
    if (!settings.is_enabled) {
      throw new BadRequestException('La facturación de plataforma está desactivada');
    }
    if (!settings.invoice_resolution_id) {
      throw new BadRequestException('La plataforma no tiene una resolución de facturación activa');
    }
    if (!settings.accounting_entity_id) {
      throw new BadRequestException('La plataforma no tiene una entidad contable activa');
    }
    if (!settings.dian_configuration_id) {
      throw new BadRequestException('La plataforma no tiene una configuración DIAN activa');
    }

    return this.runInPlatformContext(settings, async () => {
      const transmission = await this.prisma.withoutScope().fiscal_transmissions.findFirst({
        where: {
          id: transmissionId,
          source_type: 'platform_invoice',
          accounting_entity_id: settings.accounting_entity_id!,
        },
      });
      if (!transmission) {
        throw new BadRequestException('Platform invoice transmission not found');
      }

      // Snapshot persistido en `createPlatformInvoice`. Sin él no
      // podemos reconstruir `ProviderInvoiceData` con el mismo payload
      // del primer intento (el `fiscal_transmissions` no tiene columnas
      // planas para customer / items / totales).
      const snapshot = await this.prisma.withoutScope().fiscal_evidences.findFirst({
        where: {
          fiscal_transmission_id: transmission.id,
          evidence_type: 'manual_support',
        },
        orderBy: { created_at: 'desc' },
      });
      const meta = (snapshot?.metadata as Record<string, unknown> | null) ?? null;
      if (!meta || (meta as any).kind !== 'platform_invoice_snapshot') {
        throw new BadRequestException(
          'No hay snapshot del origen — la factura original no se emitió por createPlatformInvoice.',
        );
      }
      const m: any = meta;
      // El payload EXACTO del primer intento (`createPlatformInvoice` lo
      // persiste en el snapshot). Antes el reenvío reconstruía el documento con
      // defaults —tipo de documento '31', régimen '49', forma de pago '1', medio
      // '42', vencimiento = creación + 7, notas con «(retry)», moneda del
      // snapshot— y firmaba OTRO documento sobre un consecutivo ya quemado.
      const storedProviderData = m.provider_data as
        | PlatformProviderInvoiceData
        | undefined;
      if (!storedProviderData || typeof storedProviderData !== 'object') {
        throw new BadRequestException(
          'El snapshot de esta factura no guarda el payload firmado (emitida antes de que se persistiera): ' +
            'reconstruirlo con valores por defecto firmaría un documento distinto sobre un consecutivo ya gastado. ' +
            'Corrígela con una nota crédito y vuelve a emitir.',
        );
      }
      const firstAttemptAt = transmission.created_at ?? new Date();

      // Resolución: la MISMA que se usó en el primer intento. La fuente
      // correcta es el snapshot persistido en `createPlatformInvoice`
      // (metadata.resolution_id), NO el setting. Antes de F1 siempre
      // coincidían — el setting resolvía todo, así que la lectura del
      // setting era legítima «por defensa». Ahora que `dto.resolution_id`
      // sí elige, un primer intento pudo haber usado otra resolución y el
      // reintento debe reconstruir `resolution_number`, `technical_key` y
      // `control` contra ESA, no contra la del setting: cualquier valor
      // distinto rompe el CUFE recalculado y la DIAN rechaza.
      const originalResolutionId =
        typeof m.resolution_id === 'number'
          ? (m.resolution_id as number)
          : null;
      if (originalResolutionId === null) {
        throw new BadRequestException(
          'El snapshot del origen no registra resolution_id — la factura original no se emitió por createPlatformInvoice (no se puede reintentar).',
        );
      }
      const resolution = await this.prisma.withoutScope().invoice_resolutions.findFirst({
        where: {
          id: originalResolutionId,
          accounting_entity_id: settings.accounting_entity_id!,
          document_type: 'sales_invoice',
        },
      });
      if (!resolution) {
        throw new BadRequestException(
          `No se encontró la resolución #${originalResolutionId} que la factura original usó; el reintento no puede firmar contra otra autorización.`,
        );
      }

      const providerData: PlatformProviderInvoiceData = {
        ...storedProviderData,
        invoice_number: transmission.document_number,
        // Lo que SÍ se re-deriva de la resolución del primer intento.
        resolution_number: resolution.resolution_number ?? undefined,
        technical_key: this.technicalKeyVault.reveal(resolution) ?? undefined,
        control: resolveInvoiceControl(resolution, PLATFORM_TIMEZONE, firstAttemptAt, {
          resolution_id: resolution.id,
          document_type: 'sales_invoice',
        }),
      };

      // Sin certificado no se firma: se corta antes de tocar la transmisión.
      await this.assertPlatformSigningReady(settings);

      // No se reescribe `request_hash`: el primer intento ya lo dejó
      // firmado. Bump de `retry_count` ocurre implícitamente al
      // `markSubmitted` (que también pone sent_at al NOW real del retry).
      await this.markSubmitted(transmission.id);

      try {
        const response = await this.dianProvider.sendInvoice(providerData);
        if (response.success || (await this.dianAlreadyHasIt(response))) {
          await this.markAccepted(transmission.id, response);
        } else {
          await this.markRejected(transmission.id, response);
        }
      } catch (error) {
        await this.markError(transmission.id, error);
        throw error;
      }

      return this.platformTransmissionResult(
        transmission.id,
        transmission.document_number,
      );
    });
  }

  // ───────────────────────────────────────────────────────────────────────
  // Factura de plataforma: fechas civiles, cálculo por kernel y compuertas
  // previas al consecutivo. Todo lo de esta sección es PURO (sin BD), salvo
  // `assertPlatformSigningReady`, que sólo lee la configuración DIAN.
  // ───────────────────────────────────────────────────────────────────────

  /**
   * Una fecha de negocio (`issue_date`, `due_date`, período, fecha de la TRM)
   * es un DÍA CIVIL, no un instante. `'2026-09-11'` parseado con `new Date()`
   * es la medianoche UTC, que en Bogotá (UTC-5) es el 10 de septiembre: el
   * documento firmado salía un día antes del que el operador eligió.
   *
   * Regla: `YYYY-MM-DD` (o ese mismo día a medianoche exacta, con `Z` o sin
   * zona) se usa TAL CUAL; sólo un instante con hora real se convierte a la
   * fecha civil de la plataforma.
   */
  private toCivilDate(value: string, field: string): string {
    const raw = String(value ?? '').trim();
    const midnight =
      /^(\d{4}-\d{2}-\d{2})(?:T00:00(?::00(?:\.0+)?)?(?:Z|[+-]00:?00)?)?$/.exec(
        raw,
      );
    if (midnight) {
      const day = midnight[1];
      const parsed = new Date(`${day}T00:00:00Z`);
      if (
        Number.isNaN(parsed.getTime()) ||
        parsed.toISOString().slice(0, 10) !== day
      ) {
        throw new BadRequestException(
          `${field} no es una fecha válida (${raw}).`,
        );
      }
      return day;
    }
    const instant = new Date(raw);
    if (Number.isNaN(instant.getTime())) {
      throw new BadRequestException(`${field} no es una fecha válida (${raw}).`);
    }
    return localDateString(instant, PLATFORM_TIMEZONE);
  }

  private addCivilDays(day: string, days: number): string {
    const base = new Date(`${day}T00:00:00Z`);
    base.setUTCDate(base.getUTCDate() + days);
    return base.toISOString().slice(0, 10);
  }

  /**
   * Fechas del documento, todas como día civil. Valida `due_date >= issue_date`
   * y exige `due_date` en una factura a crédito (`payment_form = '2'`).
   * Default de vencimiento (contado): emisión + 7 días, como siempre.
   */
  private resolvePlatformCivilDates(
    dto: CreatePlatformInvoiceDto,
    issuedAt: Date,
  ): {
    issueAt: string;
    dueAt: string;
    periodStart: string | null;
    periodEnd: string | null;
  } {
    const issueAt = dto.issue_date
      ? this.toCivilDate(dto.issue_date, 'La fecha de emisión (issue_date)')
      : localDateString(issuedAt, PLATFORM_TIMEZONE);
    if (dto.payment_form === '2' && !dto.due_date) {
      throw new BadRequestException(
        'Una factura a crédito requiere fecha de vencimiento (due_date).',
      );
    }
    const dueAt = dto.due_date
      ? this.toCivilDate(dto.due_date, 'La fecha de vencimiento (due_date)')
      : this.addCivilDays(issueAt, 7);
    if (dueAt < issueAt) {
      throw new BadRequestException(
        `La fecha de vencimiento (${dueAt}) no puede ser anterior a la fecha de emisión (${issueAt}).`,
      );
    }
    return {
      issueAt,
      dueAt,
      periodStart: dto.period_start
        ? this.toCivilDate(dto.period_start, 'El inicio del período (period_start)')
        : null,
      periodEnd: dto.period_end
        ? this.toCivilDate(dto.period_end, 'El fin del período (period_end)')
        : null,
    };
  }

  /**
   * CÁLCULO PURO de la factura de plataforma, con el MISMO motor que el riel de
   * tiendas (`InvoiceCalculatorService` + kernel `dian-money`): importes de
   * línea truncados (`dianLineExtension`), impuestos por línea truncados,
   * impuesto incluido por absorción de centavos (`absorbInclusiveLine`) y
   * precio despejado con `clearInclusiveLine`, cabecera = `dianSum` de lo que
   * las líneas declaran. Sin BD: la previsualización lo reutiliza.
   *
   * Lo que el cliente mande en `tax_amount` / `taxable_amount` se IGNORA.
   */
  computePlatformInvoiceTotals(
    input: Pick<CreatePlatformInvoiceDto, 'items'>,
  ): PlatformInvoiceComputation {
    // Entradas normalizadas ANTES de calcular y ANTES del consecutivo:
    //  · las filas de RETENCIÓN (`RETE_*`) que lleguen dentro de `taxes` NO son
    //    impuestos de línea (el motor las rechazaba como `tax_type:unknown` y
    //    la línea caía en `invalid_line_input`); la retención viaja en
    //    `withholdings`, así que acá se descartan del cálculo;
    //  · `unit_code` validado contra el catálogo DIAN (default `NIU`).
    const dto = {
      items: input.items.map((item, index) => ({
        ...item,
        taxes: (Array.isArray(item.taxes) ? item.taxes : []).filter(
          (t) => !isWithholdingTaxType(t.tax_type),
        ),
        unit_code: resolvePlatformUnitCode(item.unit_code, index),
      })),
    };
    const calculation = new InvoiceCalculatorService().calculate({
      items: dto.items.map((item) => ({
        description: item.description,
        quantity: item.quantity,
        unit_price: item.unit_price,
        discount_amount: item.discount_amount ?? 0,
        taxes: (Array.isArray(item.taxes) ? item.taxes : []).map((t) => ({
          // El nombre conserva el `tax_type` del DTO ('IVA', 'INC'…): es lo
          // que viajaba al proveedor y lo que lee el snapshot contable.
          tax_name: t.tax_type,
          tax_type: String(t.tax_type ?? '').toLowerCase(),
          // El DTO declara FRACCIÓN y acá se convierte a la unidad del
          // contrato del proveedor: porcentaje para todo tributo, POR MIL para
          // el ICA (9,66 ‰ = 0.00966 → 9.66; el builder del XML lo divide por
          // 10 al imprimir `cbc:Percent`). Sin fijarla, el motor deduciría la
          // unidad y el ICA firmaría una tarifa diez veces menor.
          tax_rate: toDecimal(t.rate ?? 0).times(
            String(t.tax_type ?? '').toLowerCase() === 'ica' ? 1000 : 100,
          ),
          rate_basis:
            String(t.tax_type ?? '').toLowerCase() === 'ica'
              ? ('per_mil' as const)
              : ('percent' as const),
          is_inclusive: t.is_inclusive === true,
        })),
      })),
    });

    const blocking = calculation.divergences.filter(
      (d) => d.scope === 'unclosed_residual' || d.scope === 'invalid_line_input',
    );
    if (blocking.length > 0) {
      const first = blocking[0];
      throw new VendixHttpException(
        ErrorCodes.INVOICING_VALIDATE_001,
        first.scope === 'unclosed_residual'
          ? `Línea ${first.line_index + 1}: el valor con impuesto incluido no se puede repartir con las tarifas elegidas. ` +
              'Revisa la tarifa de cada impuesto de esa línea; no se consumió consecutivo.'
          : `Línea ${first.line_index + 1}: ${describeInvalidLineInput(first.detail)}. No se consumió consecutivo.`,
        { divergences: blocking },
      );
    }

    const lineItems: UblDocumentLine[] = [];
    const snapshotItems: PlatformSnapshotLine[] = [];
    const breakdown = new Map<
      string,
      { tax_type: string; code: string; rate: number; bases: string[]; amounts: string[] }
    >();
    let hasAnyTax = false;
    let hasExemptLine = false;

    calculation.lines.forEach((cl, i) => {
      const item = dto.items[i];
      const qty = Number(item.quantity);
      const price = Number(item.unit_price);
      const discount = Number(item.discount_amount ?? 0);
      const taxesIn = Array.isArray(item.taxes) ? item.taxes : [];
      const inclusive = taxesIn.some(
        (t) => t.is_inclusive === true && Number(t.rate || 0) > 0,
      );

      let emittedUnitPrice = String(price);
      let emittedDiscount = dianAmount(discount);
      let lineNet = dianLineExtension({
        quantity: qty,
        unit_price: price,
        discount_amount: discount,
      });
      if (inclusive) {
        // Mismo despeje que el riel tienda (`resolveInclusiveLineOverrides`):
        // la base es la que el motor acaba de calcular, no una segunda.
        const cleared = clearInclusiveLine({
          quantity: qty,
          unit_price: price,
          discount_amount: discount,
          taxable_base: cl.line_extension_amount,
        });
        if (cleared) {
          emittedUnitPrice = cleared.unit_price;
          emittedDiscount = cleared.discount_amount;
          lineNet = dianLineExtension({
            quantity: qty,
            unit_price: cleared.unit_price,
            discount_amount: cleared.discount_amount,
          });
        }
      }
      if (lineNet !== cl.line_extension_amount) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_VALIDATE_001,
          discount > qty * price
            ? `Línea ${i + 1}: el descuento supera el valor de la línea.`
            : `Línea ${i + 1}: el importe de la línea (${lineNet}) no cuadra con su base gravable (${cl.line_extension_amount}); revisa cantidad, precio y descuento.`,
        );
      }

      const providerTaxes: ProviderInvoiceTax[] = cl.taxes.map((ct) => ({
        tax_type: ct.tax_name,
        tax_name: ct.tax_name,
        tax_rate: ct.tax_rate,
        taxable_amount: ct.taxable_amount,
        tax_amount: ct.tax_amount,
      }));
      // Tarifa en FRACCIÓN para el snapshot: la del DTO cuando el motor
      // devuelve una fila por impuesto declarado (sin perder decimales).
      const snapshotTaxes: PlatformTaxBreakdownRow[] = cl.taxes.map((ct, k) => ({
        tax_type: ct.tax_name,
        rate:
          cl.taxes.length === taxesIn.length
            ? Number(taxesIn[k].rate)
            : toDecimal(ct.tax_rate).dividedBy(100).toNumber(),
        tax_amount: Number(ct.tax_amount),
        is_inclusive: ct.is_inclusive,
        taxable_amount: Number(ct.taxable_amount),
      }));
      for (const [k, ct] of cl.taxes.entries()) {
        hasAnyTax = true;
        // Tarifa 0 % con su grupo emitido = EXENTO (art. 477 ET), no excluido.
        if (toDecimal(ct.tax_rate).isZero()) hasExemptLine = true;
        // FRACCIÓN (0,19), igual que las líneas del snapshot: la tarifa que el
        // contrato guarda, no el porcentaje truncado que el XML imprime.
        const fractionRate = snapshotTaxes[k].rate;
        const key = `${ct.tax_name}|${fractionRate}`;
        const row = breakdown.get(key) ?? {
          tax_type: ct.tax_name,
          code: ct.dian_tax_code,
          rate: fractionRate,
          bases: [],
          amounts: [],
        };
        row.bases.push(ct.taxable_amount);
        row.amounts.push(ct.tax_amount);
        breakdown.set(key, row);
      }

      const unit_code = item.unit_code;
      lineItems.push({
        description: item.description,
        quantity: String(qty),
        unit_price: emittedUnitPrice,
        discount_amount: emittedDiscount,
        tax_amount: cl.tax_amount,
        total_amount: dianSum([lineNet, cl.tax_amount]),
        unit_code,
        // Sólo la línea SIN `taxes` calla su grupo (excluido, art. 476 ET).
        omit_tax_total: taxesIn.length === 0,
        ...(taxesIn.length > 0 ? { taxes: providerTaxes } : {}),
      });
      snapshotItems.push({
        position: i + 1,
        description: item.description,
        quantity: qty,
        // El snapshot guarda lo que se FIRMÓ, no lo que se capturó.
        unit_price: Number(emittedUnitPrice),
        line_total: Number(lineNet),
        discount_amount: Number(emittedDiscount),
        unit_code,
        taxes: snapshotTaxes,
        account_code: item.account_code ?? null,
      });
    });

    // Cabecera = suma de lo que las líneas DECLARAN (FAU02 / FAS02), nunca
    // base × tarifa sobre el subtotal.
    const subtotal = dianLineExtensionTotal(lineItems);
    const taxTotal = dianSum(lineItems.map((l) => l.tax_amount));
    const discountTotal = dianSum(lineItems.map((l) => l.discount_amount));
    const payable = dianSum([subtotal, taxTotal]);

    if (
      subtotal !== calculation.totals.total_before_tax ||
      taxTotal !== calculation.totals.tax_amount ||
      payable !== calculation.totals.total_amount
    ) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_VALIDATE_001,
        'Los totales de la factura no cuadran con la suma de sus líneas ' +
          `(líneas ${subtotal} + impuestos ${taxTotal} ≠ motor ${calculation.totals.total_amount}). No se consumió consecutivo.`,
      );
    }

    return {
      lineItems,
      snapshotItems,
      subtotal,
      taxTotal,
      discountTotal,
      payable,
      hasAnyTax,
      hasExemptLine,
      taxBreakdown: [...breakdown.values()].map((r) => ({
        tax_type: r.tax_type,
        code: r.code,
        rate: r.rate,
        base: dianSum(r.bases),
        amount: dianSum(r.amounts),
      })),
    };
  }

  /**
   * Compuerta de totales ANTES de reservar consecutivo. Arma el XML de totales
   * con el mismo `UblCommonBuilder` que firma el emisor y lo pasa por
   * `DianTotalsValidator` (FAU02/04/06/14, FAS01b/02), y comprueba además lo que
   * el CUFE hashea: `ValFac` = `LineExtensionAmount` y `ValTot` =
   * `PayableAmount`, con tolerancia 0. Antes esto fallaba (422) DESPUÉS de
   * gastar el número, que la DIAN no devuelve.
   */
  private assertPlatformTotalsCoherent(data: PlatformProviderInvoiceData): void {
    const currency = data.currency || 'COP';
    const doc = xmlCreate({ version: '1.0', encoding: 'UTF-8' }).ele(
      UBL_NAMESPACES.INVOICE,
      'Invoice',
      {
        'xmlns:cac': UBL_NAMESPACES.CAC,
        'xmlns:cbc': UBL_NAMESPACES.CBC,
        'xmlns:ext': UBL_NAMESPACES.EXT,
      },
    );
    UblCommonBuilder.buildDocumentAllowanceCharge(doc, data as any, currency);
    UblCommonBuilder.buildPaymentExchangeRate(doc, data.exchange_rate);
    UblCommonBuilder.buildTaxTotals(doc, data.taxes, currency);
    UblCommonBuilder.buildLegalMonetaryTotal(doc, data as any, currency);
    UblCommonBuilder.buildInvoiceLines(doc, data.items as any, data.taxes, currency);
    const xml = doc.end({ prettyPrint: false });

    const problems: string[] = DianTotalsValidator.validate(xml).violations.map(
      (v: any) => `${v.rule}: ${v.message}`,
    );
    const group = xml.match(/<cac:LegalMonetaryTotal>(.*?)<\/cac:LegalMonetaryTotal>/);
    const xmlAmount = (name: string): string | undefined =>
      group?.[1].match(
        new RegExp(`<cbc:${name} currencyID="[^"]*">([^<]*)</cbc:${name}>`),
      )?.[1];
    const valFac = dianLineExtensionTotal(data.items);
    if (xmlAmount('LineExtensionAmount') !== valFac) {
      problems.push(
        `ValFac: el XML declara LineExtensionAmount ${xmlAmount('LineExtensionAmount')} y las líneas suman ${valFac}`,
      );
    }
    if (xmlAmount('PayableAmount') !== data.total_amount) {
      problems.push(
        `ValTot: el XML declara PayableAmount ${xmlAmount('PayableAmount')} y el documento declara ${data.total_amount}`,
      );
    }
    if (problems.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_VALIDATE_001,
        'Los totales de la factura no cuadran y la DIAN la rechazaría; no se consumió consecutivo: ' +
          problems[0],
        { problems },
      );
    }
  }

  /**
   * Sin certificado vigente NO se emite. El emisor, fuera de producción,
   * devuelve el XML SIN FIRMAR y el documento quedaba «exitoso» sin firma.
   * Se evalúa ANTES de asignar consecutivo.
   */
  private async assertPlatformSigningReady(
    settings: SubscriptionFiscalSettings,
  ): Promise<void> {
    const config = settings.dian_configuration_id
      ? await this.prisma.withoutScope().dian_configurations.findUnique({
          where: { id: settings.dian_configuration_id },
        })
      : null;
    const hasCertificate =
      !!config?.certificate_s3_key &&
      (!!config.certificate_password_encrypted || !!config.certificate_kms_key_id);
    if (!hasCertificate) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_CONFIG_INCOMPLETE,
        'La plataforma no tiene un certificado de firma cargado: no se puede emitir un documento sin firmar. ' +
          'Sube el certificado en la configuración DIAN de la plataforma.',
        { missing_field: 'certificate' },
      );
    }
    if (
      config!.certificate_expiry &&
      config!.certificate_expiry.getTime() <= Date.now()
    ) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_CERT_003,
        'El certificado de firma de la plataforma está vencido: renuévalo antes de emitir.',
      );
    }
  }

  /** Forma de respuesta de emisión/reintento: refleja el estado REAL. */
  private async platformTransmissionResult(
    transmissionId: number,
    fallbackNumber: string,
  ) {
    const final = await this.prisma.withoutScope().fiscal_transmissions.findUnique({
      where: { id: transmissionId },
    });
    const status = final?.transmission_status ?? 'unknown';
    return {
      invoice_id: transmissionId,
      transmission_id: transmissionId,
      fiscal_number: final?.document_number ?? fallbackNumber,
      transmission_status: status,
      dian_status: final?.dian_status ?? 'unknown',
      cufe: final?.cufe ?? null,
      accepted: status === 'accepted',
      error_message: final?.error_message ?? null,
    };
  }

  /**
   * Conceptos de retención referenciados por la factura (tipo y código para el
   * XML y el asiento). Degrada a mapa vacío si la lectura falla: la emisión no
   * se bloquea por el catálogo; la retención simplemente no se declara.
   */
  private async loadPlatformWithholdingConcepts(
    withholdings: Array<{ concept_id: number }>,
  ): Promise<Map<number, PlatformWithholdingConcept>> {
    const ids = [...new Set(withholdings.map((w) => Number(w.concept_id)))].filter(
      (id) => Number.isInteger(id) && id > 0,
    );
    const map = new Map<number, PlatformWithholdingConcept>();
    if (ids.length === 0) return map;
    try {
      const rows = await this.prisma.withoutScope().withholding_concepts.findMany({
        where: { id: { in: ids } },
        select: { id: true, code: true, withholding_type: true, account_code: true },
      });
      for (const r of rows) {
        map.set(r.id, {
          id: r.id,
          code: r.code,
          withholding_type: r.withholding_type as PlatformWithholdingConcept['withholding_type'],
          account_code: r.account_code ?? null,
        });
      }
    } catch (error) {
      this.logger.warn(
        `No se pudieron leer los conceptos de retención ${ids.join(',')}: ${(error as Error).message}`,
      );
    }
    return map;
  }

  /**
   * El payload firmado, listo para `fiscal_evidences.metadata` (JSON). Sin los
   * campos que se RE-DERIVAN de la resolución en cada envío: `technical_key` es
   * un secreto de la bóveda y no debe quedar en una tabla de evidencias;
   * `control` y `resolution_number` salen de la fila `invoice_resolutions`.
   */
  private serializablePlatformProviderData(
    data: PlatformProviderInvoiceData,
  ): Record<string, unknown> {
    const {
      technical_key: _technicalKey,
      control: _control,
      resolution_number: _resolutionNumber,
      ...rest
    } = data as PlatformProviderInvoiceData & Record<string, unknown>;
    return JSON.parse(JSON.stringify(rest));
  }

  /**
   * C.11: crea una factura personalizada de plataforma. A diferencia de
   * `issueForInvoice` (que firma una `subscription_invoice` ya existente),
   * este método arma la `fiscal_transmission` con `source_type='platform_invoice'`
   * sin crear una `subscription_invoices` auxiliar. Cubre los servicios
   * que Vendix cobra a sus tenants sin pasar por el motor de
   * suscripciones: implementación, consultoría, capacitación.
   *
   * El número se asigna con la misma `allocateFiscalNumber` que las
   * suscripciones usan. La idempotency_key se deriva del `idempotency_hint`
   * que el cliente pasa (si lo da) o de un uuid generado server-side:
   * dos requests con la misma key no emiten dos facturas.
   */
  async createPlatformInvoice(
    dto: CreatePlatformInvoiceDto,
    options: {
      /** Identity of a sale the server knows. Without it, the content is the identity. */
      idempotencyKey?: string;
    } = {},
  ): Promise<{
    invoice_id: number;
    fiscal_number: string;
    transmission_id: number;
    transmission_status: string;
    dian_status: string;
    cufe: string | null;
    /** `true` sólo cuando la DIAN aceptó el documento. */
    accepted: boolean;
    /** Motivo del rechazo/fallo de la transmisión, si lo hay. */
    error_message: string | null;
    /** `true` cuando la idempotency_key ya existía: no se emitió otra factura. */
    idempotent_replay?: boolean;
  }> {
    const settings = await this.getSettings();
    if (!settings.is_enabled) {
      throw new BadRequestException('La facturación de plataforma está desactivada');
    }
    if (!settings.invoice_resolution_id) {
      throw new BadRequestException('La plataforma no tiene una resolución de facturación activa');
    }
    if (!settings.accounting_entity_id) {
      throw new BadRequestException('La plataforma no tiene una entidad contable activa');
    }
    if (!settings.dian_configuration_id) {
      throw new BadRequestException('La plataforma no tiene una configuración DIAN activa');
    }

    // 0) Validaciones previas. Mismas que `issueForInvoice` corre para
    //    suscripciones: si falta un dato fiscal del destinatario o la
    //    prevalidación falla, NO quemamos consecutivo. El 17/08 esto costó
    //    el rechazo de la primera factura de suscripción emitida.
    if (!dto.customer.legal_name?.trim()) {
      throw new BadRequestException('El destinatario requiere legal_name');
    }
    if (!/^\d+$/.test(dto.customer.tax_id)) {
      throw new BadRequestException('El destinatario requiere tax_id numérico');
    }
    // DV exigido SÓLO cuando el documento es NIT (Anexo Técnico 19, DIAN).
    // Cédula (13), Cédula de Extranjería (22) y Pasaporte (41) NO llevan DV:
    // el selector del frontend ya las distingue, y exigir DV rompe un caso
    // real (facturar a persona natural). El default del lado del servicio
    // sigue siendo '31' porque `document_type` todavía no fluye desde el
    // DTO V1 (bloqueador en PlatformInvoiceTenantRefDto) — cuando sume el
    // campo, este bloque ya está listo para leerlo.
    const customerDocumentType = dto.customer.document_type ?? '31';
    const isNit =
      customerDocumentType === '31' || customerDocumentType === 'NIT';
    if (
      isNit &&
      !/^\d$/.test(dto.customer.tax_id_dv ?? '')
    ) {
      throw new BadRequestException(
        'El destinatario requiere DV (NIT, tipo 31): un solo dígito numérico.',
      );
    }
    if (dto.items.length === 0) {
      throw new BadRequestException('La factura debe tener al menos una línea');
    }
    for (const [i, item] of dto.items.entries()) {
      if (!item.description?.trim()) {
        throw new BadRequestException(`Línea ${i + 1}: descripción requerida`);
      }
      if (!(Number(item.quantity) > 0) || !(Number(item.unit_price) >= 0)) {
        throw new BadRequestException(`Línea ${i + 1}: cantidad > 0 y precio ≥ 0`);
      }
    }

    return this.runInPlatformContext(settings, async () => {
      const issuedAt = new Date();
      const issuedAtTime = localTimeString(issuedAt, PLATFORM_TIMEZONE);
      // Fechas de NEGOCIO como día civil (`YYYY-MM-DD`), nunca como instante:
      // `'2026-09-11'` pasado por `new Date()` es la medianoche UTC = 10/09 en
      // Bogotá. Valida además `due_date >= issue_date` y exige `due_date` en
      // una factura a crédito (`payment_form = '2'`).
      const civil = this.resolvePlatformCivilDates(dto, issuedAt);
      const dueAt = civil.dueAt;
      const issueAtLocal = civil.issueAt;

      // 0.b) Cálculo con el MISMO motor que el riel de tiendas
      //     (`InvoiceCalculatorService` + kernel `dian-money`): truncado por
      //     hoja, impuesto incluido por absorción de centavos, cabecera = Σ de
      //     lo que las líneas declaran. Todo lo numérico vive en
      //     `computePlatformInvoiceTotals` (puro, sin BD); acá sólo se consume.
      //
      //     Backward compat: si NINGUNA línea trae `taxes` se conserva la nota
      //     de exclusión art. 476 num. 21 ET; si al menos una trae, la nota NO
      //     se emite (sería una declaración falsa).
      const computed = this.computePlatformInvoiceTotals(dto);
      const { lineItems, snapshotItems, hasAnyTax, hasExemptLine } = computed;
      const subtotal = computed.subtotal;
      const taxAmount = computed.taxTotal;
      const total = computed.payable;

      // Withholdings: suman al campo withholding_amount del provider (asset
      // debit en el listener — ver onInvoiceValidated caso 2). Si el caller
      // no envía, queda `[]` y el campo se emite en 0.
      //
      // `rate` llega en FRACCIÓN 0..1 desde el DTO (elon NO divide por 100);
      // la conversión a porcentaje la hace el provider UNA sola vez al firmar
      // el XML. Acá sólo calculamos `amount` para `withholding_amount`, sin
      // confiar en lo que mande el cliente — mismo razonamiento que para
      // `tax_amount`: un navegador se puede manipular.
      const withholdings = Array.isArray(dto.withholdings) ? dto.withholdings : [];
      const withholdingAmount = withholdings.reduce(
        (acc, w) => acc + platformWithholdingAmount(w),
        0,
      );
      // `cac:WithholdingTaxTotal` — mismo contrato que el riel tienda: se
      // DECLARAN las retenciones, NO restan de `PayableAmount` (Anexo 1.9
      // §11.9.1). Se resuelven ANTES del consecutivo; un concepto que no se
      // pueda resolver se omite del XML (recuperable) sin bloquear la emisión.
      const conceptById = await this.loadPlatformWithholdingConcepts(withholdings);
      const xmlWithholdings = buildPlatformXmlWithholdings(withholdings, conceptById);

      // 0.c) Idempotencia por contenido. Doble click en el botón =
      //     mismo tax_id + mismas items + mismo período → misma key.
      //     Peer rule 7: con impuestos y retenciones variables, dos
      //     facturas que difieren sólo en la tarifa colisionarían.
      //     Sumamos `taxes`, `withholdings` y `total` al hash.
      //     La UNIQUE (accounting_entity_id, document_type, idempotency_key)
      //     en fiscal_transmissions rechaza la segunda.
      const idempotencyKey = options.idempotencyKey ?? this.hash({
        kind: 'platform_invoice',
        tax_id: dto.customer.tax_id,
        items: lineItems,
        period_start: dto.period_start ?? null,
        period_end: dto.period_end ?? null,
        // peer rule 7
        taxes: lineItems.flatMap((l) => l.taxes ?? []),
        withholdings,
        total,
        counterpart_account_code: dto.counterpart_account_code ?? null,
        resolution_id: dto.resolution_id ?? null,
      });

      // 0.d) F4 (auditoría vendix-db) — pre-validadores ANTES de
      //      `allocateFiscalNumber`. Lo que el riel de suscripción corre en
      //      `evaluateEmitReadiness` (42 reglas de identidad + documento) y
      //      que el riel de tienda corre como compuerta dura, hoy saltaba
      //      acá: el documento se creaba y la transmisión quedaba huérfana
      //      con la numeración ya quemada, mientras que los bloqueos aparecían
      //      recién en `UblStructureValidator`/`DianTotalsValidator` — en la
      //      compuerta de totales, con la fila ya persistida.
      //
      //      Mismo suelo que `allocateFiscalNumber` (`range_from - 1`,
      //      `cursor = max(current_number, floor)`): sin nivelar, una
      //      resolución cuyo cursor derivó a 0 sondearía el número 1 y
      //      la regla de rango denunciaría un falso positivo que la
      //      asignación real ya corrige.
      //
      //      La guarda `if (!dto.resolution_id && !settings.invoice_resolution_id)`
      //      vive en `allocateFiscalNumber` (línea ~4571) — acá propagamos
      //      el mismo criterio sin `!` no-null assertion, para no colar
      //      `undefined` al SQL cuando el caller no eligió y el setting
      //      está vacío.
      const probeResolutionId =
        dto.resolution_id ?? settings.invoice_resolution_id;
      if (!probeResolutionId) {
        throw new BadRequestException(
          'No hay resolución de numeración seleccionada: elegí una en el formulario o configurá el default de la plataforma.',
        );
      }
      const probeResolution = await this.prisma
        .withoutScope()
        .invoice_resolutions.findFirst({
          where: {
            id: probeResolutionId,
            accounting_entity_id: settings.accounting_entity_id!,
            document_type: 'sales_invoice',
            is_active: true,
            valid_from: { lte: new Date() },
            valid_to: { gte: new Date() },
          },
        });
      if (!probeResolution) {
        throw new BadRequestException(
          'No hay una resolución de numeración activa para ventas (sales_invoice) ' +
            'que coincida con la entidad contable y la ventana de vigencia actuales.',
        );
      }
      const probeFloor = probeResolution.range_from - 1;
      const probeCursor =
        probeResolution.current_number < probeFloor
          ? probeFloor
          : probeResolution.current_number;
      const probeNumber = `${probeResolution.prefix}${probeCursor + 1}`;

      // Construimos el providerData con el número de SONDEO. Mismos
      // items/totals/taxes/withholdings que la versión final — el `invoice_number`
      // y el `control` son los únicos campos que pueden cambiar entre el
      // sondeo y la asignación real (un proceso concurrente podría consumir
      // un número entre el `findFirst` y el `pg_advisory_xact_lock`). Después
      // de `allocateFiscalNumber` re-armamos el providerData con los valores
      // reales, dentro de la tx.
      //
      // `notesText` se calcula acá (no dentro de la tx) porque la rama
      // pre-validadora no necesita la tx para nada: corre contra el snapshot
      // del sondeo. Si la nota cambia entre sondeo y final —no puede, sale
      // sólo del DTO y de los totales locales, todos inmutables entre los dos
      // puntos— el providerData real lo recalcula dentro de la tx.
      // Nota legal: art. 476 ET (excluido) SOLO si la factura no declara
      // ningún impuesto; con líneas exentas al 0 % la referencia es el art.
      // 477 ET (exentos), que es otra figura.
      const defaultNotes = hasExemptLine
        ? [
            `Factura de servicios generada desde super-admin el ${issueAtLocal}`,
            'Operación exenta de IVA (tarifa 0 %) — art. 477 del Estatuto Tributario',
          ]
        : hasAnyTax
        ? [`Factura de servicios generada desde super-admin el ${issueAtLocal}`]
        : [
            `Factura de servicios generada desde super-admin el ${issueAtLocal}`,
            'Servicio excluido de IVA — art. 476 num. 21 del Estatuto Tributario',
          ];
      const notesText = dto.notes ?? defaultNotes.join('\n');

      const probeProviderData = this.buildPlatformProviderData(
        dto,
        probeNumber,
        probeResolution,
        issuedAt,
        issuedAtTime,
        dueAt,
        issueAtLocal,
        lineItems,
        subtotal,
        taxAmount,
        total,
        withholdingAmount,
        hasAnyTax,
        notesText,
        xmlWithholdings,
      );

      // `fix` viaja junto al `problem`: es la mitad accionable del hallazgo, y
      // sin ella el operador lee QUÉ está mal pero no DÓNDE se arregla. Es el
      // mismo par que arma `evaluateEmitReadiness` para el riel de suscripción
      // y el que `readApiBlockers` (frontend) espera encontrar.
      const blockers: Array<{
        code: string;
        problem: string;
        fix: string;
        field?: string;
      }> = [];
      const identityInput = this.buildPlatformCustomerIdentityInput(dto);
      const identityFindings = this.identityValidator.validate(identityInput);
      for (const f of identityFindings.findings) {
        if (f.severity === 'blocker') {
          blockers.push({
            code: f.code,
            field: f.field,
            problem: `Identidad del adquiriente: ${f.problem}`,
            fix: f.fix,
          });
        }
      }
      const documentFindings = this.documentValidator.validate(
        this.buildFiscalDocumentInput(probeProviderData, probeResolution),
      );
      for (const f of documentFindings.findings) {
        if (f.severity === 'blocker') {
          blockers.push({
            code: f.code,
            field: f.field,
            problem: `Documento: ${f.problem}`,
            fix: f.fix,
          });
        }
      }
      if (blockers.length > 0) {
        // LOS BLOQUEADORES VAN BAJO `details`, NO EN LA RAÍZ DEL CUERPO.
        //
        // `AllExceptionsFilter` reconstruye la respuesta y sólo propaga
        // `error_code`, `details` y `validationErrors`: un `blockers` colgado
        // de la raíz —como estaba— lo descartaba el filtro, y el frontend, que
        // lee `details.blockers[]` (`core/utils/parse-api-error.ts`), no veía
        // nada. El operador recibía «hay validaciones que fallaron» sin una
        // sola línea de cuáles.
        //
        // `INVOICING_VALIDATE_001` (400) es el MISMO código con el que el riel
        // de tiendas corta su puerta de pre-emisión
        // (`invoice-flow.service.ts`), y conserva el status 400 que este
        // `throw` ya devolvía: no es un código nuevo ni un status nuevo.
        throw new VendixHttpException(
          ErrorCodes.INVOICING_VALIDATE_001,
          'La factura no se puede emitir todavía: ' +
            `${blockers[0].problem} ${blockers[0].fix}`.trim(),
          { blockers },
        );
      }

      // 0.e) Compuerta de TOTALES antes del consecutivo: lo que el XML declara
      //     (`LineExtensionAmount` = ValFac, `PayableAmount` = ValTot) tiene que
      //     cuadrar con las líneas y pasar `DianTotalsValidator`. Si no, el
      //     proveedor lo rechaza con 422 `INVOICING_CUFE_001` DESPUÉS de gastar
      //     el número, que la DIAN no devuelve.
      this.assertPlatformTotalsCoherent(probeProviderData);

      // 1) TODO dentro de UNA transacción. `pg_advisory_xact_lock` se
      //    libera al COMMIT, no antes. Si la llamada anterior era
      //    `await this.prisma.$transaction(async (tx) => tx)`, el
      //    `tx` ya hizo COMMIT y la siguiente query (el SELECT FOR
      //    UPDATE del lock) recibe P2028. La memoria del proyecto
      //    documenta esto en `prisma_transaction_returns_committed_handle`.
      let result;
      try {
        result = await this.prisma.$transaction(async (tx) => {
        // 1.0) Sin certificado vigente NO se emite: el emisor, fuera de
        //      producción, devuelve el XML SIN FIRMAR y el documento quedaba
        //      «exitoso» con el consecutivo ya quemado. Va ANTES de asignar.
        await this.assertPlatformSigningReady(settings);

        // 1.0.b) Idempotencia: si la key ya existe se devuelve esa factura sin
        //      asignar número ni reenviar. Se consulta ANTES de insertar porque
        //      un P2002 dentro de una transacción interactiva la deja abortada
        //      (25P02): cualquier consulta posterior —la que antes buscaba la
        //      fila «existente»— fallaba y el cliente recibía un 500.
        const prior = await tx.fiscal_transmissions.findFirst({
          where: {
            accounting_entity_id: settings.accounting_entity_id!,
            document_type: 'sales_invoice' as const,
            idempotency_key: idempotencyKey,
          },
        });
        if (prior) {
          return { replay: true as const, transmission: prior };
        }

        // 1.a) Asignar número con el lock consultivo.
        const allocated = await this.allocateFiscalNumber(tx, settings, dto.resolution_id);
        const fiscalNumber = allocated.invoice_number;
        const resolution = allocated.resolution;

        // 1.b) Re-construir el providerData con los valores REALES. El
        //      `probeProviderData` se construyó fuera de la tx para que los
        //      pre-validadores (F4) lo vieran; sólo difieren `invoice_number`
        //      y `control` (resolución que efectivamente dio el número bajo
        //      `pg_advisory_xact_lock`). Re-armarlo es más barato que
        //      mutar campo por campo y deja el código idéntico al que el riel
        //      tienda esperaba.
        const providerData = this.buildPlatformProviderData(
          dto,
          fiscalNumber,
          resolution,
          issuedAt,
          issuedAtTime,
          dueAt,
          issueAtLocal,
          lineItems,
          subtotal,
          taxAmount,
          total,
          withholdingAmount,
          hasAnyTax,
          notesText,
          xmlWithholdings,
        );

        // 1.c) Insertar la fila. Si una petición CONCURRENTE ganó la carrera
        //      por la misma idempotency_key, el UNIQUE rechaza acá con P2002:
        //      la transacción entera (incluida la asignación de número) se
        //      revierte —no se quema consecutivo— y el `catch` de afuera
        //      devuelve la factura ganadora.
        const transmission = await tx.fiscal_transmissions.create({
          data: {
            organization_id: settings.platform_organization_id!,
            store_id: null,
            accounting_entity_id: settings.accounting_entity_id!,
            dian_configuration_id: settings.dian_configuration_id!,
            source_type: 'platform_invoice',
            source_id: 0,
            document_type: 'sales_invoice',
            document_number: fiscalNumber,
            transmission_status: 'queued',
            dian_status: 'pending',
            accounting_status: 'provisional',
            idempotency_key: idempotencyKey,
            request_hash: this.hash(providerData),
          },
        });

        // 1.d) Snapshot del origen. El frontend navega a `/invoices/:id`
        //     usando `transmission.id` como id (la UNIQUE del cursor es la
        //     pieza de identidad que el operador reconoce). Como
        //     `fiscal_transmissions` no tiene columnas planas para
        //     customer / items / totales, persistimos una fila en
        //     `fiscal_evidences` con `metadata.kind='platform_invoice_snapshot'`
        //     y el payload dentro. El detail endpoint la lee para
        //     sintetizar la misma shape que `subscription_invoices`
        //     devuelve al otro lado del endpoint.
        //
        //     Usamos `manual_support` como evidence_type porque ya
        //     existe en el enum y no requiere migración: el snapshot es
        //     semánticamente un "documento de soporte interno" que
        //     respalda el documento fiscal. La lectura al detalle es por
        //     `metadata.kind`, no por `evidence_type`.
        //
        //     peer rule 6 — el metadata AHORA lleva `counterpart_account_code`,
        //     `resolution_id`, `issue_date` y `account_code` dentro de cada
        //     item para que `emitInvoiceAccepted` los pueda releer sin
        //     recalcular.
        await tx.fiscal_evidences.create({
          data: {
            organization_id: settings.platform_organization_id!,
            store_id: null,
            accounting_entity_id: settings.accounting_entity_id!,
            fiscal_transmission_id: transmission.id,
            evidence_type: 'manual_support',
            storage_key: null,
            content_hash: idempotencyKey,
            metadata: {
              kind: 'platform_invoice_snapshot',
              customer: dto.customer,
              items: snapshotItems,
              totals: {
                subtotal: Number(subtotal),
                tax_amount: Number(taxAmount),
                total: Number(total),
                discount_total: Number(computed.discountTotal),
              },
              period_start: dto.period_start ?? null,
              period_end: dto.period_end ?? null,
              currency: dto.currency ?? 'COP',
              withholdings: withholdings.map((w) => {
                const concept = conceptById.get(Number(w.concept_id));
                return {
                  role: w.role,
                  concept_id: w.concept_id,
                  base_amount: Number(w.base_amount),
                  rate: Number(w.rate),
                  // Calculado por el servidor, el mismo importe del XML.
                  amount: platformWithholdingAmount(w),
                  // Clasificación que el asiento y el PDF necesitan; su
                  // presencia marca el snapshot con el rol ya corregido.
                  ...(concept
                    ? {
                        withholding_type: concept.withholding_type,
                        concept_code: concept.code,
                        account_code: concept.account_code ?? null,
                      }
                    : {}),
                };
              }),
              counterpart_account_code: dto.counterpart_account_code ?? null,
              resolution_id: resolution.id,
              issue_date: issueAtLocal,
              // Lo que se FIRMÓ, para que reenvío, PDF y asiento lean el mismo
              // dato y no un default: hora, forma y medio de pago, vencimiento,
              // notas, TRM y el desglose de impuestos que el XML declara.
              issue_time: providerData.issue_time,
              payment_form: providerData.payment_form,
              payment_means_code: providerData.payment_means,
              due_date: providerData.due_date,
              notes: providerData.notes,
              exchange_rate: providerData.exchange_rate ?? null,
              tax_breakdown: computed.taxBreakdown,
              // El payload EXACTO que se firmó (sin los secretos que se
              // re-derivan de la resolución: `technical_key`, `control`,
              // `resolution_number`). El reenvío parte de acá: reconstruir el
              // documento con defaults cambia fecha, tipo de identificación o
              // forma de pago sobre un consecutivo ya quemado.
              provider_data: this.serializablePlatformProviderData(providerData),
              created_by: 'createPlatformInvoice',
            },
          },
        });

        return {
          replay: false as const,
          transmission,
          providerData,
          resolution,
        };
      });
      } catch (error: any) {
        if (error?.code === 'P2002') {
          const winner = await this.prisma
            .withoutScope()
            .fiscal_transmissions.findFirst({
              where: {
                accounting_entity_id: settings.accounting_entity_id!,
                document_type: 'sales_invoice' as const,
                idempotency_key: idempotencyKey,
              },
            });
          if (winner) {
            return {
              ...(await this.platformTransmissionResult(
                winner.id,
                winner.document_number,
              )),
              idempotent_replay: true,
            };
          }
          throw new VendixHttpException(
            ErrorCodes.FISCAL_IDEMPOTENCY_CONFLICT,
            'Otra emisión simultánea chocó con esta (restricción única) y no se pudo localizar la factura existente; reintenta en unos segundos.',
          );
        }
        throw error;
      }

      if (result.replay) {
        return {
          ...(await this.platformTransmissionResult(
            result.transmission.id,
            result.transmission.document_number,
          )),
          idempotent_replay: true,
        };
      }

      const { transmission, providerData, resolution } = result;

      // 2) Firmar y transmitir FUERA de la tx. `markSubmitted` y la
      //    llamada al provider SOAP ya hicieron COMMIT del lock; las
      //    escrituras a `fiscal_transmissions` post-firma son updates
      //    sobre la fila ya persistida.
      await this.markSubmitted(transmission.id);

      try {
        const response = await this.dianProvider.sendInvoice(providerData);
        if (response.success) {
          await this.markAccepted(transmission.id, response);
        } else {
          await this.markRejected(transmission.id, response);
        }
      } catch (error) {
        await this.markError(transmission.id, error);
        throw error;
      }

      return this.platformTransmissionResult(
        transmission.id,
        transmission.document_number,
      );
    });
  }



  /**
   * Barre todas las facturas SaaS en estado `paid` que NO tienen una transmisión
   * aceptada, y llama a `issueForInvoice` con `manual: true, source: 'sweep'`.
   *
   * Justificación: `auto_issue` solo cubre pagos futuros. Una factura pagada
   * cuya emisión falló por un motivo transitorio quedaba sin emitir para siempre
   * (el listener no reintenta). El endpoint permite disparar la recuperación
   * desde un cron externo o a mano, sin agregar cron jobs al backend.
   *
   * Idempotencia: `issueForInvoice` usa `idempotency_key` por transmisión, así
   * que la segunda corrida del sweep siempre devuelve `picked_up: 0` salvo que
   * haya un nuevo pago en estado `paid` sin transmisión aceptada.
   */
  async sweepPendingInvoices(): Promise<{
    picked_up: number;
    succeeded: number;
    rejected: number;
    errored: number;
    skipped: number;
    failed: { invoice_id: number; code: string; summary: string }[];
  }> {
    // El barrido DEBE correr dentro del contexto de plataforma. Si lo dispara
    // un cron sin un JWT que setee `RequestContextService`, las queries
    // previas a `issueForInvoice` aquí y el `sendInvoice` interno de la DIAN
    // fallarían por NPE en `getSettings()`/`platform_organization_id`.
    //
    // Capturamos `environment` al inicio: si la plataforma cambia de test a
    // production a mitad del barrido, abortamos. Mezclar facturas emitidas
    // a sandbox y a producción en el mismo run rompe paridad.
    const settings = await this.getSettings();
    const environmentAtStart = settings.environment;
    return this.runInPlatformContext(settings, async () => {
      const rows = await this.prisma.withoutScope().subscription_invoices.findMany({
        where: {
          state: 'paid',
          // El barrido SOLO recorre facturas de la entidad contable de la
          // plataforma. Si una `subscription_invoice` pertenece a otra entidad
          // fiscal, debe barrerse desde el servicio de ESA entidad, no
          // desde este carrusel — caso contrario, `issueForInvoice` la
          // firmaría con la resolución incorrecta.
          store_subscription: {
            store: {
              organizations: {
                accounting_entities: {
                  some: {
                    // F-R2-3: si `settings.accounting_entity_id` es null
                    // (entidad plataforma no configurada), la cláusula
                    // matchea 0 filas — el sweep retorna `picked_up: 0`
                    // en vez de fallar. El operador debe configurar
                    // la identidad antes de invocar el sweep.
                    id: settings.accounting_entity_id ?? -1,
                    is_active: true,
                  },
                },
              },
            },
          },
        },
        orderBy: { created_at: 'asc' }, // oldest-first: los pendientes más atrasados primero
        select: { id: true },
        // Cota dura: 15 facturas × 2-3 s/issue a la DIAN = 30-45 s, dentro
        // del `proxy_read_timeout` 60 s de nginx en producción. Si quedan
        // pendientes, el operador vuelve a invocar el endpoint. La idempotency
        // key de `fiscal_transmissions` hace la segunda corrida no-op para
        // las ya procesadas.
        take: 15,
      });

      // F-R2-3: si el listener de pagos corre en paralelo con el sweep, los
      // dos pueden leer la misma `subscription_invoices` con `state='paid'`
      // y entrar ambos a `issueForInvoice`. El `idempotency_key` los
      // distingue en `fiscal_transmissions` pero el segundo todavía
      // emitiría un SOAP request inútil. Con `FOR UPDATE SKIP LOCKED`
      // PostgreSQL deja cada invoice en manos de un solo worker — el resto
      // se salta y los procesa la siguiente corrida.
      //
      // Sólo aplicamos el lock a las ids que ya pasaron el filtro de
      // `accounting_entity_id` (el `findMany` anterior). Sin SKIP LOCKED,
      // la segunda sweep que corre en paralelo BLOQUEARÍA hasta que la
      // primera termine; con SKIP LOCKED, simplemente no toma esa fila
      // y procesa la siguiente que esté libre.
      if (rows.length > 0) {
        // F-R2-3: con `FOR UPDATE SKIP LOCKED` las facturas que otro
        // worker (listener de pagos) ya está procesando se saltan, y la
        // primera sweep gana el lock. Usamos `$queryRawUnsafe` porque el
        // `GlobalPrismaService` no expone `$queryRaw` tipado.
        const ids = rows.map((r) => r.id);
        const idsLiteral = `{${ids.join(',')}}`;
        const lockedRows = await this.prisma
          .withoutScope()
          .$queryRawUnsafe<Array<{ id: number }>>(
            `SELECT id FROM subscription_invoices WHERE id = ANY($1::int[]) ORDER BY paid_at ASC NULLS LAST FOR UPDATE SKIP LOCKED`,
            idsLiteral,
          );
        rows.length = 0;
        rows.push(...lockedRows.map((r) => ({ id: r.id })));
      }

      // F-R2-8: excluir invoices cuya transmisión ya se intentó
      // `MAX_RETRIES` veces. Sin este guard, el sweep re-envía la misma
      // factura rechazada indefinidamente. La DIAN suele responder
      // `Regla: 90 — Documento repetido` por 24h si el CUFE ya existe,
      // así que insistir empeora el rate-limit.
      const MAX_RETRIES = 5;
      if (rows.length > 0) {
        const exhausted = await this.prisma.withoutScope().fiscal_transmissions.findMany({
          where: {
            source_type: 'subscription_invoice',
            source_id: { in: rows.map((r) => r.id) },
            retry_count: { gte: MAX_RETRIES },
            transmission_status: { notIn: ['accepted', 'cancelled'] },
          },
          select: { source_id: true, retry_count: true },
        });
        // Sin reintento posible: queda pagada sin factura hasta que alguien
        // la emita a mano. Antes solo quedaba en el log.
        for (const t of exhausted) {
          this.fiscalAlerts?.retryExhausted({
            invoiceId: t.source_id,
            retryCount: t.retry_count,
            maxRetries: MAX_RETRIES,
          });
        }
        const exhaustedSet = new Set(exhausted.map((t) => t.source_id));
        const filtered = rows.filter((r) => !exhaustedSet.has(r.id));
        rows.length = 0;
        rows.push(...filtered);
        if (exhaustedSet.size > 0) {
          this.logger.warn(
            `Subscription fiscal sweep: ${exhaustedSet.size} invoice(s) excluidas por retry_count >= ${MAX_RETRIES}`,
          );
        }
      }

      const accepted = await this.prisma.withoutScope().fiscal_transmissions.findMany({
        where: {
          source_type: 'subscription_invoice',
          dian_status: 'accepted',
          source_id: { in: rows.map((r) => r.id) },
        },
        select: { source_id: true },
      });
      const acceptedSet = new Set(accepted.map((t) => t.source_id));
      const pending = rows.filter((r) => !acceptedSet.has(r.id));

      const result = {
        picked_up: pending.length,
        succeeded: 0,
        rejected: 0,
        errored: 0,
        skipped: 0,
        // F-R2-7: el `reason` original era `error.message` raw. Ese string
        // puede incluir paths internos, IDs de transmisión, NITs del
        // destinatario y la respuesta cruda de la DIAN. Lo categorizamos
        // en un `code` estable y un `summary` redactado para que el
        // operador sepa qué pasó sin filtrar PII accidentalmente. El
        // detalle real vive en `fiscal_transmissions.error_message`
        // (server-side) y en el log.
        failed: [] as { invoice_id: number; code: string; summary: string }[],
      };

      // F-R2-18: cap defensivo del array `failed[]` para que un sweep
      // con 200 fallos no devuelva 200 entradas al caller (cada una con
      // invoice_id, code, summary). Con MAX_FAILED_ENTRIES=50, un sweep
      // con `total_failed > 50` requiere re-invocar el endpoint; el
      // `total_failed` exterior sigue contando todos.
      const MAX_FAILED_ENTRIES = 50;

      for (const { id } of pending) {
        // Congelar ambiente: si cambió durante el barrido, abortamos.
        const current = await this.getSettings();
        if (current.environment !== environmentAtStart) {
          this.logger.warn(
            `Subscription fiscal sweep aborted: environment changed from ${environmentAtStart} to ${current.environment} mid-run`,
          );
          result.failed.push({
            invoice_id: id,
            code: 'ENVIRONMENT_CHANGED',
            summary: `ambiente cambió a mitad del barrido (de ${environmentAtStart} a ${current.environment})`,
          });
          break;
        }
        const isFailedEntryCapped = result.failed.length >= MAX_FAILED_ENTRIES;
        try {
          const r = await this.issueForInvoice(id, { manual: true, source: 'sweep' });
          // `issueForInvoice` retorna una `fiscal_transmissions` (ruta
          // exitosa) o `{skipped, reason}` (ruta omitida). El compilador
          // no unifica el tipo; casteamos para discriminar.
          const skipped = (r as any)?.skipped === true;
          if (skipped) {
            result.skipped += 1;
          } else {
            // `issueForInvoice` retorna la fila recargada en la ruta exitosa.
            // Distinguimos entre el éxito real (accepted) y los fallos que
            // captura internamente (rejected/error) para que el operador no
            // confunda "se procesó" con "quedó emitida".
            const status = (r as any)?.transmission_status;
            const dian = (r as any)?.dian_status;
            if (status === 'accepted' || dian === 'accepted') {
              result.succeeded += 1;
            } else if (status === 'rejected') {
              result.rejected += 1;
            } else if (status === 'error') {
              result.errored += 1;
            } else if (!isFailedEntryCapped) {
              result.failed.push({
                invoice_id: id,
                code: 'UNEXPECTED_TERMINAL_STATUS',
                summary: `estado terminal inesperado: ${status ?? 'unknown'}`,
              });
            }
          }
        } catch (error) {
          // Categorizamos el error en códigos estables. El mensaje crudo va
          // al log (server-side), no a la respuesta.
          this.logger.warn(
            `Subscription fiscal sweep failed invoice=${id}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          this.fiscalAlerts?.emissionFailed({
            invoiceId: id,
            reason: 'exception',
            error: error instanceof Error ? error.message : String(error),
            source: 'sweep',
          });
          const isVendixEx = error && typeof error === 'object' && 'code' in error;
          if (!isFailedEntryCapped) {
            result.failed.push({
              invoice_id: id,
              code: isVendixEx ? 'PREVALIDATION_FAILED' : 'INTERNAL_ERROR',
              summary: 'la DIAN rechazó la transmisión o el sistema falló; ver log server-side',
            });
          }
        }
      }

      this.logger.log(
        `Subscription fiscal sweep: picked_up=${result.picked_up} succeeded=${result.succeeded} rejected=${result.rejected} errored=${result.errored} skipped=${result.skipped} failed=${result.failed.length}`,
      );

      // F-R2-10: persistimos un `audit_logs` row para que la operación
      // quede registrada en el log inmutable. La acción `fiscal.sweep`
      // permite buscar sweeps por usuario; el `new_values` lleva el
      // resumen. `actor_user_id` lo extraemos del RequestContextService
      // (puede ser null si el sweep lo dispara un cron sin JWT).
      const actorUserId = RequestContextService.getUserId() ?? null;
      await this.prisma.withoutScope().audit_logs.create({
        data: {
          user_id: actorUserId,
          action: 'fiscal.sweep',
          resource: 'subscription_fiscal',
          resource_id: null,
          organization_id: settings.platform_organization_id ?? null,
          new_values: {
            picked_up: result.picked_up,
            succeeded: result.succeeded,
            rejected: result.rejected,
            errored: result.errored,
            skipped: result.skipped,
            failed: result.failed.length,
            failed_capped: result.failed.length >= MAX_FAILED_ENTRIES,
            environment: environmentAtStart,
          } as any,
        },
      });

      return result;
    });
  }

  /**
   * Detalle de UNA factura SaaS para mostrar en super-admin. Reune la factura
   * SaaS, su(s) transmisión(es) DIAN y las evidencias (XML firmado, PDF, QR,
   * respuesta DIAN) en un payload que la vista de plataforma consume sin tener
   * que volver a preguntar al backend.
   *
   * Retorna `null` si la factura no existe. NO verifica que pertenezca a la
   * organización plataforma: con `accounting_entity_id` derivado en build, una
   * factura SaaS siempre va a tener la entidad correcta — pero la factura
   * huérfana (sin transmisión todavía) se considera "no emitida" y se devuelve
   * con `transmission: null` + `evidences: []`.
   */
  /**
   * Detalle de una plataforma invoice. Se expone en ruta separada
   * (`GET /platform-invoices/:id`, no `/invoices/:id`) para que el id
   * numérico apunte sin ambigüedad: `subscription_invoices.id` y
   * `fiscal_transmissions.id` son secuencias independientes y, en caso
   * de colisión numérica, una sola ruta desambigua por source_type sin
   * tener que inferir. Sin discriminar, abrir `/invoices/42` cuando
   * existe un SaaS invoice #42 devolvería la platform-invoice si el
   * probe de transmisión casaba primero — sin fuga de datos (filtra por
   * entidad contable) pero mostrando el documento equivocado.
   *
   * Lee el snapshot persistido en `fiscal_evidences` por
   * `createPlatformInvoice` y sintetiza la misma shape que el rail SaaS,
   * para no romper la plantilla del detail component.
   */
  async getPlatformInvoiceDetail(
    id: number,
  ): Promise<{
    invoice: any;
    transmissions: any[];
    evidences: any[];
    plan: { name: string; code: string; billing_cycle: string } | null;
    organization: {
      id: number;
      name: string;
      legal_name: string | null;
      tax_id: string | null;
      email: string | null;
    } | null;
  } | null> {
    const settings = await this.getSettings();
    const platformOrgId = await this.resolvePlatformOrganizationId();

    // Probe por `fiscal_transmissions.source_type='platform_invoice'`. Si
    // la fila no existe o pertenece a otra entidad contable, retorna null
    // y el detail component verá 404.
    const transmission = await this.prisma.withoutScope().fiscal_transmissions.findFirst({
      where: {
        id,
        source_type: { in: ['platform_invoice', ...PLATFORM_NOTE_SOURCE_TYPES] },
        accounting_entity_id: settings.accounting_entity_id ?? undefined,
      },
      select: {
        id: true,
        document_type: true,
        source_type: true,
        cude: true,
        related_transmission_id: true,
        transmission_status: true,
        dian_status: true,
        accounting_status: true,
        document_number: true,
        cufe: true,
        qr_code: true,
        tracking_id: true,
        accepted_at: true,
        rejected_at: true,
        error_message: true,
        created_at: true,
        accounting_entity_id: true,
        organization_id: true,
        source_id: true,
        // Trazabilidad del reintento y del rechazo. Faltaban las cuatro, y su
        // ausencia no se veía como error: el contador salía `undefined` y el
        // panel de rechazo del detalle quedaba inerte porque `dian_errors`
        // vive DENTRO de `provider_response`, no en `error_message` —que sólo
        // trae la primera frase—. `xml_hash` es la huella del documento
        // firmado y es lo que permite contrastar el XML descargado contra el
        // que se transmitió.
        //
        // `xml_document` SIGUE FUERA a propósito: pesa entre 100 y 500 KB y
        // engordaría cada apertura del detalle. Se sirve por su propia ruta,
        // `GET platform-invoices/:id/xml`.
        error_code: true,
        provider_response: true,
        retry_count: true,
        last_retry_at: true,
        sent_at: true,
        xml_hash: true,
      },
    });

    if (!transmission) return null;
    if (transmission.organization_id !== platformOrgId) return null;

    // Snapshot del origen. Sin él, no tenemos customer / items / totales:
    // el detail no podría renderizar el resumen. Sin snapshot válido
    // devolvemos null y el componente verá 404 — es preferible a
    // renderizar una factura vacía que se confunde con una recién emitida.
    const snapshot = await this.prisma.withoutScope().fiscal_evidences.findFirst({
      where: {
        fiscal_transmission_id: transmission.id,
        evidence_type: 'manual_support',
      },
      orderBy: { created_at: 'desc' },
      select: {
        id: true,
        fiscal_transmission_id: true,
        evidence_type: true,
        content_hash: true,
        storage_key: true,
        metadata: true,
        created_at: true,
      },
    });

    const meta = (snapshot?.metadata as Record<string, unknown> | null) ?? null;
    const customer =
      (meta && typeof meta === 'object' && 'customer' in meta
        ? (meta as { customer: any }).customer
        : null) ?? null;
    const items =
      (meta && typeof meta === 'object' && 'items' in meta
        ? (meta as { items: any[] }).items
        : null) ?? [];
    const totals =
      (meta && typeof meta === 'object' && 'totals' in meta
        ? (meta as { totals: { subtotal: number; tax_amount: number; total: number } }).totals
        : null) ?? { subtotal: 0, tax_amount: 0, total: 0 };
    const periodStart =
      meta && typeof meta === 'object' && 'period_start' in (meta as any)
        ? ((meta as any).period_start as string | null)
        : null;
    const periodEnd =
      meta && typeof meta === 'object' && 'period_end' in (meta as any)
        ? ((meta as any).period_end as string | null)
        : null;
    const currency =
      meta && typeof meta === 'object' && 'currency' in (meta as any)
        ? ((meta as any).currency as string)
        : 'COP';

    const invoiceNumber = transmission.document_number;
    const issuedAt = transmission.accepted_at ?? transmission.created_at ?? new Date();
    const issuedIso = issuedAt instanceof Date ? issuedAt.toISOString() : String(issuedAt);
    const metaExtras = (snapshot?.metadata ?? null) as unknown as
      | Record<string, unknown>
      | null;

    // Vencimiento: el que se FIRMÓ (snapshot). Solo si el snapshot no lo trae
    // (facturas anteriores) se cae a emisión + 7 días.
    const dueDate =
      normalizeDueDate(metaExtras?.['due_date']) ??
      normalizeDueDate(
        new Date(new Date(issuedIso).getTime() + 7 * 24 * 60 * 60 * 1000),
      );

    const state = derivePlatformInvoiceState(
      transmission.dian_status,
      transmission.transmission_status,
    );

    const lineDiscountCents = (Array.isArray(items) ? items : []).reduce(
      (acc: number, it: any) => acc + Math.round(Number(it?.discount_amount ?? 0) * 100),
      0,
    );
    const snapshotDiscount = (totals as any)?.discount_total;
    const discountAmount =
      snapshotDiscount !== undefined && snapshotDiscount !== null
        ? Number(snapshotDiscount).toFixed(2)
        : (lineDiscountCents / 100).toFixed(2);

    // Una nota no se cobra: sin cartera, pagos ni estado de cobro.
    const isNote = PLATFORM_NOTE_SOURCE_TYPES.includes(transmission.source_type);
    const collection = isNote
      ? {
          amount_paid: '0.00',
          balance_due: '0.00',
          collection_status: null,
          payments: [] as any[],
        }
      : await this.platformPayments.summarize({
          transmissionId: transmission.id,
          total: totals.total ?? 0,
          dueDate,
          state,
        });
    const relatedOriginal = transmission.related_transmission_id
      ? await this.prisma.withoutScope().fiscal_transmissions.findFirst({
          where: { id: transmission.related_transmission_id },
          select: { document_number: true },
        })
      : null;

    const synthetic = {
      id: transmission.id,
      invoice_number: invoiceNumber,
      invoice_type: isNote ? transmission.document_type : 'sales_invoice',
      document_type: transmission.document_type,
      related_transmission_id: transmission.related_transmission_id ?? null,
      related_document_number: relatedOriginal?.document_number ?? null,
      note: isNote ? ((metaExtras?.['note'] as unknown) ?? null) : null,
      state,
      issued_at: issuedIso,
      due_at: dueDate,
      period_start: periodStart ?? issuedIso,
      period_end: periodEnd ?? issuedIso,
      subtotal: String(totals.subtotal ?? 0),
      tax_amount: String(totals.tax_amount ?? 0),
      total: String(totals.total ?? 0),
      amount_paid: collection.amount_paid,
      balance_due: collection.balance_due,
      collection_status: collection.collection_status,
      payments: collection.payments,
      currency,
      line_items: items,
      items,
      discount_amount: discountAmount,
    };

    // FB-13: la UI del rail tienda pide estos campos en `invoice.*`.
    // Se sincronizan desde el snapshot del evidence `platform_invoice_snapshot`.
    const syntheticWithExtras = {
      ...synthetic,
      customer: this.normalizePlatformInvoiceCustomer(customer),
      payment_form: (metaExtras?.['payment_form'] as string | null) ?? null,
      payment_means_code: (metaExtras?.['payment_means_code'] as string | null) ?? null,
      due_date: dueDate,
      operation_type: (metaExtras?.['operation_type'] as string | null) ?? null,
      aiu_contract_object:
        (metaExtras?.['aiu_contract_object'] as string | null) ??
        (metaExtras?.['aiur_contract_object'] as string | null) ??
        null,
      global_discount_amount: (metaExtras?.['global_discount_amount'] as number | null) ?? null,
      withholding_amount: (metaExtras?.['withholding_amount'] as number | null) ?? null,
      exchange_rate: (metaExtras?.['exchange_rate'] as number | null) ?? null,
      exchange_rate_date: (metaExtras?.['exchange_rate_date'] as string | null) ?? null,
    };

    return {
      invoice: syntheticWithExtras,
      transmissions: [
        {
          id: transmission.id,
          transmission_status: transmission.transmission_status,
          dian_status: transmission.dian_status,
          accounting_status: transmission.accounting_status,
          document_number: transmission.document_number,
          cufe: transmission.cufe,
          cude: transmission.cude ?? null,
          document_type: transmission.document_type,
          related_transmission_id: transmission.related_transmission_id ?? null,
          qr_code: transmission.qr_code,
          tracking_id: transmission.tracking_id,
          accepted_at: transmission.accepted_at,
          rejected_at: transmission.rejected_at,
          error_message: transmission.error_message,
          created_at: transmission.created_at,
          // El rechazo de la DIAN llega regla por regla dentro de
          // `provider_response.provider_data.dian_errors[]`; `error_message`
          // sólo conserva la primera frase. Sin este campo el operador ve
          // «rechazada» y ninguna de las reglas que la rechazaron.
          error_code: transmission.error_code,
          provider_response: transmission.provider_response,
          retry_count: transmission.retry_count,
          last_retry_at: transmission.last_retry_at,
          sent_at: transmission.sent_at,
          xml_hash: transmission.xml_hash,
        },
      ],
      evidences: snapshot
        ? [
            {
              id: snapshot.id,
              fiscal_transmission_id: snapshot.fiscal_transmission_id,
              evidence_type: snapshot.evidence_type,
              content_hash: snapshot.content_hash,
              storage_key: snapshot.storage_key,
              metadata: snapshot.metadata,
              created_at: snapshot.created_at,
            },
          ]
        : [],
      plan: null,
      // La organización "destinatario" no es una org tenant: es free-form.
      // Devolvemos lo que el snapshot guardó del cliente para que la
      // plantilla pinte `legal_name`/`tax_id` en la cabecera. Si el
      // operador pidió "Implements S.A.S", eso aparece acá.
      organization: customer
        ? {
            id: 0,
            name: customer.legal_name ?? '—',
            legal_name: customer.legal_name ?? null,
            tax_id: customer.tax_id ?? null,
            email: customer.email ?? null,
          }
        : null,
    };
  }

  /** Cliente del snapshot en la forma plana que consume el detalle. */
  private normalizePlatformInvoiceCustomer(raw: any): {
    name: string | null;
    document_type: string | null;
    document_number: string | null;
    verification_digit: string | null;
    person_type: string | null;
    tax_regime_code: string | null;
    tax_responsibilities: string[];
    email: string | null;
    phone: string | null;
    address_line: string | null;
    city: string | null;
    department: string | null;
    country: string | null;
  } | null {
    if (!raw || typeof raw !== 'object') return null;
    const str = (v: unknown): string | null =>
      v === undefined || v === null || v === '' ? null : String(v);
    const addr = raw.address && typeof raw.address === 'object' ? raw.address : null;
    const addressLine =
      typeof raw.address === 'string'
        ? raw.address
        : (raw.address_line ??
          (addr
            ? [addr.address_line ?? addr.address_line1 ?? addr.line, addr.address_line2]
                .filter(Boolean)
                .join(' ')
            : null));
    const resp = raw.tax_responsibilities ?? raw.fiscal_responsibilities;
    return {
      name: str(raw.name ?? raw.legal_name),
      document_type: str(raw.document_type),
      document_number: str(raw.document_number ?? raw.tax_id),
      verification_digit: str(raw.verification_digit ?? raw.tax_id_dv),
      person_type: str(raw.person_type),
      tax_regime_code: str(raw.tax_regime_code),
      tax_responsibilities: Array.isArray(resp) ? resp.map(String) : [],
      email: str(raw.email),
      phone: str(raw.phone),
      address_line: str(addressLine),
      city: str(raw.city ?? addr?.city),
      department: str(raw.department ?? raw.department_name ?? addr?.department ?? addr?.state),
      country: str(raw.country ?? raw.country_code ?? addr?.country),
    };
  }

  /**
   * XML FIRMADO de una factura de plataforma, por su propia ruta.
   *
   * ## Por qué no viaja dentro del detalle
   *
   * Un XML UBL firmado pesa entre 100 y 500 KB: meterlo en el payload del
   * detalle multiplicaría por diez cada apertura del modal para un dato que el
   * operador pide una vez cada cien. El `select` de `getPlatformInvoiceDetail`
   * lo excluye a propósito y esta ruta es el otro lado de esa decisión.
   *
   * ## Por qué se lee la columna y no la evidencia
   *
   * El mismo XML se persiste en dos sitios: `fiscal_transmissions.xml_document`
   * (columna, escrita al aceptar y al rechazar) y `fiscal_evidences` con
   * `evidence_type='xml_signed'` (metadata.value). La columna es la fuente
   * primaria porque es la que se actualiza en un reintento; la evidencia es
   * append-only y en una transmisión reintentada devuelve el XML de la primera
   * firma, que ya no es el documento vigente. La evidencia queda como respaldo
   * para filas históricas anteriores a que la columna se escribiera.
   *
   * Devuelve `null` cuando la transmisión no existe, no es de plataforma, o no
   * tiene XML todavía (encolada, o error antes de firmar). El controller
   * traduce eso a 404: no hay documento que descargar, y un 200 con cuerpo
   * vacío haría creer al navegador que lo hay.
   */
  async getPlatformInvoiceXml(
    id: number,
  ): Promise<{ document_number: string; xml: string } | null> {
    const settings = await this.getSettings();
    const platformOrgId = await this.resolvePlatformOrganizationId();

    const transmission = await this.prisma
      .withoutScope()
      .fiscal_transmissions.findFirst({
        where: {
          id,
          source_type: { in: ['platform_invoice', ...PLATFORM_NOTE_SOURCE_TYPES] },
          accounting_entity_id: settings.accounting_entity_id ?? undefined,
        },
        select: {
          id: true,
          organization_id: true,
          document_number: true,
          xml_document: true,
        },
      });

    if (!transmission) return null;
    if (transmission.organization_id !== platformOrgId) return null;

    if (transmission.xml_document) {
      return {
        document_number: transmission.document_number,
        xml: transmission.xml_document,
      };
    }

    // Respaldo para filas anteriores a que la columna se escribiera. La
    // evidencia guarda el string bajo `metadata.value` (ver `evidence()`).
    const evidence = await this.prisma
      .withoutScope()
      .fiscal_evidences.findFirst({
        where: {
          fiscal_transmission_id: transmission.id,
          evidence_type: 'xml_signed',
        },
        orderBy: { created_at: 'desc' },
        select: { metadata: true },
      });

    const meta = (evidence?.metadata ?? null) as unknown as
      | Record<string, unknown>
      | null;
    const value = typeof meta?.['value'] === 'string' ? (meta['value'] as string) : null;
    if (!value) return null;

    return { document_number: transmission.document_number, xml: value };
  }

  async getSubscriptionInvoiceDetail(id: number): Promise<{
    invoice: any;
    transmissions: any[];
    evidences: any[];
    plan: { name: string; code: string; billing_cycle: string } | null;
    organization: {
      id: number;
      name: string;
      legal_name: string | null;
      tax_id: string | null;
      email: string | null;
    } | null;
  } | null> {
    // El detalle debe limitarse a la entidad fiscal de la plataforma: si una
    // subscription_invoice pertenece a otra entidad, no debe filtrarse a un
    // super-admin que pidió la URL con id=numero. derive in read.
    const settings = await this.getSettings();
    // Hoy TODA `subscription_invoice` pertenece a la org plataforma (es
    // un hecho de la implementación actual). El filtro fino por entidad
    // contable en el `where` confunde a Prisma sobre qué relaciones
    // cargar — el include se omite. Validamos la pertenencia
    // post-query con el campo `accounting_entity_id` de la plataforma,
    // y si difiere, retornamos null (controller lanza 404).
    const invoice = await this.prisma.withoutScope().subscription_invoices.findFirst({
      where: { id },
      include: {
        payments: { orderBy: { created_at: 'desc' } },
        store_subscription: {
          include: {
            plan: { select: { name: true, code: true, billing_cycle: true } },
            store: {
              include: {
                organizations: {
                  select: {
                    id: true,
                    name: true,
                    legal_name: true,
                    tax_id: true,
                    email: true,
                    document_type: true,
                    verification_digit: true,
                    person_type: true,
                    tax_regime: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!invoice) return null;

    // Validación post-query: la org dueña debe ser la plataforma. Hoy
    // siempre coincide; este guard es para el caso futuro en que una
    // partner-org genere SaaS propios y use el mismo endpoint.
    const platformOrgId = await this.resolvePlatformOrganizationId();
    if (invoice.store_subscription.store.organizations.id !== platformOrgId) {
      return null;
    }

    if (!invoice) return null;

    const transmissions = await this.prisma.withoutScope().fiscal_transmissions.findMany({
      where: { source_type: 'subscription_invoice', source_id: id },
      orderBy: { created_at: 'desc' },
      // Evita cargar xml_document, pdf_url, provider_response: cada uno pesa
      // 100–500 KB por transmisión y el detalle no los muestra. Si la
      // factura ha sido reintentada 5 veces, son ~5 MB de payload sin uso.
      select: {
        id: true,
        transmission_status: true,
        dian_status: true,
        accounting_status: true,
        document_number: true,
        cufe: true,
        qr_code: true,
        tracking_id: true,
        accepted_at: true,
        rejected_at: true,
        error_message: true,
        created_at: true,
      },
      take: 10,
    });

    const transmissionIds = transmissions.map((t) => t.id);
    const evidences = transmissionIds.length
      ? await this.prisma.withoutScope().fiscal_evidences.findMany({
          where: { fiscal_transmission_id: { in: transmissionIds } },
          orderBy: { created_at: 'desc' },
          select: {
            id: true,
            fiscal_transmission_id: true,
            evidence_type: true,
            content_hash: true,
            metadata: true,
            storage_key: true,
            created_at: true,
          },
          take: 50,
        })
      : [];

    const org = invoice.store_subscription.store.organizations;

    return {
      invoice,
      transmissions,
      evidences,
      plan: invoice.store_subscription.plan,
      organization: org,
    };
  }

  /**
   * List DIAN resolutions registered for the Vendix platform organization.
   *
   * Platform resolutions are scoped to the derived platform `organization_id`
   * and `store_id IS NULL`. The `environment` filter is informational — the
   * `invoice_resolutions` schema has no environment column, so the actual
   * environment is inherited from the linked DIAN configuration on the
   * platform fiscal settings. Filtering by environment here is best-effort: it
   * passes through to the caller via the response metadata.
   */
  async listResolutions(query: ListPlatformResolutionsQueryDto) {
    // Filtra por la entidad fiscal DERIVADA, no solo por organización.
    //
    // `assertResolution` exige que la resolución pertenezca a esa entidad, así que
    // listar las de otra entidad ofrecía opciones que el guardado rechaza — el
    // usuario elegía una fila legítima y recibía "must belong to the platform
    // accounting entity" sin nada que pudiera cambiar. Además son invisibles para
    // toda lectura scopeada, así que no hay flujo en el que sirvan.
    const accounting_entity_id = await this.resolvePlatformAccountingEntityId();
    const where: Prisma.invoice_resolutionsWhereInput = {
      organization_id: await this.resolvePlatformOrganizationId(),
      store_id: null,
      accounting_entity_id,
    };
    if (!query.include_archived) {
      where.archived_at = null;
    }
    if (query.document_type) {
      where.document_type = query.document_type;
    }
    if (query.is_active !== undefined) {
      where.is_active = query.is_active;
    }

    const rows = await this.prisma.withoutScope().invoice_resolutions.findMany({
      where,
      orderBy: [{ document_type: 'asc' }, { created_at: 'desc' }],
    });

    const settings = await this.getSettings();
    const platformEnv = settings.environment;

    // The model has no env column; surface the platform env so the UI can group.
    const data = rows.map((row) => ({
      ...toPublicResolution(row),
      environment: platformEnv,
    }));

    // Apply environment filter as a no-op when it equals the platform env;
    // when it does not match, the rows belong to a different config snapshot
    // and we should hide them to keep UI semantics consistent.
    const filtered = query.environment
      ? data.filter((row) => row.environment === query.environment)
      : data;

    return filtered;
  }

  /**
   * Qué resolución usa hoy la plataforma para cada tipo de documento. Misma
   * regla que el generador (`resolution-selection.util`); la única diferencia es
   * `sales_invoice`, que no toma "la más reciente" sino la configurada en
   * `settings.invoice_resolution_id` (sin configurar -> `source: 'none'`).
   */
  async listResolutionsInUse() {
    const accounting_entity_id = await this.resolvePlatformAccountingEntityId();
    const settings = await this.getSettings();
    return buildResolutionsInUse(this.prisma.withoutScope(), {
      accounting_entity_id,
      now: new Date(),
      sales_invoice_resolution_id: settings.invoice_resolution_id ?? null,
    });
  }

  /** QUI-1431 · ¿Otra cuenta con el NIT de la plataforma ya usa ese prefijo de notas? */
  async checkNotePrefix(query: CheckNotePrefixQueryDto) {
    return checkNotePrefix(this.prisma.withoutScope(), {
      accounting_entity_id: await this.resolvePlatformAccountingEntityId(),
      document_type: query.document_type,
      prefix: query.prefix,
      store_id: null,
    });
  }

  /**
   * CP-platform-fiscal-invoicing-mvp · Phase A.4
   *
   * Lista de resoluciones aptas para EMISION en el rail super-admin.
   * Diferencias con `listResolutions` (legacy management):
   *   - excluye resoluciones expiradas (valid_to < now) o futuras (valid_from > now)
   *   - excluye resoluciones inactivas
   *   - incluye `technical_key_fingerprint` (nunca la cifrada plana)
   *   - filtra explicitamente por `document_type` requerido
   *
   * Razon: el TenantPicker emite directamente sobre el form. No debe
   * poder elegir una resolucion que no le sirve. La regla del piso
   * no la hace este endpoint — la aplica `allocateFiscalNumber`
   * (cursor exhaustado).
   *
   * Para sales_invoice exige ClTec utilizable — la DIAN rechaza sin
   * ClTec y quema consecutivo. Para support_document no la requiere.
   */
  async listResolutionsForEmission(args: {
    organizationId: number;
    accountingEntityId: number;
    documentType: 'sales_invoice' | 'support_document';
    now?: Date;
  }) {
    const now = args.now ?? new Date();
    const rows = await this.prisma.withoutScope().invoice_resolutions.findMany({
      where: {
        organization_id: args.organizationId,
        store_id: null,
        accounting_entity_id: args.accountingEntityId,
        document_type: args.documentType,
        is_active: true,
        archived_at: null,
        valid_from: { lte: now },
        valid_to: { gte: now },
      },
      orderBy: [{ created_at: 'desc' }],
      select: {
        id: true,
        prefix: true,
        resolution_number: true,
        range_from: true,
        range_to: true,
        current_number: true,
        valid_from: true,
        valid_to: true,
        document_type: true,
        technical_key_fingerprint: true,
        created_at: true,
      },
    });

    // Reglas adicionales del lado aplicacion (no Postgres):
    // - sales_invoice: requiere `technical_key_fingerprint` no nulo
    //   (ClTec utilizable, validada por `isWellFormedTechnicalKey`).
    // - support_document: NO requiere ClTec; siempre es emitible.
    // Devolvemos el flag `emittable` para que el form muestre advertencia.
    // El fingerprint (SHA-256 de la ClTec) solo se usa aquí para decidir; NO
    // viaja en la respuesta: correlaciona resoluciones que comparten clave.
    const data = rows.map(({ technical_key_fingerprint, ...row }) => {
      let emittable = true;
      let cltecStatus: 'present' | 'absent' | 'invalid' = 'absent';

      if (args.documentType === 'sales_invoice') {
        if (!technical_key_fingerprint) {
          emittable = false;
          cltecStatus = 'absent';
        } else {
          // El fingerprint es SHA-256 del ClTec. La verificacion final
          // de la forma (long 40 o 64 hex) corre en `allocateFiscalNumber`
          // bajo el candado; aca marcamos 'present' y dejamos la
          // verificacion dura para el submit.
          cltecStatus = 'present';
        }
      } else {
        cltecStatus = 'absent'; // support_document: irrelevante
      }

      return { ...row, emittable, cltec_status: cltecStatus };
    });

    return {
      data,
      meta: {
        document_type: args.documentType,
        total: data.length,
        // El caller puede ordenar/filtrar en cliente.
        rejected_for_missing_cltec: data.filter(
          (r) =>
            r.cltec_status === 'absent' && args.documentType === 'sales_invoice',
        ).length,
      },
    };
  }

  /**
   * Create a DIAN resolution for the Vendix platform organization
   * (derived platform `organization_id`, `store_id = NULL`).
   *
   * Uniqueness is enforced manually because the schema unique constraint does
   * not cover (organization_id, store_id NULL, document_type, prefix).
   */
  async createResolution(dto: CreatePlatformResolutionDto) {
    if (!PLATFORM_RESOLUTION_DOCUMENT_TYPES.includes(dto.document_type)) {
      throw new BadRequestException(
        `document_type must be one of ${PLATFORM_RESOLUTION_DOCUMENT_TYPES.join(', ')}`,
      );
    }
    if (dto.rango_inicial <= 0) {
      throw new BadRequestException('rango_inicial must be greater than 0');
    }
    if (dto.rango_final <= dto.rango_inicial) {
      throw new BadRequestException(
        'rango_final must be strictly greater than rango_inicial',
      );
    }

    const accountingEntityId = await this.resolvePlatformAccountingEntityId();

    // El eje es exactamente el del índice único que restringe la tabla en base:
    // `invoice_resolutions_entity_prefix_uidx (accounting_entity_id, prefix)
    // WHERE accounting_entity_id IS NOT NULL` — y esa columna es NOT NULL desde
    // 20260522150000, así que el índice aplica siempre.
    //
    // Deliberadamente NO se filtra por `document_type` ni por `is_active`: el
    // índice tampoco los mira. Un prefijo pertenece a UNA fila por entidad,
    // aunque la otra sea de otro tipo de documento o esté desactivada. Filtrar
    // por esas dos columnas hacía el chequeo más permisivo que la base, y el
    // duplicado terminaba saliendo como P2002 crudo, es decir un 500 opaco.
    //
    // Coincide con la realidad DIAN: el prefijo se autoriza por NIT, no por tipo
    // de documento.
    const duplicate = await this.prisma
      .withoutScope()
      .invoice_resolutions.findFirst({
        where: {
          accounting_entity_id: accountingEntityId,
          prefix: dto.prefix,
        },
        select: {
          id: true,
          resolution_number: true,
          document_type: true,
          is_active: true,
        },
      });
    if (duplicate) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_RESOLUTION_007,
        `Ya existe una resolución con prefijo "${dto.prefix}" para ${
          requirementsFor(duplicate.document_type as FiscalDocumentType).label
        } (número ${duplicate.resolution_number}${
          duplicate.is_active ? '' : ', desactivada'
        }). La DIAN autoriza el prefijo por NIT, así que no puede repetirse: edita esa resolución o usa otro prefijo.`,
        {
          resolution_id: duplicate.id,
          prefix: dto.prefix,
          document_type: duplicate.document_type,
          is_active: duplicate.is_active,
        },
      );
    }

    // Series internas (notas): no son una autorización DIAN, así que no llevan
    // ClTec y su número de resolución es un rótulo interno. Mismo contrato que
    // el carril tienda (`requirementsFor` / `validateResolutionDraft`).
    const isInternalSeries = isSingleActiveDocumentType(dto.document_type);
    const resolutionNumber =
      dto.resolution_number ??
      (isInternalSeries
        ? internalSeriesResolutionNumber(dto.prefix)
        : `PLATFORM-${dto.prefix}-${Date.now()}`);
    if (isInternalSeries) {
      this.assertInternalSeriesRequirements({
        document_type: dto.document_type as FiscalDocumentType,
        resolution_number: resolutionNumber,
        technical_key: dto.technical_key,
      });
    }

    const now = new Date();
    const validFrom = dto.valid_from ? new Date(dto.valid_from) : now;
    const validTo = dto.valid_to
      ? new Date(dto.valid_to)
      : isInternalSeries
        ? internalSeriesValidTo(now)
        : new Date(now.getFullYear() + 2, now.getMonth(), now.getDate());
    const resolutionDate = dto.resolution_date
      ? new Date(dto.resolution_date)
      : now;

    assertPlausibleFiscalDate('fecha de resolución', resolutionDate);
    assertPlausibleFiscalDate('válida desde', validFrom);
    assertPlausibleFiscalDate('válida hasta', validTo, {
      max_years_ahead: isInternalSeries
        ? INTERNAL_SERIES_VALIDITY_YEARS + 1
        : undefined,
    });

    const organizationId = await this.resolvePlatformOrganizationId();
    const { created, deactivated_resolution_ids } = await this.prisma
      .withoutScope()
      .$transaction(async (tx: any) => {
        // Serializa contra activaciones concurrentes y contra la emisión (misma
        // llave que el generador de consecutivos).
        if (isInternalSeries) {
          await lockResolutionSeries(tx, {
            accounting_entity_id: accountingEntityId,
            document_type: dto.document_type,
          });
          // Las notas no pasan por la guarda entre cuentas (D10), pero sí por
          // el candado (NIT, prefijo, tipo) que toman las tiendas al abrir serie.
          await lockSameIssuerNumbering(tx, {
            accounting_entity_id: accountingEntityId,
            prefix: dto.prefix,
            document_type: dto.document_type,
          });
        }
        // Guarda entre cuentas: mismo NIT emisor + prefijo + tipo con rango
        // solapado. Dentro de la transacción y con el advisory lock, igual que
        // el carril tienda, para serializar altas simultáneas.
        await assertNoCrossTenantNumberingOverlap(tx, {
          accounting_entity_id: accountingEntityId,
          document_type: dto.document_type,
          prefix: dto.prefix,
          range_from: dto.rango_inicial,
          range_to: dto.rango_final,
          lock_in_transaction: true,
        });
        const created = await tx.invoice_resolutions.create({
          data: {
            organization_id: organizationId,
            store_id: null,
            accounting_entity_id: accountingEntityId,
            document_type: dto.document_type as PlatformResolutionDocumentType,
            resolution_number: resolutionNumber,
            resolution_date: resolutionDate,
            prefix: dto.prefix,
            range_from: dto.rango_inicial,
            range_to: dto.rango_final,
            current_number: dto.rango_inicial - 1,
            valid_from: validFrom,
            valid_to: validTo,
            is_active: true,
            // Validada y normalizada, igual que en los carriles de tienda y de
            // organización. Este es el tercero y el último que faltaba: la
            // consola de super admin no pasa por el mismo `ValidationPipe`
            // (entra por `TenantContextRunner`), así que lo que no exija el
            // servicio no lo exige nadie — y una ClTec mal copiada quema un
            // consecutivo autorizado que no se recupera.
            ...this.technicalKeyVault.sealForWrite(
              assertTechnicalKeyShape(dto.technical_key, {
                prefix: dto.prefix,
              }),
            ),
          },
        });
        // Una sola serie de notas activa por (entidad, tipo): activar esta apaga
        // las demás, en la MISMA transacción que el alta.
        const deactivated_resolution_ids = created.is_active
          ? await deactivateOtherActiveSeries(tx, {
              accounting_entity_id: accountingEntityId,
              document_type: dto.document_type,
              keep_id: created.id,
            })
          : [];
        return { created, deactivated_resolution_ids };
      });

    return {
      ...toPublicResolution(created),
      deactivated_resolution_ids,
      environment: dto.environment,
    };
  }

  /**
   * Partial update of a platform resolution.
   *
   * The DIAN-authorized identity of a resolution is the triple
   * (prefix, document_type, range_from). Once a number has been consumed under
   * that triple, changing it would retroactively re-label documents already
   * reported to the DIAN, so those fields become immutable. Everything else
   * (upper range, validity window, technical key, active flag) stays editable
   * because a real resolution does get extended and re-keyed over its life.
   */
  async updateResolution(id: number, dto: UpdatePlatformResolutionDto) {
    const current = await this.findPlatformResolution(id);
    if (current.archived_at) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_RESOLUTION_016,
        'La resolución está archivada y es de solo lectura.',
        { resolution_id: id },
      );
    }
    assertTestNumberingStaysTest(current, dto);
    const issued = current._count.invoices;
    // `current_number` starts at range_from - 1, so reaching range_from means
    // at least one number left the building.
    const consumedNumbers = current.current_number >= current.range_from;
    const locked = consumedNumbers || issued > 0;

    if (locked) {
      const immutable: string[] = [];
      if (dto.prefix !== undefined && dto.prefix !== current.prefix) {
        immutable.push('prefix');
      }
      if (
        dto.document_type !== undefined &&
        dto.document_type !== current.document_type
      ) {
        immutable.push('document_type');
      }
      if (
        dto.rango_inicial !== undefined &&
        dto.rango_inicial !== current.range_from
      ) {
        immutable.push('rango_inicial');
      }
      if (immutable.length > 0) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_RESOLUTION_005,
          `La resolución ya consumió numeración ante la DIAN: ${immutable.join(', ')} no se puede cambiar. Crea una resolución nueva.`,
          {
            resolution_id: id,
            immutable_fields: immutable,
            issued_invoices: issued,
            current_number: current.current_number,
          },
        );
      }
    }

    const nextPrefix = dto.prefix ?? current.prefix;
    const nextDocumentType = (dto.document_type ??
      current.document_type) as FiscalDocumentType;
    const nextRangeFrom = dto.rango_inicial ?? current.range_from;
    const nextRangeTo = dto.rango_final ?? current.range_to;

    if (nextRangeTo <= nextRangeFrom) {
      throw new BadRequestException(
        'rango_final must be strictly greater than rango_inicial',
      );
    }
    // Shrinking the ceiling below what DIAN already saw would make the next
    // allocation reuse a number that is already in a reported document.
    if (consumedNumbers && nextRangeTo < current.current_number) {
      throw new BadRequestException(
        `rango_final no puede quedar por debajo del último número consumido (${current.current_number})`,
      );
    }

    // Solo el prefijo puede colisionar: el índice único es
    // `(accounting_entity_id, prefix)`, sin `document_type`. Cambiar únicamente el
    // tipo de documento no puede chocar con nada.
    if (nextPrefix !== current.prefix) {
      // Mismo eje que en `createResolution` y que el índice de la base: entidad
      // contable + prefijo, sin filtrar por tipo de documento ni por `is_active`.
      const duplicate = await this.prisma
        .withoutScope()
        .invoice_resolutions.findFirst({
          where: {
            id: { not: id },
            accounting_entity_id: current.accounting_entity_id,
            prefix: nextPrefix,
          },
          select: {
            id: true,
            resolution_number: true,
            document_type: true,
            is_active: true,
          },
        });
      if (duplicate) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_RESOLUTION_007,
          `Ya existe una resolución con prefijo "${nextPrefix}" para ${
            requirementsFor(duplicate.document_type as FiscalDocumentType).label
          } (número ${duplicate.resolution_number}${
            duplicate.is_active ? '' : ', desactivada'
          }). El prefijo se autoriza por NIT y no puede repetirse.`,
          {
            resolution_id: duplicate.id,
            prefix: nextPrefix,
            document_type: duplicate.document_type,
            is_active: duplicate.is_active,
          },
        );
      }
    }

    // Deactivating the resolution the active configuration points at breaks
    // SaaS billing silently on the next invoice, so it is refused up front.
    if (dto.is_active === false && current.is_active) {
      await this.assertResolutionNotWired(id, 'desactivar');
    }

    const data: Prisma.invoice_resolutionsUpdateInput = {};
    if (dto.prefix !== undefined) data.prefix = dto.prefix;
    if (dto.document_type !== undefined) {
      data.document_type = dto.document_type as PlatformResolutionDocumentType;
    }
    if (dto.rango_inicial !== undefined) data.range_from = dto.rango_inicial;
    if (dto.rango_final !== undefined) data.range_to = dto.rango_final;
    if (dto.resolution_number !== undefined) {
      data.resolution_number = dto.resolution_number;
    }
    // Mismas cotas que en la creación: una fecha imposible entra igual por el
    // formulario o por el escáner de IA, y el síntoma aparece horas después.
    if (dto.resolution_date !== undefined) {
      const resolutionDate = new Date(dto.resolution_date);
      assertPlausibleFiscalDate('fecha de resolución', resolutionDate);
      data.resolution_date = resolutionDate;
    }
    if (dto.valid_from !== undefined) {
      const nextValidFrom = new Date(dto.valid_from);
      assertPlausibleFiscalDate('válida desde', nextValidFrom);
      data.valid_from = nextValidFrom;
    }
    if (dto.valid_to !== undefined) {
      const nextValidTo = new Date(dto.valid_to);
      assertPlausibleFiscalDate('válida hasta', nextValidTo, {
        max_years_ahead: isSingleActiveDocumentType(nextDocumentType)
          ? INTERNAL_SERIES_VALIDITY_YEARS + 1
          : undefined,
      });
      data.valid_to = nextValidTo;
    }
    const becomesInternalSeries =
      isSingleActiveDocumentType(nextDocumentType) &&
      !isSingleActiveDocumentType(current.document_type as FiscalDocumentType);
    if (becomesInternalSeries && dto.technical_key === undefined) {
      // Factura -> nota: la fila hereda ClTec y número DIAN de la factura. Una
      // serie interna no lleva ninguno de los dos: se validan los requisitos con
      // la clave actual y, si pasan (o tras limpiarla), se rotulan como internos.
      const internalNumber =
        dto.resolution_number ?? internalSeriesResolutionNumber(nextPrefix);
      this.assertInternalSeriesRequirements({
        document_type: nextDocumentType,
        resolution_number: internalNumber,
        technical_key: null,
      });
      data.resolution_number = internalNumber;
      Object.assign(data, this.technicalKeyVault.sealForWrite(null));
    }
    if (dto.technical_key !== undefined) {
      if (isSingleActiveDocumentType(nextDocumentType)) {
        this.assertInternalSeriesRequirements({
          document_type: nextDocumentType,
          resolution_number: dto.resolution_number ?? current.resolution_number,
          technical_key: dto.technical_key,
        });
      }
      // Las TRES columnas se escriben juntas o la fila queda apuntando a dos
      // claves a la vez, y `reveal()` —que prefiere la cifrada— devolvería la
      // anterior. `sealForWrite` devuelve siempre las tres, incluso en `null`.
      Object.assign(
        data,
        this.technicalKeyVault.sealForWrite(
          assertTechnicalKeyShape(dto.technical_key, {
            resolution_id: id,
          }),
        ),
      );
    }
    if (dto.is_active !== undefined) data.is_active = dto.is_active;

    // While pristine, the cursor must follow the lower bound; otherwise the
    // first allocation would jump straight past the authorized start.
    if (!locked && nextRangeFrom !== current.range_from) {
      data.current_number = nextRangeFrom - 1;
    }

    // Guarda entre cuentas: solo si el PATCH mueve prefijo, rango o tipo. Se
    // ejecuta dentro de la transacción, con el advisory lock.
    const needsCrossTenantGuard =
      dto.prefix !== undefined ||
      dto.document_type !== undefined ||
      dto.rango_inicial !== undefined ||
      dto.rango_final !== undefined;

    // Una sola serie de notas activa por (entidad, tipo): solo en TRANSICIÓN
    // (pasa de inactiva a activa, o cambia de tipo estando activa). Editar el
    // rango/vigencia de la nota ya activa no apaga nada.
    const { updated, deactivated_resolution_ids } = await this.prisma
      .withoutScope()
      .$transaction(async (tx: any) => {
        if (isSingleActiveDocumentType(nextDocumentType)) {
          await lockResolutionSeries(tx, {
            accounting_entity_id: current.accounting_entity_id,
            document_type: nextDocumentType,
          });
          // Mismo candado del emisor que en el alta, y en el mismo orden.
          if (needsCrossTenantGuard) {
            await lockSameIssuerNumbering(tx, {
              accounting_entity_id: current.accounting_entity_id,
              prefix: nextPrefix,
              document_type: nextDocumentType,
            });
          }
        }
        if (needsCrossTenantGuard) {
          await assertNoCrossTenantNumberingOverlap(tx, {
            accounting_entity_id: current.accounting_entity_id,
            document_type: dto.document_type ?? current.document_type,
            prefix: dto.prefix ?? current.prefix,
            range_from: nextRangeFrom,
            range_to: nextRangeTo,
            exclude_resolution_id: id,
            lock_in_transaction: true,
          });
        }
        const updated = await tx.invoice_resolutions.update({
          where: { id },
          data,
        });
        const transitioned =
          current.is_active === false ||
          nextDocumentType !== current.document_type;
        const deactivated_resolution_ids =
          updated.is_active && transitioned
            ? await deactivateOtherActiveSeries(tx, {
                accounting_entity_id: current.accounting_entity_id,
                document_type: nextDocumentType,
                keep_id: id,
              })
            : [];
        return { updated, deactivated_resolution_ids };
      });

    const settings = await this.getSettings();
    this.logger.log(
      `Platform resolution ${id} updated (${Object.keys(data).join(', ') || 'no-op'})`,
    );
    if (deactivated_resolution_ids.length > 0) {
      this.logger.log(
        `Platform resolution #${id} (${nextDocumentType}) active: deactivated other active series ${deactivated_resolution_ids.join(', ')}`,
      );
    }

    return {
      ...toPublicResolution(updated),
      deactivated_resolution_ids,
      environment: settings.environment,
    };
  }

  /**
   * Contrato de requisitos por tipo (`fiscal-document-requirements.ts`) para las
   * series internas de nota: sin ClTec (su CUDE lleva el Software-PIN). Mismo
   * criterio e `INVOICING_RESOLUTION_008` que el carril tienda.
   */
  private assertInternalSeriesRequirements(draft: {
    document_type: FiscalDocumentType;
    resolution_number?: string | null;
    technical_key?: string | null;
  }): void {
    const violations = validateResolutionDraft(draft);
    if (violations.length === 0) return;
    const requirements = requirementsFor(draft.document_type);
    throw new VendixHttpException(
      ErrorCodes.INVOICING_RESOLUTION_008,
      violations
        .map(
          (violation) =>
            `${violation.message} ${CORRECCION_POR_VIOLACION[violation.code]}`,
        )
        .join(' '),
      {
        document_type: draft.document_type,
        document_label: requirements.label,
        key_algorithm: requirements.key_algorithm,
        violations: violations.map(({ field, code }) => ({ field, code })),
      },
    );
  }

  /**
   * Archiva (soft delete) una resolución de plataforma. Nunca se borra: la
   * validación (en vuelo, cableada, set de pruebas, serie de notas) y la serie
   * de reemplazo las resuelve `archiveResolutionInTx`.
   */
  async archiveResolution(id: number, dto: ArchiveResolutionDto) {
    const current = await this.findPlatformResolution(id);

    const { archived, replacement } = await this.prisma
      .withoutScope()
      .$transaction((tx) =>
        archiveResolutionInTx(tx, {
          resolution: current,
          user_id: RequestContextService.getContext()?.user_id ?? null,
          now: new Date(),
          replacement_prefix: dto.replacement_prefix,
          organization_id: current.organization_id,
        }),
      );

    this.logger.log(`Platform resolution ${id} archived`);
    return {
      ...toPublicResolution(archived),
      environment: (await this.getSettings()).environment,
      replacement_resolution_id: replacement?.id ?? null,
    };
  }

  /** `DELETE` conserva su ruta pero archiva (sin reemplazo). */
  async deleteResolution(id: number) {
    return this.archiveResolution(id, {});
  }

  /**
   * Loads a resolution that really belongs to the platform scope
   * (org=1, store_id=NULL). Anything else is a 404 rather than a 403 so this
   * endpoint cannot be used to probe which tenant resolution ids exist.
   */
  private async findPlatformResolution(id: number) {
    const resolution = await this.prisma
      .withoutScope()
      .invoice_resolutions.findFirst({
        where: {
          id,
          organization_id: await this.resolvePlatformOrganizationId(),
          store_id: null,
        },
        include: { _count: { select: { invoices: true } } },
      });

    if (!resolution) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_FIND_002,
        'La resolución no existe en el alcance de la plataforma',
        { resolution_id: id },
      );
    }

    return resolution;
  }

  /**
   * Refuses a destructive change on the resolution a live platform flow is
   * wired to. Both platform fiscal switches can point at a resolution:
   * subscription invoicing and the vendor documento soporte.
   */
  private async assertResolutionNotWired(
    id: number,
    action: 'borrar' | 'desactivar',
  ): Promise<void> {
    const rows = await this.prisma.withoutScope().platform_settings.findMany({
      where: { key: { in: [SETTINGS_KEY, VENDOR_SUPPORT_SETTINGS_KEY] } },
    });

    const wiredTo = rows
      .filter(
        (row) =>
          ((row.value ?? {}) as { invoice_resolution_id?: number | null })
            .invoice_resolution_id === id,
      )
      .map((row) => row.key);

    if (wiredTo.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_RESOLUTION_004,
        `No se puede ${action}: la configuración fiscal activa (${wiredTo.join(', ')}) apunta a esta resolución. Reasígnala primero.`,
        { resolution_id: id, wired_to: wiredTo },
      );
    }
  }

  /**
   * Reads the stored settings and OVERRIDES the two identity ids with what the
   * platform resolver derives.
   *
   * ## Why the stored value cannot be trusted
   *
   * `platform_organization_id` and `accounting_entity_id` are not preferences —
   * they are facts about which legal entity Vendix is, derivable from
   * `organizations.is_platform` and `organizations.fiscal_scope`. Worse, the
   * SCOPED Prisma client re-derives the fiscal entity on every query and ignores
   * whatever these settings say. A stored value that disagrees therefore does not
   * degrade: it produces `404` on rows that plainly exist, and no value an
   * operator types can reconcile the two sides.
   *
   * Production reached exactly that state — settings pointing at a STORE entity
   * (`accounting_entities.id=18`, `store_id=1`) while the scope resolved the
   * consolidated one, so the habilitación resolution written under 18 was
   * invisible to the very flow that had to read it.
   *
   * Normalising on READ (instead of a migration) is deliberate: the derived value
   * is always current, and the row rewrites itself on the next `upsertConfig`
   * without a data migration that could go stale the moment the entity changes.
   */
  /**
   * `true` si la configuración fiscal de suscripciones nunca tuvo `is_enabled`
   * guardado (entorno sin arrancar, típico de staging). Solo gradúa la alerta
   * del área apagada; ante cualquier error responde `false` (grave), que es lo
   * prudente. No se expone en `getSettings()` porque `upsertConfig` persiste lo
   * que esta devuelve.
   */
  private async isBillingNeverEnabled(): Promise<boolean> {
    try {
      const row = await this.prisma.withoutScope().platform_settings.findUnique({
        where: { key: SETTINGS_KEY },
      });
      const value = (row?.value ?? {}) as Partial<SubscriptionFiscalSettings>;
      return value.is_enabled === undefined;
    } catch {
      return false;
    }
  }

  private async getSettings(): Promise<SubscriptionFiscalSettings> {
    const row = await this.prisma.withoutScope().platform_settings.findUnique({
      where: { key: SETTINGS_KEY },
    });
    const value = (row?.value ?? {}) as Partial<SubscriptionFiscalSettings>;
    const derived = await this.derivePlatformIdentity();

    if (
      derived.accounting_entity_id &&
      value.accounting_entity_id &&
      value.accounting_entity_id !== derived.accounting_entity_id
    ) {
      this.logger.warn(
        `Los ajustes fiscales de plataforma apuntan a accounting_entity_id=${value.accounting_entity_id} ` +
          `pero la entidad derivada es ${derived.accounting_entity_id}. Se usa la derivada: es la única que ` +
          `el cliente Prisma scopeado resuelve.`,
      );
      // No en silencio: así quedó la plataforma el 18-nov-2026 (derivada 18,
      // configurada 95) y la resolución de facturación «dejó de existir».
      // Sigue operando con la derivada; solo se avisa.
      this.fiscalAlerts?.platformEntityMismatch({
        configuredEntityId: value.accounting_entity_id,
        derivedEntityId: derived.accounting_entity_id,
        platformOrganizationId: derived.platform_organization_id,
      });
    } else if (
      !derived.accounting_entity_id &&
      (value.is_enabled === true || !!value.accounting_entity_id)
    ) {
      // Facturación configurada pero la entidad no se deriva: tampoco en
      // silencio. Sin configuración (entorno sin arrancar) no se alerta.
      this.fiscalAlerts?.platformEntityMismatch({
        configuredEntityId: value.accounting_entity_id ?? null,
        derivedEntityId: null,
        platformOrganizationId:
          derived.platform_organization_id ??
          value.platform_organization_id ??
          null,
      });
    }

    return {
      is_enabled: value.is_enabled ?? false,
      auto_issue: value.auto_issue ?? false,
      environment: value.environment ?? 'test',
      platform_organization_id:
        derived.platform_organization_id ?? value.platform_organization_id ?? null,
      accounting_entity_id:
        derived.accounting_entity_id ?? value.accounting_entity_id ?? null,
      dian_configuration_id: value.dian_configuration_id ?? null,
      invoice_resolution_id: value.invoice_resolution_id ?? null,
      last_tested_at: value.last_tested_at ?? null,
      last_test_result: value.last_test_result ?? null,
      updated_by_user_id: value.updated_by_user_id ?? null,
      updated_at: value.updated_at ?? null,
    };
  }

  /**
   * Wrapper publico que retorna la identidad resuelta (organization_id +
   * accounting_entity_id) para que el facade V1 pueda pasarle esos
   * parametros sin tener que duplicar la logica de derivacion.
   *
   * Por diseño: este metodo es lo unico del legacy que el facade V1
   * consume en runtime (Phase B.1). El controller lo llama antes de
   * `listResolutionsForEmission` y `evaluateReadiness` para evitar
   * hardcodear org=0/accountingEntityId=0.
   */
  async getPlatformIdentity(): Promise<{
    organizationId: number;
    accountingEntityId: number;
  }> {
    const settings = await this.getSettings();
    return {
      organizationId: settings.platform_organization_id ?? 0,
      accountingEntityId: settings.accounting_entity_id ?? 0,
    };
  }

  /**
   * Version extendida para el controller V1: retorna los 3 IDs
   * (organization + accounting_entity + dian_configuration) que el
   * controller necesita para resolver el cliente (organizationId)
   * + el dian_configuration_id al crear transmisiones platform.
   */
  async getSettingsForController(): Promise<{
    platform_organization_id: number;
    accounting_entity_id: number;
    dian_configuration_id: number;
  }> {
    const settings = await this.getSettings();
    return {
      platform_organization_id: settings.platform_organization_id ?? 0,
      accounting_entity_id: settings.accounting_entity_id ?? 0,
      dian_configuration_id: settings.dian_configuration_id ?? 0,
    };
  }

  private async saveSettings(settings: SubscriptionFiscalSettings): Promise<void> {
    await this.prisma.withoutScope().platform_settings.upsert({
      where: { key: SETTINGS_KEY },
      create: {
        key: SETTINGS_KEY,
        value: settings as unknown as Prisma.InputJsonValue,
        default_trial_days: 14,
        description: 'Platform DIAN electronic billing settings for Vendix SaaS subscription invoices',
      },
      update: {
        value: settings as unknown as Prisma.InputJsonValue,
        updated_at: new Date(),
      },
    });
  }

  private async requireConfiguredSettings(): Promise<SubscriptionFiscalSettings> {
    const settings = await this.getSettings();
    if (
      !settings.platform_organization_id ||
      !settings.accounting_entity_id ||
      !settings.dian_configuration_id
    ) {
      throw new BadRequestException('Subscription fiscal billing is not configured');
    }
    return settings;
  }

  private async getActiveConfig(settings: SubscriptionFiscalSettings) {
    if (!settings.dian_configuration_id) {
      throw new BadRequestException('DIAN configuration is required');
    }
    const config = await this.prisma.withoutScope().dian_configurations.findUnique({
      where: { id: settings.dian_configuration_id },
    });
    if (!config) {
      throw new BadRequestException('DIAN configuration not found');
    }
    return config;
  }

  /**
   * Busca la configuración DIAN de plataforma por el MISMO eje que la restringe
   * en base: el índice parcial `dian_configurations_org_scope_uq`
   * `(organization_id, nit, configuration_type) WHERE store_id IS NULL`.
   *
   * Antes se buscaba filtrando por la entidad contable derivada, un eje más
   * estrecho que el del índice. Una fila escrita bajo otra entidad quedaba
   * invisible para la lectura pero seguía siendo visible para la restricción: el
   * upsert concluía "no existe", intentaba crear, y Postgres contestaba P2002.
   * Al cliente eso llega como un 500 sin ninguna pista de qué fila estorba.
   *
   * Regla general: el eje con el que se decide "existe o no existe" tiene que ser
   * el mismo con el que la base decide "es la misma fila".
   */
  private async findPlatformInvoicingConfig(params: {
    organization_id: number;
    nit: string;
    preferred_id: number | null;
  }) {
    const client = this.prisma.withoutScope();

    if (params.preferred_id) {
      const byId = await client.dian_configurations.findFirst({
        where: {
          id: params.preferred_id,
          organization_id: params.organization_id,
          store_id: null,
          configuration_type: 'invoicing',
        },
      });
      if (byId) {
        // Cambiar el NIT de la config apuntada colisiona con la fila que ya lo
        // tenga. Eso es un 409 explicable, no un P2002 crudo.
        if (byId.nit !== params.nit) {
          const holder = await client.dian_configurations.findFirst({
            where: {
              organization_id: params.organization_id,
              store_id: null,
              nit: params.nit,
              configuration_type: 'invoicing',
              id: { not: byId.id },
            },
            select: { id: true, name: true },
          });
          if (holder) {
            throw new VendixHttpException(
              ErrorCodes.DIAN_CONFIG_002,
              `Ya existe otra configuración DIAN de plataforma con el NIT ${params.nit} ("${holder.name}"). Edita esa configuración en vez de reasignarle el NIT a esta.`,
              { conflicting_configuration_id: holder.id, nit: params.nit },
            );
          }
        }
        return byId;
      }
    }

    return client.dian_configurations.findFirst({
      where: {
        organization_id: params.organization_id,
        store_id: null,
        nit: params.nit,
        configuration_type: 'invoicing',
      },
      orderBy: [{ is_default: 'desc' }, { id: 'asc' }],
    });
  }

  /**
   * La identidad llega como parámetro explícito, no leída del DTO: los campos del
   * DTO son opcionales e ignorados, y depender de que el llamador los haya
   * sobrescrito antes es exactamente el acoplamiento que produjo el desajuste.
   */
  private async createDianConfig(
    dto: UpsertSubscriptionFiscalConfigDto,
    identity: { organization_id: number; accounting_entity_id: number },
  ) {
    return this.prisma.withoutScope().dian_configurations.create({
      data: {
        organization_id: identity.organization_id,
        store_id: null,
        accounting_entity_id: identity.accounting_entity_id,
        name: dto.name,
        nit: dto.nit,
        nit_dv: dto.nit_dv,
        nit_type: 'NIT',
        is_default: true,
        configuration_type: 'invoicing',
        operation_mode: 'own_software',
        software_id: dto.software_id,
        software_pin_encrypted: this.encryption.encrypt(dto.software_pin!),
        environment: dto.environment,
        // En CREATE no hay `previous` — el caller decide el ambiente que
        // manda en `dto.environment`. Si lo dejó undefined (omitido), el
        // caller DEBIÓ haber incluido el campo y la validación @IsOptional
        // lo deja pasar. Aquí el fallback es solo defensivo.
        enablement_status: this.nextEnablementStatus(dto, dto.environment ?? 'test'),
        test_set_id: dto.test_set_id,
      },
    });
  }

  private async updateDianConfig(
    id: number,
    dto: UpsertSubscriptionFiscalConfigDto,
    options: { previous: SubscriptionFiscalSettings; realign_accounting_entity_id?: number | null },
  ) {
    // El estado actual se lee ACÁ, no se recibe por parámetro.
    //
    // Un parámetro opcional que el llamador puede omitir es exactamente cómo este
    // defecto se volvió invisible las otras tres veces. Con la lectura dentro del
    // método no hay forma de olvidarla.
    const current = await this.prisma
      .withoutScope()
      .dian_configurations.findUnique({
        where: { id },
        select: { enablement_status: true },
      });

    const data: Prisma.dian_configurationsUpdateInput = {
      name: dto.name,
      nit: dto.nit,
      nit_dv: dto.nit_dv,
      software_id: dto.software_id,
      environment: dto.environment,
      test_set_id: dto.test_set_id,
      updated_at: new Date(),
    };

    // CUARTA COPIA DEL MISMO DEFECTO: una escritura de `enablement_status` sin
    // guarda podía degradar una habilitación concedida.
    //
    // `nextEnablementStatus` devuelve `not_started` para todo lo que no sea
    // «habilitado y en test», así que editar el NOMBRE de una configuración ya
    // `enabled` borraba el registro de que la DIAN la había habilitado. Es el
    // mismo fallo que `abandonTestSet` producía el 2026-08-09, y las otras dos
    // copias ya las cierra `canWriteEnablementStatus` en `dian-test.service`.
    //
    // `enabled` REGISTRA UN HECHO DE LA DIAN. Ningún guardado de formulario puede
    // retirarlo: eso solo lo hace la DIAN, y se refleja por otras vías
    // (`suspended`, `expired`).
    if (canWriteEnablementStatus(current?.enablement_status ?? null)) {
      data.enablement_status = this.nextEnablementStatus(
        dto,
        dto.environment ?? options.previous.environment,
      );
    }
    if (dto.software_pin && dto.software_pin !== '****') {
      data.software_pin_encrypted = this.encryption.encrypt(dto.software_pin);
    }
    const realign = options?.realign_accounting_entity_id ?? null;
    if (realign !== null) {
      data.accounting_entity = { connect: { id: realign } };
      this.logger.warn(
        `La configuración DIAN ${id} colgaba de otra entidad contable y era invisible para el cliente scopeado. Se realinea a accounting_entity_id=${realign} en este guardado.`,
      );
    }
    return this.prisma.withoutScope().dian_configurations.update({
      where: { id },
      data,
    });
  }

  private nextEnablementStatus(
    dto: UpsertSubscriptionFiscalConfigDto,
    effectiveEnvironment: SubscriptionFiscalEnvironment,
  ): 'testing' | 'not_started' {
    // `dto.environment` puede ser undefined cuando el caller NO cambió el
    // ambiente (la edición normal lo omite). Usamos el ambiente efectivo
    // (DTO o previous) para que la decisión refleje el estado real, no un
    // `undefined` que retornaría `'not_started'` para un CREATE con
    // is_enabled=true en sandbox.
    if (dto.is_enabled && effectiveEnvironment === 'test') return 'testing';
    return 'not_started';
  }

  private async ensureSingleDefault(
    configId: number,
    organizationId: number,
    accountingEntityId: number,
  ): Promise<void> {
    await this.prisma.withoutScope().dian_configurations.updateMany({
      where: {
        organization_id: organizationId,
        accounting_entity_id: accountingEntityId,
        configuration_type: 'invoicing',
        id: { not: configId },
      },
      data: { is_default: false },
    });
    await this.prisma.withoutScope().dian_configurations.update({
      where: { id: configId },
      data: { is_default: true },
    });
  }

  private async assertFiscalContext(
    organizationId: number,
    accountingEntityId: number,
  ): Promise<void> {
    const entity = await this.prisma.withoutScope().accounting_entities.findFirst({
      where: {
        id: accountingEntityId,
        organization_id: organizationId,
        is_active: true,
      },
    });
    if (!entity) {
      throw new BadRequestException(
        'The accounting entity must belong to the selected platform organization',
      );
    }
  }

  private async assertResolution(
    resolutionId: number,
    accountingEntityId: number,
  ): Promise<void> {
    // SaaS subscription invoices always use sales_invoice. The platform-level
    // resolution must belong to the platform organization (org=1), platform
    // accounting entity (store_id=null) and be active. Resolutions created via
    // POST /superadmin/subscriptions/fiscal/resolutions live under this scope.
    const resolution = await this.prisma.withoutScope().invoice_resolutions.findFirst({
      where: {
        id: resolutionId,
        organization_id: await this.resolvePlatformOrganizationId(),
        store_id: null,
        accounting_entity_id: accountingEntityId,
        document_type: 'sales_invoice',
        is_active: true,
        archived_at: null,
      },
    });
    if (!resolution) {
      throw new BadRequestException(
        'The fiscal resolution must be active, sales_invoice, and belong to the platform accounting entity',
      );
    }
  }

  /**
   * SIN REFERENCIAS DESDE QUE `PATCH config` RECHAZA PRODUCCIÓN. NO SE BORRA AÚN.
   *
   * Era la única guarda de la vieja activación: exigía `last_test_result.ok` con
   * `environment === 'production'` en la última hora. El problema es que
   * `testConnection` graba el ambiente leyéndolo de `config.environment`, así que
   * un resultado con `environment: 'production'` solo existe DESPUÉS de que la
   * configuración ya está en producción. Como pre-requisito para promover era
   * insatisfacible: el flujo real era voltear el ambiente primero con un PATCH
   * —sin guarda ninguna— y recién entonces poder cumplirla.
   *
   * Cerrada esa vía, la guarda no puede cumplirse nunca antes de promover. Queda
   * acá, sin llamar y documentada, en vez de borrada en silencio: una verificación
   * de conexión POSTERIOR a la promoción sigue teniendo sentido y esta función es
   * la pieza para ello, pero eso es una decisión de flujo que nadie ha pedido.
   */
  private assertFreshProductionTest(
    settings: SubscriptionFiscalSettings,
    fingerprint: string,
    confirmed?: boolean,
  ): void {
    if (!confirmed) {
      throw new BadRequestException(
        'Production activation requires explicit confirmation',
      );
    }
    const testedAt = settings.last_tested_at
      ? new Date(settings.last_tested_at).getTime()
      : 0;
    const fresh = Date.now() - testedAt <= PRODUCTION_TEST_FRESHNESS_MS;
    const result = settings.last_test_result;
    if (
      !result?.ok ||
      result.environment !== 'production' ||
      result.config_fingerprint !== fingerprint ||
      !fresh
    ) {
      throw new BadRequestException(
        'Run a successful DIAN production connection test in the last hour before activating production',
      );
    }
  }

  private configFingerprint(config: {
    id: number;
    nit: string;
    software_id: string;
    environment: string;
    software_pin_encrypted?: string | null;
    certificate_fingerprint?: string | null;
  }): string {
    return createHash('sha256')
      .update(
        [
          config.id,
          config.nit,
          config.software_id,
          config.environment,
          config.software_pin_encrypted ?? '',
          config.certificate_fingerprint ?? '',
        ].join('|'),
      )
      .digest('hex');
  }

  private async countTransmissions(statuses: string[]): Promise<number> {
    return this.prisma.withoutScope().fiscal_transmissions.count({
      where: {
        source_type: 'subscription_invoice',
        transmission_status: { in: statuses as any },
      },
    });
  }

  /**
   * Mismo saneo que tienda y organización (SEC-L1): sin `certificate_s3_key`,
   * ARN de KMS ni id de la fila fuente de la herencia, y sin `note_phase` en
   * `last_test_result` / `enablement_evidence`. `has_certificate` es lo que
   * lee el panel de plataforma.
   */
  private maskConfig(config: any) {
    return {
      ...redactDianConfigForHttp(config),
      has_certificate: !!config.certificate_s3_key,
    };
  }

  private async loadSubscriptionInvoice(
    invoiceId: number,
  ): Promise<SubscriptionInvoiceForFiscal> {
    const invoice = await this.prisma.withoutScope().subscription_invoices.findUnique({
      where: { id: invoiceId },
      include: {
        payments: { orderBy: { created_at: 'desc' } },
        store_subscription: {
          include: {
            plan: { select: { name: true, code: true, billing_cycle: true } },
            store: {
              include: {
                organizations: { select: ACQUIRER_ORGANIZATION_SELECT },
              },
            },
          },
        },
      },
    });
    if (!invoice) {
      throw new BadRequestException('Subscription invoice not found');
    }
    return invoice as unknown as SubscriptionInvoiceForFiscal;
  }

  private async ensureTransmission(
    invoice: SubscriptionInvoiceForFiscal,
    settings: SubscriptionFiscalSettings,
    config: { id: number; accounting_entity_id: number; organization_id: number },
  ) {
    const client = this.prisma.withoutScope();
    const existing = await client.fiscal_transmissions.findFirst({
      where: {
        source_type: 'subscription_invoice',
        source_id: invoice.id,
        accounting_entity_id: settings.accounting_entity_id!,
        document_type: 'sales_invoice',
      },
      orderBy: { created_at: 'desc' },
    });
    if (existing) {
      if (existing.transmission_status === 'accepted') return existing;
      return client.fiscal_transmissions.update({
        where: { id: existing.id },
        data: {
          transmission_status:
            existing.transmission_status === 'error' ? 'retrying' : 'queued',
          retry_count:
            existing.transmission_status === 'error'
              ? { increment: 1 }
              : existing.retry_count,
          last_retry_at:
            existing.transmission_status === 'error' ? new Date() : undefined,
          updated_at: new Date(),
        },
      });
    }

    return client.$transaction(async (tx: any) => {
      const number = await this.allocateFiscalNumber(tx, settings);
      const providerData = this.buildProviderData(
        invoice,
        number.invoice_number,
        number.resolution,
      );
      return tx.fiscal_transmissions.create({
        data: {
          organization_id: config.organization_id,
          store_id: null,
          accounting_entity_id: settings.accounting_entity_id!,
          dian_configuration_id: config.id,
          document_type: 'sales_invoice',
          source_type: 'subscription_invoice',
          source_id: invoice.id,
          document_number: number.invoice_number,
          idempotency_key: `subscription_invoice:${invoice.id}`,
          request_hash: this.hash(providerData),
          transmission_status: 'queued',
          dian_status: 'pending',
          accounting_status: 'blocked',
          created_by_user_id: RequestContextService.getUserId() ?? null,
        },
      });
    });
  }

  /**
   * Carga la resolución de numeración de la plataforma.
   *
   * NO filtra por `is_active` ni por vigencia a propósito: si la resolución está
   * desactivada o vencida, `resolveInvoiceControl` lanza diciendo exactamente cuál
   * de las dos cosas pasa y con qué fechas. Filtrarlo aquí lo convertiría en un
   * «no encontrada» genérico, que es el mensaje que obliga a ir a la base a
   * averiguar qué falló.
   */
  private async loadInvoiceResolution(
    settings: SubscriptionFiscalSettings,
  ): Promise<PlatformInvoiceResolution> {
    if (!settings.invoice_resolution_id) {
      throw new BadRequestException('A DIAN invoice resolution is required');
    }
    const resolution = await this.prisma
      .withoutScope()
      .invoice_resolutions.findFirst({
        where: {
          id: settings.invoice_resolution_id,
          accounting_entity_id: settings.accounting_entity_id ?? undefined,
          document_type: 'sales_invoice',
        },
      });
    if (!resolution) {
      throw new BadRequestException(
        `No existe la resolución ${settings.invoice_resolution_id} de factura de venta para la entidad contable de la plataforma`,
      );
    }
    return resolution as PlatformInvoiceResolution;
  }

  private async allocateFiscalNumber(
    tx: any,
    settings: SubscriptionFiscalSettings,
    preferredResolutionId?: number,
    documentType: 'sales_invoice' | 'credit_note' | 'debit_note' = 'sales_invoice',
  ): Promise<{
    invoice_number: string;
    resolution_id: number;
    resolution: PlatformInvoiceResolution;
  }> {
    const isNote = documentType !== 'sales_invoice';
    if (!isNote && !preferredResolutionId && !settings.invoice_resolution_id) {
      throw new BadRequestException('A DIAN invoice resolution is required');
    }
    // Llave unificada con el riel de tienda. Antes la plataforma usaba un
    // namespace propio (`subscription_fiscal_resolution:...`) sobre la misma
    // entidad contable y el mismo `document_type`. Las dos transacciones
    // (rail SaaS y rail tienda) no se serializaban entre sí: ambas leían
    // `current_number` antes del UPDATE row-lock de Postgres, calculaban el
    // mismo `next = current_number + 1` y emitían documentos con números
    // consecutivos idénticos — irrecuperables ante la DIAN. A.4
    // (habilitar facturación en tienda 1) prendía exactamente este semáforo.
    // Adoptamos la misma llave del `invoice-number-generator.ts:110` para
    // que `pg_advisory_xact_lock` serialice TODO el espacio
    // (entidad, document_type) en una sola asignación concurrente.
    const lockKey = `invoice_resolution:${settings.accounting_entity_id}:${documentType}`;
    // pg_advisory_xact_lock returns void — must use $executeRaw, not $queryRaw.
    // Prisma's driver adapter (7.4.1) cannot map a `void` result column and
    // throws P2010 UnsupportedNativeDataType when this runs through $queryRaw.
    await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', lockKey);

    // F1 (auditoría vendix-db): el caller puede pedir una resolución concreta
    // vía `dto.resolution_id`. Si la pide, ESA se usa — siempre que pase el
    // resto del filtro (entidad contable, tipo de documento, activa, dentro
    // de la ventana de vigencia). Si NO pasa el filtro, error EXPLÍCITO
    // nombrando la resolución pedida: caer en silencio a la del setting
    // emitiría contra otra autorización sin avisar y el operador creería
    // que está emitiendo contra la que eligió.
    // Las notas no tienen resolución elegible: usan la serie interna activa
    // del tipo (una sola por entidad), sin pasar por el setting de facturas.
    const resolutionIdToFind = isNote
      ? undefined
      : (preferredResolutionId ?? settings.invoice_resolution_id);
    // Sin id configurado ni pedido NO se cae a "la más reciente": la plataforma
    // factura solo contra la resolución nombrada (la regla compartida filtra por
    // `id` solo si viene).
    const resolution =
      resolutionIdToFind || isNote
        ? await findActiveResolution(tx, {
            accounting_entity_id: settings.accounting_entity_id!,
            document_type: documentType,
            now: new Date(),
            resolution_id: resolutionIdToFind,
          })
        : null;
    if (!resolution && isNote) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_RESOLUTION_MISSING,
        `No hay una serie activa para ${documentType === 'credit_note' ? 'notas crédito' : 'notas débito'}: actívala en Fiscal > Resoluciones antes de emitir.`,
        { document_type: documentType },
      );
    }
    if (!resolution) {
      if (
        preferredResolutionId !== undefined &&
        preferredResolutionId !== settings.invoice_resolution_id
      ) {
        throw new BadRequestException(
          `La resolución #${preferredResolutionId} pedida para esta factura no está activa, está vencida, no pertenece a la entidad contable ${settings.accounting_entity_id} o no es de ventas (sales_invoice). Verificá su estado antes de emitir.`,
        );
      }
      throw new BadRequestException('No active DIAN sales invoice resolution found');
    }

    // ── ClTec ANTES de mover el cursor ────────────────────────────────────────
    //
    // Copiado de `invoice-number-generator.ts:181-201`, que lo aprendió caro: el
    // 14/08/2026 una clave técnica de 38 caracteres hizo rechazar una factura
    // real por «CUFE mal calculado» y quemó un consecutivo autorizado que no se
    // recupera. Comprobarlo aquí —bajo el candado consultivo que ya serializa la
    // asignación y ANTES del `updateMany`— es la diferencia entre un error
    // barato y un número perdido.
    //
    // Se valida por la BÓVEDA y no por la columna plana, porque `reveal()`
    // prefiere la cifrada y es esa la que después se hashea: una fila con la
    // plana corregida y la cifrada rancia pasaría con 40 hex impecables y
    // firmaría con la vieja.
    // Las notas se firman con el PIN del software (CUDE), no con la ClTec de la
    // resolución: la serie interna de notas no la tiene.
    const technical_key = normalizeTechnicalKey(
      this.technicalKeyVault.reveal(resolution),
    );
    if (!isNote && !isWellFormedTechnicalKey(technical_key)) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_RESOLUTION_011,
        `La resolución ${resolution.prefix}${resolution.resolution_number} de la plataforma no tiene una clave técnica (ClTec) utilizable: ` +
          `${technical_key.length === 0 ? 'está vacía' : `tiene ${technical_key.length} caracteres`} y la DIAN la emite de ` +
          `${TECHNICAL_KEY_LENGTHS_LABEL} en hexadecimal. Corrígela antes de emitir: con una clave equivocada la DIAN rechaza la ` +
          'factura por CUFE mal calculado y el consecutivo autorizado que gasta no se recupera. No se asignó numeración.',
        {
          resolution_id: resolution.id,
          document_type: 'sales_invoice',
          technical_key_length: technical_key.length,
          expected_lengths: [...TECHNICAL_KEY_LENGTHS],
        },
      );
    }

    // ── Suelo del rango autorizado ────────────────────────────────────────────
    //
    // `{ increment: 1 }` a ciegas sobre una resolución cuyo `current_number`
    // derivó a 0 emite el número 1: fuera del rango que la DIAN autorizó, y la
    // DIAN los rechaza todos, uno por uno. Con el suelo aplicado, el primer
    // número de una resolución nueva o derivada es exactamente `range_from`.
    //
    // La asignación pasa a ser ABSOLUTA (`cursor + 1`) y no incremental, porque
    // lo que tiene que aterrizar es el valor ya nivelado. Es seguro bajo el
    // candado consultivo: ninguna asignación concurrente cabe entre la lectura y
    // esta escritura. Espejo de `invoice-number-generator.ts:203-232`.
    const floor = resolution.range_from - 1;
    const cursor =
      resolution.current_number < floor ? floor : resolution.current_number;

    if (cursor !== resolution.current_number) {
      this.logger.warn(
        `Resolución de plataforma #${resolution.id}: el cursor ${resolution.current_number} estaba por debajo de su suelo ` +
          `autorizado ${floor}; se asigna desde ${resolution.range_from} en vez de emitir numeración fuera de rango`,
      );
    }

    const updatedCount = await tx.invoice_resolutions.updateMany({
      where: {
        id: resolution.id,
        current_number: { lt: resolution.range_to },
      },
      data: { current_number: cursor + 1 },
    });
    if (updatedCount.count !== 1) {
      throw new BadRequestException('DIAN invoice resolution is exhausted');
    }

    const updated = await tx.invoice_resolutions.findUnique({
      where: { id: resolution.id },
    });
    return {
      invoice_number: `${updated.prefix}${updated.current_number}`,
      resolution_id: updated.id,
      // La fila RECARGADA, la misma cuyo `current_number` se acaba de consumir, para
      // que la autorización declarada sea la de la resolución que dio el número.
      resolution: updated as PlatformInvoiceResolution,
    };
  }

  /**
   * Fields DIAN needs from the adquiriente that Vendix cannot invent. Returns
   * the list of what is missing (empty = complete) so the caller can name them
   * to whoever has to fix them, instead of failing with an opaque rejection
   * hours later.
   *
   * `person_type` and `document_type` are NOT required: the UBL builder derives
   * both from the NIT when absent, and that derivation is correct for the only
   * two shapes a paying organization can take.
   */
  private missingCustomerFiscalData(
    invoice: SubscriptionInvoiceForFiscal,
  ): string[] {
    return this.missingAcquirerData(invoice.store_subscription.store.organizations);
  }

  private missingAcquirerData(org: AcquirerOrganization | null): string[] {
    const missing: string[] = [];
    if (!org) return ['organization'];

    const { number, dv } = this.splitCustomerNit(org);
    if (!number) missing.push('tax_id');
    // A NIT without its DV cannot fill CompanyID/@schemeID. Other document
    // types (CC, CE) legitimately have no DV, so only demand it for NIT.
    // `dv` covers the persisted column, the inline `900123456-8` form, and the
    // derived checksum — all three are equally valid sources.
    const documentType = org.document_type ?? (org.tax_id ? '31' : null);
    if (documentType === '31' && !dv) {
      missing.push('verification_digit');
    }
    if (!org.legal_name?.trim()) missing.push('legal_name');
    if (!org.email?.trim()) missing.push('email');

    // LA MISMA cascada que va a emitir. Se pregunta acá, ANTES de asignar el
    // consecutivo, porque un documento sin dirección de adquiriente lo quema
    // igual: la DIAN lo rechaza para un adquiriente con NIT.
    //
    // La cascada exige que la dirección sea EMITIBLE (`canEmitAddress`), y para
    // una dirección colombiana eso significa municipio de la lista DANE. No se
    // relaja: emitir es estricto —el papel se va con el cliente y no se
    // retracta—, al contrario de la LECTURA del perfil de checkout, que sí
    // devuelve la fila cruda para que el tenant complete lo que falta.
    if ((org.addresses?.length ?? 0) === 0) {
      missing.push('billing_address');
    } else if (!this.resolveCustomerAddress(org)) {
      // Hay direcciones, pero NINGUNA es emitible. Para una dirección
      // colombiana la única causa es el municipio DANE, que es también lo único
      // que el tenant puede corregir.
      missing.push('billing_address.municipality_code');
    }

    return missing;
  }

  /**
   * An organization as the buyer of a platform invoice, with the same identity
   * and address the subscription invoice declares. `missing` names what the
   * DIAN needs and is not on file; with anything missing there is no customer.
   */
  async organizationAsCustomer(organizationId: number): Promise<{
    customer: CreatePlatformInvoiceDto['customer'] | null;
    missing: string[];
  }> {
    const org = (await this.prisma.withoutScope().organizations.findUnique({
      where: { id: organizationId },
      select: ACQUIRER_ORGANIZATION_SELECT,
    })) as unknown as AcquirerOrganization | null;
    const missing = this.missingAcquirerData(org);
    if (!org || missing.length > 0) return { customer: null, missing };

    const { number, dv } = this.splitCustomerNit(org);
    const address = this.buildCustomerAddress(org);
    const documentType = org.document_type ?? '31';
    const isNit = documentType === '31' || documentType === 'NIT';
    return {
      missing,
      customer: {
        legal_name: org.legal_name!.trim(),
        tax_id: number!,
        tax_id_dv: isNit ? (dv ?? '') : '',
        email: org.email!.trim(),
        document_type: documentType,
        person_type:
          org.person_type === '1' || org.person_type === '2'
            ? org.person_type
            : isNit
              ? '1'
              : '2',
        tax_regime_code: org.tax_regime ?? '49',
        fiscal_responsibilities: org.fiscal_responsibilities?.length
          ? org.fiscal_responsibilities
          : ['R-99-PN'],
        address_line: address?.address_line,
        city: address?.city_name,
        city_code: address?.city_code,
        department_code: address?.department_code,
      },
    };
  }

  /** Whether Vendix itself declares to be responsible for VAT (RUT, box 53). */
  async platformIsVatResponsible(): Promise<boolean> {
    const { platform_organization_id } = await this.getSettings();
    if (!platform_organization_id) return false;
    const row = await this.prisma.withoutScope().organization_settings.findFirst({
      where: { organization_id: platform_organization_id },
      select: { settings: true },
    });
    const fiscalData = (row?.settings as { fiscal_data?: VatFiscalDataInput } | null)
      ?.fiscal_data;
    return resolveVatResponsibility(fiscalData).responsible;
  }

  /**
   * Dirección del ADQUIRIENTE por la cascada única de la emisión: direcciones
   * fiscales (`billing` / `legal`) primero, cualquier otra de la organización
   * después. Devuelve además de qué escalón salió.
   *
   * El TERCER escalón de la cascada se deja deliberadamente vacío
   * (`store_address: null`): el emisor de esta factura es Vendix, no el tenant,
   * así que el domicilio del emisor JAMÁS puede ser el respaldo de la dirección
   * del adquiriente. Rellenarlo declararía que la operación ocurrió en el
   * municipio de Vendix, que es exactamente la clase de dato inventado que la
   * cascada existe para evitar.
   *
   * `null` significa «no lo sé», y quien pregunte tiene que decirlo en voz alta
   * —ver `missingCustomerFiscalData`—, no rellenarlo.
   */
  private resolveCustomerAddress(
    org: SubscriptionInvoiceForFiscal['store_subscription']['store']['organizations'],
  ): ResolvedAcquirerAddress | null {
    const rows = org?.addresses ?? [];
    if (rows.length === 0) return null;

    const candidates: AcquirerAddressCandidate[] = rows.map((row) => ({
      type: row.type,
      address_line: [row.address_line1, row.address_line2]
        .filter(Boolean)
        .join(' '),
      city_code: row.municipality_code ?? undefined,
      city_name: row.city,
      // El departamento se DERIVA del municipio, que es su prefijo Divipola.
      // Resolverlo por nombre descartaría una fila con código bueno y
      // departamento mal escrito.
      department_code: row.municipality_code
        ? row.municipality_code.slice(0, 2)
        : undefined,
      department_name: row.state_province ?? undefined,
      country_code: row.country_code,
      postal_code: row.postal_code ?? undefined,
    }));

    return resolveAcquirerAddress({ candidates, store_address: null });
  }

  /**
   * Dirección del adquiriente que viaja en el payload, ya elegida por la
   * cascada y en la forma canónica de la emisión (`DianAddressFields`).
   *
   * Devuelve `undefined` cuando ninguna dirección es emitible: el proveedor omite
   * entonces el grupo entero en vez de emitir uno a medio llenar. En el camino
   * normal eso no llega a pasar —`missingCustomerFiscalData` ya frenó la emisión
   * antes de asignar el consecutivo—; este respaldo es para el llamador que
   * construya el payload sin pasar por esa compuerta (p. ej. el `request_hash`).
   *
   * El RESPALDO SE ANUNCIA. Un respaldo silencioso es lo que produjo el defecto
   * original en la emisión de tienda: el documento declaraba un municipio que
   * nadie había elegido y no había forma de saberlo hasta el cruce de la DIAN.
   * Acá se anuncia con la misma severidad y por la misma razón.
   *
   * El `type` NO viaja: el proveedor vuelve a correr la cascada sobre lo que
   * recibe y, sin `type`, la clasifica como fiscal — que es lo que significa una
   * dirección compuesta PARA ESTE documento (ver `classifyAcquirerAddressType`).
   * Mandarlo obligaría además a una búsqueda de direcciones por `users` que en el
   * riel de plataforma no aplica: el adquiriente es una organización.
   */
  private buildCustomerAddress(
    org: SubscriptionInvoiceForFiscal['store_subscription']['store']['organizations'],
  ): DianAddressFields | undefined {
    const resolved = this.resolveCustomerAddress(org);
    if (!resolved) return undefined;
    if (resolved.source !== 'fiscal') {
      this.logger.warn(
        `La organización ${org?.id ?? 'sin id'} no tiene dirección fiscal utilizable; ` +
          `la factura de suscripción declarará la dirección de origen «${resolved.source}» ` +
          `(municipio ${resolved.address.city_code ?? 'sin código'} — ${
            resolved.address.city_name ?? 'sin nombre'
          }).`,
      );
    }
    return resolved.address;
  }

  private buildProviderData(
    invoice: SubscriptionInvoiceForFiscal,
    fiscalNumber: string,
    resolution: PlatformInvoiceResolution,
  ): ProviderInvoiceData {
    // Fecha de firma. La DIAN exige que la fecha del documento sea igual a la
    // fecha de firma, no a la fecha de creación de la factura SaaS. Una factura
    // creada en mayo y pagada en agosto se firma hoy, con `issue_date` de hoy.
    // El periodo del servicio facturado viaja en `invoice_period` (más abajo)
    // y se conserva en la línea, no en el header.
    const issuedAt = new Date();
    const org = invoice.store_subscription.store.organizations;

    // Las dos fechas se resuelven UNA vez y en la zona del obligado a facturar
    // (Vendix), porque la forma de pago se decide comparándolas: `'2'` crédito
    // cuando el vencimiento es posterior a la emisión.
    const issueDate = localDateString(issuedAt, PLATFORM_TIMEZONE);
    const dueDate = localDateString(invoice.due_at, PLATFORM_TIMEZONE);

    // DESCUENTO A NIVEL DE DOCUMENTO — única lectura válida del crédito por
    // cambio a plan inferior. Antes estaba fijado en `'0.00'`, así que el crédito
    // sólo existía como línea negativa: la DIAN recompone bruto, base y total
    // desde las líneas, y una línea negativa descuadra los tres (DAU02 / DAU04 /
    // DAU06). Acá alimenta el `cac:AllowanceCharge` de documento.
    const resolvedDiscount = resolveSubscriptionDocumentDiscount(
      invoice.metadata,
    );

    // IVA REAL (S13): la tarifa la fijó `issueInvoice` en la línea persistida
    // (`vat_excluded: false` + `tax_rate_pct`). Sin tarifa la factura sigue
    // EXCLUIDA y todo lo que sigue es idéntico a antes.
    const vatRatePct = this.resolveDeclaredVatRate(invoice);
    const taxed = vatRatePct !== null;

    // Con IVA, el crédito por cambio de plan baja a las LÍNEAS: la base gravable
    // que la DIAN recompone es `cbc:LineExtensionAmount` de cada línea (FAX07),
    // y `issueInvoice` grava el subtotal NETO del crédito. Un descuento de
    // documento dejaría la base en el bruto y el IVA no cuadraría.
    const documentDiscount = taxed ? '0.00' : resolvedDiscount;
    const items = this.buildProviderItems(
      invoice,
      resolvedDiscount,
      vatRatePct,
    );

    // El importe de impuestos de la CABECERA se deriva de las filas declaradas,
    // no de la columna: si las dos discreparan, el documento diría en el total
    // legal algo distinto de lo que desglosa. Con el servicio excluido ambas son
    // cero, y el cero queda EXPLICADO por la leyenda de `notes`.
    const taxes = this.buildTaxRows(invoice, items, vatRatePct);
    const taxTotal = this.money(
      taxes.reduce(
        (acc, row) => acc.plus(new Prisma.Decimal(row.tax_amount)),
        DECIMAL_ZERO,
      ),
    );

    // BRUTO DECLARADO: la misma función con la que el emisor calculará
    // `cbc:LineExtensionAmount` y el `ValFac` del CUFE, para que la cabecera de
    // este payload no pueda diferir de lo que el XML publique.
    const grossAmount = dianLineExtensionTotal(items);
    this.warnIfDocumentTotalDoesNotClose(
      invoice,
      grossAmount,
      taxTotal,
      documentDiscount,
    );

    return {
      invoice_number: fiscalNumber,
      invoice_type: 'sales_invoice',
      // The platform is the DIAN obligado here, so its own timezone governs:
      // date and offset must come from the same tz-aware conversion, never from
      // a UTC clock with an offset appended (that names a different instant and
      // silently rolls the day between 00:00Z and the offset).
      issue_date: issueDate,
      issue_time: localTimeString(issuedAt, PLATFORM_TIMEZONE),
      due_date: dueDate,
      /**
       * PERÍODO REALMENTE FACTURADO. Sin este campo el builder derivaba el grupo
       * `cac:InvoicePeriod` de `issue_date` → `due_date`, o sea publicaba
       * «emisión → vencimiento (+7 d)»: en una factura de ciclo mensual eso
       * declara un mes de servicio de siete días. Las dos fechas se resuelven en
       * la zona del obligado, no con el reloj del proceso.
       */
      invoice_period: {
        start_date: localDateString(invoice.period_start, PLATFORM_TIMEZONE),
        end_date: localDateString(invoice.period_end, PLATFORM_TIMEZONE),
      },
      customer_name: org?.legal_name ?? org?.name ?? invoice.store_subscription.store.name,
      // NOT onlyDigits: most rows store the NIT with the DV inline, and
      // concatenating them yields a document number that belongs to nobody.
      customer_tax_id: org ? this.splitCustomerNit(org).number : undefined,
      // El BRUTO de las líneas, no `subscription_invoices.subtotal` —que ya viene
      // NETO del crédito—. Es la cifra que el documento declara como
      // `TaxExclusiveAmount`, y publicar acá la neta contra líneas brutas dejaba
      // el payload contradiciéndose consigo mismo.
      subtotal_amount: grossAmount,
      discount_amount: documentDiscount,
      tax_amount: taxTotal,
      withholding_amount: '0.00',
      total_amount: this.money(invoice.total),
      currency: invoice.currency,
      items,
      // Arreglo VACÍO, nunca una fila al 0 %: el servicio está EXCLUIDO del IVA,
      // y un ítem excluido no informa el grupo de impuestos (FAX01), mientras uno
      // EXENTO sí lo informa con `cbc:Percent` en 0,00. Ver `buildTaxRows`.
      taxes,
      // Trazabilidad + LEYENDA DE EXCLUSIÓN, compuestas por el contrato fiscal.
      // Antes sólo iba la trazabilidad: un IVA en cero sin leyenda no distingue
      // «excluido por ley» de «se olvidó calcularlo».
      // Con IVA la leyenda de exclusión se omite: afirmaría lo contrario de lo
      // que el documento desglosa.
      notes: buildSubscriptionInvoiceNotes(invoice.invoice_number, {
        vatExcluded: !taxed,
      }),
      customer_email: org?.email ?? undefined,
      customer_address: this.buildCustomerAddress(org),
      // Read the adquiriente's real fiscal identity. The previous code inferred
      // '31'/'13' from the mere presence of a tax_id and hardcoded regime '49',
      // which mislabels every responsable de IVA. Falling back only when the
      // field is genuinely absent keeps old rows transmitting as before.
      customer_document_type:
        org?.document_type ?? (org?.tax_id ? '31' : '13'),
      customer_verification_digit:
        (org?.document_type === '31' || org?.document_type === 'NIT') && org
          ? this.splitCustomerNit(org).dv
          : undefined,
      customer_person_type: org?.person_type ?? undefined,
      // `customer_regime` NO declara el régimen de IVA del adquiriente, pese al
      // nombre. Alimenta `normalizePartyAccountType`, que produce '1' o '2' para
      // `cbc:AdditionalAccountID` (Persona Jurídica / Natural) y decide por
      // `document_type` cuando el valor no es reconocible — así que con un NIT
      // (document_type '31') devuelve '1' tanto para '49' como para 'COMUN'.
      //
      // El régimen de IVA del adquiriente viaja por otro camino:
      // `cbc:TaxLevelCode`, que el builder construye desde
      // `customer_tax_responsibilities?.[0] || 'R-99-PN'` (ubl-common.builder.ts).
      // Ver también su nota: «The tax regime ('48'/'49') belongs in TaxLevelCode,
      // not here.»
      //
      // Por eso el default '49' no declara nada falso, y derivarlo con
      // `isVatResponsible` no cambiaría el XML: parecería un arreglo sin serlo.
      customer_regime: org?.tax_regime ?? '49',
      customer_tax_responsibilities: org?.fiscal_responsibilities?.length
        ? org.fiscal_responsibilities
        : undefined,
      // FORMA de pago — `cac:PaymentMeans/cbc:ID`. La factura de suscripción vence
      // a +7 días de la emisión, así que es una venta A CRÉDITO (`'2'`). Estaba
      // fijada en `'1'` (contado), que se contradecía con el `cbc:PaymentDueDate`
      // futuro que el propio documento publica.
      //
      // El vencimiento a crédito queda cubierto con `due_date`: el builder emite
      // `cac:PaymentMeans/cbc:PaymentDueDate` incondicionalmente, así que no hace
      // falta `cac:PaymentTerms` —ningún builder del repositorio lo emite—.
      payment_form: resolveSubscriptionPaymentForm(issueDate, dueDate),
      // MEDIO de pago — `cbc:PaymentMeansCode`, «con qué instrumento». Pago manual
      // ⇒ `'42'` consignación bancaria; Wompi y el resto ⇒ `'1'` instrumento no
      // definido, porque Wompi multiplexa tarjeta, PSE, Nequi y transferencia y el
      // instrumento concreto no se persiste.
      payment_means: resolveSubscriptionPaymentMeans(
        invoice.payments[0]?.payment_method,
      ),
      // Campo INERTE: ningún builder lo lee. Se conserva por trazabilidad interna
      // del payload; el instrumento que viaja al XML es `payment_means`.
      payment_method: invoice.payments[0]?.payment_method ?? 'subscription',
      order_reference: invoice.invoice_number,
      // LOS TRES CAMPOS DE NUMERACIÓN, que antes no viajaban.
      //
      // `technical_key` es obligatorio para la factura electrónica de venta: el
      // proveedor lanza sin ella (guarda de ClTec en `dian-direct.provider.ts`), así
      // que la emisión SaaS moría antes de llegar a la DIAN. `control` es el bloque
      // de autorización: sin su prefijo desaparece el lado derecho de FAB10a y la
      // DIAN rechaza en cascada por FAD05e, FAB24a y FAB27b.
      //
      // Los tres salen de la MISMA fila de resolución que consumió el consecutivo,
      // no de tres lecturas distintas, para que el número emitido y la autorización
      // declarada no puedan pertenecer a resoluciones diferentes.
      resolution_number: resolution.resolution_number ?? undefined,
      // Por la bóveda, no por la columna plana: es la MISMA lectura que hace
      // `invoice-flow.service.ts` al hashear el CUFE. Leer aquí la plana y allá
      // la cifrada es cómo se llega a que el documento se firme con una clave
      // y se declare con otra.
      technical_key: this.technicalKeyVault.reveal(resolution) ?? undefined,
      control: resolveInvoiceControl(resolution, PLATFORM_TIMEZONE, issuedAt, {
        resolution_id: resolution.id,
        document_type: resolution.document_type,
      }),
    };
  }

  /**
   * Tributos que declara una factura de suscripción: NINGUNO.
   *
   * El servicio de computación en la nube está EXCLUIDO del impuesto sobre las
   * ventas por el artículo 476 numeral 21 del Estatuto Tributario (adicionado por
   * la Ley 1819 de 2016; DIAN Concepto Unificado 017056 de 2017 y Oficio 900930 de
   * 2022). La exclusión aplica al PROVEEDOR del servicio, y Vendix lo es.
   *
   * EXCLUIDO ≠ EXENTO. Un ítem excluido NO informa el grupo de impuestos (regla
   * FAX01, espejo CAX01); uno exento SÍ lo informa, con `cbc:Percent` en 0,00. Por
   * eso el arreglo va vacío en vez de llevar una fila de IVA al 0 %: la fila
   * afirmaría que la operación está gravada a tarifa cero, que es otra figura
   * jurídica. Quien DICE por qué no hay impuesto es la leyenda de `notes`.
   *
   * EXCEPCIÓN — PLAN GRAVADO (S13). Cuando el plan tiene `tax_rate_pct > 0`,
   * `issueInvoice` persiste la línea con `vat_excluded: false` y su tarifa, y
   * cobra el IVA en `tax_amount`/`total`. Entonces se declara UNA fila de IVA
   * (esquema 01) cuya base y cuota son la suma de las líneas gravadas, para que
   * la cabecera cuadre con lo que desglosan las líneas (FAS07 / FAX07).
   *
   * Sin tarifa, un `tax_amount` distinto de cero es un dato inconsistente: se
   * avisa en vez de dejarlo caer en silencio.
   */
  private buildTaxRows(
    invoice: SubscriptionInvoiceForFiscal,
    items: UblDocumentLine[] = [],
    vatRatePct: Prisma.Decimal | null = null,
  ): ProviderInvoiceTax[] {
    if (vatRatePct) {
      const taxedLines = items.filter((line) => line.omit_tax_total === false);
      const taxable = taxedLines.reduce(
        (acc, line) => acc.plus(new Prisma.Decimal(dianLineExtension(line))),
        DECIMAL_ZERO,
      );
      const taxAmount = taxedLines.reduce(
        (acc, line) => acc.plus(new Prisma.Decimal(line.tax_amount)),
        DECIMAL_ZERO,
      );
      return [
        {
          tax_name: 'IVA',
          tax_type: 'iva',
          tax_rate: vatRatePct.toFixed(2),
          taxable_amount: this.money(taxable),
          tax_amount: this.money(taxAmount),
        },
      ];
    }
    const tax = new Prisma.Decimal(invoice.tax_amount ?? 0);
    if (tax.greaterThan(DECIMAL_ZERO)) {
      this.logger.warn(
        `La factura SaaS ${invoice.invoice_number} trae tax_amount=${tax.toFixed(2)} ` +
          'pero el servicio de suscripción está excluido del IVA (art. 476 num. 21 ET). ' +
          'No se declara ningún tributo; revisa el origen antes de transmitir.',
      );
    }
    return [];
  }

  /**
   * Líneas que el documento declara, en la forma que consume el emisor.
   *
   * REGLA CRÍTICA — CIERRA EL DOBLE DESCUENTO. Se descarta toda línea cuyo importe
   * sea menor o igual a cero. Las facturas emitidas ANTES del contrato fiscal
   * traen el crédito por cambio de plan DOS veces: como línea negativa y como
   * `metadata.credit_applied`. Declarar las dos resta el crédito dos veces —el
   * bruto que la DIAN recompone desde las líneas ya viene neto y encima se le
   * aplica el `AllowanceCharge` de documento— y el documento se rechaza por DAU06.
   *
   * Con la regla, los dos formatos convergen en la misma aritmética:
   * `Σ líneas positivas − descuento_de_documento = total` persistido.
   */
  private buildProviderItems(
    invoice: SubscriptionInvoiceForFiscal,
    documentDiscount: string,
    vatRatePct: Prisma.Decimal | null = null,
  ): UblDocumentLine[] {
    const plan = invoice.store_subscription.plan;
    const declared: UblDocumentLine[] = [];

    for (const item of this.readPersistedLineItems(invoice.line_items)) {
      const line = this.buildProviderItem(item, invoice);
      if (line) declared.push(line);
    }
    if (declared.length > 0) {
      if (vatRatePct) {
        this.applyVatToLines(declared, documentDiscount, vatRatePct);
      }
      return declared;
    }

    // RESPALDO: la factura no tiene ninguna línea declarable (JSON vacío, o sólo
    // la línea negativa del crédito). Se declara UNA línea por el BRUTO —el total
    // persistido SIN impuesto MÁS el descuento— para que el `AllowanceCharge` de
    // documento tenga sobre qué aplicarse y el total legal siga cerrando en
    // `total`. Publicar acá el neto restaría el crédito por segunda vez. Con
    // `tax_amount` en cero (todo plan sin tarifa) la cifra es la de siempre.
    const gross = new Prisma.Decimal(invoice.total)
      .minus(invoice.tax_amount ?? 0)
      .plus(documentDiscount);
    return [
      {
        description: buildSubscriptionLineDescription({
          planName: plan?.name ?? plan?.code ?? 'Vendix',
          billingCycle: plan?.billing_cycle,
          periodStart: invoice.period_start,
          periodEnd: invoice.period_end,
          prorated: this.isProratedInvoice(invoice.metadata),
        }),
        quantity: '1',
        unit_price: this.money(gross),
        discount_amount: '0.00',
        tax_amount: '0.00',
        total_amount: this.money(gross),
        item_code: buildSubscriptionItemCode(plan?.code),
        unit_code: dianUnitCodeForBillingCycle(plan?.billing_cycle),
        omit_tax_total: true,
      },
    ];
  }

  /**
   * Una línea persistida traducida a línea del documento, o `null` cuando no debe
   * declararse.
   *
   * `item_code` y `unit_code` PREFIEREN lo que trae la línea; los helpers del
   * contrato son el respaldo para las facturas emitidas antes de que esos campos
   * existieran. La descripción llega ya en español desde el origen y no se
   * reconstruye: el respaldo sólo actúa si viene vacía.
   */
  private buildProviderItem(
    item: Partial<InvoiceLineItem>,
    invoice: SubscriptionInvoiceForFiscal,
  ): UblDocumentLine | null {
    const plan = invoice.store_subscription.plan;
    const quantity =
      this.decimalOrNull(item.quantity) ?? new Prisma.Decimal(1);
    const unitPrice = this.decimalOrNull(item.unit_price);
    const total =
      this.decimalOrNull(item.total) ?? unitPrice?.times(quantity) ?? null;

    // REGLA CRÍTICA: la línea negativa del crédito (y cualquier línea en cero) no
    // se declara. Una línea cuyo importe no se puede leer tampoco: declararla con
    // el total de la factura, como se hacía, publica el documento entero sobre una
    // línea cuyo importe se desconoce.
    if (!total || total.lessThanOrEqualTo(DECIMAL_ZERO)) return null;

    const declaredPrice =
      unitPrice ?? (quantity.isZero() ? total : total.div(quantity));

    return {
      description:
        (item.description ?? '').trim() ||
        buildSubscriptionLineDescription({
          planName: plan?.name ?? plan?.code ?? 'Vendix',
          billingCycle: item.meta?.billing_cycle ?? plan?.billing_cycle,
          periodStart: invoice.period_start,
          periodEnd: invoice.period_end,
          prorated: item.meta?.prorated,
        }),
      quantity: quantity.toString(),
      unit_price: this.money(declaredPrice),
      // El descuento de esta factura es de DOCUMENTO, no de línea: repetirlo acá
      // lo restaría dos veces (`documentDiscount` = descuento declarado − Σ
      // descuentos de línea).
      discount_amount: '0.00',
      tax_amount: '0.00',
      total_amount: this.money(total),
      // Código de catálogo estable por plan (`schemeID="999"`). Sin él el XML
      // publica el NÚMERO DE LÍNEA como identificación del ítem.
      item_code: item.item_code?.trim() || buildSubscriptionItemCode(plan?.code),
      // Unidad que califica la cantidad: mes `LUN`, año `ANA`. NO son `MON`/`ANN`
      // —la DIAN publicó la lista UN/ECE con los códigos traducidos y su validador
      // compara la lista corrompida—; `toDianUnitCode` degradaría esos dos a `EA`
      // en silencio y la línea declararía «1 unidad».
      unit_code:
        item.unit_code?.trim() ||
        dianUnitCodeForBillingCycle(item.meta?.billing_cycle ?? plan?.billing_cycle),
      // Toda línea de suscripción está EXCLUIDA del IVA, así que NO emite el grupo
      // `cac:TaxTotal` de línea (FAX01).
      //
      // El respaldo es `true` y no `false` a propósito: las facturas emitidas antes
      // de este contrato no traen la bandera, y su ausencia significa «se emitió
      // antes de que el dato existiera», no «grava». Emitir el grupo en cero
      // afirmaría un ítem EXENTO, que es otra figura. Sólo una línea que declare
      // explícitamente `vat_excluded: false` volvería a informarlo.
      omit_tax_total: item.vat_excluded !== false,
    };
  }

  /**
   * Tarifa de IVA que la factura declara, o `null` si está EXCLUIDA.
   *
   * Sale de la línea persistida, no del plan: el plan puede cambiar de tarifa
   * después de emitida la factura, y reenviar un documento viejo no puede
   * cambiar su impuesto. Sólo cuenta una línea declarable (importe > 0) que diga
   * explícitamente `vat_excluded: false` con una tarifa legible y positiva.
   */
  private resolveDeclaredVatRate(
    invoice: SubscriptionInvoiceForFiscal,
  ): Prisma.Decimal | null {
    const rates = new Map<string, Prisma.Decimal>();
    for (const item of this.readPersistedLineItems(invoice.line_items)) {
      if (item.vat_excluded !== false) continue;
      const total =
        this.decimalOrNull(item.total) ??
        this.decimalOrNull(item.unit_price)?.times(
          this.decimalOrNull(item.quantity) ?? 1,
        ) ??
        null;
      if (!total || total.lessThanOrEqualTo(DECIMAL_ZERO)) continue;
      const rate = this.decimalOrNull(item.tax_rate_pct);
      if (rate && rate.greaterThan(DECIMAL_ZERO)) {
        rates.set(rate.toFixed(2), rate);
      }
    }
    if (rates.size > 1) {
      this.logger.warn(
        `La factura SaaS ${invoice.invoice_number} trae líneas con tarifas de IVA ` +
          `distintas (${[...rates.keys()].join(', ')}); se declara la primera.`,
      );
    }
    return rates.values().next().value ?? null;
  }

  /**
   * Grava las líneas declaradas a `vatRatePct` (muta en sitio).
   *
   * 1. El crédito por cambio de plan (descuento de documento) se reparte como
   *    descuento de LÍNEA, proporcional a su importe y con el residuo en la
   *    última. Así `cbc:LineExtensionAmount` —la base que la DIAN recompone—
   *    es el subtotal NETO, que es lo que `issueInvoice` gravó.
   * 2. Cada línea con `omit_tax_total: false` declara `tax_amount =
   *    neto × tarifa`, con el mismo redondeo de dinero que `issueInvoice`
   *    (2 decimales, ROUND_HALF_EVEN), y `total_amount = neto + IVA`.
   *
   * La línea hereda el tributo de la cabecera (una sola fila de IVA), el camino
   * del documento de tributo único en `UblCommonBuilder.buildLineTaxTotal`.
   */
  private applyVatToLines(
    lines: UblDocumentLine[],
    documentDiscount: string,
    vatRatePct: Prisma.Decimal,
  ): void {
    const discount = new Prisma.Decimal(documentDiscount || 0);
    const grossTotal = lines.reduce(
      (acc, line) => acc.plus(new Prisma.Decimal(dianLineExtension(line))),
      DECIMAL_ZERO,
    );
    let allocated = DECIMAL_ZERO;
    lines.forEach((line, index) => {
      const lineGross = new Prisma.Decimal(dianLineExtension(line));
      if (discount.greaterThan(DECIMAL_ZERO) && grossTotal.greaterThan(DECIMAL_ZERO)) {
        const share =
          index === lines.length - 1
            ? discount.minus(allocated)
            : discount
                .times(lineGross)
                .dividedBy(grossTotal)
                .toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN);
        allocated = allocated.plus(share);
        line.discount_amount = this.money(share);
      }
      const net = new Prisma.Decimal(dianLineExtension(line));
      if (line.omit_tax_total !== false) {
        line.total_amount = this.money(net);
        return;
      }
      const tax = net
        .times(vatRatePct)
        .dividedBy(100)
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_EVEN);
      line.tax_amount = this.money(tax);
      line.total_amount = this.money(net.plus(tax));
    });
  }

  /**
   * `subscription_invoices.line_items` leído como lo que promete ser.
   *
   * Es JSON sin tipar en la base, así que el tipo es una PROMESA de forma y no una
   * garantía del motor: cada campo se lee después con guardas. El cast vive UNA
   * vez y acá —igual que en el emisor de la factura y en el PDF— en vez de
   * repartirse como `Record<string, any>` por todo el armado del payload.
   */
  private readPersistedLineItems(
    value: Prisma.JsonValue,
  ): Array<Partial<InvoiceLineItem>> {
    if (!Array.isArray(value)) return [];
    return value.filter(
      (entry): entry is Prisma.JsonObject =>
        !!entry && typeof entry === 'object' && !Array.isArray(entry),
    ) as unknown as Array<Partial<InvoiceLineItem>>;
  }

  /**
   * `metadata.prorated`, con guardas. Sólo alimenta el respaldo de la descripción:
   * una factura de prorrateo descrita como ciclo completo declararía un período de
   * servicio que no se prestó.
   */
  private isProratedInvoice(metadata: Prisma.JsonValue): boolean {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
      return false;
    }
    return (
      (metadata as Record<keyof SubscriptionInvoiceMetadata, unknown>)
        .prorated === true
    );
  }

  /**
   * `Prisma.Decimal` de un valor del JSON, o `null` si no es un número legible.
   *
   * Devolver `null` en vez de cero es deliberado: un cero silencioso convierte un
   * dato ilegible en un importe válido, y el importe de una línea es justo lo que
   * la DIAN recompone.
   */
  private decimalOrNull(value: unknown): Prisma.Decimal | null {
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    try {
      const decimal = new Prisma.Decimal(value);
      return decimal.isFinite() ? decimal : null;
    } catch {
      return null;
    }
  }

  /**
   * Comprueba el cierre aritmético que la DIAN recompone:
   * `Σ líneas + impuestos − descuento de documento = total`.
   *
   * No lanza. La emisión ya tiene una red DURA aguas abajo —el proveedor recomputa
   * el CUFE contra el XML y aborta antes de firmar si el `PayableAmount` no coincide
   * con el total hasheado—, y lanzar acá rompería la confirmación del pago que
   * dispara la emisión automática. Lo que aporta esta comprobación es NOMBRAR las
   * dos cifras y el descuento en el log, porque el rechazo aguas abajo dice que no
   * cuadra pero no de dónde salió cada número.
   */
  private warnIfDocumentTotalDoesNotClose(
    invoice: SubscriptionInvoiceForFiscal,
    grossAmount: string,
    taxTotal: string,
    documentDiscount: string,
  ): void {
    const declared = new Prisma.Decimal(grossAmount)
      .plus(taxTotal)
      .minus(documentDiscount);
    const persisted = new Prisma.Decimal(this.money(invoice.total));
    if (declared.equals(persisted)) return;
    this.logger.warn(
      `La factura SaaS ${invoice.invoice_number} no cierra: las líneas declaradas suman ` +
        `${grossAmount} + ${taxTotal} de impuestos − ${documentDiscount} de descuento = ` +
        `${declared.toFixed(2)}, y el total persistido es ${persisted.toFixed(2)}. ` +
        'La DIAN recompone el total desde las líneas, así que el documento se rechazaría.',
    );
  }

  /**
   * Marca la transmisión como enviada, PERO sólo si todavía puede enviarse.
   *
   * Era un `update` plano: escribía `submitted` sobre cualquier estado, incluido
   * `accepted`. Dos emisiones concurrentes sobre la misma factura —el cron
   * automático y un reintento manual, por ejemplo— dejaban la segunda pisando el
   * `accepted` de la primera, y a partir de ahí la factura ya aceptada por la
   * DIAN figuraba como en vuelo: se reintenta, se vuelve a enviar el mismo CUFE
   * y se pierde la única marca que decía «esto ya está bien».
   *
   * `updateMany` con `notIn` + verificación del `count` convierte la escritura en
   * una comprobación: si nadie cambió nada, es que la transmisión ya estaba en un
   * estado terminal y quien llamó tiene que enterarse, no seguir. Espejo de
   * `fiscal-transmission-ledger.service.ts:121-141`, que es donde el carril de
   * tiendas resolvió lo mismo.
   */
  private async markSubmitted(transmissionId: number): Promise<void> {
    const updated = await this.prisma
      .withoutScope()
      .fiscal_transmissions.updateMany({
        where: {
          id: transmissionId,
          transmission_status: { notIn: ['accepted', 'cancelled'] },
        },
        data: {
          transmission_status: 'submitted',
          sent_at: new Date(),
          updated_at: new Date(),
        },
      });

    if (updated.count === 1) return;

    // Cero filas: o la transmisión no existe, o ya es terminal. Se relee para
    // decirlo con precisión — «no se pudo marcar» sin el estado obliga a abrir la
    // base de datos para entender qué pasó.
    const current = await this.prisma
      .withoutScope()
      .fiscal_transmissions.findUnique({
        where: { id: transmissionId },
        select: { transmission_status: true },
      });

    throw new VendixHttpException(
      ErrorCodes.SUBSCRIPTION_FISCAL_001,
      current
        ? `La transmisión ${transmissionId} ya está en estado «${current.transmission_status}» y no se puede volver a enviar. ` +
          'Una transmisión aceptada por la DIAN no se reenvía: emite una nota crédito si hay que corregirla.'
        : `La transmisión ${transmissionId} no existe.`,
      {
        transmission_id: transmissionId,
        transmission_status: current?.transmission_status ?? null,
      },
    );
  }

  private async markAccepted(
    transmissionId: number,
    response: ProviderResponse,
  ): Promise<void> {
    const updated = await this.prisma.withoutScope().fiscal_transmissions.update({
      where: { id: transmissionId },
      data: {
        transmission_status: 'accepted',
        dian_status: 'accepted',
        accounting_status: 'provisional',
        tracking_id: response.tracking_id,
        cufe: response.cufe,
        // Las notas (crédito/débito) devuelven CUDE; en una factura es undefined.
        cude: response.cude,
        qr_code: response.qr_code,
        xml_document: response.xml_document,
        pdf_url: response.pdf_url,
        xml_hash: response.xml_document ? this.hash(response.xml_document) : undefined,
        provider_response: response.provider_data ?? response,
        accepted_at: new Date(),
        updated_at: new Date(),
      },
    });
    await this.createEvidences(updated, response);
    await this.emitInvoiceAccepted(updated);
    if (PLATFORM_NOTE_SOURCE_TYPES.includes(updated.source_type)) {
      // Nota aceptada: el listener de entrega la envía al cliente de la factura.
      this.eventEmitter.emit('platform_note.accepted', {
        transmission_id: updated.id,
      });
    }
  }

  /**
   * Emite `invoice.accepted` para que `AccountingEventsListener` genere el
   * asiento contable de la factura de plataforma. El contrato del listener es
   * el mismo del riel tienda (DR CxC / CR revenue + tax_payable), solo que acá
   * `store_id` es undefined y `organization_id` es la organización plataforma
   * (id=1 hoy). El subflujo `invoicing` se rige por el área fiscal maestra del
   * mismo nombre, NO por `module_flows.accounting.*`, así que basta con que
   * `fiscal_status.invoicing.state` esté en ACTIVE/LOCKED.
   *
   * Total/subtotal/tax_amount vienen del snapshot `platform_invoice_snapshot`
   * que escribió `createEvidences` (escrito apenas arriba, en esta misma tx).
   * Si el snapshot no existe (algo falló aguas arriba) NO emitimos — un asiento
   * con totales en cero no representa la venta. El error se loguea: la factura
   * quedó aceptada por la DIAN, pero sin asiento; el caller debe enterarse.
   *
   * `counterpart_account_code` y `items[].account_code` son la regla de
   * precedencia del operador sobre el mapeo automático — se leen top-level del
   * metadata del snapshot. Si no están (campo aún no agregado al snapshot),
   * `AutoEntryService` cae al default 1305 / `invoice.validated.revenue`,
   * idéntico al riel tienda.
   */
  private async emitInvoiceAccepted(transmission: {
    id: number;
    organization_id: number;
    store_id: number | null;
    accounting_entity_id: number | null;
    document_number: string;
    created_by_user_id: number | null;
    /** Notes travel on the same event with their own `invoice_type`. */
    document_type?: string;
    source_type?: string;
    related_transmission_id?: number | null;
  }): Promise<void> {
    try {
      const snapshot = await this.persistence.loadInvoiceSnapshot(
        this.prisma.withoutScope(),
        transmission.id,
      );
      if (!snapshot) {
        this.logger.error(
          `Cannot emit invoice.accepted for platform transmission #${transmission.id}: ` +
            `no platform_invoice_snapshot evidence found. The DIAN accepted the invoice ` +
            `but no accounting entry will be posted.`,
        );
        return;
      }

      const counterpart_account_code =
        (snapshot as any).counterpart_account_code ?? null;

      const items = Array.isArray(snapshot.items) ? snapshot.items : [];
      const item_account_codes = items
        .map((it) => (it as any)?.account_code ?? null)
        .filter((c): c is string => typeof c === 'string');

      // El evento `invoice.accepted` trata el `withholding_breakdown` como
      // retención SUFRIDA (DR 1355xx, rebaja la CxC): sólo entra lo que el
      // adquiriente le retiene a la plataforma (`role='suffered'`). La
      // autorretención y cualquier otro rol no mueven la CxC. Una fila sin
      // clasificar (snapshot anterior a que se persistiera el tipo) no se puede
      // rutear a una cuenta y se omite, como el resto del snapshot legado.
      const withholding_breakdown = (
        Array.isArray(snapshot.withholdings) ? snapshot.withholdings : []
      )
        .filter(
          (w) =>
            (w as any)?.role === 'suffered' &&
            typeof (w as any)?.withholding_type === 'string' &&
            Number((w as any)?.amount) > 0,
        )
        .map((w: any) => ({
          withholding_type: w.withholding_type,
          concept_code: String(w.concept_code ?? w.concept_id ?? ''),
          concept_id: w.concept_id,
          rate: Number(w.rate),
          base: Number(w.base_amount),
          amount: Number(w.amount),
          role: 'suffered' as const,
          account_role: `withholding.suffered.${w.withholding_type}_receivable`,
          account_code: w.account_code ?? null,
        }));

      // Desglose TIPADO de impuestos (IVA → 2408, INC → 2436, ICA → 2412) que
      // `createPlatformInvoice` persiste en el snapshot. Snapshot anterior sin
      // desglose, o desglose que no suma el impuesto de cabecera: `undefined`
      // ⇒ comportamiento previo (todo a `invoice.validated.vat_payable`).
      const tax_breakdown = await this.loadPlatformTaxBreakdown(
        transmission.id,
        Number(snapshot.totals?.tax_amount ?? 0),
      );

      const noteType =
        transmission.document_type === 'credit_note' ||
        transmission.document_type === 'debit_note'
          ? transmission.document_type
          : null;
      // Subscription invoices are booked when they are PAID
      // (`accounting.saas_subscription_payment.succeeded` → `saas_revenue`).
      // Posting them again here would duplicate the revenue, so neither they
      // nor notes on them produce an `invoice.accepted` entry.
      const originSourceType =
        noteType && transmission.related_transmission_id
          ? (
              await this.prisma.withoutScope().fiscal_transmissions.findUnique({
                where: { id: transmission.related_transmission_id },
                select: { source_type: true },
              })
            )?.source_type
          : transmission.source_type;
      const skipAutoEntry = originSourceType === 'subscription_invoice';

      const payload = {
        invoice_id: transmission.id,
        // `invoice_id` is a fiscal_transmissions id: the accounting listener
        // posts against the platform entity and links back to this row.
        platform_transmission: true,
        ...(skipAutoEntry
          ? { skip_auto_entry: 'subscription_invoice_booked_on_payment' }
          : {}),
        // `AccountingEventsListener`: credit_note reverses income and VAT; a
        // debit_note is booked as an invoice (adds income and VAT).
        ...(noteType ? { invoice_type: noteType } : {}),
        invoice_number: transmission.document_number,
        organization_id: transmission.organization_id,
        store_id: transmission.store_id ?? undefined,
        accounting_entity_id: transmission.accounting_entity_id ?? undefined,
        subtotal_amount: Number(snapshot.totals?.subtotal ?? 0),
        tax_amount: Number(snapshot.totals?.tax_amount ?? 0),
        total_amount: Number(snapshot.totals?.total ?? 0),
        withholding_breakdown: withholding_breakdown.length > 0 ? withholding_breakdown : undefined,
        tax_breakdown,
        user_id: transmission.created_by_user_id ?? undefined,
        customer: snapshot.customer as { id: number; name?: string; tax_id?: string } | undefined,
        // Regla de precedencia: cuenta del operador > mapeo automático.
        counterpart_account_code,
        // Lista de cuentas de ingreso declaradas por línea (para asientos
        // multi-crédito). Vacío hoy = cae a `invoice.validated.revenue`.
        item_account_codes,
      };

      this.eventEmitter.emit('invoice.accepted', payload);
      this.logger.log(
        `Emitted invoice.accepted for platform transmission #${transmission.id} ` +
          `(invoice ${transmission.document_number}, ` +
          `subtotal=${payload.subtotal_amount} tax=${payload.tax_amount} ` +
          `total=${payload.total_amount}` +
          (counterpart_account_code ? `, counterpart=${counterpart_account_code}` : '') +
          `)`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to emit invoice.accepted for platform transmission #${transmission.id}: ` +
          `${(error as Error).message}`,
        (error as Error).stack,
      );
    }
  }

  /**
   * `tax_breakdown` del snapshot (filas `{tax_type, rate (fracción), base,
   * amount}`) → `TaxBreakdownItem[]` tipado por tributo. Se lee directo de la
   * evidencia porque `loadInvoiceSnapshot` no lo expone. Devuelve `undefined`
   * (⇒ asiento legado) si no hay desglose o no suma el impuesto de cabecera.
   */
  private async loadPlatformTaxBreakdown(
    transmissionId: number,
    headerTaxAmount: number,
  ): Promise<TaxBreakdownItem[] | undefined> {
    const row = await this.prisma.withoutScope().fiscal_evidences.findFirst({
      where: { fiscal_transmission_id: transmissionId, evidence_type: 'manual_support' },
      orderBy: { created_at: 'desc' },
      select: { metadata: true },
    });
    const meta = row?.metadata as Record<string, unknown> | null | undefined;
    const rows = meta && meta['kind'] === 'platform_invoice_snapshot' ? meta['tax_breakdown'] : null;
    if (!Array.isArray(rows) || rows.length === 0) return undefined;

    const byType = new Map<TaxFiscalTypeValue, number>();
    for (const r of rows as Array<Record<string, unknown>>) {
      const amount = Number(r?.['amount']);
      if (!Number.isFinite(amount) || amount < 0) return undefined;
      const raw = String(r?.['tax_type'] ?? '').toLowerCase();
      // Tipos con cuenta propia; el resto (ICUI…) cae a IVA como todo tipo sin tipar.
      const type: TaxFiscalTypeValue = raw === 'inc' || raw === 'ica' ? raw : 'iva';
      byType.set(type, (byType.get(type) ?? 0) + amount);
    }
    const items: TaxBreakdownItem[] = [...byType].map(([tax_type, tax_amount]) => ({
      tax_type,
      tax_amount: Math.round(tax_amount * 100) / 100,
    }));
    const sumCents = items.reduce((acc, i) => acc + Math.round(i.tax_amount * 100), 0);
    if (sumCents !== Math.round(headerTaxAmount * 100)) return undefined;
    return items;
  }

  private async markRejected(
    transmissionId: number,
    response: ProviderResponse,
  ): Promise<void> {
    await this.prisma.withoutScope().fiscal_transmissions.update({
      where: { id: transmissionId },
      data: {
        transmission_status: 'rejected',
        dian_status: 'rejected',
        accounting_status: 'blocked',
        tracking_id: response.tracking_id,
        cufe: response.cufe,
        cude: response.cude,
        qr_code: response.qr_code,
        xml_document: response.xml_document,
        pdf_url: response.pdf_url,
        provider_response: response.provider_data ?? response,
        error_message: response.message,
        rejected_at: new Date(),
        updated_at: new Date(),
      },
    });
  }

  private async markError(transmissionId: number, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    await this.prisma.withoutScope().fiscal_transmissions.update({
      where: { id: transmissionId },
      data: {
        transmission_status: 'error',
        dian_status: 'error',
        accounting_status: 'blocked',
        error_code: 'SUBSCRIPTION_FISCAL_ISSUE_FAILED',
        error_message: message,
        updated_at: new Date(),
      },
    });
  }

  private async createEvidences(transmission: any, response: ProviderResponse) {
    const values: any[] = [];
    if (response.xml_document) {
      values.push(this.evidence(transmission, 'xml_signed', response.xml_document));
    }
    if (response.pdf_url) {
      values.push(this.evidence(transmission, 'pdf', response.pdf_url));
    }
    if (response.qr_code) {
      values.push(this.evidence(transmission, 'qr', response.qr_code));
    }
    values.push(this.evidence(transmission, 'dian_response', response));
    await this.prisma.withoutScope().fiscal_evidences.createMany({
      data: values,
      skipDuplicates: true,
    });
  }

  private evidence(transmission: any, evidenceType: string, value: unknown) {
    return {
      organization_id: transmission.organization_id,
      store_id: transmission.store_id,
      accounting_entity_id: transmission.accounting_entity_id,
      fiscal_transmission_id: transmission.id,
      evidence_type: evidenceType,
      content_hash: this.hash(value),
      metadata: typeof value === 'string' ? { value } : (value as any),
      created_by_user_id: transmission.created_by_user_id,
    };
  }

  /**
   * Anexo Técnico 1.9 §11.2 requires amounts TRUNCATED to 2 decimals, not
   * rounded — `toFixed(2)` alone turns 1000.005 into '1000.01' and can diverge
   * a cent from the DIAN's own recomputation of the CUFE.
   */
  private money(value: Prisma.Decimal.Value | null | undefined): string {
    return dianAmount(value ?? 0);
  }

  private onlyDigits(value?: string | null): string | undefined {
    const digits = String(value ?? '').replace(/\D/g, '');
    return digits || undefined;
  }

  /**
   * Splits `organizations.tax_id` into the DIAN document number and its DV.
   *
   * Most rows store the NIT with the DV already inline (`800987654-3`) — every
   * organization with a NIT in dev does. Stripping non-digits would produce
   * `8009876543`, a ten-digit "NIT" that is not the company's, so the
   * adquiriente on the invoice would be a party that does not exist.
   *
   * The DV is always the derived one. It is a checksum of the number, so any
   * stored digit that disagrees is wrong — and some do: the dev seed holds
   * `800987654-3` while the modulo-11 DV of that NIT is 4. A mismatch is logged
   * rather than silently preferred, because it usually means the row's NIT was
   * typed by hand.
   */
  private splitCustomerNit(org: {
    tax_id: string | null;
    verification_digit: string | null;
  }): { number?: string; dv?: string } {
    const parsed = normalizeNit(org.tax_id);
    if (!parsed.number) return {};
    if (parsed.dv_mismatch) {
      this.logger.warn(
        `Acquirer NIT ${parsed.number} carries DV ${parsed.provided_dv} but its modulo-11 DV is ${parsed.dv}; using the derived one`,
      );
    }
    if (
      org.verification_digit &&
      org.verification_digit !== parsed.dv
    ) {
      this.logger.warn(
        `organizations.verification_digit (${org.verification_digit}) disagrees with the DV of NIT ${parsed.number} (${parsed.dv}); using the derived one`,
      );
    }
    return { number: parsed.number, dv: parsed.dv };
  }

  private hash(value: unknown): string {
    return createHash('sha256')
      .update(typeof value === 'string' ? value : JSON.stringify(value ?? {}))
      .digest('hex');
  }
}
