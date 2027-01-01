import { ORDER_REFERENCE_SELECT } from '../print-formats/lib/order-reference';
import { describeInvalidLineInput } from './utils/dian-money.util';
import {
  hasColombianPostalCode,
  lacksSupportPostalCode,
} from './utils/support-document-precheck.util';
import { projectFinancialAccountInvoice } from './utils/split-invoice-projection.util';
import {
  VENDOR_SUPPORT_DOCUMENT_ACCOUNT_RULE,
  assertChangedAccountCode,
  assertEntityAccountCode,
  firstCategoryAccountCode,
} from '../accounting/shared/entity-account-code';
import { assertAdjustmentFitsOriginal } from './support-documents/support-document-adjustment.util';
import {
  PracticedWithholdingLine,
  assertSupportWithholdingDeclared,
  assertWithholdingHasConcept,
  buildPracticedWithholdingLines,
  practicedWithholdingProblem,
  supportDocumentIva,
} from '../withholding-tax/practiced-withholding-lines';
import { packagingStockUnits } from '../products/services/weight-stock-units.util';
import { assertNoActiveFinancialSplit } from '../orders/shared/financial-split-policy';
import { isValuelessOrder } from '../orders/order-flow/order-action-policy.util';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { EventEmitter2 } from '@nestjs/event-emitter';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import {
  FiscalInvoiceThresholdService,
  POS_EQUIVALENT_DOCUMENT_UVT_LIMIT,
} from '@common/services/fiscal-invoice-threshold.service';
import { assertFiscalDateOpenForInvoicing } from '../accounting/fiscal-periods/fiscal-period-lifecycle.service';
import { VendixHttpException, ErrorCodes, FinancialSplitErrors } from 'src/common/errors';
import type { EmitReadinessFinding } from './invoice-flow/emit-readiness.contract';
import { exceptionToFinding } from './utils/exception-to-finding.util';
import {
  isNoteSourceEntityOfStore,
  isOrganizationFiscalMode,
} from './utils/current-fiscal-entity.util';
import { startRead } from '@common/utils/start-read.util';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { FiscalGateService } from '@common/services/fiscal-gate.service';
import {
  InvoiceEmissionGateService,
  emissionDocumentFor,
} from './services/invoice-emission-gate.service';
import { PlanEmissionDocument } from '../subscriptions/services/plan-emission-gate.service';
import { EmissionPendingItem } from '@common/services/fiscal-process-readiness.service';
import {
  CreateInvoiceDto,
  CreateInvoiceItemDto,
  CreateInvoiceTaxDto,
} from './dto/create-invoice.dto';
import { TaxFiscalType } from '../taxes/dto';
import { CreateCustomerDto } from '../customers/dto/create-customer.dto';
import { InvoiceAddressDto } from './dto/invoice-address.dto';
import { CustomersService } from '../customers/customers.service';
import { UpdateInvoiceDto } from './dto/update-invoice.dto';
import { CorrectRejectedInvoiceDto } from './dto/correct-rejected-invoice.dto';
import { DIAN_FINAL_CONSUMER_DOCUMENT_NUMBER } from './validators/customer-fiscal-identity.validator';
import { QueryInvoiceDto } from './dto/query-invoice.dto';
import {
  InvoiceNumberGenerator,
} from './utils/invoice-number-generator';
import { releaseDiscardedDocumentNumber } from './utils/invoice-number-recycle.util';
import {
  buildEstablishmentResolutionMissing,
  isEstablishmentDocumentType,
  resolveEstablishmentFilter,
} from './utils/establishment-resolution.util';
import {
  activeResolutionWhere,
  findStoreActiveResolution,
  resolveStoreNumberingScope,
  type StoreNumberingScope,
} from './utils/resolution-selection.util';
import { projectInternalSeries } from './utils/resolutions-in-use.util';
import { RESOLUTION_PUBLIC_SELECT } from './utils/technical-key.util';
import { InvoiceRetryQueueService } from './services/invoice-retry-queue.service';
import {
  CalculatedLine,
  CalculatedTax,
  DEFAULT_AIU_MINIMUM_PERCENT,
  InvoiceCalculatorAiuInput,
  InvoiceCalculatorResult,
  InvoiceCalculatorService,
  InvoiceCalculatorTaxInput,
  RETENTION_TAX_TYPES,
} from './services/invoice-calculator.service';
import { TrmService } from './services/trm.service';
import {
  DEFAULT_STORE_TIMEZONE,
  fiscalDayFilter,
  fiscalIssueDate,
  localDateString,
  resolveOrganizationTimezone,
  resolveStoreTimezone,
  resolveStoreTimezoneOrDefault,
} from '../../../common/utils/store-timezone.util';
import { resolveUneceUnitCode } from '../products/services/uom-uncefact.util';
import {
  DEFAULT_ECOMMERCE_AUTO_EMIT,
  DEFAULT_POS_AUTO_EMIT,
  DEFAULT_POS_DIAN_FAILURE_POLICY,
  EcommerceInvoicingSettings,
  PosInvoicingSettings,
} from '../settings/interfaces/store-settings.interface';
import { DIAN_INVOICE_OPERATION_TYPES } from './providers/dian-direct/constants/dian-document-types';
import {
  isMutualAgreementCash,
  isMutualAgreementCashInvoice,
  MUTUAL_AGREEMENT_CASH_MEANS,
  ORDER_PAYMENT_MEANS_INCLUDE,
  resolveOrderDianPaymentMeans,
} from '../payments/order-payment-means.contract';
import {
  blockingIssues,
  regimeFromTaxableBasis,
  resolveAiuTaxableBasis,
  validateInvoiceProfileConfig,
} from './profiles/invoice-profile-config.contract';
import type {
  AiuComponentsBasis,
  AiuTaxableBasis,
  AiuVatRegimeLiteral,
  InvoiceProfileConfig,
  ProfileAiuConfig,
} from './profiles/invoice-profile-config.contract';
import { buildProfileConfigException } from './profiles/invoice-profile-config.validator';
import { profileNotFound } from './profiles/profile-errors';
import { ProfileAccountingValidator } from './profiles/profile-accounting.validator';
import { WithholdingFlowService } from '../withholding-tax/withholding-flow.service';
import {
  buildWithholdingAccountRole,
  WithholdingLine,
  WithholdingTypeValue,
} from 'src/common/interfaces/withholding-breakdown.interface';
import {
  buildAiuNote,
  DIAN_AIU_NOTE_MAX_LENGTH,
  DIAN_AIU_NOTE_MIN_LENGTH,
  DIAN_AIU_NOTE_PREFIX,
} from './providers/dian-direct/xml/ubl-common.builder';
import { InvoiceWithholdingInputDto } from './dto/invoice-withholding-input.dto';
import {
  buildDeclaredAcquirer,
  checkoutNitPersonType,
  evaluateOrderHolder,
  isGuestCheckoutOrder,
  isCfOverridable,
} from './utils/order-acquirer-holder.util';
import { resolveAcquirerRail } from './validators/acquirer-rail.resolver';
import type { StoredTechnicalKey } from '../../../common/services/technical-key-vault.service';
import { CUSTOMER_FOR_INVOICE_SELECT } from './utils/customer-invoice-data.adapter';
import {
  INVOICE_TYPES_REQUIRING_ACQUIRER_EMAIL,
  assertManualAcquirerEmail,
} from './utils/acquirer-email.util';
import { normalizeNit } from '../../../common/utils/nit.util';
import {
  buildContractAiuDraft,
  ContractAiuDraft,
  ContractAiuSnapshot,
} from './contract-invoice';
import {
  contractAlreadyInvoiced,
  contractNotReadyForInvoice,
} from './contract-invoice.errors';
import {
  buildInvoiceItemCreateInput as buildInvoiceItemCreateInputPersistence,
  buildInvoiceTaxCreateInput as buildInvoiceTaxCreateInputPersistence,
  mixesExemptAndExcludedLines,
  needsPersistedLineTaxes as needsPersistedLineTaxesPersistence,
} from './utils/invoice-calculation-persistence.util';
// Impuesto TOTAL de una línea de orden, con su prioridad canónica
// (Σ `order_item_taxes` → escalar × `resolveLineUnits`). Definición ÚNICA
// compartida con mesas, pagos y remisiones: ver `createFromOrder`.
import { resolveOrderLineTaxTotal } from '../taxes/utils/final-price.util';
import { resolveCategoryTaxType } from '../shipping/utils/shipping-tax.util';
import {
  orderHasBillableInvoiceLines,
  projectOrderInvoiceLines,
  selectBillableOrderInvoiceLines,
} from './utils/order-invoice-lines.util';
import { ORDER_ROUTE_RETURNS } from '../dispatch-routes/utils/route-returned-units.util';
import {
  KEPT_LINE_REFUNDS,
  KEPT_SHIPPING_REFUNDS,
  keepUnrefundedOrderUnits,
} from './utils/order-kept-lines.util';
import { recordTriggerEvent } from '../workflows/engine/workflow-trigger.outbox';
// F-090 remediación (Agente E, 2026-09-27) — resuelve la tarifa real de una
// línea huérfana (población 3 de `aggregateOrderTaxes`) contra el catálogo
// del producto o contra un hermano real de la misma orden; nunca inventa.
import {
  buildSiblingTaxCandidates,
  extractProductTaxCandidates,
  resolveOrphanLineTax,
} from './utils/orphan-line-tax.util';

/**
 * Listing rows whose send/transmission state is an error or a pending send get
 * their `retry_status` resolved from invoice_retry_queue (batch, no N+1).
 */
/**
 * QUI-1114 — what a DIAN-rejected invoice accepts before being resent with the
 * same number (Rafael, option A). Shared by the generic PATCH refusal and the
 * frontend copy so both say the same thing.
 */
export const REJECTED_INVOICE_CORRECTION_SCOPE_MESSAGE =
  'La DIAN rechazó esta factura: antes de reenviarla con el mismo número solo puedes corregir el cliente, los códigos y las descripciones. Si necesitas cambiar cantidades, precios, descuentos o impuestos, anula la factura y vuelve a facturar.';

/**
 * QUI-1261 — un reembolso parcial deja el pago en `partially_refunded` (o en
 * `refunded` si agotó esa pierna), pero la venta sí se cobró con ese medio. El
 * contrato compartido solo mira `succeeded`: sin esto, una venta de contado con
 * un reembolso se declararía a crédito.
 */
const COLLECTED_PAYMENT_MEANS_INCLUDE = {
  ...ORDER_PAYMENT_MEANS_INCLUDE,
  where: { state: { in: ['succeeded', 'partially_refunded', 'refunded'] } },
} satisfies Prisma.orders$paymentsArgs;

const asCollected = <T extends { state?: string | null }>(
  payments: readonly T[] | null | undefined,
) =>
  (payments ?? []).map((payment) =>
    ['partially_refunded', 'refunded'].includes(String(payment.state))
      ? { ...payment, state: 'succeeded' }
      : payment,
  );

const RETRY_ELIGIBLE_SEND_STATUSES = ['pending', 'sending', 'sent_error'];
const RETRY_ELIGIBLE_TRANSMISSION_STATUSES = [
  'queued',
  'signing',
  'signed',
  'submitted',
  'rejected',
  'error',
];

// `RESOLUTION_PUBLIC_SELECT` (proyección pública de `invoice_resolutions`,
// SIN `technical_key`/`technical_key_encrypted`/`technical_key_fingerprint`)
// se importa de `./utils/technical-key.util` en vez de declararse aquí (E.9,
// 2026-08-25). Estaba declarada dos veces —ésta y la de `technical-key.util.ts:60`,
// que ya la exporta y ya documenta el porqué de cada columna excluida—,
// idénticas hoy campo por campo pero sin nada que lo garantizara: el mismo
// patrón de espejo a mano que este plan corrige en otros lados. Un solo
// sitio, un solo criterio.

const INVOICE_INCLUDE = {
  // QUI-1536 — código de la orden de origen que muestra el detalle.
  order: { select: ORDER_REFERENCE_SELECT },
  invoice_items: true,
  invoice_taxes: true,
  // QUI-684 — OC de origen del documento soporte (null en el resto).
  purchase_order: { select: { id: true, order_number: true } },
  resolution: { select: RESOLUTION_PUBLIC_SELECT },
  customer: {
    select: {
      id: true,
      first_name: true,
      last_name: true,
      legal_name: true,
      person_type: true,
      email: true,
    },
  },
  supplier: {
    select: {
      id: true,
      name: true,
      tax_id: true,
      document_type: true,
      tax_regime: true,
      verification_digit: true,
      addresses: {
        select: {
          address_line1: true,
          address_line2: true,
          city: true,
          state_province: true,
          country_code: true,
          postal_code: true,
          municipality_code: true,
          phone_number: true,
        },
      },
    },
  },
  created_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  related_invoice: {
    select: {
      id: true,
      invoice_number: true,
      invoice_type: true,
      accounting_entity_id: true,
      status: true,
      cufe: true,
      issue_date: true,
    },
  },
  /**
   * IDENTIDAD del perfil congelado — no su configuración.
   *
   * Sin esto la factura devolvía `profile_id: 7, profile_version: 2` y ninguna
   * pantalla podía decir de QUÉ perfil se trata: dos números que sólo alguien
   * con acceso a la base puede resolver. La trazabilidad DIAN exige poder
   * responder «con qué reglas salió este documento» desde el documento mismo.
   *
   * Se trae `profile.name` y nada más del contenido: `config` es el JSON de las
   * 7 secciones del editor y este `include` lo usan también los caminos de
   * escritura (`create`, `update`, `send`), donde arrastrarlo sería peso puro.
   * Y no hace falta: la verdad fiscal EMITIDA no vive en el perfil sino en las
   * columnas `aiu_regime` / `aiu_minimum_percent` / `aiu_taxable_matrix` de la
   * propia factura, que es justo el punto de congelarlas. El perfil sólo dice
   * de dónde vinieron.
   */
  profile_snapshot: {
    select: {
      profile_id: true,
      version: true,
      created_at: true,
      profile: {
        select: {
          id: true,
          name: true,
          operation_type: true,
          state: true,
          current_version: true,
        },
      },
    },
  },
};

/**
 * Lo mínimo que hace falta para escribir una fila de `invoice_taxes`.
 *
 * Existe como tipo con nombre —y no inline en `buildInvoiceTaxCreateInput`—
 * porque ahora hay TRES productores que tienen que encajar en el mismo molde:
 * el motor de cálculo (`CalculatedTax`), el camino legacy de `dto.taxes[]`, y
 * la agregación de `order_item_taxes` que hace `createFromOrder`. Un molde
 * compartido es lo que impide que uno de los tres vuelva a olvidar `tax_type`
 * —con el que el CUFE arma `ValImp1/2/3`— como ya pasó con `update()`.
 */
export interface InvoiceTaxRowInput {
  tax_rate_id?: number | null;
  tax_name: string;
  /**
   * `string | number` porque las filas que salen del motor vienen ya
   * formateadas a 2 decimales truncados; el DTO legacy sigue mandando `number`.
   * `Prisma.Decimal` acepta ambos sin pérdida.
   */
  tax_rate: number | string;
  /**
   * Base gravable afirmada por el llamador. **Opcional** porque la fuente de
   * verdad es `InvoiceCalculatorService`: si llega vacía, `buildInvoiceTaxCreateInput`
   * persiste 0 y el reconciliador la reescribe tras la aceptación.
   */
  taxable_amount?: number | string;
  /**
   * Cuota afirmada por el llamador. Misma lógica que `taxable_amount`: si llega
   * vacía, persiste 0; la fuente de verdad sigue siendo server-side.
   */
  tax_amount?: number | string;
  /**
   * QUI-INC — OBLIGATORIO, y sin `null`. La opcionalidad era el defecto: el
   * mapeador de escritura (`buildInvoiceTaxCreateInput`) rellenaba el hueco con
   * `?? 'iva'`, y ahí abajo ya no hay forma de distinguir «la fila fuente no
   * está tipada» —donde «sin tipar significa IVA» es la regla correcta— de
   * «la fila fuente dice INC y alguien no lo propagó», que es fabricación.
   * Así nació la fila de producción `order_item_taxes.id=130` (tienda 105):
   * `tax_rate_id=68` / `tax_name='INC'` / `tax_rate=0.08` conviviendo con un
   * `tax_type='iva'` inventado, que viajó literal a `invoice_taxes` y de ahí
   * al XML firmado —la DIAN aceptó un «IVA del 8 %» que no existe en
   * Colombia—.
   *
   * Cada uno de los TRES productores resuelve su propio default contra la fila
   * que SÍ conoce: el motor en `normalizeTaxType` (`CalculatedTax.tax_type` es
   * `string` requerido), la agregación de la orden contra
   * `order_item_taxes.tax_type`, y el carril declarativo contra el propio DTO
   * en `resolveDeclaredTaxType`. Declarado requerido, un cuarto productor que
   * lo olvide NO COMPILA.
   */
  tax_type: TaxFiscalType | string;
  is_inclusive?: boolean;
}

/**
 * El desglose de tributos de UN documento, ya listo para persistir, indexado
 * por posición de línea: `line_taxes[i]` son los tributos de la i-ésima línea
 * creada. Se resuelve ANTES de escribir y se consume DESPUÉS, cuando ya existen
 * los `invoice_items.id` a los que apuntar.
 */
export type DocumentLineTaxes = InvoiceTaxRowInput[][];

/** Plazo y medio de pago declarados al facturar una orden a crédito. */
export interface CreateFromOrderOptions {
  due_date?: Date;
  payment_means_code?: string;
  /**
   * Emite la factura a Consumidor final aunque la orden tenga cliente. Sólo lo
   * pide la facturación masiva con opt-in explícito del usuario; la ficha del
   * cliente no se modifica y su snapshot fiscal (DV, responsabilidades, tipo de
   * persona) no se copia a la factura.
   */
  force_final_consumer?: boolean;
  /**
   * Orden sin cobrar facturada de CONTADO con medio de pago «Acuerdo mutuo»
   * (ZZZ) aunque no haya pago registrado. La orden no cambia (su saldo sigue
   * pendiente). El adquiriente no depende de esta bandera: es el titular de la
   * orden, o Consumidor final si además llega `force_final_consumer`.
   */
  cash_by_mutual_agreement?: boolean;
  /**
   * Un documento `cancelled` (borrador descartado por un intento fallido de la
   * emisión en un paso) no cuenta como anulación deliberada: la emisión crea uno
   * nuevo en vez de responder «fue anulado». Sólo lo usa `OneShotEmissionService`.
   */
  recreate_after_discard?: boolean;
}

/**
 * ¿El documento nacido de una orden parte sus tributos por línea?
 *
 * Incidente factura #81 (FAU02, P0 2026-09-10): con UN solo tributo INCLUSIVO
 * se escribía la fila agregada de cabecera sin `invoice_item_id`. El
 * prevalidador no podía usar la base persistida y caía a la recomputación
 * (`bruto − impuesto`), que asume extensiones en BRUTO; como los canales
 * persisten unidades NETAS, despejaba dos veces (4629.62 → 4259.26) y la venta
 * cobrada quedaba sin documento fiscal. Con CUALQUIER línea inclusiva se parte,
 * para que la base persistida (la misma que suma el subtotal) sea la que valida.
 */
export function needsOrderLineTaxSplit(
  distinctGroupCount: number,
  orderLineTaxes: DocumentLineTaxes,
  /** Por posición: ¿el producto de la línea está marcado «Excluido de IVA»? */
  excludedLines: readonly boolean[] = [],
): boolean {
  if (distinctGroupCount >= 2) return true;
  // Exento (IVA 0 %) junto a un producto excluido: sin desglose el excluido
  // heredaría el 0 % y saldría declarado exento.
  if (
    mixesExemptAndExcludedLines(
      orderLineTaxes.flat(),
      orderLineTaxes.map((taxes, index) => ({
        taxes,
        iva_excluded: excludedLines[index] === true,
      })),
    )
  ) {
    return true;
  }
  return orderLineTaxes.some((line) =>
    line.some((t) => t.is_inclusive === true),
  );
}

/**
 * Fracción de `order_item_taxes` → unidad de `invoice_taxes.tax_rate`.
 *
 * La orden guarda la tarifa SIEMPRE como fracción (`0.19` = 19 %,
 * `0.007` = 7 ‰ — ver `buildOrderItemTaxes` en `orders.service.ts`);
 * la factura la guarda en porcentaje (19)… SALVO el ICA, que se guarda
 * POR MIL (7 = 7 ‰: `resolveSchemePercent` lo convierte a % al emitir,
 * el prevalidador valida `base × tarifa / 1000`, y el motor ya lo
 * produce en esa unidad vía `rate_basis: 'per_mil'`).
 *
 * El `×100` ciego persistía `0.7` para un ICA de 7 ‰: el XML declaraba
 * `Percent` 0.07 % y el prevalidador frenaba el documento con
 * `TAX_SUBTOTAL_MISMATCH` (`100000 × 0.7 / 1000 = 70` ≠ 700 de cuota
 * real). Matriz fiscal 2026-09-10, forma 4 (IVA incluido + ICA agregado
 * en la misma línea nacida de orden): sin esto esa combinación no emite.
 */
export { orderTaxFractionToInvoiceRate } from './utils/invoice-tax-rate.util';
import { orderTaxFractionToInvoiceRate } from './utils/invoice-tax-rate.util';
import { CreditNoteBalanceService } from './credit-notes/credit-note-balance.service';

// F-212 — el desambiguador de magnitud vive en `utils/invoice-tax-rate.util`
// porque lo comparten TRES sitios de dos capas: este escritor, el escritor de
// notas (`credit-notes.service.ts`, copista puro que NO pasa por
// `buildInvoiceTaxCreateInput`) y el lector de impresión
// (`fiscal-document-print.mapper.ts`, función pura sin DI que no puede
// importar este servicio). Se re-exporta para no romper a quien ya lo
// importaba desde aquí.
export { normalizeInvoiceTaxRate } from './utils/invoice-tax-rate.util';

/**
 * Lo mínimo que la agregación necesita leer de cada línea de la orden.
 * Estructural a propósito: la fila real de Prisma satisface esta forma y
 * entra tal cual, pero la agregación se ejercita en la matriz fiscal con
 * literales, sin DB.
 *
 * `tax_amount_item` (F-090/F-053): el escalar de impuesto POR LÍNEA que
 * persiste `order_items.tax_amount_item` — el mismo campo que
 * `createFromOrder` ya lee para armar `invoice_items[].tax_amount`
 * (`Number(item.tax_amount_item || 0) * quantity`, ver más abajo en este
 * archivo). Opcional a propósito: un llamador que no lo pase (p. ej. la
 * matriz fiscal, que construye literales sin este campo) se comporta
 * EXACTAMENTE igual que hoy — `undefined` se lee como `0` y nunca dispara
 * la población 3 de `aggregateOrderTaxes`.
 */
export interface OrderLineTaxSource {
  total_price?: unknown;
  tax_amount_item?: unknown;
  order_item_taxes?: Array<{
    tax_rate_id?: unknown;
    tax_name: string;
    tax_rate?: unknown;
    tax_amount?: unknown;
    tax_type?: unknown;
    is_inclusive?: unknown;
  }> | null;
}

/**
 * Agregación orden→factura de `createFromOrder`, pura y exportada para la
 * matriz fiscal (`invoicing.service.tax-matrix.spec.ts`).
 *
 * Produce las DOS formas a la vez: el desglose por línea
 * (`order_line_taxes[i]` = tributos de la i-ésima línea, con la base de SU
 * línea —no la acumulada— para que sumados reproduzcan el agregado al
 * centavo) y las filas agregadas de cabecera (`header_rows`, una por
 * (nombre, tarifa, tipo fiscal, id de tarifa, inclusivo)). `createFromOrder`
 * persiste UNA sola forma según `needsOrderLineTaxSplit` —nunca las dos,
 * que duplicaría el impuesto—; esta función no decide, sólo agrega.
 *
 * La base gravable de la línea es `total_price`, que los canales ya
 * persisten despejada (A.3): NO se re-deriva por 1+r acá, para no
 * introducir una segunda verdad que difiera un centavo de la persistida
 * (A.4/ADR-02). Sin tasas la línea aporta su neto tal cual (ERR-03).
 *
 * ## LAS TRES POBLACIONES (F-090, eje de código de F-053)
 *
 * El bucle de arriba recorre `item.order_item_taxes || []`: por construcción,
 * una línea SIN filas no le aporta nada a `taxGroups` ni a `lineTaxes`. Eso
 * agrupa en un solo veredicto —"cero filas"— a DOS poblaciones que son
 * fiscalmente opuestas, más una tercera que sí tiene filas:
 *
 *   1. LÍNEA EXENTA CORRECTA — `tax_amount_item` (el escalar persistido en
 *      `order_items.tax_amount_item`, el mismo que `createFromOrder` usa
 *      para `invoice_items[].tax_amount`) es `0` y no hay filas
 *      `order_item_taxes`. Documento correcto: la línea de verdad no paga
 *      impuesto.
 *   2. LÍNEA CON DESGLOSE — hay filas `order_item_taxes` (con o sin escalar
 *      coincidente). Este es el camino que el resto de la función agrega.
 *   3. LÍNEA CON ESCALAR > 0 Y CERO FILAS — `tax_amount_item > 0` pero
 *      `order_item_taxes` vacío. Nace de carriles de escritura que el
 *      inventario del plan (`canonical-line-semantics`) no contó: orden
 *      creada por pasarela de pago, split de cuenta, kitchen-fire. HOY cae
 *      al mismo veredicto que la población 1 — `invoiceTaxRows` sale vacío
 *      y la factura resultante tiene `invoice_items` con impuesto en su
 *      escalar pero `invoice_taxes` vacío: internamente incoherente, y nada
 *      lo señalaba (F-053). `canonical-line-semantics §9` midió 188 filas
 *      así en dev — el plan nunca las contó al afirmar "elimina las 55+83
 *      órdenes no facturables".
 *
 * Esta función AHORA discrimina la población 3 y la devuelve en
 * `tax_scalar_without_breakdown` (conteo + índices de línea), pero
 * DELIBERADAMENTE no le agrega nada a `header_rows` / `order_line_taxes` /
 * `distinct_group_count` — ver el porqué en el comentario de esa sección
 * más abajo. Es una señal para el llamador, no un recálculo.
 */
export function aggregateOrderTaxes(
  order_items: OrderLineTaxSource[] | null | undefined,
): {
  order_line_taxes: DocumentLineTaxes;
  header_rows: InvoiceTaxRowInput[];
  distinct_group_count: number;
  /**
   * Población 3 (ver docblock arriba): líneas con `tax_amount_item` > 0 y
   * CERO filas `order_item_taxes`. `count` y `line_indexes` son lo mínimo
   * para que el llamador pueda loguearlas y localizarlas — NUNCA para
   * sintetizar la fila que falta (ver el comentario junto al `push` de
   * abajo: eso es "el documento soporte inventa la tarifa", ya sufrido en
   * este repo).
   */
  tax_scalar_without_breakdown: { count: number; line_indexes: number[] };
} {
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const taxGroups = new Map<
    string,
    {
      tax_rate_id: number | null;
      tax_name: string;
      tax_rate: number;
      tax_type: string;
      taxable_amount: number;
      tax_amount: number;
      is_inclusive: boolean;
    }
  >();
  /**
   * El MISMO desglose, pero sin agregar: `orderLineTaxes[i]` son los tributos
   * de la i-ésima línea de producto. Es el caso que motiva toda esta columna —
   * una cuenta de restaurante donde unos platos llevan INC y otros IVA nace
   * justamente por acá, desde `order_item_taxes`.
   */
  const orderLineTaxes: DocumentLineTaxes = [];
  // Población 3 (F-090/F-053, ver docblock de la función): índices de línea
  // con `tax_amount_item` > 0 y CERO filas `order_item_taxes`. Se recolecta
  // en el MISMO recorrido, sin alterar `taxGroups`/`orderLineTaxes` — es
  // lectura pura, nunca escribe en las estructuras que arman el resultado
  // aritmético.
  const taxScalarWithoutBreakdownIndexes: number[] = [];
  let lineIndex = 0;
  for (const item of order_items || []) {
    const lineNet = Number(item.total_price || 0);
    const lineBase = lineNet;
    const lineTaxes: InvoiceTaxRowInput[] = [];
    const itemTaxRows = item.order_item_taxes || [];
    // NO se sintetiza la fila que falta: derivar `tax_name`/`tax_type`/
    // `tax_rate_id` a partir de este escalar sería exactamente "el
    // documento soporte inventa la tarifa" (ver
    // `project_support_document_invents_tax_rate` en la memoria del
    // proyecto) — produciría una tarifa que no existe en ningún catálogo
    // DIAN. Se reporta el índice; no se rellena el hueco.
    if (Number(item.tax_amount_item ?? 0) > 0 && itemTaxRows.length === 0) {
      taxScalarWithoutBreakdownIndexes.push(lineIndex);
    }
    for (const t of item.order_item_taxes || []) {
      const type = (t.tax_type as string) || 'iva';
      const ratePct = orderTaxFractionToInvoiceRate(
        Number(t.tax_rate || 0),
        type,
      );
      // A.4 (F-020): el flag viaja por fila y particiona el bucket — la
      // misma tasa inclusiva en una línea y agregada en otra NO se
      // mezclan (igual que `aggregateHeaderTaxes` del calculador).
      const inclusive = t.is_inclusive === true;
      const key = `${t.tax_name}|${ratePct}|${type}|${(t.tax_rate_id as number | null) ?? ''}|${inclusive ? '1' : '0'}`;
      const group = taxGroups.get(key) || {
        tax_rate_id: (t.tax_rate_id as number | null) ?? null,
        tax_name: t.tax_name,
        tax_rate: ratePct,
        tax_type: type,
        taxable_amount: 0,
        tax_amount: 0,
        is_inclusive: inclusive,
      };
      group.taxable_amount += lineBase;
      group.tax_amount += Number(t.tax_amount || 0);
      taxGroups.set(key, group);

      // La fila POR LÍNEA lleva la base de SU línea, no la acumulada. Sumadas
      // reproducen exactamente el agregado de arriba, que es lo que permite
      // que el `cac:TaxTotal` de cabecera no se mueva un centavo.
      lineTaxes.push({
        tax_rate_id: (t.tax_rate_id as number | null) ?? null,
        tax_name: t.tax_name,
        tax_rate: ratePct,
        taxable_amount: round2(lineBase),
        tax_amount: round2(Number(t.tax_amount || 0)),
        tax_type: type,
        is_inclusive: inclusive,
      });
    }
    orderLineTaxes.push(lineTaxes);
    lineIndex++;
  }

  const invoiceTaxRows: InvoiceTaxRowInput[] = Array.from(
    taxGroups.values(),
  ).map((g) => ({
    tax_rate_id: g.tax_rate_id,
    tax_name: g.tax_name,
    tax_rate: g.tax_rate,
    taxable_amount: round2(g.taxable_amount),
    tax_amount: round2(g.tax_amount),
    tax_type: g.tax_type,
    is_inclusive: g.is_inclusive,
  }));

  return {
    order_line_taxes: orderLineTaxes,
    header_rows: invoiceTaxRows,
    distinct_group_count: taxGroups.size,
    tax_scalar_without_breakdown: {
      count: taxScalarWithoutBreakdownIndexes.length,
      line_indexes: taxScalarWithoutBreakdownIndexes,
    },
  };
}

/**
 * F-056 (`createFromOrder`): subtotal de cabecera de la factura generada
 * desde una orden. La lectura literal de ADR-04 (":2293 usa Σ total_price")
 * tiene tres lecturas y las tres fallan: sobre el arreglo local `items` de
 * `createFromOrder` no compila —no tiene campo `total_price`, sólo
 * `total_amount`—; sobre `total_amount` duplica el impuesto en el
 * subtotal —ese campo YA suma `+ tax`—; y sobre
 * `order.order_items[].total_price` a secas PIERDE el flete —la línea
 * "Envio" es sintética y nunca es un `order_item` real—.
 *
 * La lectura correcta: Σ de la base ya persistida por línea de orden
 * (`order_items.total_price`, que respeta `price_unit_quantity`/peso vía
 * `resolveLineUnits` — recomputar `quantity × unit_price` los ignora y
 * descuadra en líneas por peso o con tarifa por empaque) MÁS el flete, que
 * nunca es un `order_item`. Exportada para fijarla sin Prisma/contexto (ver
 * `invoicing.service.subtotal-shipping.spec.ts`).
 */
export function computeOrderInvoiceSubtotal(
  order_items: Array<{ total_price?: unknown }> | null | undefined,
  shipping_cost: number,
): number {
  const items_subtotal = (order_items || []).reduce(
    (acc: number, item) => acc + Number((item as any)?.total_price || 0),
    0,
  );
  return items_subtotal + Number(shipping_cost || 0);
}

/**
 * Texto fiscal de una línea orden→factura (`invoice_items.description`, lo que
 * la DIAN recibe como `cac:Item/cbc:Description`).
 *
 * Nombre-primero: el POS persiste la descripción de marketing del catálogo en
 * `order_items.description`, y leerla antes que el nombre declaraba esa
 * descripción en el documento firmado. La cadena cae por nombre snapshot →
 * nombre vivo → variante → descripción, y solo la descripción (texto libre
 * largo) se recorta al techo FAZ02 de 300 caracteres; los nombres son
 * `VARCHAR(255)` y nunca lo alcanzan. Cada eslabón ignora blancos puros.
 */
export const INVOICE_LINE_DESCRIPTION_MAX_LENGTH = 300;

export interface OrderInvoiceLineDescriptionSource {
  product_name?: unknown;
  description?: unknown;
  products?: { name?: unknown } | null;
  product_variants?: { name?: unknown } | null;
}

export function resolveOrderInvoiceLineDescription(
  item: OrderInvoiceLineDescriptionSource | null | undefined,
): string {
  const text = (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  };
  return (
    text(item?.product_name) ??
    text(item?.products?.name) ??
    text(item?.product_variants?.name) ??
    text(item?.description)?.slice(0, INVOICE_LINE_DESCRIPTION_MAX_LENGTH) ??
    'Product'
  );
}

/**
 * Lo que `createFromOrder` lee de la orden para proyectar el impuesto del
 * envío. Es la COPIA congelada al vender (`orders.shipping_tax_*`), nunca la
 * tarifa ni su categoría actual: editar la tarifa después no mueve la factura
 * de una orden vieja.
 */
export interface InvoiceShippingTaxSource {
  shipping_cost?: unknown;
  shipping_tax_rate_id?: number | null;
  shipping_tax_name?: string | null;
  shipping_tax_type?: string | null;
  shipping_tax_rate?: unknown;
  shipping_tax_amount?: unknown;
}

export type InvoiceShippingTaxProjection =
  | {
      /** La orden trae copia: la línea Envío sale en forma base. */
      applies: true;
      gross: Prisma.Decimal;
      /** `shipping_cost − shipping_tax_amount`, EXACTO (no se re-despeja). */
      base: Prisma.Decimal;
      tax_amount: Prisma.Decimal;
      tax_row: InvoiceTaxRowInput;
    }
  | {
      applies: false;
      /** `none` = sin copia (el caso de siempre); el resto es copia incoherente. */
      reason: 'none' | 'unsupported_tax_type' | 'missing_rate' | 'amount_not_below_cost';
    };

/**
 * Impuesto del envío en la factura nacida de una orden, a partir de la copia.
 *
 * Sin copia (`shipping_tax_amount = 0`) ⇒ `applies: false` y la línea Envío
 * sale EXACTAMENTE como antes. Con copia:
 * · base = `shipping_cost − shipping_tax_amount`, al centavo exacto. El
 *   impuesto ya se truncó al vender (`resolveInclusiveClearing`); volver a
 *   despejar produciría una segunda verdad. `base × tarifa` puede diferir del
 *   impuesto ≤ 0,01 — FAX07 (±2,00), FAU04/FAU06 (a peso) y
 *   `checkTaxSubtotals` (≤ 1 ¢) lo aceptan.
 * · la fila lleva `tax_type` de la copia (sin tipo ⇒ iva, misma lectura que
 *   `buildShippingTaxBreakdownRow` usa para contabilidad) y la tarifa en
 *   PORCENTAJE (`orderTaxFractionToInvoiceRate`), `is_inclusive = false`.
 *
 * Una copia incoherente (tipo fuera de iva/inc, sin tarifa, impuesto ≥ costo)
 * NO se «arregla» inventando una tarifa: se informa y el llamador deja el
 * envío como hoy.
 */
/** Motivo legible de una copia de impuesto del envío incoherente. */
export function describeShippingTaxIncoherence(
  reason: Exclude<
    Extract<InvoiceShippingTaxProjection, { applies: false }>['reason'],
    'none'
  >,
): string {
  switch (reason) {
    case 'unsupported_tax_type':
      return 'el tipo de impuesto no es IVA ni INC';
    case 'missing_rate':
      return 'el impuesto no tiene tarifa';
    case 'amount_not_below_cost':
      return 'el impuesto es igual o mayor que el costo del envío';
  }
}

export function resolveInvoiceShippingTax(
  order: InvoiceShippingTaxSource,
): InvoiceShippingTaxProjection {
  const tax_amount = new Prisma.Decimal(
    Number(order.shipping_tax_amount ?? 0) || 0,
  ).toDecimalPlaces(2);
  if (!tax_amount.greaterThan(0)) return { applies: false, reason: 'none' };

  const tax_type = resolveCategoryTaxType(order.shipping_tax_type);
  if (tax_type !== 'iva' && tax_type !== 'inc') {
    return { applies: false, reason: 'unsupported_tax_type' };
  }
  const fraction = Number(order.shipping_tax_rate ?? 0);
  if (!Number.isFinite(fraction) || fraction <= 0) {
    return { applies: false, reason: 'missing_rate' };
  }
  const gross = new Prisma.Decimal(
    Number(order.shipping_cost ?? 0) || 0,
  ).toDecimalPlaces(2);
  const base = gross.minus(tax_amount);
  if (!base.greaterThan(0)) {
    return { applies: false, reason: 'amount_not_below_cost' };
  }

  return {
    applies: true,
    gross,
    base,
    tax_amount,
    tax_row: {
      tax_rate_id: order.shipping_tax_rate_id ?? null,
      tax_name: order.shipping_tax_name || tax_type.toUpperCase(),
      tax_rate: orderTaxFractionToInvoiceRate(fraction, tax_type),
      taxable_amount: base.toNumber(),
      tax_amount: tax_amount.toNumber(),
      tax_type,
      is_inclusive: false,
    },
  };
}

/** Fila de impuesto persistida de un borrador, tal como la lee `update()`. */
export interface PersistedLineTaxRow {
  invoice_item_id?: number | null;
  tax_type?: string | null;
  tax_rate: Prisma.Decimal | number | string;
  taxable_amount: Prisma.Decimal | number | string;
  tax_amount: Prisma.Decimal | number | string;
  is_inclusive?: boolean | null;
}

/** Impuesto declarado por el PATCH para una línea (sólo lo que se contrasta). */
export interface DeclaredLineTax {
  tax_type?: string | null;
  tax_rate?: number | string | null;
  tax_amount?: number | string | null;
}

const PINNED_QUOTA_MAX_DELTA = new Prisma.Decimal('0.01');

const rateInPersistedUnit = (tax: CalculatedTax): Prisma.Decimal => {
  const rate = new Prisma.Decimal(tax.tax_rate);
  return tax.rate_basis === 'fraction' ? rate.times(100) : rate;
};

const sameDecimal = (
  a: Prisma.Decimal | number | string | null | undefined,
  b: Prisma.Decimal | number | string | null | undefined,
): boolean =>
  a != null &&
  b != null &&
  new Prisma.Decimal(a as Prisma.Decimal.Value).equals(
    new Prisma.Decimal(b as Prisma.Decimal.Value),
  );

/**
 * Conserva, al re-editar un borrador, la cuota de impuesto que la línea YA
 * tiene persistida cuando el motor la re-deriva con un centavo de diferencia.
 *
 * ## Por qué existe
 *
 * Una línea nacida de un precio con impuesto INCLUIDO (el envío gravado de una
 * orden, cualquier ítem despejado al vender) se congeló como
 * `base = bruto − trunc(cuota)`. Re-editar el borrador la vuelve a pasar por
 * el motor en forma base, y `trunc(base × tarifa)` puede dar un centavo más o
 * menos que la cuota original: 5.000 con IVA 19 % se congela como
 * 4.201,69 + 798,31, y el motor re-deriva 798,32. Sin esto, guardar el
 * borrador sin tocar nada movía el total del documento un centavo respecto de
 * lo que cobró la orden.
 *
 * ## Cuándo pinea (y cuándo no)
 *
 * Sólo si existe una fila GEMELA persistida y ligada a una línea
 * (`invoice_item_id`), adicional, del mismo tipo, misma tarifa y MISMA base
 * gravable, cuya cuota difiere de la recalculada en exactamente un centavo o
 * menos (y no es igual). Si el PATCH declara la cuota, tiene que ser la
 * persistida. Cada fila gemela se usa una sola vez. Cambiar la cantidad, el
 * precio, la tarifa o el tipo rompe la igualdad de base y el motor manda,
 * como hasta hoy. Un centavo es la tolerancia que ya aceptan el prevalidador
 * (`checkTaxSubtotals`, `ONE_CENT`), FAU04 y FAX07.
 *
 * Devuelve cuántas cuotas pineó; el resultado se corrige EN SITIO (línea,
 * cabecera por tributo, esquemas y totales), con el mismo delta.
 */
export function pinPersistedLineQuotas(
  calculated: InvoiceCalculatorResult,
  persisted_rows: ReadonlyArray<PersistedLineTaxRow>,
  declared_lines: ReadonlyArray<{ taxes?: ReadonlyArray<DeclaredLineTax> | null }>,
): number {
  const available = persisted_rows.filter(
    (row) => row.invoice_item_id != null && row.is_inclusive !== true,
  );
  const used = new Set<PersistedLineTaxRow>();
  let pinned = 0;

  for (const line of calculated.lines) {
    for (const tax of line.taxes) {
      if (tax.is_inclusive) continue;
      const type = (tax.tax_type || 'iva').toLowerCase();
      const rate = rateInPersistedUnit(tax);
      const twin = available.find(
        (row) =>
          !used.has(row) &&
          (row.tax_type || 'iva').toLowerCase() === type &&
          new Prisma.Decimal(row.tax_rate as Prisma.Decimal.Value).equals(
            rate,
          ) &&
          sameDecimal(row.taxable_amount, tax.taxable_amount),
      );
      if (!twin) continue;

      const persisted = new Prisma.Decimal(
        twin.tax_amount as Prisma.Decimal.Value,
      );
      const delta = persisted.minus(new Prisma.Decimal(tax.tax_amount));
      if (delta.isZero() || delta.abs().greaterThan(PINNED_QUOTA_MAX_DELTA)) {
        continue;
      }
      const declared = (declared_lines[line.index]?.taxes ?? []).find(
        (d) =>
          (d.tax_type || 'iva').toLowerCase() === type &&
          d.tax_rate != null &&
          new Prisma.Decimal(d.tax_rate).equals(rate),
      );
      if (
        declared?.tax_amount != null &&
        !sameDecimal(declared.tax_amount, persisted)
      ) {
        continue;
      }

      used.add(twin);
      pinned += 1;
      const shift = (value: string) =>
        new Prisma.Decimal(value).plus(delta).toFixed(2);
      tax.tax_amount = persisted.toFixed(2);
      line.tax_amount = shift(line.tax_amount);
      line.total_amount = shift(line.total_amount);

      const header = calculated.header_taxes.find(
        (h) =>
          h.tax_name === tax.tax_name &&
          h.tax_rate === tax.tax_rate &&
          h.tax_type === tax.tax_type &&
          h.is_inclusive === tax.is_inclusive &&
          h.dian_tax_code === tax.dian_tax_code,
      );
      if (header) header.tax_amount = shift(header.tax_amount);
      const scheme = calculated.tax_schemes.find(
        (s) => s.dian_tax_code === tax.dian_tax_code,
      );
      if (scheme) scheme.tax_amount = shift(scheme.tax_amount);

      const totals = calculated.totals;
      totals.tax_amount = shift(totals.tax_amount);
      if (tax.dian_tax_code === '01') totals.tax_iva = shift(totals.tax_iva);
      else if (tax.dian_tax_code === '04')
        totals.tax_inc = shift(totals.tax_inc);
      else if (tax.dian_tax_code === '03')
        totals.tax_ica = shift(totals.tax_ica);
      else totals.tax_other = shift(totals.tax_other);
      totals.tax_inclusive_amount = shift(totals.tax_inclusive_amount);
      totals.total_amount = shift(totals.total_amount);
    }
  }

  return pinned;
}

/**
 * Correlación espejo↔motor (B.1, F-063): lo mínimo para unir un warn del
 * motor o un 422 del gate con el documento que lo produjo, sin re-ejecutar
 * a mano. Todo opcional: el gate también corre en caminos sin factura
 * todavía (create) o sin pedido (manual).
 *
 * `request` no existe como id propio (no hay middleware de request-id): la
 * etiqueta del carril (`label`: `invoice:create`, `invoice:update:123`…)
 * es el marcador de petición y ya viaja en cada warn.
 */
export interface GateCorrelation {
  store_id?: number | null;
  organization_id?: number | null;
  invoice_id?: number | null;
  order_id?: number | null;
}

/**
 * Sufijo de correlación para los warns (`store=2 org=1 invoice=300`): sólo
 * las partes definidas, para no ensuciar el log con `undefined`.
 */
export function formatGateCorrelation(correlation: GateCorrelation): string {
  const parts: string[] = [];
  if (correlation.store_id != null)
    parts.push(`store=${correlation.store_id}`);
  if (correlation.organization_id != null)
    parts.push(`org=${correlation.organization_id}`);
  if (correlation.invoice_id != null)
    parts.push(`invoice=${correlation.invoice_id}`);
  if (correlation.order_id != null)
    parts.push(`order=${correlation.order_id}`);
  return parts.length > 0 ? ` [${parts.join(' ')}]` : '';
}

/**
 * `details.correlation` para los 422 del gate: el mismo objeto, sin claves
 * vacías. `undefined` cuando no hay nada que correlacionar, para no cambiar
 * la forma del `details` en caminos sin contexto.
 */
export function gateCorrelationDetails(
  correlation: GateCorrelation,
): GateCorrelation | undefined {
  const details: GateCorrelation = {};
  if (correlation.store_id != null) details.store_id = correlation.store_id;
  if (correlation.organization_id != null)
    details.organization_id = correlation.organization_id;
  if (correlation.invoice_id != null) details.invoice_id = correlation.invoice_id;
  if (correlation.order_id != null) details.order_id = correlation.order_id;
  return Object.keys(details).length > 0 ? details : undefined;
}

@Injectable()
export class InvoicingService {
  private readonly logger = new Logger(InvoicingService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly invoice_number_generator: InvoiceNumberGenerator,
    private readonly event_emitter: EventEmitter2,
    private readonly fiscalScope: FiscalScopeService,
    private readonly retry_queue: InvoiceRetryQueueService,
    private readonly fiscalGate: FiscalGateService,
    private readonly emissionGate: InvoiceEmissionGateService,
    private readonly fiscalInvoiceThreshold: FiscalInvoiceThresholdService,
    private readonly calculator: InvoiceCalculatorService,
    // TRM oficial para las operaciones pactadas en divisa. NUNCA tumba la
    // emisión: cuando la fuente externa no responde, `resolveExchangeRate`
    // devuelve `null` y el documento sigue si trae tasa manual.
    private readonly trm: TrmService,
    // Resolutor de retenciones. Acá se usa SÓLO para CALCULAR el agregado que
    // va en `invoices.withholding_amount` al crear; la PERSISTENCIA de
    // `withholding_calculations` sigue siendo de `InvoiceFlowService` en la
    // aceptación. Ver la nota de `resolveWithholdingAmount`.
    private readonly withholdingFlow: WithholdingFlowService,
    /** Optional in TS to keep existing unit-test construction source-compatible; Nest resolves it from ProfilesModule. */
    private readonly profileAccountingValidator?: ProfileAccountingValidator,
    /** Optional in TS for the same reason; Nest resolves it from CustomersModule. */
    private readonly customersService?: CustomersService,
    /** Optional in TS for the same reason; same module (InvoicingModule). */
    private readonly creditNoteBalance?: CreditNoteBalanceService,
  ) {}

  /**
   * Estado del límite 5 UVT para el documento equivalente POS en la tienda
   * actual (Art. 616-1 ET / Res. 000165 de 2023).
   *
   * Devuelve `enforced: false` cuando el área fiscal de facturación está
   * inactiva o cuando no hay UVT configurada para el año: son exactamente los
   * dos casos en que la venta de la transacción tampoco se bloquea, así que el
   * aviso del POS y el bloqueo real no pueden desalinearse.
   */
  async getPosUvtThreshold(): Promise<{
    enforced: boolean;
    uvt_value: number | null;
    uvt_limit: number;
    limit_cop: number | null;
    year: number;
  }> {
    const context = RequestContextService.getContext();
    const organization_id = Number(context?.organization_id ?? 0);
    // Step 8 — año civil en la zona de la tienda, no la del contenedor.
    const year = this.resolveCivilYear(new Date(), {
      store_id: context?.store_id ?? null,
      organization_id: context?.organization_id ?? null,
    });

    if (!organization_id) {
      return {
        enforced: false,
        uvt_value: null,
        uvt_limit: POS_EQUIVALENT_DOCUMENT_UVT_LIMIT,
        limit_cop: null,
        year: await year,
      };
    }

    const evaluation = await this.fiscalInvoiceThreshold.readLimit({
      organization_id,
      store_id: context?.store_id ?? null,
      year,
    });

    return {
      enforced: evaluation.enforced,
      uvt_value: evaluation.uvt_value,
      uvt_limit: POS_EQUIVALENT_DOCUMENT_UVT_LIMIT,
      limit_cop: evaluation.limit_cop,
      year: evaluation.year,
    };
  }

  /**
   * Defensa en profundidad del gate fiscal de FACTURACIÓN a nivel servicio.
   *
   * El ModuleFlowGuard bloquea la entrada HTTP y send()/accept() ya validan en
   * InvoiceFlowService, pero create()/createFromOrder()/createFromSalesOrder()
   * también son invocados por rutas internas que NO pasan por el controller
   * (invoice-data-requests, remisiones de despacho, futura auto-emisión POS).
   * Sin este gate esos callers crearían facturas saltándose el master switch
   * `fiscal_status.invoicing`. Fail-closed ante área inactiva.
   *
   * Usa el MISMO criterio (ACTIVE || LOCKED, vía FiscalGateService.isAreaEnabled)
   * y el MISMO error que InvoiceFlowService.assertInvoicingAreaActive
   * (invoice-flow.service.ts) para no divergir del gate de send/accept.
   *
   * Encima de eso aplica `assertElectronicEmissionLive`: el área activa no basta
   * cuando el tenant ya configuró FE y su habilitación sigue en trámite.
   */
  private async assertInvoicingAreaActive(
    context: {
      organization_id?: number;
      store_id?: number;
    },
    invoice_type?: string | null,
  ): Promise<void> {
    // Delega en `InvoiceEmissionGateService`. Los dos criterios vivían aquí como
    // métodos privados, y por eso el carril de notas de crédito —que está en
    // otro servicio— no los cruzaba: medido el 2026-08-24, la misma tienda daba
    // 403 al crear factura y 201 al crear nota de crédito, gastando consecutivo.
    // El nombre del método se conserva para no tocar los tres sitios de llamada.
    // F2 (DT-4): plan → área → habilitación, con el texto del documento.
    await this.emissionGate.assertAreaActive(
      context,
      emissionDocumentFor(invoice_type),
    );
  }

  /**
   * ¿Puede esta tienda emitir un documento electrónico AHORA MISMO?
   *
   * Es exactamente la compuerta de `assertInvoicingAreaActive` —área fiscal
   * activa + habilitación DIAN viva en producción— pero preguntada en vez de
   * impuesta. Existe para el carril del POS: allí la venta ya está cobrada, así
   * que hay que saber si vale la pena intentar la emisión ANTES de consumir un
   * consecutivo, y una excepción no es forma de preguntar.
   *
   * NO reimplementa el criterio: llama al mismo método privado. Una segunda
   * copia de la regla se desincroniza el primer día y dejaría al POS emitiendo
   * donde el carril fiscal bloquea, o al revés.
   */
  /**
   * Evalúa la ficha de UN cliente con la regla de titular de la emisión
   * (`evaluateOrderHolder`). Acotado a la organización del contexto: un id de
   * otro tenant responde igual que uno inexistente.
   */
  async getHolderCheck(customer_id: number) {
    const context = this.getContext();
    const customer = await this.prisma.users.findFirst({
      where: { id: customer_id, organization_id: Number(context.organization_id) },
      select: {
        document_type: true,
        document_number: true,
        legal_name: true,
        first_name: true,
        last_name: true,
        verification_digit: true,
      },
    });
    if (!customer) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CALC_004,
        `El cliente ${customer_id} no existe en esta organización.`,
        { customer_id },
      );
    }
    const holder = evaluateOrderHolder({ users: customer, invoice_data_requests: [] });
    return {
      rail: holder.rail,
      holder: {
        rail: holder.rail,
        source: holder.source,
        name: holder.name,
        document_type: holder.document_type,
        document_number: holder.document_number,
        verification_digit: holder.verification_digit,
      },
      holder_issue: holder.issue,
      cf_overridable: isCfOverridable(holder.issue),
    };
  }

  /**
   * QUI-1161 — ¿la orden tiene algo que facturar?
   *
   * Lee las MISMAS líneas que `createFromOrder` (no canceladas, con sus filas
   * de impuesto) y las juzga con el mismo criterio
   * (`orderHasBillableInvoiceLines`): `false` sólo cuando todas valen $0 sin
   * impuesto y no hay envío, el caso en que `createFromOrder` lanzaría
   * `INVOICING_CREATE_004`. Es una lectura: no crea nada ni toca consecutivos.
   *
   * Una orden que no se encuentra devuelve `true`: decidir su 404 es de quien
   * la vaya a facturar, no de esta pregunta.
   */
  async orderHasBillableLines(order_id: number): Promise<boolean> {
    const order = await this.prisma.orders.findFirst({
      where: { id: order_id },
      select: {
        discount_amount: true,
        shipping_cost: true,
        shipping_tax_amount: true,
        refunds: KEPT_SHIPPING_REFUNDS,
        dispatch_notes: ORDER_ROUTE_RETURNS,
        order_items: {
          where: { cancelled_at: null },
          select: {
            id: true,
            product_id: true,
            product_variant_id: true,
            quantity: true,
            unit_price: true,
            total_price: true,
            discount_amount: true,
            tax_amount_item: true,
            weight: true,
            price_unit_quantity: true,
            order_item_taxes: true,
            refund_items: KEPT_LINE_REFUNDS,
          },
        },
      },
    });
    if (!order) return true;
    return orderHasBillableInvoiceLines(keepUnrefundedOrderUnits(order));
  }

  /**
   * F2-R7 (DT-39, DT-44): el candado de emisión (`InvoiceEmissionGateService`,
   * plan → área → habilitación) preguntado en vez de impuesto. `reason` es el
   * mensaje del primer candado que falla; `code` su `error_code`; `pending` lo
   * que falta cuando son datos; `alert` dice si la venta merece la marca
   * «Factura sin emitir» (solo con el área activa). En F2 no cambia qué ventas
   * se contabilizan sin factura: solo el orden y el código del motivo.
   */
  async getElectronicEmissionEligibility(
    document: PlanEmissionDocument = 'invoice',
  ): Promise<{
    eligible: boolean;
    reason: string | null;
    code: string | null;
    pending?: EmissionPendingItem[];
    alert: boolean;
  }> {
    let context: NonNullable<ReturnType<typeof RequestContextService.getContext>>;
    try {
      context = this.getContext();
    } catch (error) {
      // Como antes: sin contexto no se emite, y preguntar nunca lanza.
      return {
        eligible: false,
        reason:
          error instanceof Error && error.message.trim()
            ? error.message
            : 'Esta tienda no puede emitir documentos electrónicos todavía.',
        code:
          error instanceof VendixHttpException ? error.errorCode : null,
        alert: false,
      };
    }
    const result = await this.emissionGate.evaluate('invoicing', document, context);
    return {
      eligible: result.ready,
      reason: result.reason,
      code: result.code,
      ...(result.pending.length > 0 && { pending: result.pending }),
      alert: result.alert,
    };
  }

  /**
   * `store_settings.invoicing.pos` de la tienda en contexto, con sus defaults ya
   * aplicados.
   *
   * ## Por qué vive acá y no en el carril del POS
   *
   * Para que el dominio de facturación tenga UN solo sitio donde se decide qué
   * se asume cuando el comerciante no configuró nada. El otro lector es
   * `payments.service.ts`, que resuelve `auto_emit` en línea porque ya tiene los
   * settings en memoria dentro del camino del cobro y una segunda consulta ahí
   * se paga en cada venta; lo que NO hace es tener su propio criterio: importa
   * la misma constante `DEFAULT_POS_AUTO_EMIT` de este archivo de interfaces.
   * La regla es esa —una constante compartida, no dos defaults escritos a
   * mano—, y romperla dejaría la emisión automática encendida para quien la
   * dispara y apagada para quien la ejecuta.
   *
   * Nunca lanza: sus dos llamadores están en el camino de una venta YA cobrada,
   * y quedarse sin poder leer una preferencia no puede ser peor que la
   * preferencia misma. Ante cualquier fallo devuelve los defaults, que son los
   * conservadores.
   */
  async getPosInvoicingSettings(): Promise<Required<PosInvoicingSettings>> {
    const fallback: Required<PosInvoicingSettings> = {
      auto_emit: DEFAULT_POS_AUTO_EMIT,
      on_failure: DEFAULT_POS_DIAN_FAILURE_POLICY,
    };

    try {
      const store_id = this.getContext().store_id;
      if (typeof store_id !== 'number') return fallback;

      const row = await this.prisma.store_settings.findFirst({
        where: { store_id },
        select: { settings: true },
      });

      const pos = (row?.settings as Record<string, any> | null)?.invoicing?.pos;
      if (!pos || typeof pos !== 'object') return fallback;

      return {
        auto_emit:
          typeof pos.auto_emit === 'boolean' ? pos.auto_emit : fallback.auto_emit,
        // Sólo se acepta un valor del dominio. Una cadena arbitraria escrita a
        // mano en el JSON no puede desactivar el registro del fallo por la
        // puerta de atrás: cae al default, que es el que sí lo registra.
        on_failure:
          pos.on_failure === 'queue' || pos.on_failure === 'ignore'
            ? pos.on_failure
            : fallback.on_failure,
      };
    } catch (error) {
      this.logger.warn(
        `No se pudieron leer los ajustes de facturación del POS; se usan los defaults: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return fallback;
    }
  }

  /**
   * `store_settings.invoicing.ecommerce` de la tienda en contexto, con sus
   * defaults ya aplicados. Gemela de `getPosInvoicingSettings()` — mismo
   * contrato, mismo `try/catch` que nunca deja escapar el error, misma razón:
   * quien llame a este método está resolviendo una venta online ya cobrada, y
   * no poder leer una preferencia no puede ser peor que la preferencia misma.
   *
   * ## El fallback legado que su gemela no necesita
   *
   * Antes de caer al default fijo (`DEFAULT_ECOMMERCE_AUTO_EMIT`), se consulta
   * `receipts.auto_issue_invoice` del MISMO JSON. Esa clave es un interruptor
   * que el comerciante SÍ ve y apaga desde la UI ("Emitir factura
   * automáticamente" en Recibos), pero que hasta hoy no tenía ningún lector:
   * apagarlo no cambiaba nada. La migración v3→v4 de `SettingsMigratorService`
   * traslada esa intención ya registrada (sólo el caso explícito `false`) a
   * `invoicing.{pos,ecommerce}.auto_emit` y borra la clave muda — pero esa
   * migración es PEREZOSA: sólo se dispara cuando alguien lee los settings a
   * través de `SettingsService` (panel de configuración,
   * `settings.service.ts:330`) o vía el backfill de superadmin
   * (`SettingsSyncService`, invocado desde
   * `POST /superadmin/settings/sync-all-stores`,
   * `settings-sync.service.ts:57`). Este método consulta `store_settings` con
   * Prisma crudo, así que NUNCA ve la migración correr — para una tienda que
   * apagó el interruptor y cuyo panel nadie ha abierto, sin este fallback
   * seguiría emitiendo automáticamente pese a la preferencia ya declarada.
   *
   * Este fallback es TRANSITORIO: puede retirarse cuando todas las tiendas
   * hayan pasado por el backfill (`sync-all-stores`) y `receipts` ya no cargue
   * la clave en ninguna fila de producción.
   */
  async getEcommerceInvoicingSettings(): Promise<
    Required<EcommerceInvoicingSettings>
  > {
    const fallback: Required<EcommerceInvoicingSettings> = {
      auto_emit: DEFAULT_ECOMMERCE_AUTO_EMIT,
    };

    try {
      const store_id = this.getContext().store_id;
      if (typeof store_id !== 'number') return fallback;

      const row = await this.prisma.store_settings.findFirst({
        where: { store_id },
        select: { settings: true },
      });

      const settings = row?.settings as Record<string, any> | null;
      const ecommerce = settings?.invoicing?.ecommerce;
      const receipts = settings?.receipts;

      if (typeof ecommerce?.auto_emit === 'boolean') {
        return { auto_emit: ecommerce.auto_emit };
      }

      // Sin valor explícito en la clave nueva: el interruptor legado, si fue
      // apagado a mano, gana sobre el default — ver comentario de clase.
      return {
        auto_emit:
          receipts?.auto_issue_invoice === false
            ? false
            : fallback.auto_emit,
      };
    } catch (error) {
      this.logger.warn(
        `No se pudieron leer los ajustes de facturación de e-commerce; se usan los defaults: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return fallback;
    }
  }

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) {
      // B.1 (F-029) — sin contexto no hay tenant que atribuir: 400
      // tipado en vez de 500 crudo. Ningún spec lo aserta (grep 2026-09-11).
      throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
    }
    return context;
  }

  /**
   * Año civil de `value` en la zona de la tienda (store-first,
   * organización-fallback) — Step 8. Reemplaza `getFullYear()` crudo, que lee
   * el año del CONTENEDOR (UTC) y no el de la tienda emisora: una factura
   * hecha después de las 19:00 en Bogotá el 31-dic caía en el año siguiente.
   *
   * Usa la misma bifurcación fiscal que `cbc:IssueDate` (`fiscalIssueDate`):
   * si `value` es un instante real se convierte a la zona; si es medianoche
   * UTC exacta (fecha ya naive) se lee tal cual. Nunca lanza — ante
   * cualquier fallo de resolución de tz cae al año en UTC, que es el
   * comportamiento previo a este cambio.
   */
  private async resolveCivilYear(
    value: Date,
    context: { store_id?: number | bigint | null; organization_id?: number | bigint | null },
  ): Promise<number> {
    return Number((await this.resolveCivilDate(value, context)).slice(0, 4));
  }

  /** Fecha civil ('YYYY-MM-DD') del documento, misma regla que el año. */
  private async resolveCivilDate(
    value: Date,
    context: { store_id?: number | bigint | null; organization_id?: number | bigint | null },
  ): Promise<string> {
    try {
      const timezone =
        context.store_id != null
          ? await resolveStoreTimezone(this.prisma, Number(context.store_id))
          : context.organization_id != null
            ? await resolveOrganizationTimezone(
                this.prisma.withoutScope(),
                Number(context.organization_id),
              )
            : DEFAULT_STORE_TIMEZONE;
      return fiscalIssueDate(value, timezone);
    } catch {
      return value.toISOString().slice(0, 10);
    }
  }

  private async resolveAccountingEntityIdForContext(context: {
    organization_id?: number;
    store_id?: number;
  }): Promise<number> {
    if (
      typeof context.organization_id !== 'number' ||
      typeof context.store_id !== 'number'
    ) {
      throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
    }

    const entity = await this.fiscalScope.resolveAccountingEntityForFiscal({
      organization_id: context.organization_id,
      store_id: context.store_id,
    });

    return entity.id;
  }

  private async assertFiscalPeriodOpen(
    accounting_entity_id: number,
    issue_date: Date,
    action: string,
    organization_id?: number,
  ): Promise<void> {
    // C1 (r5 H1): un solo cierre. La factura lee el MISMO mes y año cerrados
    // de Contabilidad (`fiscal_periods` + cierre anual), no una sesión aparte.
    await assertFiscalDateOpenForInvoicing(this.prisma, {
      organization_id:
        organization_id ?? Number(this.getContext().organization_id),
      accounting_entity_id,
      issue_date,
      action,
    });
  }

  private toFiscalDocumentType(invoice_type: string) {
    if (invoice_type === 'purchase_invoice') return 'support_document';
    if (invoice_type === 'export_invoice') return 'sales_invoice';
    return invoice_type as
      | 'sales_invoice'
      | 'credit_note'
      | 'debit_note'
      | 'support_document'
      | 'support_adjustment_note';
  }

  private isSupportDocumentType(invoice_type: string): boolean {
    return (
      invoice_type === 'purchase_invoice' ||
      invoice_type === 'support_document' ||
      invoice_type === 'support_adjustment_note'
    );
  }

  /** Antes de numerar: sin él la DIAN rechaza y el número queda gastado. */
  private assertSupportPostalCode(
    dto: CreateInvoiceDto,
    supplier: Awaited<
      ReturnType<InvoicingService['loadSupportDocumentSupplier']>
    >,
  ): void {
    if (
      !supplier ||
      (dto.invoice_type !== 'support_document' &&
        dto.invoice_type !== 'support_adjustment_note') ||
      !lacksSupportPostalCode(supplier, supplier.addresses?.postal_code) ||
      hasColombianPostalCode(
        (dto.customer_address as { postal_code?: string } | undefined)
          ?.postal_code,
      )
    ) {
      return;
    }
    throw new VendixHttpException(
      ErrorCodes.INVOICING_SUPPORT_PO_001,
      'Completa la ficha del proveedor: El proveedor no tiene código postal (6 dígitos).',
      { supplier_id: supplier.id, field: 'supplier.postal_code' },
    );
  }

  private async loadSupportDocumentSupplier(dto: CreateInvoiceDto) {
    if (!this.isSupportDocumentType(dto.invoice_type)) return null;
    if (!dto.supplier_id) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_CONFIG_INCOMPLETE,
        'Support documents require a supplier.',
      );
    }

    // Sin filtro de `state` a propósito: el documento soporte se emite sobre
    // una compra que ya ocurrió, y su plazo de radicación ante la DIAN puede
    // vencer después de que el proveedor haya sido inactivado o archivado.
    // Los pickers son los que restringen a `active`; esto solo copia los datos
    // fiscales de la contraparte al documento.
    const supplier = await this.prisma.suppliers.findFirst({
      where: { id: dto.supplier_id },
      select: {
        id: true,
        name: true,
        tax_id: true,
        document_type: true,
        tax_regime: true,
        verification_digit: true,
        addresses: {
          select: {
            address_line1: true,
            address_line2: true,
            city: true,
            state_province: true,
            country_code: true,
            postal_code: true,
            municipality_code: true,
            phone_number: true,
          },
        },
      },
    });

    if (!supplier?.tax_id) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_CONFIG_INCOMPLETE,
        'Support document supplier requires tax_id.',
        { supplier_id: dto.supplier_id },
      );
    }

    return supplier;
  }

  /**
   * Compuerta de correo del adquiriente para la factura de venta MANUAL.
   *
   * Correo efectivo = `dto.customer_email` → correo de la ficha vinculada
   * (`customer_id`, que gana sobre `inline_customer` igual que en `create`) →
   * correo del `inline_customer`. Identidad para la exención de consumidor
   * final con la misma precedencia que el snapshot que `create` persiste.
   *
   * Sólo LEE. Un `customer_id` que no existe en la organización no se juzga
   * aquí: `assertCustomerResolvable` lo rechaza con su propio código.
   */
  private async assertManualInvoiceAcquirerEmail(
    dto: CreateInvoiceDto,
    context: { organization_id?: number | string | null },
  ): Promise<void> {
    if (!INVOICE_TYPES_REQUIRING_ACQUIRER_EMAIL.includes(dto.invoice_type)) {
      return;
    }

    let ficha: {
      email?: string | null;
      document_type?: string | null;
      document_number?: string | null;
      legal_name?: string | null;
      first_name?: string | null;
      last_name?: string | null;
    } | null = null;
    if (dto.customer_id != null) {
      ficha = await this.prisma.users.findFirst({
        where: {
          id: dto.customer_id,
          organization_id: Number(context.organization_id),
        },
        select: {
          email: true,
          document_type: true,
          document_number: true,
          legal_name: true,
          first_name: true,
          last_name: true,
        },
      });
      if (!ficha) return;
    }
    const inline = dto.customer_id == null ? dto.inline_customer : undefined;
    const source = ficha ?? inline ?? null;
    const source_name = source
      ? (source.legal_name ?? '').trim() ||
        `${source.first_name ?? ''} ${source.last_name ?? ''}`.trim()
      : '';

    assertManualAcquirerEmail({
      email_candidates: [dto.customer_email, source?.email],
      document_type: dto.customer_document_type ?? source?.document_type,
      document_number: dto.customer_tax_id ?? source?.document_number,
      name: dto.customer_name ?? (source_name || null),
    });
  }

  /**
   * `customer_id` que no existe, o que pertenece a OTRA organización.
   *
   * Se comprueba a mano porque `users` es el único de los tres identificadores
   * de una factura que `StorePrismaService` NO scopea: su getter devuelve el
   * `baseClient` (ver el comentario «Organization-scoped models (accessible but
   * not scoped in store service)» en `store-prisma.service.ts`), así que un
   * `findFirst` por id a secas ve la tabla entera.
   *
   * Los dos modos de fallo que cierra son distintos y los dos reales:
   *  · id inexistente ⇒ `invoices_customer_id_fkey` rechazaba el INSERT y el
   *    filtro global lo degradaba a `SYS_INTERNAL_001` / 500, con el
   *    consecutivo autorizado ya consumido por `generateNextNumber`.
   *  · id de otra organización ⇒ la FK lo ACEPTA, así que entraba en silencio y
   *    la factura quedaba apuntando al cliente de otro tenant.
   *
   * 422 y no 404 por la misma razón que `INVOICING_CALC_002`: no falta el
   * recurso que se pidió (la factura), sino que el cuerpo referencia uno que no
   * es de quien escribe.
   */
  private async assertCustomerResolvable(
    customer_id: number | null | undefined,
  ): Promise<void> {
    if (customer_id == null) return;
    const context = this.getContext();
    const customer = await this.prisma.users.findFirst({
      where: {
        id: customer_id,
        organization_id: Number(context.organization_id),
      },
      select: { id: true },
    });
    if (!customer) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CALC_004,
        `El cliente ${customer_id} no existe en esta organización. Selecciónalo desde el buscador de clientes, o créalo antes de facturar.`,
        { customer_id },
      );
    }
  }

  /**
   * Task E — snapshot `customer_*` completo derivado de la FICHA vinculada,
   * en el vocabulario de columnas de `invoices` (no el de `ProviderInvoiceData`:
   * `customer_regime`/`customer_tax_responsibilities` allá son
   * `customer_tax_regime`/`customer_fiscal_responsibilities` acá — ver el
   * aviso de nombres en `customer-invoice-data.adapter.ts`).
   *
   * Único punto de composición reusado por `create()`, `buildDraftProjection()`,
   * `createFromOrder()`, `createFromFinancialAccount()`, `createFromSalesOrder()`
   * y `update()`: antes cada uno componía el nombre y la dirección primaria por
   * su cuenta, y `createFromSalesOrder()` cargaba el régimen/responsabilidades/
   * tipo de persona/DV/email/teléfono de la ficha sin escribir ninguno — los
   * tenía en memoria y los dejaba caer.
   *
   * Devuelve `null` cuando no hay ficha (factura manual sin `customer_id`): en
   * ese caso el snapshot sale ÍNTEGRO de `dto.customer_*` en el call site.
   */
  private buildCustomerSnapshotFromFicha(
    customer:
      | {
          legal_name?: string | null;
          first_name?: string | null;
          last_name?: string | null;
          document_type?: string | null;
          document_number?: string | null;
          verification_digit?: string | null;
          email?: string | null;
          phone?: string | null;
          tax_regime?: string | null;
          fiscal_responsibilities?: readonly string[] | null;
          person_type?: string | null;
          addresses?: readonly unknown[] | null;
        }
      | null
      | undefined,
  ): {
    customer_name: string | null;
    customer_tax_id: string | null;
    customer_document_type: string | null;
    customer_verification_digit: string | null;
    customer_email: string | null;
    customer_phone: string | null;
    customer_tax_regime: string | null;
    customer_fiscal_responsibilities: string[] | null;
    customer_person_type: string | null;
    customer_address: unknown | null;
  } | null {
    if (!customer) return null;

    const legal_name = (customer.legal_name ?? '').trim();
    const first_name = (customer.first_name ?? '').trim();
    const last_name = (customer.last_name ?? '').trim();
    const composed_name =
      legal_name || `${first_name} ${last_name}`.trim() || '';

    return {
      customer_name: composed_name || null,
      customer_tax_id: customer.document_number ?? null,
      customer_document_type: customer.document_type ?? null,
      customer_verification_digit: customer.verification_digit ?? null,
      customer_email: customer.email ?? null,
      customer_phone: customer.phone ?? null,
      customer_tax_regime: customer.tax_regime ?? null,
      customer_fiscal_responsibilities: customer.fiscal_responsibilities
        ? [...customer.fiscal_responsibilities]
        : null,
      customer_person_type: customer.person_type ?? null,
      customer_address: customer.addresses?.[0] ?? null,
    };
  }

  /**
   * Task D#4 — mismo cierre que `CustomersService.splitNitAndDv` (ver
   * `customers.service.ts`), aplicado al snapshot `customer_*` de una factura
   * MANUAL. Sólo actúa cuando el tipo declarado es NIT (código DIAN `'31'` o
   * el alias interno `'NIT'`): cualquier otro documento no lleva DV pegado.
   *
   * `document_number` puede llegar con el DV pegado (`'27003183-1'`) porque
   * `create-invoice.dto.ts` no restringe el formato de `customer_tax_id` más
   * allá de `@MaxLength(50)`. Si además viene un `customer_verification_digit`
   * explícito que CONTRADICE al pegado, o el DV (pegado o explícito) no cuadra
   * con el módulo 11 de la DIAN, rechaza ANTES de persistir — igual que
   * `NitDvMatches`, pero cubriendo el caso que ese validador no puede ver
   * porque el DV no viaja en su propio campo.
   */
  private splitInvoiceCustomerNitDv(input: {
    document_type?: string | null;
    document_number?: string | null;
    verification_digit?: string | null;
  }): { document_number: string | null; verification_digit: string | null } {
    const type = (input.document_type ?? '').trim().toUpperCase();
    const is_nit = type === '31' || type === 'NIT';
    const raw_number = (input.document_number ?? '').trim();
    const explicit_dv = (input.verification_digit ?? '').trim();

    if (!is_nit || !raw_number) {
      return {
        document_number: input.document_number ?? null,
        verification_digit: input.verification_digit ?? null,
      };
    }

    const nit_input = raw_number.includes('-')
      ? raw_number
      : explicit_dv
        ? `${raw_number}-${explicit_dv}`
        : raw_number;
    const result = normalizeNit(nit_input);

    // El número traía el DV pegado Y además vino uno explícito: si no
    // coinciden, se declararon dos verdades distintas sobre el mismo dígito.
    const inline_conflict =
      raw_number.includes('-') &&
      Boolean(explicit_dv) &&
      result.provided_dv !== null &&
      result.provided_dv !== explicit_dv;

    if (inline_conflict || (result.provided_dv !== null && result.dv_mismatch)) {
      throw new VendixHttpException(
        ErrorCodes.CUSTOMER_NIT_DV_MISMATCH,
        `El dígito de verificación '${explicit_dv || result.provided_dv}' no corresponde al NIT '${result.number || raw_number}': el módulo 11 de la DIAN da '${result.dv}'. Si escribiste el NIT con el DV pegado, sepáralos: el número va en customer_tax_id sin DV y el DV en customer_verification_digit.`,
        { field: 'customer_verification_digit' },
      );
    }

    return {
      document_number: result.number || raw_number,
      verification_digit: result.dv || explicit_dv || null,
    };
  }

  /**
   * QUI-1451: la nota de ajuste queda en la entidad de su documento soporte,
   * también si esta tienda lo emitió antes de pasar al modo de la organización.
   */
  private async resolveNoteEntityId(
    dto: CreateInvoiceDto,
    context: { organization_id?: number; store_id?: number },
    current_entity_id: number,
  ): Promise<number> {
    if (
      dto.invoice_type !== 'support_adjustment_note' ||
      !dto.related_invoice_id ||
      !(await isOrganizationFiscalMode(
        this.prisma.withoutScope(),
        context.organization_id!,
      ))
    ) {
      return current_entity_id;
    }
    const original = await this.prisma.invoices.findFirst({
      where: { id: dto.related_invoice_id },
      select: { accounting_entity_id: true },
    });
    const source_entity_id = original?.accounting_entity_id;
    if (!source_entity_id || source_entity_id === current_entity_id) {
      return current_entity_id;
    }
    const belongs = await isNoteSourceEntityOfStore(this.prisma.withoutScope(), {
      organization_id: context.organization_id!,
      store_id: context.store_id!,
      source_entity_id,
      current_entity_id,
    });
    return belongs ? source_entity_id : current_entity_id;
  }

  private async loadSupportAdjustmentOriginal(
    dto: CreateInvoiceDto,
    accounting_entity_id: number,
  ) {
    if (dto.invoice_type !== 'support_adjustment_note') return null;
    if (!dto.related_invoice_id) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_VALIDATE_001,
        'Support adjustment notes require the original support document.',
      );
    }

    return this.findAcceptedSupportDocumentOriginal(
      dto.related_invoice_id,
      accounting_entity_id,
    );
  }

  private async findAcceptedSupportDocumentOriginal(
    related_invoice_id: number,
    accounting_entity_id: number,
  ) {
    const original = await this.prisma.invoices.findFirst({
      where: {
        id: related_invoice_id,
        accounting_entity_id,
        invoice_type: { in: ['purchase_invoice', 'support_document'] as any },
      },
      select: {
        id: true,
        invoice_number: true,
        invoice_type: true,
        status: true,
        cufe: true,
        total_amount: true,
        tax_amount: true,
        expense_account_code: true,
      },
    });

    if (!original) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_VALIDATE_001,
        'Original support document was not found in this fiscal entity.',
        { related_invoice_id },
      );
    }

    if (original.status !== 'accepted' || !original.cufe) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_STATUS_002,
        'Original support document must be accepted by DIAN before creating an adjustment note.',
        {
          related_invoice_id: original.id,
          status: original.status,
          has_cuds: Boolean(original.cufe),
        },
      );
    }

    return original;
  }

  private assertSupportExpenseAccount(
    code: string | null | undefined,
  ): Promise<string | null> {
    return assertEntityAccountCode(
      this.prisma,
      Number(this.getContext().organization_id),
      code,
      VENDOR_SUPPORT_DOCUMENT_ACCOUNT_RULE,
    );
  }

  /** Retenciones elegidas en un documento soporte, con la tarifa vigente. */
  private async resolveSupportWithholdings(
    concept_ids: number[],
    issue_date: Date,
    totals: {
      total_before_tax: Prisma.Decimal | number | string;
      tax_amount: Prisma.Decimal | number | string;
      total_amount: Prisma.Decimal | number | string;
    },
    /** Impuestos del documento: la ReteIVA sale solo del IVA. */
    taxes: Parameters<typeof supportDocumentIva>[1],
  ): Promise<PracticedWithholdingLine[]> {
    const ids = [...new Set(concept_ids)];
    if (!ids.length) return [];
    const concepts = await this.prisma.withholding_concepts.findMany({
      where: {
        id: { in: ids },
        organization_id: Number(this.getContext().organization_id),
        is_active: true,
      },
    });
    const missing = ids.filter((id) => !concepts.some((c) => c.id === id));
    if (missing.length) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_WITHHOLDING_002,
        'Una de las retenciones elegidas ya no está disponible.',
        { missing_concept_ids: missing },
      );
    }
    const lines = await buildPracticedWithholdingLines(
      this.prisma.withoutScope(),
      concepts,
      issue_date.toISOString().slice(0, 10),
      {
        subtotal: new Prisma.Decimal(totals.total_before_tax),
        iva_amount: supportDocumentIva(totals.tax_amount, taxes),
      },
    );
    const problem = practicedWithholdingProblem(
      lines,
      new Prisma.Decimal(totals.total_amount),
    );
    if (problem) {
      throw new VendixHttpException(ErrorCodes.INVOICING_VALIDATE_001, problem);
    }
    return lines;
  }

  private withheldTotal(lines: PracticedWithholdingLine[]): Prisma.Decimal {
    return lines.reduce(
      (sum, line) => sum.plus(line.amount),
      new Prisma.Decimal(0),
    );
  }

  async findAll(query: QueryInvoiceDto) {
    const {
      page = 1,
      limit = 10,
      search,
      sort_by = 'created_at',
      sort_order = 'desc',
      status,
      invoice_type,
      date_from,
      date_to,
      customer_id,
      cuds,
      supplier_id,
      contract_id,
      purchase_order_id,
    } = query;

    const skip = (page - 1) * limit;

    // Lookup por CUDS: el CUDS vive en `invoices.cufe` (misma columna física
    // que carga CUFE/CUDE/CUDS). Coincidencia EXACTA — la búsqueda parcial
    // por un substring de 5 chars gasta un índice inútil y nunca trae la fila
    // que el usuario quiere. Un CUDS inexistente devuelve 200 con `data:[]`.
    const trimmed_cuds = cuds?.trim();

    const issued_on =
      date_from || date_to
        ? fiscalDayFilter(
            date_from,
            date_to,
            await resolveStoreTimezoneOrDefault(
              this.prisma,
              RequestContextService.getContext()?.store_id,
            ),
          )
        : undefined;

    const where: Prisma.invoicesWhereInput = {
      ...(search && {
        OR: [
          {
            invoice_number: { contains: search, mode: 'insensitive' as const },
          },
          { customer_name: { contains: search, mode: 'insensitive' as const } },
          {
            customer_tax_id: { contains: search, mode: 'insensitive' as const },
          },
          { notes: { contains: search, mode: 'insensitive' as const } },
        ],
      }),
      ...(status && { status: status as any }),
      ...(invoice_type && { invoice_type: invoice_type as any }),
      ...(customer_id && { customer_id }),
      ...(supplier_id && { supplier_id }),
      // D.2 (FB-09) — filtro por contrato origen. Paridad con `customer_id` /
      // `supplier_id`: solo entra al `where` cuando el query lo trae.
      ...(contract_id && { contract_id }),
      // QUI-684 — documentos soporte generados desde una OC.
      ...(purchase_order_id && { purchase_order_id }),
      ...(trimmed_cuds && { cufe: trimmed_cuds }),
      // `date_to` solo también filtra (antes se ignoraba sin `date_from`).
      // En AND: la búsqueda ya ocupa el `OR` de arriba.
      ...(issued_on && { AND: [issued_on] }),
    };

    const [data, total] = await Promise.all([
      this.prisma.invoices.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sort_by]: sort_order },
        include: {
          customer: {
            select: {
              id: true,
              first_name: true,
              last_name: true,
              legal_name: true,
              person_type: true,
            },
          },
          resolution: {
            select: { id: true, prefix: true, resolution_number: true },
          },
          created_by_user: {
            select: { id: true, first_name: true, last_name: true },
          },
          purchase_order: { select: { id: true, order_number: true } },
        },
      }),
      this.prisma.invoices.count({ where }),
    ]);

    // Paso 13 — retry_status: resolve queue state for invoices in an error or
    // pending-send state with ONE batch query over the page IDs (no N+1).
    const retry_candidate_ids = data
      .filter(
        (invoice: any) =>
          RETRY_ELIGIBLE_SEND_STATUSES.includes(invoice.send_status) ||
          RETRY_ELIGIBLE_TRANSMISSION_STATUSES.includes(
            invoice.transmission_status,
          ),
      )
      .map((invoice: any) => invoice.id);

    const retry_status_map =
      await this.retry_queue.getRetryStatusByInvoiceIds(retry_candidate_ids);

    const data_with_retry = data.map((invoice: any) => ({
      ...invoice,
      retry_status: retry_status_map.get(invoice.id) ?? null,
    }));

    return {
      data: data_with_retry,
      meta: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * El detalle devuelve `retry_status` con el MISMO criterio que `findAll`.
   *
   * No es simetría por gusto: el panel de reintentos del detalle nacía leyendo
   * el `retry_status` que venía en la fila del listado, así que sólo aparecía si
   * el usuario había pasado por la tabla. Abrir la factura por enlace directo
   * —o recargar con el detalle abierto— la dejaba sin panel, y una factura en
   * cola de reintento se veía igual que una abandonada. El dato existía; lo que
   * faltaba era que este endpoint lo publicara.
   *
   * Se reutiliza `getRetryStatusByInvoiceIds` en vez de escribir una consulta
   * por id para que las dos superficies no puedan divergir: si mañana cambia qué
   * cuenta como «en cola», cambia en un solo sitio.
   */
  async findOne(id: number) {
    const invoice = await this.prisma.invoices.findFirst({
      where: { id },
      include: INVOICE_INCLUDE,
    });

    if (!invoice) {
      throw new VendixHttpException(ErrorCodes.INVOICING_FIND_001);
    }

    const retry_eligible =
      RETRY_ELIGIBLE_SEND_STATUSES.includes((invoice as any).send_status) ||
      RETRY_ELIGIBLE_TRANSMISSION_STATUSES.includes(
        (invoice as any).transmission_status,
      );

    // Una factura que no está en estado de error ni pendiente de envío no se
    // consulta contra la cola: sería una consulta garantizada a vacío en el
    // camino más transitado del módulo.
    const retry_status = retry_eligible
      ? ((
          await this.retry_queue.getRetryStatusByInvoiceIds([invoice.id])
        ).get(invoice.id) ?? null)
      : null;

    return { ...invoice, retry_status };
  }

  private assertNoteUsesSpecificRoute(invoice_type: string): void {
    if (invoice_type !== 'credit_note' && invoice_type !== 'debit_note') return;
    const path = invoice_type === 'credit_note' ? 'credit-notes' : 'debit-notes';
    throw new VendixHttpException(
      ErrorCodes.INVOICING_NOTE_SOURCE_001,
      'Las notas crédito y débito se crean por su flujo específico, que valida la fuente y el saldo antes de asignar consecutivo.',
      {
        invoice_type,
        required_route: `/store/invoicing/${path}`,
      },
    );
  }

  /** El índice único es la autoridad también ante dos POST concurrentes. */
  async createIdempotently(
    dto: CreateInvoiceDto,
    options: { require_acquirer_email?: boolean; purchase_order_id?: number } = {},
  ) {
    const context = this.getContext();
    const key = dto.client_request_id?.toLowerCase();
    const findExisting = (client: any = this.prisma) => client.invoices.findFirst({
      where: {
        store_id: context.store_id,
        organization_id: context.organization_id,
        client_request_id: key,
      },
      include: INVOICE_INCLUDE,
    });
    if (!key) return { invoice: await this.create(dto, options), replayed: false };
    const existing = await findExisting();
    if (existing) return { invoice: existing, replayed: true };
    // P2-1 · El número se confirma en la transacción del generador, antes que
    // esta. Si esta falla después de insertar el documento, el número se libera
    // (mismo camino que `releaseAfterFailedCreation`) en vez de quedar quemado.
    type HandedNumber = {
      assigned: Parameters<InvoiceNumberGenerator['linkRecycled']>[0];
      release_context: Parameters<
        InvoiceNumberGenerator['releaseAfterFailedCreation']
      >[1];
    };
    let handed: HandedNumber | null = null;
    try {
      const result = await this.prisma.$transaction(async (tx) => {
        // El lock cubre también el alta inline y el consecutivo: el perdedor
        // no puede fallar por email ni consumir otro número antes del índice.
        await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))',
          `invoice-create:${context.store_id}:${key}`);
        const winner = await findExisting(tx);
        if (winner) return { invoice: winner, replayed: true };
        const invoice = await this.create({ ...dto, client_request_id: key }, {
          ...options, transaction: tx, defer_created_event: true,
          on_number_assigned: (assigned, release_context) => {
            handed = { assigned, release_context };
          },
        });
        return { invoice, replayed: false };
      }, { timeout: 60_000, maxWait: 10_000 });
      // Confirmado: el número ya es del documento. Se anota el reciclado
      // ahora, con un id que existe, y deja de ser liberable.
      const committed = handed as HandedNumber | null;
      handed = null;
      if (committed) {
        await this.invoice_number_generator.linkRecycled?.(
          committed.assigned,
          result.invoice.id,
        );
      }
      if (!result.replayed) this.emitInvoiceCreated(result.invoice);
      return result;
    } catch (error) {
      const failed = handed as HandedNumber | null;
      handed = null;
      if (failed) {
        await this.invoice_number_generator.releaseAfterFailedCreation?.(
          failed.assigned,
          failed.release_context,
        );
      }
      const conflict = error as { code?: string; meta?: { target?: string | string[] } };
      const target = conflict?.meta?.target;
      const keyConflict = Array.isArray(target)
        ? target.includes('store_id') && target.includes('client_request_id')
        : target === 'invoices_store_client_request_id_key';
      if (conflict?.code === 'P2002' && keyConflict) {
        const winner = await findExisting();
        if (winner) return { invoice: winner, replayed: true };
      }
      throw error;
    }
  }

  private emitInvoiceCreated(invoice: { id: number; invoice_number?: string | null; invoice_type?: string }): void {
    this.event_emitter.emit('invoice.created', {
      invoice_id: invoice.id, invoice_number: invoice.invoice_number, invoice_type: invoice.invoice_type,
    });
  }

  /** Sólo los endpoints manuales activan esta regla; no cambia el carril POS. */
  async assertPersistedAcquirerEmail(id: number): Promise<void> {
    const invoice = await this.findOne(id);
    await this.assertManualInvoiceAcquirerEmail(
      invoice as unknown as CreateInvoiceDto,
      this.getContext(),
    );
  }

  async create(
    dto: CreateInvoiceDto,
    options: {
      require_acquirer_email?: boolean;
      transaction?: Prisma.TransactionClient;
      defer_created_event?: boolean;
      /** QUI-684 — solo lo fija `PurchaseOrderSupportDocumentService`; el DTO genérico no lo acepta. */
      purchase_order_id?: number;
      /**
       * P2-1 · Con `transaction` del llamador el número se confirma ANTES que
       * el documento. Si se pasa, `create` entrega aquí el número ya insertado
       * (sin anotar el reciclado) y el llamador lo anota tras su commit o lo
       * libera si su transacción falla.
       */
      on_number_assigned?: (
        assigned: Awaited<
          ReturnType<InvoiceNumberGenerator['generateNextNumber']>
        >,
        release_context: Parameters<
          InvoiceNumberGenerator['releaseAfterFailedCreation']
        >[1],
      ) => void;
    } = {},
  ) {
    const prisma = options.transaction ?? this.prisma;
    this.assertNoteUsesSpecificRoute(dto.invoice_type);
    const context = this.getContext();
    await this.assertInvoicingAreaActive(context, dto.invoice_type);
    const accounting_entity_id = await this.resolveNoteEntityId(
      dto,
      context,
      await this.resolveAccountingEntityIdForContext(context),
    );
    const issue_date = new Date(dto.issue_date);
    await this.assertFiscalPeriodOpen(
      accounting_entity_id,
      issue_date,
      'create',
    );
    const support_supplier = await this.loadSupportDocumentSupplier(dto);
    this.assertSupportPostalCode(dto, support_supplier);
    const support_adjustment_original =
      await this.loadSupportAdjustmentOriginal(dto, accounting_entity_id);

    // QUI-690 Step 3 — Inline customer creation. When the user picks "Crear
    // cliente desde la factura" in the XXL modal, the frontend posts
    // `inline_customer` (full CreateCustomerDto). We materialize the
    // `users.role='customer'` row here, in the same tenant scope as the
    // invoice, and feed the resulting `customer_id` into the invoice. When
    // both `customer_id` and `inline_customer` are sent, `customer_id` wins
    // (matches the rule documented in `CreateInvoiceDto`).
    // Correo obligatorio al EMITIR manualmente, no al guardar un borrador.
    // El punto de entrada activa esta opción con emit_immediately. Antes del cliente
    // en línea y del consecutivo: un rechazo aquí no deja ficha huérfana ni
    // hueco de numeración. Ver `acquirer-email.util.ts`.
    if (options.require_acquirer_email) {
      await this.assertManualInvoiceAcquirerEmail(dto, context);
    }

    let resolved_customer_id = dto.customer_id;
    if (resolved_customer_id == null && dto.inline_customer) {
      resolved_customer_id = await this.createInlineCustomer(
        context,
        dto.inline_customer,
        dto.customer_address,
      );
    } else {
      // Sólo el id que llegó del cliente necesita puerta: el creado en línea
      // acaba de nacer en este mismo tenant.
      await this.assertCustomerResolvable(resolved_customer_id);
    }

    // Task E — ficha del cliente vinculado, mapeada al snapshot `customer_*`
    // de `invoices` (ver `buildCustomerSnapshotFromFicha`). `null` cuando la
    // factura es manual sin `customer_id`: ahí el snapshot sale íntegro de
    // `dto.customer_*`, como antes.
    const linked_customer_ficha =
      resolved_customer_id != null
        ? await prisma.users.findFirst({
            where: { id: resolved_customer_id },
            select: CUSTOMER_FOR_INVOICE_SELECT,
          })
        : null;
    const linked_customer_snapshot = this.buildCustomerSnapshotFromFicha(
      linked_customer_ficha,
    );

    // Task D#4 — separa un NIT con DV pegado ANTES de persistir. El tipo y el
    // número EFECTIVOS son los que realmente se van a grabar (dto explícito →
    // ficha vinculada → proveedor del documento soporte), para no dejar sin
    // validar un NIT que llegó sólo por la ficha o por `support_supplier`.
    const effective_customer_document_type =
      dto.customer_document_type ??
      linked_customer_snapshot?.customer_document_type ??
      support_supplier?.document_type ??
      null;
    const effective_customer_tax_id =
      dto.customer_tax_id ??
      linked_customer_snapshot?.customer_tax_id ??
      support_supplier?.tax_id ??
      null;
    const nit_split = this.splitInvoiceCustomerNitDv({
      document_type: effective_customer_document_type,
      document_number: effective_customer_tax_id,
      verification_digit:
        dto.customer_verification_digit ??
        linked_customer_snapshot?.customer_verification_digit ??
        support_supplier?.verification_digit ??
        null,
    });

    // QUI-690 Step 3 — Inline product creation per line. NOT YET IMPLEMENTED:
    // ProductsService.create is 150+ lines (variants, stock_levels, images,
    // dedup, pricing rules) and refactoring it into a transaction-safe
    // variant is out of scope for this QUI. We accept `inline_product` in
    // the DTO so the frontend contract is stable, but reject at runtime with
    // a clear error so the user knows to create the product first via the
    // products module.
    if (dto.items.some((it) => it.inline_product && !it.product_id)) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'La creación inline de productos desde la factura aún no está implementada. Crea el producto primero en el módulo de productos y luego agrégalo por product_id.',
      );
    }

    // ORDEN DELIBERADO: recalcular ANTES de tomar el consecutivo.
    //
    // `recalculateDocument` puede rechazar el documento, y `generateNextNumber`
    // consume un número del rango autorizado por la DIAN que no se recupera ni
    // se reutiliza. Calcular después dejaba un hueco en la numeración cada vez
    // que la aritmética no cuadraba. Todo lo que pueda fallar por datos del
    // request tiene que fallar por encima de esta línea.
    const line_snapshots = await this.resolveLinePricingSnapshots(dto.items);
    // Las tarifas referenciadas TIENEN que existir y ser de este tenant, y se
    // resuelven ANTES del recálculo porque el catálogo es quien manda sobre la
    // tarifa y el tipo fiscal. Ver `resolveTenantTaxRateCatalog`.
    const tax_catalog = await this.resolveTenantTaxRateCatalog(dto.items);
    // PERFIL CONGELADO. Por encima del consecutivo por la misma razón que todo
    // lo demás en este bloque: sus cuatro puertas (no existe, inactivo, tipo de
    // operación distinto, sin versión) pueden rechazar, y un rechazo por debajo
    // de `generateNextNumber` dejaría un hueco permanente en la numeración
    // autorizada por la DIAN. `null` cuando el documento va por el flujo manual.
    const profile_snapshot = await this.resolveProfileSnapshot(
      dto.profile_id,
      dto.operation_type,
    );
    // Régimen de AIU y validación del objeto del contrato. Por encima del
    // consecutivo por la misma razón que el recálculo: puede rechazar.
    const aiu_context = await this.resolveAiuContext(
      dto.operation_type,
      dto.items,
      dto.aiu_contract_object,
      // Con perfil, el régimen sale de la versión congelada y `store_settings`
      // no se consulta. Sin perfil, `undefined` y el flujo manual queda igual.
      profile_snapshot?.config.aiu,
      // C.7 — los tres controles que ESTA factura puede apartar del perfil.
      {
        taxable_basis: dto.aiu_taxable_basis,
        enforce_minimum_base: dto.aiu_enforce_minimum_base,
        minimum_base_percent: dto.aiu_minimum_base_percent,
      },
    );
    // C.7 — la MISMA compuerta que corre al guardar el perfil
    // (`TAX_MATRIX_CONTRADICTS_REGIME`), reusada acá porque el documento
    // pudo apartarse de la base que el perfil declaró. Ver
    // `assertAiuBaseMatchesProfileMatrix`.
    this.assertAiuBaseMatchesProfileMatrix(
      profile_snapshot?.config,
      aiu_context.aiu,
      dto.operation_type,
      profile_snapshot?.profile_id,
    );
    const calculated = this.recalculateDocument(
      dto.items,
      line_snapshots,
      'invoice:create',
      aiu_context.aiu,
      tax_catalog,
      // B.1 (F-063) — correlación del gate: la factura aún no existe, pero
      // la tienda y la organización sí se saben.
      {
        store_id: context.store_id ?? null,
        organization_id: context.organization_id ?? null,
      },
    );

    // Tasa de cambio: sólo cuando el documento declara divisa y no trae tasa.
    // Nunca bloquea — ver `resolveExchangeRateForDocument`.
    const exchange_rate = await this.resolveExchangeRateForDocument({
      foreign_currency: dto.foreign_currency,
      exchange_rate: dto.exchange_rate,
      exchange_rate_date: dto.exchange_rate_date,
      issue_date: dto.issue_date,
    });

    // Retención resuelta desde la configuración fiscal de las dos partes.
    // Sólo para documentos de VENTA: en el documento soporte el tenant es el
    // comprador y el rol es `practiced`, que `InvoiceFlowService` ya resuelve
    // al aceptar. `null` ⇒ manda lo que declaró el cliente.
    const is_purchase_side =
      dto.invoice_type === 'support_document' ||
      dto.invoice_type === 'support_adjustment_note';
    const resolved_withholding = is_purchase_side
      ? null
      : await this.resolveWithholdingAmount({
          organization_id: context.organization_id,
          store_id: context.store_id,
          customer_id: resolved_customer_id,
          base: calculated.totals.total_before_tax,
          issue_date,
          items: this.buildWithholdingOperationItems(
            dto.items,
            line_snapshots,
            calculated.lines,
          ),
        });

    const is_support = dto.invoice_type === 'support_document';
    if (is_support) assertSupportWithholdingDeclared(dto);
    if (support_adjustment_original) {
      await assertAdjustmentFitsOriginal(
        this.prisma,
        support_adjustment_original,
        calculated.totals,
      );
    }
    const expense_account_code = is_support
      ? await this.assertSupportExpenseAccount(dto.expense_account_code)
      : (support_adjustment_original?.expense_account_code ?? null);
    const support_withholdings =
      is_support && dto.withholding_concept_ids
        ? await this.resolveSupportWithholdings(
            dto.withholding_concept_ids,
            issue_date,
            calculated.totals,
            calculated.header_taxes,
          )
        : null;

    // Generate invoice number from resolution
    const assigned_number =
      await this.invoice_number_generator.generateNextNumber({
        resolution_id: dto.resolution_id,
        document_type: this.toFiscalDocumentType(dto.invoice_type),
        accounting_entity_id,
      });
    const { invoice_number, resolution_id } = assigned_number;

    // Documento con DOS O MÁS tributos distintos: sus filas de `invoice_taxes`
    // se escriben APARTE, una por (línea × tributo) y apuntando a la línea. No
    // pueden ir en este `create` anidado porque los `invoice_items.id` a los que
    // apuntan todavía no existen. Ver `needsPersistedLineTaxes` para por qué el
    // documento de un solo tributo NO se parte.
    const split_line_taxes = this.needsPersistedLineTaxes(
      calculated.header_taxes,
      calculated.lines,
      line_snapshots,
    );
    // Same client type as `prisma` above (the caller's tx or the scoped one).
    const insertInvoice = async (db: typeof prisma) => {
    const row = await db.invoices.create({
      data: {
        organization_id: context.organization_id,
        store_id: context.store_id,
        accounting_entity_id,
        client_request_id: dto.client_request_id,
        fiscal_document_type: this.toFiscalDocumentType(dto.invoice_type),
        invoice_number,
        invoice_type: dto.invoice_type,
        status: 'draft',
        customer_id: resolved_customer_id,
        supplier_id: dto.supplier_id,
        ...(options.purchase_order_id != null && {
          purchase_order_id: options.purchase_order_id,
        }),
        // Task E — con `customer_id` vinculado, el snapshot sale de la FICHA
        // cuando el DTO no trae el campo explícito (el frontend normalmente
        // sólo manda `customer_id`, no cada columna a mano). Sin ficha
        // (factura manual), `dto.customer_*` sigue siendo la única fuente —
        // comportamiento previo intacto.
        customer_name:
          dto.customer_name ??
          linked_customer_snapshot?.customer_name ??
          support_supplier?.name,
        customer_tax_id: nit_split.document_number ?? undefined,
        customer_address:
          dto.customer_address ??
          linked_customer_snapshot?.customer_address ??
          support_supplier?.addresses,
        // Identidad fiscal del adquiriente — SNAPSHOT de la emisión.
        //
        // Hasta la migración `20260815120000_dian_invoice_contract` estos datos
        // no tenían columna: se resolvían desde la ficha viva del cliente en
        // CADA envío a la DIAN. Eso rompe dos cosas. Una, el reenvío de un
        // documento antiguo recalculaba su CUFE con los datos de hoy y ya no
        // reproducía el hash que la DIAN validó. Dos, `customer_document_type`
        // decide si al número se le recorta el dígito de verificación
        // (`dianPartyId()`), así que perderlo es perder la capacidad de
        // recalcular la huella correcta.
        //
        // Persistirlos aquí congela lo que valió al emitir, igual que
        // `customer_address`, que ya seguía este patrón.
        customer_email:
          dto.customer_email ?? linked_customer_snapshot?.customer_email,
        customer_phone:
          dto.customer_phone ?? linked_customer_snapshot?.customer_phone,
        customer_document_type: effective_customer_document_type ?? undefined,
        customer_verification_digit: nit_split.verification_digit ?? undefined,
        customer_tax_regime:
          dto.customer_tax_regime ??
          linked_customer_snapshot?.customer_tax_regime,
        customer_fiscal_responsibilities:
          dto.customer_fiscal_responsibilities ??
          linked_customer_snapshot?.customer_fiscal_responsibilities ??
          undefined,
        // Task D — precedencia: valor declarado en el DTO (factura manual) →
        // `person_type` de la ficha vinculada → NULL (deja que
        // `resolveAcquirerIdentity` derive del código de documento en emisión).
        customer_person_type:
          dto.customer_person_type ??
          (linked_customer_snapshot?.customer_person_type as
            | 'NATURAL'
            | 'JURIDICA'
            | undefined
            | null) ??
          undefined,
        // Forma ('1' contado / '2' crédito) y medio de pago DIAN.
        payment_form: dto.payment_form,
        payment_means_code: dto.payment_means_code,
        // `cbc:CustomizationID`. Se persiste crudo: NULL equivale a '10'
        // (estándar) y esa equivalencia vive en un solo sitio, el builder UBL.
        // Escribir '10' aquí crearía dos representaciones del mismo valor.
        operation_type: dto.operation_type,
        // SNAPSHOT del objeto del contrato AIU con el que se validó la nota
        // CAV03, sea el del documento o el de la tienda. Persistirlo es lo que
        // impide que un cambio de configuración entre la captura y el envío
        // haga que el XML describa un contrato distinto del que se facturó.
        // `undefined` en un documento no-AIU: la columna queda NULL.
        aiu_contract_object: aiu_context.contract_object,
        // SNAPSHOT DEL RÉGIMEN. Misma razón que la línea de arriba, y más
        // grave: el régimen no describe el documento, DECIDE qué parte del
        // contrato es base gravable, y los dos son incompatibles —E.T. art.
        // 462-1 grava A+I+U completo, Decreto 1372/1992 grava sólo la
        // Utilidad—. En emisión el régimen es lo que decide `omit_tax_total`
        // por línea, mientras los importes salen de los tributos persistidos:
        // si el ajuste de la tienda cambia entre la captura y la firma, el XML
        // declara una gravabilidad que no corresponde a los importes que lleva
        // dentro. Eso es rechazo por FAU04 con el consecutivo ya gastado, o
        // peor, aceptación con el IVA equivocado.
        //
        // `undefined` en documentos no-AIU: `resolveAiuContext` devuelve `{}` y
        // las tres columnas quedan NULL.
        aiu_regime: aiu_context.aiu
          ? this.regimeStringFromTaxableBasis(aiu_context.aiu.taxable_basis)
          : undefined,
        // El porcentaje EFECTIVO, no el declarado: bajo `et_462_1` el piso rige
        // aunque la tienda no lo escriba, así que NULL habría significado «no
        // hay piso» en una factura que sí lo tiene. Ausente solo cuando de
        // verdad no aplica: régimen del Decreto 1372, o piso apagado explícito.
        aiu_minimum_percent: aiu_context.aiu
          ? this.resolveAiuMinimumPercent(aiu_context.aiu)
          : undefined,
        aiu_taxable_matrix: aiu_context.aiu
          ? this.buildAiuTaxableMatrix(
              calculated.lines,
              aiu_context.aiu,
              'invoice:create',
            )
          : undefined,
        // PROCEDENCIA CONGELADA — las dos columnas van JUNTAS o ninguna.
        //
        // Apuntan a `invoice_profile_versions` por su único
        // `(profile_id, version)`, no al perfil: lo que la factura debe poder
        // reproducir es la CONFIGURACIÓN con la que se calculó, y esa vive en la
        // versión. El perfil es un puntero móvil; la versión es inmutable.
        //
        // La FK compuesta admite NULL si CUALQUIERA de las dos lo es, así que
        // `(profile_id = 5, profile_version = NULL)` pasaría la FK. El «ambas o
        // ninguna» lo impone el CHECK de la tabla — ver el docblock de las
        // columnas en `schema.prisma`. Escribirlas del mismo objeto, como acá,
        // es lo que hace que el CHECK nunca se ejerza en la práctica.
        profile_id: profile_snapshot?.profile_id,
        profile_version: profile_snapshot?.version,
        // Divisa extranjera: SOLO declara la conversión. El documento se emite
        // siempre en COP (Res. DIAN 000042/2020 art. 73) y el importe legal
        // sigue siendo `total_amount`.
        foreign_currency: dto.foreign_currency,
        foreign_total_amount:
          dto.foreign_total_amount != null
            ? new Prisma.Decimal(dto.foreign_total_amount)
            : null,
        // Tasa manual si la hay; si no, la TRM oficial del día de la operación.
        // `null` cuando ninguna de las dos existe: el builder omite entonces
        // `cac:PaymentExchangeRate`, que es preferible a declararlo con una
        // tasa inventada.
        exchange_rate: exchange_rate ?? null,
        // La fecha de la tasa se congela aunque el usuario no la mande: sin
        // ella, un reenvío no sabría contra qué TRM se convirtió.
        exchange_rate_date: dto.exchange_rate_date
          ? new Date(dto.exchange_rate_date)
          : dto.foreign_currency
            ? issue_date
            : null,
        related_invoice_id: support_adjustment_original?.id,
        ...(expense_account_code ? { expense_account_code } : {}),
        ...(support_withholdings
          ? {
              supplier_withholdings:
                support_withholdings as unknown as Prisma.InputJsonValue,
            }
          : {}),
        resolution_id,
        // `subtotal_amount` es la BASE GRAVABLE, no el bruto capturado.
        //
        // Antes se persistía `Σ quantity × unit_price`, que en una línea con el
        // impuesto incluido en el precio lleva el IVA dentro: la factura
        // declaraba una base inflada y el asiento contable arrancaba
        // descuadrado. `total_before_tax` es la Σ de los
        // `cbc:LineExtensionAmount` que salen al XML — el mismo valor que la
        // DIAN recomputa como `ValFac` del CUFE.
        subtotal_amount: new Prisma.Decimal(calculated.totals.total_before_tax),
        discount_amount: new Prisma.Decimal(calculated.totals.discount_amount),
        tax_amount: new Prisma.Decimal(calculated.totals.tax_amount),
        // Retención resuelta por configuración fiscal; el valor del cliente
        // sólo sobrevive cuando no hay nada que resolver. NO se resta de
        // `total_amount` (§11.9.1).
        withholding_amount:
          resolved_withholding ??
          (support_withholdings
            ? this.withheldTotal(support_withholdings)
            : new Prisma.Decimal(dto.withholding_amount || 0)),
        // `PayableAmount`. NO resta la retención (Anexo 1.9 §11.9.1: la DIAN
        // valida el total sin mirar `cac:WithholdingTaxTotal`) ni el anticipo.
        total_amount: new Prisma.Decimal(calculated.totals.total_amount),
        currency: dto.currency || 'COP',
        issue_date,
        due_date: this.resolveDueDate(dto, issue_date),
        created_by_user_id: context.user_id,
        notes: dto.notes,
        invoice_items: {
          create: dto.items.map((item, index) =>
            this.buildInvoiceItemCreateInput(
              item,
              calculated.lines[index],
              line_snapshots[index],
            ),
          ),
        },
        // Filas de `invoice_taxes` agregadas por el motor desde los impuestos
        // de línea. El `dto.taxes[]` de cabecera sólo sobrevive como camino
        // legacy para documentos sin impuestos tipados por línea: es la única
        // fuente que no se puede recalcular, porque no está atada a ninguna
        // base concreta.
        //
        // `split_line_taxes` corta acá a propósito: ese documento escribe sus
        // tributos después, ya vinculados a la línea. Escribirlos también aquí
        // los DUPLICARÍA —agregado + desglose en la misma tabla— y todo
        // consumidor suma sin filtrar, así que el impuesto del documento saldría
        // al doble.
        ...(split_line_taxes
          ? {}
          : calculated.header_taxes.length > 0
            ? {
                invoice_taxes: {
                  create: calculated.header_taxes.map((t) =>
                    this.buildInvoiceTaxCreateInput(t),
                  ),
                },
              }
            : dto.taxes && dto.taxes.length > 0
              ? {
                  invoice_taxes: {
                    create: this.buildDocumentLevelTaxRows(dto.taxes),
                  },
                }
              : {}),
      },
      include: INVOICE_INCLUDE,
    });
    // Flujos P1.1: invoice.created in the same transaction as the insert.
    await recordTriggerEvent(db, 'invoice.created', {
      store_id: row.store_id,
      invoice_id: row.id,
      invoice_number: row.invoice_number,
      invoice_type: row.invoice_type,
      customer_name: row.customer_name,
      total_amount: row.total_amount,
    });
    return row;
    };
    // With the caller's transaction the event commits with the whole
    // document; without one, the insert and its event commit together.
    //
    // R5 · El consecutivo ya se confirmó en la transacción del generador: si el
    // documento no llega a crearse, el número se libera para reutilizarlo en
    // vez de dejar un hueco.
    let invoice: Awaited<ReturnType<typeof insertInvoice>>;
    try {
      invoice = options.transaction
        ? await insertInvoice(options.transaction)
        : await this.prisma.$transaction((tx) =>
            insertInvoice(tx as typeof prisma),
          );
    } catch (error) {
      await this.invoice_number_generator.releaseAfterFailedCreation?.(
        assigned_number,
        {
          organization_id: context.organization_id!,
          accounting_entity_id,
          store_id: context.store_id ?? null,
          document_type: this.toFiscalDocumentType(dto.invoice_type),
        },
      );
      throw error;
    }
    if (options.on_number_assigned) {
      options.on_number_assigned(assigned_number, {
        organization_id: context.organization_id!,
        accounting_entity_id,
        store_id: context.store_id ?? null,
        document_type: this.toFiscalDocumentType(dto.invoice_type),
      });
    } else {
      await this.invoice_number_generator.linkRecycled?.(
        assigned_number,
        invoice.id,
      );
    }

    // Segunda escritura: el desglose por línea. Sólo para el documento
    // multi-tributo, y sólo porque los ids de las líneas no existían antes.
    let created = invoice;
    if (split_line_taxes) {
      await this.persistLineTaxes(
        invoice.id,
        calculated.lines.map((line) => line.taxes),
        calculated.header_taxes,
        prisma,
      );
      // Se recarga para que el documento devuelto incluya las filas de impuesto
      // recién escritas: sin esto el llamador vería `invoice_taxes: []` y
      // concluiría que la factura nació sin tributos.
      created =
        (await prisma.invoices.findFirst({
          where: { id: invoice.id },
          include: INVOICE_INCLUDE,
        })) ?? invoice;
    }

    // Retenciones declaradas por el cliente: si llegan, se validan, se
    // persisten en `withholding_calculations` y el agregado reemplaza al
    // auto-resuelto del tenant (que también queda disponible vía
    // `accepted` para facturas SIN desglose). Vacío o ausente ⇒ sin cambio.
    if (
      dto.withholdings &&
      dto.withholdings.length > 0 &&
      !support_withholdings &&
      !support_adjustment_original
    ) {
      // Resolver el contexto de tienda/organización desde el ALS — `create()`
      // ya validó que existe vía `assertInvoicingAreaActive`, así que aquí basta
      // con derivar los ids que `applyClientDeclaredWithholdings` exige.
      // Con UUID se reutiliza la transacción de creación también en los hijos.
      const ctx = this.getContext();
      const organization_id = Number(ctx.organization_id);
      const store_id = ctx.store_id != null ? Number(ctx.store_id) : null;

      const aggregated = await this.applyClientDeclaredWithholdings({
        organization_id,
        store_id,
        accounting_entity_id: invoice.accounting_entity_id ?? null,
        invoice_id: invoice.id,
        customer_id:
          invoice.customer_id != null ? Number(invoice.customer_id) : null,
        declared: dto.withholdings,
        on_document: is_support,
        ...(options.transaction ? { client: options.transaction } : {}),
        // Step 8 — año civil de emisión en la zona de la tienda.
        year: await this.resolveCivilYear(new Date(issue_date), {
          store_id,
          organization_id,
        }),
      });

      // Se actualiza `withholding_amount` con el agregado de lo declarado y se
      // recarga el documento para que el llamador lo vea reflejado. El
      //   recalculo automático en `accepted` queda como FALLBACK para facturas
      //   sin desglose explícito: declarado gana sobre auto cuando coexisten.
      if (!aggregated.isZero()) {
        await prisma.invoices.update({
          where: { id: invoice.id },
          data: { withholding_amount: aggregated },
        });
        created =
          (await prisma.invoices.findFirst({
            where: { id: invoice.id },
            include: INVOICE_INCLUDE,
          })) ?? created;
      }
    }

    if (!options.defer_created_event) this.emitInvoiceCreated(created);

    this.logger.log(
      `Invoice ${created.invoice_number} created (ID: ${created.id})`,
    );
    return created;
  }

  /**
   * LA MISMA FACTURA, PROYECTADA EN MEMORIA — sin escribir y sin numerar.
   *
   * ## Por qué existe
   *
   * `create()` toma el consecutivo autorizado JUSTO antes del INSERT, así que
   * la factura nace con su número gastado. Todo lo que se descubra después —
   * que el adquiriente no está identificable ante la DIAN, que la aritmética no
   * recompone, que la resolución no respalda el número— llega tarde: Vendix no
   * tiene forma de explicarle a la DIAN un hueco de numeración, no existe tabla
   * ni reporte de anulación de consecutivo, y el 14/08/2026 una ClTec mal
   * guardada quemó uno real.
   *
   * Esta función arma lo que `create()` armaría, con LOS MISMOS helpers y en el
   * MISMO orden, y se detiene exactamente donde `create()` llamaría a
   * `generateNextNumber`. Lo que devuelve alimenta
   * `InvoiceFlowService.getDraftEmitReadiness`, que corre sobre ella los dos
   * validadores de emisión.
   *
   * ## Qué NO hace, y por qué
   *
   * - **No numera.** El `invoice_number` proyectado es el que
   *   `generateNextNumber` asignaría —`prefix` + el cursor siguiente, con el
   *   mismo suelo `range_from - 1` que aplica el generador—, calculado por
   *   LECTURA. Sirve para que las reglas de rango y prefijo del prevalidador
   *   tengan algo real que medir. `invoice_resolutions.current_number` no se
   *   toca.
   * - **No crea el cliente en línea.** `create()` materializa `inline_customer`
   *   como fila `users`; una previsualización que lo hiciera dejaría clientes
   *   fantasma cada vez que alguien pulsa «Validar». La identidad del
   *   adquiriente se proyecta desde el DTO, que es exactamente lo que se
   *   persistiría como snapshot.
   * - **No traga los rechazos de las puertas de datos.** Periodo fiscal
   *   cerrado, perfil inactivo, régimen AIU contradictorio, cliente de otro
   *   tenant, aritmética imposible: todo eso LANZA, con el mismo
   *   `VendixHttpException` y el mismo texto que devolvería «Crear factura».
   *   Quien las convierte en hallazgos es `InvoiceFlowService.getDraftEmitReadiness`
   *   (`exceptionToFinding`: código → campo/target/cta, con el mensaje real), no
   *   esta función. Lo que SÍ recolecta aquí, sin lanzar, va en
   *   `collected_findings`: DV del NIT, producto en línea y retenciones.
   */
  async buildDraftProjection(dto: CreateInvoiceDto): Promise<{
    invoice: any;
    resolution_secret: StoredTechnicalKey | null;
    /**
     * Rechazos de `create()` que NO impiden proyectar el documento y que el
     * motor único de prevalidación recolecta en vez de lanzar: NIT con DV
     * incoherente, producto en línea sin implementar y retenciones
     * declaradas inválidas (`INVOICING_WITHHOLDING_002/003`).
     */
    collected_findings: EmitReadinessFinding[];
  }> {
    const context = this.getContext();
    await this.assertInvoicingAreaActive(context);
    const accounting_entity_id =
      await this.resolveAccountingEntityIdForContext(context);
    const issue_date = new Date(dto.issue_date);
    // Mismo `action` que usa la creación: el mensaje que el usuario lea acá
    // tiene que ser palabra por palabra el que leería al crear.
    await this.assertFiscalPeriodOpen(
      accounting_entity_id,
      issue_date,
      'create',
    );
    const support_supplier = await this.loadSupportDocumentSupplier(dto);

    // `inline_customer` NO se materializa (ver docblock). Sólo el id que llegó
    // del cliente pasa por la puerta de tenant, igual que en `create()`.
    if (dto.customer_id != null) {
      await this.assertCustomerResolvable(dto.customer_id);
    }

    // ── EL MISMO BLOQUE PRE-NUMERACIÓN DE `create()`, EN EL MISMO ORDEN ──
    const line_snapshots = await this.resolveLinePricingSnapshots(dto.items);
    const tax_catalog = await this.resolveTenantTaxRateCatalog(dto.items);
    const profile_snapshot = await this.resolveProfileSnapshot(
      dto.profile_id,
      dto.operation_type,
    );
    const aiu_context = await this.resolveAiuContext(
      dto.operation_type,
      dto.items,
      dto.aiu_contract_object,
      profile_snapshot?.config.aiu,
      {
        taxable_basis: dto.aiu_taxable_basis,
        enforce_minimum_base: dto.aiu_enforce_minimum_base,
        minimum_base_percent: dto.aiu_minimum_base_percent,
      },
    );
    this.assertAiuBaseMatchesProfileMatrix(
      profile_snapshot?.config,
      aiu_context.aiu,
      dto.operation_type,
      profile_snapshot?.profile_id,
    );
    // La etiqueta de origen dice `invoice:validate-draft` y no `invoice:create`
    // a propósito: si el motor registra un descuadre, la traza tiene que decir
    // que vino de una validación y no de una emisión — si no, un log de
    // previsualizaciones se lee como una racha de facturas rotas.
    const calculated = this.recalculateDocument(
      dto.items,
      line_snapshots,
      'invoice:validate-draft',
      aiu_context.aiu,
      tax_catalog,
      // B.1 (F-063).
      {
        store_id: context.store_id ?? null,
        organization_id: context.organization_id ?? null,
      },
    );
    const exchange_rate = await this.resolveExchangeRateForDocument({
      foreign_currency: dto.foreign_currency,
      exchange_rate: dto.exchange_rate,
      exchange_rate_date: dto.exchange_rate_date,
      issue_date: dto.issue_date,
    });
    const is_purchase_side =
      dto.invoice_type === 'support_document' ||
      dto.invoice_type === 'support_adjustment_note';
    const resolved_withholding = is_purchase_side
      ? null
      : await this.resolveWithholdingAmount({
          organization_id: context.organization_id,
          store_id: context.store_id,
          customer_id: dto.customer_id,
          base: calculated.totals.total_before_tax,
          issue_date,
          items: this.buildWithholdingOperationItems(
            dto.items,
            line_snapshots,
            calculated.lines,
          ),
        });

    const document_type = this.toFiscalDocumentType(dto.invoice_type);
    const { resolution, projected_number, resolution_secret } =
      await this.peekResolutionForDraft(
        accounting_entity_id,
        document_type,
        dto.resolution_id,
        context.store_id ?? null,
      );

    // La ficha VIVA del adquiriente, con el mismo `select` que `send()` lee.
    // `buildAcquirerIdentityInput` la prefiere sobre el snapshot, así que
    // omitirla haría que la puerta juzgara datos distintos de los que se van a
    // emitir — y aprobaría documentos que la DIAN rechaza, o al revés.
    const customer =
      dto.customer_id != null
        ? await this.prisma.users.findFirst({
            where: { id: dto.customer_id },
            select: CUSTOMER_FOR_INVOICE_SELECT,
          })
        : null;
    // Task E — mismo snapshot que `create()` persistiría desde esta ficha.
    const draft_customer_snapshot = this.buildCustomerSnapshotFromFicha(
      customer,
    );

    // HUECO 3 — comprobaciones que `create()` ejecuta DESPUÉS de este bloque y
    // que, lanzadas acá, esconderían todo lo demás que falta. Se corren en modo
    // RECOLECTAR: la misma regla (`splitInvoiceCustomerNitDv`, el rechazo de
    // `inline_product`, las dos puertas de retención), traducida a hallazgo.
    const collected_findings = await this.collectDraftOnlyFindings(dto, {
      customer: draft_customer_snapshot,
      support_supplier,
      organization_id: Number(context.organization_id),
    });

    const split_line_taxes = this.needsPersistedLineTaxes(
      calculated.header_taxes,
      calculated.lines,
      line_snapshots,
    );
    // Las MISMAS filas que se escribirían, por los mismos dos caminos que
    // `create()` + `persistLineTaxes`. `invoice_item_id` no se proyecta: el
    // prevalidador no lo lee y acá no hay ids que apuntar.
    const projected_taxes = split_line_taxes
      ? calculated.lines.flatMap((line) =>
          line.taxes.map((tax) => this.buildInvoiceTaxCreateInput(tax)),
        )
      : calculated.header_taxes.length > 0
        ? calculated.header_taxes.map((tax) =>
            this.buildInvoiceTaxCreateInput(tax),
          )
        : dto.taxes && dto.taxes.length > 0
          ? this.buildDocumentLevelTaxRows(dto.taxes)
          : [];

    const invoice = {
      // Ids NEGATIVOS y no `0`/`undefined`: los mapas por línea del
      // prevalidador (`resolveInclusiveLineOverrides`, `resolveLineUnitCodes`)
      // se llavean por `item.id`, y un id repetido colapsaría dos líneas en
      // una. Negativos porque ninguna fila real los tiene, así que un valor de
      // éstos que se filtrara a una consulta no puede coincidir con nada.
      id: -1,
      organization_id: context.organization_id,
      store_id: context.store_id ?? null,
      accounting_entity_id,
      fiscal_document_type: document_type,
      invoice_number: projected_number,
      invoice_type: dto.invoice_type,
      status: 'draft',
      customer_id: dto.customer_id ?? null,
      supplier_id: dto.supplier_id ?? null,
      customer,
      supplier: support_supplier ?? null,
      // El snapshot del adquiriente TAL COMO SE PERSISTIRÍA — MISMA precedencia
      // que `create()` (Task E): dto explícito → ficha vinculada
      // (`draft_customer_snapshot`) → proveedor del documento soporte →
      // `inline_customer` (cliente aún no creado, sólo aplica sin `customer_id`).
      customer_name:
        dto.customer_name ??
        draft_customer_snapshot?.customer_name ??
        support_supplier?.name ??
        this.draftInlineCustomerName(dto) ??
        null,
      customer_tax_id:
        dto.customer_tax_id ??
        draft_customer_snapshot?.customer_tax_id ??
        support_supplier?.tax_id ??
        dto.inline_customer?.document_number ??
        null,
      customer_address:
        dto.customer_address ??
        draft_customer_snapshot?.customer_address ??
        support_supplier?.addresses,
      customer_email:
        dto.customer_email ??
        draft_customer_snapshot?.customer_email ??
        dto.inline_customer?.email ??
        null,
      customer_phone:
        dto.customer_phone ??
        draft_customer_snapshot?.customer_phone ??
        dto.inline_customer?.phone ??
        null,
      customer_document_type:
        dto.customer_document_type ??
        draft_customer_snapshot?.customer_document_type ??
        dto.inline_customer?.document_type ??
        null,
      customer_verification_digit:
        dto.customer_verification_digit ??
        draft_customer_snapshot?.customer_verification_digit ??
        null,
      customer_tax_regime:
        dto.customer_tax_regime ??
        draft_customer_snapshot?.customer_tax_regime ??
        null,
      customer_fiscal_responsibilities:
        dto.customer_fiscal_responsibilities ??
        draft_customer_snapshot?.customer_fiscal_responsibilities ??
        null,
      // Task D — misma precedencia que `create()`: declarado en el DTO → el
      // `person_type` de la ficha vinculada → `null` (el validador de borrador
      // no deriva del código de documento; eso lo hace `resolveAcquirerIdentity`
      // en emisión).
      customer_person_type:
        dto.customer_person_type ??
        (draft_customer_snapshot?.customer_person_type as
          | 'NATURAL'
          | 'JURIDICA'
          | null
          | undefined) ??
        null,
      operation_type: dto.operation_type ?? null,
      currency: dto.currency || 'COP',
      issue_date,
      due_date: this.resolveDueDate(dto, issue_date),
      exchange_rate: exchange_rate ?? null,
      // La divisa pactada viaja en la proyección para que la puerta de emisión
      // juzgue la TRM (`INVOICING_TRM_001`) con la misma regla que `send()`.
      foreign_currency: dto.foreign_currency ?? null,
      exchange_rate_date: dto.exchange_rate_date ?? null,
      subtotal_amount: new Prisma.Decimal(calculated.totals.total_before_tax),
      discount_amount: new Prisma.Decimal(calculated.totals.discount_amount),
      tax_amount: new Prisma.Decimal(calculated.totals.tax_amount),
      withholding_amount:
        resolved_withholding ??
        new Prisma.Decimal(dto.withholding_amount || 0),
      total_amount: new Prisma.Decimal(calculated.totals.total_amount),
      resolution_id: resolution?.id ?? null,
      resolution,
      invoice_items: dto.items.map((item, index) => ({
        id: -(index + 1),
        ...this.buildInvoiceItemCreateInput(
          item,
          calculated.lines[index],
          line_snapshots[index],
        ),
      })),
      invoice_taxes: projected_taxes,
    };

    return { invoice, resolution_secret, collected_findings };
  }

  /**
   * HUECO 3 de `validate-draft`, en modo RECOLECTAR.
   *
   * Cada comprobación lanza `VendixHttpException` en `create()`; acá se atrapa
   * y se traduce con `exceptionToFinding`. Un error que no sea una excepción
   * conocida se relanza.
   */
  private async collectDraftOnlyFindings(
    dto: CreateInvoiceDto,
    ctx: {
      customer: Record<string, any> | null | undefined;
      support_supplier: any;
      organization_id: number;
    },
  ): Promise<EmitReadinessFinding[]> {
    const findings: EmitReadinessFinding[] = [];
    const collect = (error: unknown): void => {
      const finding = exceptionToFinding(error, {
        customer_id: dto.customer_id ?? null,
      });
      if (!finding) throw error;
      findings.push(finding);
    };

    // NIT con DV pegado o incoherente. Mismos valores EFECTIVOS que `create()`.
    try {
      this.splitInvoiceCustomerNitDv({
        document_type:
          dto.customer_document_type ??
          ctx.customer?.customer_document_type ??
          ctx.support_supplier?.document_type ??
          null,
        document_number:
          dto.customer_tax_id ??
          ctx.customer?.customer_tax_id ??
          ctx.support_supplier?.tax_id ??
          null,
        verification_digit:
          dto.customer_verification_digit ??
          ctx.customer?.customer_verification_digit ??
          ctx.support_supplier?.verification_digit ??
          null,
      });
    } catch (error) {
      collect(error);
    }

    // Producto en línea: `create()` lo rechaza siempre que no traiga `product_id`.
    const inline_index = dto.items.findIndex(
      (it) => it.inline_product && !it.product_id,
    );
    if (inline_index >= 0) {
      collect(
        new VendixHttpException(
          ErrorCodes.SYS_VALIDATION_001,
          'La creación inline de productos desde la factura aún no está implementada. Crea el producto primero en el módulo de productos y luego agrégalo por product_id.',
          { field: `items[${inline_index}].product_id`, line_index: inline_index },
        ),
      );
    }

    // Retenciones declaradas: existencia del concepto y aritmética. Réplica de
    // las dos puertas de `applyClientDeclaredWithholdings`, que además PERSISTE
    // y por eso no se puede invocar desde una previsualización.
    if (dto.withholdings && dto.withholdings.length > 0) {
      try {
        await this.assertDeclaredWithholdingsValid(
          dto.withholdings,
          ctx.organization_id,
        );
      } catch (error) {
        collect(error);
      }
    }

    return findings;
  }

  /**
   * Sólo VALIDA (no persiste) las retenciones declaradas. Mismos códigos,
   * mismos umbrales y mismo truncado que `applyClientDeclaredWithholdings`.
   */
  private async assertDeclaredWithholdingsValid(
    declared: InvoiceWithholdingInputDto[],
    organization_id: number,
  ): Promise<void> {
    const conceptIds = [...new Set(declared.map((w) => w.concept_id))];
    const concepts = await this.prisma.withholding_concepts.findMany({
      where: {
        id: { in: conceptIds },
        organization_id,
        is_active: true,
      },
      select: { id: true, code: true, name: true },
    });
    const byId = new Map<number, { id: number; code: string; name: string }>(
      concepts.map((c: any) => [c.id, c]),
    );
    const missing = conceptIds.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_WITHHOLDING_002,
        `Las siguientes retenciones referencian conceptos que no existen, están inactivos o pertenecen a otra tienda: ${missing.join(', ')}. Revisa la lista de conceptos en Contabilidad → Retenciones.`,
        { missing_concept_ids: missing },
      );
    }
    for (const w of declared) {
      if (w.amount == null) continue;
      const concept = byId.get(w.concept_id)!;
      const rate = new Prisma.Decimal(w.rate);
      const base = new Prisma.Decimal(w.base_amount);
      const computed = base.times(rate).toDP(2, Prisma.Decimal.ROUND_DOWN);
      const declared_amount = new Prisma.Decimal(w.amount);
      if (!declared_amount.minus(computed).abs().lessThanOrEqualTo('0.01')) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_WITHHOLDING_003,
          `La retención del concepto «${concept.code}» (${concept.name}) declara ${declared_amount.toFixed(2)} sobre una base de ${base.toFixed(2)} al ${rate.times(100).toFixed(2)} %, pero esa base y esa tarifa dan ${computed.toFixed(2)}. La diferencia mayor a 1 centavo ya no es truncado: revisa la captura.`,
          {
            concept_id: concept.id,
            declared: declared_amount.toFixed(2),
            computed: computed.toFixed(2),
          },
        );
      }
    }
  }

  /**
   * Nombre proyectado del cliente creado en línea, cuando el DTO no declaró
   * `customer_name`. Jurídica ⇒ razón social; natural ⇒ nombre y apellido,
   * exactamente la precedencia que aplica `resolveAcquirerRail`.
   */
  private draftInlineCustomerName(dto: CreateInvoiceDto): string | null {
    const inline = dto.inline_customer as
      | {
          legal_name?: string | null;
          first_name?: string | null;
          last_name?: string | null;
        }
      | undefined;
    if (!inline) return null;
    const legal = (inline.legal_name || '').trim();
    if (legal) return legal;
    const full = `${inline.first_name || ''} ${inline.last_name || ''}`.trim();
    return full || null;
  }

  /**
   * La resolución que `generateNextNumber` elegiría, y el número que asignaría,
   * SIN asignarlo.
   *
   * Repite el `where` del generador —misma entidad contable, mismo tipo de
   * documento, activa y vigente, y la fila concreta si el DTO la nombró— y su
   * misma regla de suelo: el cursor nunca puede quedar por debajo de
   * `range_from - 1`, porque una resolución con `current_number` a la deriva
   * emitiría números fuera del rango autorizado.
   *
   * NO ESCRIBE la serie interna que el generador daría de alta para una nota
   * sin resolución — pero sí la PROYECTA. La diferencia importa: el generador
   * (`provisionInternalSeries`) abre o reactiva una serie propia para los tipos
   * cuyo `internal_series_prefix` no es `null` (`NASVS` para la nota de ajuste de
   * documento soporte, `NAEVS` para la del documento equivalente), porque esos
   * consecutivos no los autoriza la DIAN y por tanto no hay nada que pedirle a
   * MUISCA. Si la previsualización se limitara al `findFirst`, la PRIMERA nota
   * de ajuste de una tienda saldría de «Validar» con un `RESOLUTION_MISSING`
   * bloqueante mientras «Crear factura» la emitiría sin chistar: el veredicto
   * mentiría justo en el caso que esta función existe para cubrir.
   *
   * Así que acá se replica la MISMA decisión del generador, en lectura:
   *
   * - Resolución nombrada en el DTO y no encontrada ⇒ `null`, igual que
   *   `provisionInternalSeries`, que también se niega a fabricar otra. El
   *   problema es ESA fila, no la ausencia de serie.
   * - Serie interna DORMIDA (existe pero inactiva o vencida) ⇒ se proyecta
   *   reactivada, que es lo que el generador haría con ella, conservando su
   *   cursor: reabrirla en `range_from` reemitiría números ya usados.
   * - Sin fila y con prefijo interno ⇒ se proyecta la serie recién abierta,
   *   con el mismo bloque y la misma vigencia que escribiría el generador.
   * - Sin fila y SIN prefijo interno (factura de venta, documento soporte,
   *   documento equivalente POS) ⇒ `null`. Ahí `RESOLUTION_MISSING` es la
   *   respuesta honesta: ese rango lo autoriza la DIAN y no se inventa.
   *
   * Nada de esto toca la base: `is_active`, `valid_from` y `valid_to` se
   * proyectan en memoria y `invoice_resolutions` queda como estaba.
   */
  private async peekResolutionForDraft(
    accounting_entity_id: number,
    document_type: string,
    requested_resolution_id?: number | null,
    store_id: number | null = null,
  ): Promise<{
    resolution: Record<string, any> | null;
    projected_number: string;
    resolution_secret: StoredTechnicalKey | null;
  }> {
    const now = new Date();
    const client = this.prisma.withoutScope();
    // POR TIENDA · misma selección que el generador: solo las series de la
    // tienda que emite, en los dos modos, y el mismo rechazo si no las hay.
    const scope = await resolveStoreNumberingScope(client, {
      accounting_entity_id,
      store_id,
    });
    if (!scope) {
      throw await buildEstablishmentResolutionMissing(client, {
        store_id: null,
        document_type,
      });
    }
    const pick = await findStoreActiveResolution(client, {
      accounting_entity_id,
      document_type,
      now,
      resolution_id: requested_resolution_id,
      scope,
    });
    const row = pick.row;
    if (
      !row &&
      !pick.ambiguous &&
      scope.organization_entity &&
      isEstablishmentDocumentType(document_type)
    ) {
      throw await buildEstablishmentResolutionMissing(client, {
        store_id: scope.store_id,
        document_type,
      });
    }

    const effective =
      row ??
      (pick.ambiguous
        ? null
        : await this.peekInternalSeries(
            accounting_entity_id,
            document_type,
            requested_resolution_id,
            now,
            scope,
          ));

    if (!effective) {
      return { resolution: null, projected_number: '', resolution_secret: null };
    }

    const floor = effective.range_from - 1;
    const cursor =
      effective.current_number < floor ? floor : effective.current_number;
    const next = cursor + 1;

    return {
      // Sólo las columnas PÚBLICAS de la resolución entran en la proyección: la
      // ClTec viaja aparte, en `resolution_secret`, y la abre el vault dentro
      // de `InvoiceFlowService`. Copiarla acá la metería en un objeto que
      // cualquier `JSON.stringify` de diagnóstico volcaría a un log.
      resolution: {
        id: effective.id,
        resolution_number: effective.resolution_number,
        prefix: effective.prefix,
        range_from: effective.range_from,
        range_to: effective.range_to,
        current_number: effective.current_number,
        valid_from: effective.valid_from,
        valid_to: effective.valid_to,
        is_active: effective.is_active,
      },
      projected_number: `${effective.prefix ?? ''}${next}`,
      resolution_secret: {
        technical_key: effective.technical_key,
        technical_key_encrypted: effective.technical_key_encrypted,
      },
    };
  }

  /**
   * La serie INTERNA que `provisionInternalSeries` abriría o reactivaría, tal
   * como quedaría — sin escribirla. Ver el docblock de `peekResolutionForDraft`
   * para por qué la previsualización tiene que contemplarla.
   *
   * Devuelve una fila con la misma FORMA que `invoice_resolutions` para que el
   * llamador no tenga que distinguir entre una resolución real y ésta. `id`
   * viaja en `null` cuando la serie todavía no existe: el prevalidador sólo
   * llena `scope.resolution_id` si viene, y anunciar un id inventado apuntaría
   * un diagnóstico a una fila ajena.
   */
  private async peekInternalSeries(
    accounting_entity_id: number,
    document_type: string,
    requested_resolution_id: number | null | undefined,
    now: Date,
    scope: StoreNumberingScope,
  ): Promise<{
    id: number | null;
    resolution_number: string;
    prefix: string | null;
    range_from: number;
    range_to: number;
    current_number: number;
    valid_from: Date;
    valid_to: Date;
    is_active: boolean;
    technical_key: string | null;
    technical_key_encrypted: string | null;
  } | null> {
    // El DTO nombró una resolución concreta y no apareció. `provisionInternalSeries`
    // devuelve `null` en ese mismo caso; fabricar una serie acá diría que sí se
    // puede emitir contra una fila que el generador va a rechazar.
    if (requested_resolution_id) return null;

    return projectInternalSeries(this.prisma.withoutScope(), {
      accounting_entity_id,
      document_type,
      now,
      scope,
    });
  }

  /**
   * QUI-690 — Cliente capturado en línea en Facturas → Nueva factura.
   *
   * Delega en `CustomersService.resolveInlineCustomer`, que aplica las MISMAS
   * reglas que el modal de clientes (persona jurídica ⇔ NIT, razón social
   * obligatoria, nombres en '' para jurídica, split NIT/DV, rol `customer` y
   * vínculo `store_users`) y reutiliza el cliente si el documento ya existe en
   * la organización. Antes este método mantenía un alta paralela sin
   * deduplicar: un NIT repetido o un nombre NULL terminaban en 500.
   */
  private async createInlineCustomer(
    context: {
      organization_id?: number;
      store_id?: number;
    },
    dto: CreateCustomerDto,
    invoice_address?: Partial<InvoiceAddressDto> | null,
  ): Promise<number> {
    const store_id = Number(context.store_id);

    if (!Number(context.organization_id) || !store_id) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'Contexto de tienda requerido para crear cliente inline',
      );
    }
    if (!this.customersService) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'Alta de cliente en línea no disponible en este contexto',
      );
    }

    // 6b — la dirección fiscal de la factura se ofrece como `billing` del
    // cliente. `resolveInlineCustomer` sólo la graba si el cliente NACE aquí
    // (un cliente existente conserva su ficha) y nunca bloquea por ella.
    const address_line =
      typeof invoice_address?.address_line === 'string'
        ? invoice_address.address_line.trim()
        : '';
    const { customer_id } = await this.customersService.resolveInlineCustomer(
      store_id,
      dto,
      address_line
        ? {
            billing_address: {
              address_line1: address_line,
              city: invoice_address?.city_name ?? null,
              state_province: invoice_address?.department_name ?? null,
              municipality_code: invoice_address?.city_code ?? null,
              country_code: invoice_address?.country_code ?? 'CO',
              postal_code: invoice_address?.postal_code ?? null,
            },
          }
        : undefined,
    );
    return customer_id;
  }

  /**
   * Snapshot del adquiriente de una factura nacida de una orden. UNA sola
   * construcción para la creación y para el refresco de un borrador colgado
   * (`refreshDraftAcquirer`): la fuente es completa (ficha `users` o datos del
   * invitado), nunca mezclada, y con `force_final_consumer` sale Consumidor
   * final sin copiar la ficha fiscal del cliente.
   */
  private buildOrderAcquirerSnapshot(
    order: {
      customer_id?: number | null;
      users?: any;
      is_guest_checkout?: boolean | null;
      invoice_data_requests?: any[] | null;
    },
    opts?: Pick<CreateFromOrderOptions, 'force_final_consumer'>,
  ) {
    // Compra sin sesión: Consumidor final por defecto (regla del 6-dic, opción
    // B), igual que el opt-in explícito, sin copiar correo, teléfono ni ficha
    // fiscal del cliente vinculado por correo o teléfono. Si el comprador
    // envió «Datos de factura», `isGuestCheckoutOrder` es falso y la factura
    // sale a la ficha que `processRequest` vinculó, como antes.
    if (isGuestCheckoutOrder(order)) {
      opts = { ...opts, force_final_consumer: true };
    }
    const invoiceDataRequest = order.invoice_data_requests?.[0];
    const declared = opts?.force_final_consumer
      ? null
      : buildDeclaredAcquirer(order);
    const acquirerRail = resolveAcquirerRail(declared?.input ?? {});
    // Ficha fiscal (correo, DV, responsabilidades, tipo de persona) solo
    // cuando el titular ES el cliente: con los datos que el comprador envió
    // (`guest_request`), el cliente vinculado por correo o teléfono no aporta
    // nada (QUI-1227).
    const fromCustomer = declared?.source === 'customer' ? order.users : null;
    const fromRequest =
      declared?.source === 'guest_request' ? invoiceDataRequest : null;
    return {
      // Titular = lo que escribió el invitado: el cliente de la orden (vinculado
      // por correo o teléfono) puede ser otra persona, y su ficha viva le gana
      // al snapshot en `resolveAcquirerIdentity` (validar, enviar, PDF). Sin
      // vínculo, mandan los datos guardados, como en una factura manual.
      customer_id:
        declared?.source === 'guest_request' ? null : (order.customer_id ?? null),
      customer_name: acquirerRail.identity.name,
      // Nunca `undefined`: el carril consumidor final persiste el número oficial
      // `222222222222` (ver `resolveAcquirerRail`).
      customer_tax_id: acquirerRail.identity.document_number,
      customer_document_type: acquirerRail.identity.document_type,
      customer_email: !declared
        ? null
        : (fromCustomer?.email ?? invoiceDataRequest?.email ?? null),
      customer_phone: !declared
        ? null
        : (fromCustomer?.phone ?? invoiceDataRequest?.phone ?? null),
      customer_verification_digit: fromCustomer?.verification_digit ?? null,
      customer_fiscal_responsibilities: fromCustomer?.fiscal_responsibilities?.length
        ? fromCustomer.fiscal_responsibilities
        : undefined,
      customer_person_type:
        fromCustomer?.person_type ??
        // Persona natural con NIT: sin el tipo, la emisión la deduce jurídica.
        (declared ? checkoutNitPersonType(invoiceDataRequest) : null) ??
        (fromRequest?.legal_name?.trim() ? 'JURIDICA' : undefined),
    };
  }

  /**
   * Re-sincroniza el titular de un BORRADOR sin numerar con la evaluación actual
   * de la orden (misma construcción que la creación). Un borrador viejo puede
   * traer un Consumidor final de antes, un nombre de una fuente y el número de
   * otra, o ignorar `force_final_consumer`; emitirlo así quemaría el consecutivo
   * con un titular equivocado. Devuelve `true` si cambió algo. Sólo toca
   * `draft`: un documento ya numerado tiene el titular congelado.
   */
  async refreshDraftAcquirer(
    invoice_id: number,
    order_id: number,
    opts?: Pick<CreateFromOrderOptions, 'force_final_consumer' | 'cash_by_mutual_agreement'>,
  ): Promise<boolean> {
    const invoice = await this.prisma.invoices.findFirst({
      where: { id: invoice_id, order_id, status: 'draft' },
      select: {
        id: true,
        payment_form: true,
        payment_means_code: true,
        customer_id: true,
        customer_name: true,
        customer_tax_id: true,
        customer_document_type: true,
        customer_verification_digit: true,
        customer_person_type: true,
      },
    });
    if (!invoice) return false;
    const order = await this.prisma.orders.findFirst({
      where: { id: order_id },
      select: {
        users: {
          select: {
            email: true,
            phone: true,
            document_type: true,
            document_number: true,
            legal_name: true,
            first_name: true,
            last_name: true,
            verification_digit: true,
            person_type: true,
            fiscal_responsibilities: true,
          },
        },
        customer_id: true,
        is_guest_checkout: true,
        invoice_data_requests: { orderBy: { created_at: 'desc' }, take: 1 },
      },
    });
    if (!order) return false;
    const snapshot = this.buildOrderAcquirerSnapshot(order, opts);
    // Un borrador viejo de una orden sin cobrar nació a crédito: si ahora sale a
    // Consumidor final de contado, su forma y medio de pago también se alinean.
    const mutual = isMutualAgreementCash(opts);
    const changed =
      (invoice.customer_id ?? null) !== snapshot.customer_id ||
      invoice.customer_name !== snapshot.customer_name ||
      invoice.customer_tax_id !== snapshot.customer_tax_id ||
      invoice.customer_document_type !== snapshot.customer_document_type ||
      (invoice.customer_verification_digit ?? null) !==
        snapshot.customer_verification_digit ||
      (mutual &&
        (invoice.payment_form !== MUTUAL_AGREEMENT_CASH_MEANS.payment_form ||
          invoice.payment_means_code !== MUTUAL_AGREEMENT_CASH_MEANS.payment_means_code));
    if (!changed) return false;
    // `undefined` leaves the column untouched: what the new holder does not
    // declare must be cleared, or the draft keeps the previous customer's.
    const holder = {
      ...snapshot,
      customer_fiscal_responsibilities:
        snapshot.customer_fiscal_responsibilities ?? Prisma.DbNull,
      customer_person_type: snapshot.customer_person_type ?? null,
    };
    await this.prisma.invoices.updateMany({
      where: { id: invoice_id, status: 'draft' },
      data: mutual
        ? { ...holder, ...MUTUAL_AGREEMENT_CASH_MEANS, due_date: null }
        : holder,
    });
    this.logger.log(`Invoice #${invoice_id} draft holder refreshed from order #${order_id}`);
    return true;
  }

  /**
   * NINGÚN DOCUMENTO DE ORIGEN SE FACTURA DOS VECES.
   *
   * Va **antes** de `generateNextNumber()`, y el orden no es estilístico: ese
   * generador toma el consecutivo bajo `pg_advisory_xact_lock` e incrementa
   * `invoice_resolutions.current_number` en el acto. Un consecutivo tomado y no
   * usado es un hueco en la numeración autorizada de la DIAN, y los huecos no
   * se recuperan. Validar después de numerar sería validar tarde.
   *
   * ## Qué cuenta como «ya facturado»
   *
   * Todo lo que no esté `voided` ni `cancelled`. Una factura anulada libera el
   * documento de origen —esa es exactamente la razón de ser de la anulación—,
   * pero un `draft` NO: el draft ya consumió su consecutivo, así que permitir
   * una segunda emisión sobre una orden con draft pendiente quemaría un segundo
   * número para el mismo hecho económico.
   *
   * El `where` NO filtra por tenant a mano: `this.prisma` es el cliente scoped
   * y ya inyecta `organization_id`/`store_id` (ver `vendix-prisma-scopes`).
   *
   * `reversedIds` recoge las facturas ya revertidas por completo, que no
   * cuentan: quien repita la revisión con la orden bloqueada descarta las mismas.
   */
  private async assertNotAlreadyInvoiced(
    where: { order_id: number } | { sales_order_id: number },
    reversedIds: number[] = [],
  ): Promise<void> {
    // S4: en el caso `order_id`, una factura aceptada revertida por completo
    // con notas crédito ACEPTADAS no cuenta como «ya facturado» (la orden se
    // puede re-facturar tras cambiar el titular). Se descartan una a una; si
    // queda cualquier otra factura viva (o una NC parcial/no aceptada) bloquea.
    let existing: { id: number; invoice_number: string | null; status: string } | null =
      null;
    for (;;) {
      existing = await this.prisma.invoices.findFirst({
        where: {
          ...where,
          // Las facturas de cuenta (reparto financiero) cuelgan de la orden por
          // `order_id` pero no son «la factura de la orden».
          financial_account_id: null,
          invoice_type: 'sales_invoice',
          status: { notIn: ['voided', 'cancelled'] },
          ...(reversedIds.length > 0 ? { id: { notIn: reversedIds } } : {}),
        },
        select: { id: true, invoice_number: true, status: true },
        orderBy: { id: 'desc' },
      });
      if (
        existing &&
        'order_id' in where &&
        existing.status === 'accepted' &&
        this.creditNoteBalance &&
        (await this.creditNoteBalance.isFullyReversedByAcceptedNotes(existing.id))
      ) {
        reversedIds.push(existing.id);
        continue;
      }
      break;
    }

    if (!existing) {
      return;
    }

    throw this.alreadyInvoicedError(existing);
  }

  private alreadyInvoicedError(existing: {
    id: number;
    invoice_number: string | null;
    status: string;
  }): VendixHttpException {
    return new VendixHttpException(
      ErrorCodes.INVOICING_CREATE_002,
      existing.invoice_number
        ? `Este documento ya tiene la factura ${existing.invoice_number}. ` +
            'Anúlala antes de emitir una nueva: cada emisión consume un ' +
            'consecutivo autorizado por la DIAN que no se puede recuperar.'
        : 'Este documento ya tiene una factura en proceso, todavía sin número. ' +
            'No hace falta crear otra: consulta su estado en Facturación.',
      {
        invoice_id: existing.id,
        invoice_number: existing.invoice_number,
        invoice_status: existing.status,
      },
    );
  }

  async createFromOrder(order_id: number, opts?: CreateFromOrderOptions) {
    const context = this.getContext();
    await this.assertInvoicingAreaActive(context);
    const pending_entity = startRead(() =>
      this.resolveAccountingEntityIdForContext(context),
    );

    const pending_order = this.prisma.orders.findFirst({
      where: { id: order_id },
      include: {
        // [print-fiscal-gate / resid-fiscal] — Filtramos líneas canceladas
        // (soft cancel de lina, D2) antes de armar las líneas de la factura.
        // `orders.subtotal_amount`/`tax_amount`/`grand_total` ya excluyen
        // cancelados, pero este `include` relee las líneas y las vuelve a
        // sumar — sin el filtro, el plato cancelado salía como línea
        // fantasma en el XML DIAN y rompía la igualdad header tax = Σ
        // line taxes. Una factura así o se rechaza o se emite con un
        // documento legalmente incorrecto que YA consumió consecutivo de
        // resolución — irreversible ante la DIAN. Filtrar aquí evita
        // ambos escenarios. `order_item_taxes` viaja colgado de la línea
        // cancelada, así que el filtro en cascada es correcto: ningún
        // impuesto de línea cancelada entra al cálculo.
        order_items: {
          where: { cancelled_at: null },
          include: {
            // Solo lo que usa la factura: el nombre de respaldo y «excluido
            // de IVA». El catálogo entero viajaba por cada línea.
            products: { select: { name: true, iva_excluded: true } },
            product_variants: { select: { name: true } },
            order_item_taxes: true,
            refund_items: KEPT_LINE_REFUNDS,
          },
        },
        refunds: KEPT_SHIPPING_REFUNDS,
        dispatch_notes: ORDER_ROUTE_RETURNS,
        // Step 8 — invoice-flow wiring. `legal_name`, `verification_digit`,
        // `tax_regime`, `person_type`, `fiscal_responsibilities`, `ciiu_code`
        // and `is_withholding_agent` were added to `users` by Steps 1-2;
        // pulling them here lets `customer_name` use the JURIDICA razon
        // social when applicable. The full UBL-relevant row reaches the
        // provider at `send()` time via `INVOICE_INCLUDE` in
        // `invoice-flow.service.ts`.
        users: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            legal_name: true,
            email: true,
            phone: true,
            document_type: true,
            document_number: true,
            verification_digit: true,
            tax_regime: true,
            person_type: true,
            fiscal_responsibilities: true,
            ciiu_code: true,
            is_withholding_agent: true,
          },
        },
        invoice_data_requests: {
          orderBy: { created_at: 'desc' },
          take: 1,
        },
        // Los pagos COBRADOS de la orden, con su método de tienda y el método
        // de sistema que lleva el `dian_code`. Es lo que decide el par
        // forma/medio de pago que se declara en `cac:PaymentMeans`. Se usa el
        // include canónico compartido (y no uno escrito a mano acá) porque una
        // superficie que olvide anidar `system_payment_method` no rompe la
        // compilación: se queda sin `dian_code` y declara silenciosamente el
        // default, que es exactamente el defecto que esto cierra.
        payments: COLLECTED_PAYMENT_MEANS_INCLUDE,
      },
    });
    const [entity_read, order_read] = await Promise.allSettled([
      pending_entity,
      pending_order,
    ]);
    if (entity_read.status === 'rejected') throw entity_read.reason;
    if (order_read.status === 'rejected') throw order_read.reason;
    const accounting_entity_id = entity_read.value;
    const order_row = order_read.value;

    if (!order_row) {
      throw new VendixHttpException(ErrorCodes.INVOICING_FIND_003);
    }
    // QUI-1261 — de aquí en adelante la orden es lo que el cliente CONSERVA:
    // sin lo reembolsado ni lo que una ruta no entregó ni cobró (QUI-1376).
    // Sin nada de eso es la misma fila, sin tocar.
    const order = keepUnrefundedOrderUnits(order_row);

    assertNoActiveFinancialSplit(order);
    const reversed_invoice_ids: number[] = [];
    await this.assertNotAlreadyInvoiced(
      { order_id: order.id },
      reversed_invoice_ids,
    );

    // QUI-1160 — single control point for every manual path (invoice-data
    // link, «Facturar» from the order detail): an order with no value at all
    // («Sin costo» services, $0 total and subtotal, no discount) never becomes
    // an electronic invoice. Same refusal as the all-$0-lines gate below
    // (QUI-1161), only earlier. A 100 % coupon is not valueless, but that gate
    // refuses it too when every line ends in $0 and no shipping was charged.
    if (isValuelessOrder(order)) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CREATE_004,
        `La orden #${order.id} no tiene valor a facturar: es «Sin costo» ($0, sin descuento). No se creó la factura electrónica ni se usó ningún número.`,
        { order_id: order.id, reason: 'valueless_order' },
      );
    }

    // A.1 CP-facturacion-fixes: numberless draft. The consecutive is assigned at
    // validate() time (after the cheap gates), so abandoned/unpaid orders consume
    // zero DIAN numbers. `resolution_id` resolves together with the number there.
    // Manual `create()` keeps numbering at creation (explicit human act, ADR-01 scope).

    // Forma base (incidente Pollo Arabe, INC 8 % incluido): los canales ya
    // persisten la base DESPEJADA en `unit_price`/`total_price` (A.3), así
    // que la factura proyectada se expresa en base con `is_inclusive = false`
    // en `invoice_items` Y en `invoice_taxes` — mismo contrato que
    // `utils/split-invoice-projection.util.ts`. El schema lee `is_inclusive =
    // true` como «impuesto DENTRO de `unit_price`»: con la base marcada
    // inclusiva el gate del borrador, `update()` y la NC parcial despejaban
    // dos veces. La inclusividad de origen sigue auditable en
    // `order_item_taxes`, y SÍ decide el split por línea más abajo (incidente
    // #81), que se conserva para no mover un byte del XML.
    // DESCUENTO DE ORDEN e IMPUESTO DE LÍNEA POR UNIDAD (P0-2 / P2-1): ver
    // `projectOrderInvoiceLines`. Sin descuento y sin deriva de más de un
    // centavo, toda línea sale `unchanged` y la factura es la de siempre.
    const lineProjection = projectOrderInvoiceLines(
      order.order_items || [],
      order.discount_amount,
    );
    if (lineProjection.error) {
      const failure = lineProjection.error;
      throw new VendixHttpException(
        failure.code === 'unclosed'
          ? ErrorCodes.INVOICING_CALC_005
          : ErrorCodes.INVOICING_CALC_006,
        failure.code === 'discount_exceeds_lines'
          ? `El descuento de la orden #${order.id} (${failure.discount}) es mayor que el valor de los productos que pueden recibirlo (${failure.eligible_gross}). No se creó la factura ni se usó ningún número. Corrige el descuento de la orden y factura de nuevo.`
          : failure.code === 'unclosed'
            ? `No pudimos repartir el descuento de la orden #${order.id} entre sus productos de forma que la factura sume exactamente lo que pagó el cliente. No se creó la factura ni se usó ningún número. Escríbenos a soporte con el número de la orden para facturarla.`
            : `Un producto de la orden #${order.id} tiene un impuesto mal configurado (${failure.detail}), así que no se puede repartir el descuento de la orden sin cambiar lo que se declara. No se creó la factura ni se usó ningún número. Revisa el impuesto de ese producto en la orden o escríbenos a soporte.`,
        { order_id: order.id, detail: `order_discount:${failure.code}` },
      );
    }
    // QUI-1161 — LÍNEAS EN $0 FUERA DE LA FACTURA. Una línea que queda con
    // base y cuota en cero (servicio de estación sin tarifa, cortesía, ítem
    // descontado al 100 %) viajaba al XML con `LineExtensionAmount` 0 y sin
    // precio de referencia: la DIAN la rechaza (FAW01) y la venta queda
    // cobrada sin factura válida. Se excluye aquí, DESPUÉS del reparto del
    // descuento (no recibe parte: su bruto es cero) y ANTES de armar líneas,
    // cabecera y filas de impuesto, que leen todas este mismo conjunto. La
    // línea sigue en la orden, el ticket y el detalle.
    const billable = selectBillableOrderInvoiceLines(
      order.order_items || [],
      lineProjection.lines,
    );
    const orderItems = billable.items;
    const projectedLines = billable.lines;
    if (orderItems.length === 0 && Number(order.shipping_cost || 0) <= 0) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CREATE_004,
        order !== order_row
          ? `La orden #${order.id} no tiene nada que facturar: todo lo que se cobró ya fue reembolsado. No se creó la factura electrónica ni se usó ningún número.`
          : `La orden #${order.id} no tiene valor a facturar: todas sus líneas están en $0 y sin impuesto. No se creó la factura electrónica ni se usó ningún número.`,
        { order_id: order.id, excluded_lines: billable.excluded },
      );
    }
    if (billable.excluded > 0) {
      this.logger.log(
        `Order #${order.id}: ${billable.excluded} línea(s) en $0 sin impuesto fuera de la factura electrónica (QUI-1161).`,
      );
    }
    // Filas de la orden con la base y las cuotas ya proyectadas: es lo que
    // agregan `aggregateOrderTaxes` y `computeOrderInvoiceSubtotal`, para que
    // cabecera, filas y líneas lean el MISMO número.
    const projectedOrderItems = orderItems.map(
      (item: any, index: number) => {
        const line = projectedLines[index];
        if (line.reason === 'unchanged') return item;
        return {
          ...item,
          total_price: line.base,
          order_item_taxes: (item.order_item_taxes || []).map(
            (row: any, row_index: number) => ({
              ...row,
              tax_amount: line.tax_amounts[row_index],
            }),
          ),
        };
      },
    );
    const productItems = orderItems.map((item: any, index: number) => {
      const projectedLine = projectedLines[index];
      // Nombre-primero: la descripción del catálogo que trae la línea es
      // respaldo, nunca titular (ver `resolveOrderInvoiceLineDescription`).
      const description = resolveOrderInvoiceLineDescription(item);
      const quantity = Number(item.quantity || 1);
      const unit_price = Number(item.unit_price || 0);
      // `order_items` no tiene columna de descuento: el de la línea es el que
      // proyecta el reparto del descuento de orden (o el ajuste de P2-1).
      const discount = projectedLine.discount.toNumber();
      // El impuesto de la línea COMPLETA, leído del snapshot persistido.
      //
      // `order_items.tax_amount_item` es el impuesto POR UNIDAD DE PRECIO
      // (ADR-10), y la unidad de precio NO es la unidad de stock: el propio
      // `schema.prisma` fija que «el total de la línea es
      // `unit_price * quantity / price_unit_quantity`». Multiplicar por
      // `quantity` a secas declaraba DOCE veces el impuesto cobrado en una
      // caja x12 vendida como caja (`price_unit_quantity` 12), y el de un
      // solo kilo en una línea por PESO (donde el multiplicador real es
      // `order_items.weight`, no `quantity`).
      //
      // `resolveOrderLineTaxTotal` es la definición ÚNICA de esa magnitud —la
      // misma que ya consumen `table-sessions.service.ts`,
      // `payments.service.ts` y `dispatch-notes.service.ts`— y aplica la
      // prioridad canónica: Σ `order_item_taxes` cuando la línea trae
      // desglose (el snapshot de lo que se cobró, que soporta desglose mixto
      // y es EXACTAMENTE la fuente que `aggregateOrderTaxes` agrega en la
      // cabecera), y sólo sin filas cae al escalar × `resolveLineUnits`
      // (peso → escala → cantidad). No se re-aplica `price_unit_quantity`
      // fuera del helper: ese campo ya colapsó presentación y peso, y
      // aplicarlo dos veces rompe el multiplicador.
      //
      // Con esto el escalar de línea deja de divergir de los cubos de
      // cabecera —desglose que YA era correcto—, y `checkTaxInclusiveTotal`
      // (FAU06) deja de abortar la firma por esta causa DESPUÉS de que
      // `validate()` consumió el consecutivo DIAN.
      const tax =
        projectedLine.reason === 'unchanged'
          ? resolveOrderLineTaxTotal(item)
          : projectedLine.tax_total.toNumber();
      const total_amount =
        projectedLine.reason === 'unchanged'
          ? Number(item.total_price || quantity * unit_price - discount) + tax
          : projectedLine.base.plus(projectedLine.tax_total).toNumber();
      return {
        product_id: item.product_id,
        product_variant_id: item.product_variant_id,
        description,
        quantity: new Prisma.Decimal(quantity),
        unit_price: new Prisma.Decimal(unit_price),
        discount_amount: new Prisma.Decimal(discount),
        tax_amount: new Prisma.Decimal(tax),
        total_amount: new Prisma.Decimal(total_amount),
        is_inclusive: false,
        // Se congela al facturar: excluido no es lo mismo que exento (QUI-1208).
        // Si se vendió con tributo (IVA 0 %), manda lo vendido.
        ...(item.products?.iva_excluded && !item.order_item_taxes?.length
          ? { iva_excluded: true }
          : {}),
        // `order_items.price_unit_quantity` (snapshot de `products.price_unit_quantity`
        // al vender, ver el schema): a cuántas unidades de stock corresponde
        // `unit_price`. Sin copiarlo, el prevalidador (`fiscal-document.validator.ts`
        // L620/L744) recompone `LineExtensionAmount` como `unit_price * quantity`
        // (NULL ⇒ 1) en vez de `unit_price * quantity / price_unit_quantity`, y una
        // línea vendida por caja/empaque (`price_unit_quantity` > 1) dispara
        // `HEADER_LINE_EXTENSION_MISMATCH` (FAU02) contra el total realmente cobrado.
        price_unit_quantity:
          typeof item.price_unit_quantity === 'number'
            ? item.price_unit_quantity
            : null,
        // "Empaque por tarifa" snapshot propagated from the order line so the
        // invoice mirrors the order PDF (tier label + packaging units consumed).
        // `invoice_items` no guarda el peso: en una línea de PESO el número es
        // la pesada en unidades de stock (180 g), no un empaque, y copiarlo
        // haría que el PDF, el detalle de factura y la unidad DIAN la lean como
        // presentación ("× 180 unid/empaque"). Se omite, como antes.
        applied_price_tier_name:
          item.applied_price_tier_name_snapshot ?? null,
        stock_units_consumed:
          typeof item.stock_units_consumed === 'number'
            ? packagingStockUnits(item)
            : null,
        // Serial number(s) snapshot (CSV) copied from the order line so the
        // invoice carries the same serials at emission time (QUI-431).
        serial_numbers_snapshot: item.serial_numbers_snapshot ?? null,
      };
    });
    const shippingCost = Number(order.shipping_cost || 0);
    // IMPUESTO DEL ENVÍO desde la COPIA de la orden (`orders.shipping_tax_*`,
    // ver `resolveInvoiceShippingTax`). Con copia, la línea Envío se expresa
    // en forma base —`unit_price` = base, `tax_amount` = impuesto,
    // `is_inclusive = false`, como las líneas de producto— y su total sigue
    // siendo el bruto que pagó el cliente: `total_amount` no se mueve. Sin
    // copia la línea sale EXACTAMENTE como antes (sin `is_inclusive`).
    // B7: la copia se resuelve SIEMPRE, incluso con `shipping_cost = 0`. Una
    // copia con impuesto y envío 0 es incoherente y la guarda la rechaza
    // (`amount_not_below_cost`); nunca se omite en silencio.
    const shippingTax = resolveInvoiceShippingTax(order);
    // Copia incoherente (sin tarifa, tipo fuera de iva/inc, impuesto ≥ costo):
    // se RECHAZA. Facturar el envío sin tributo dejaría la factura
    // declarando menos impuesto del que la orden y la contabilidad registran,
    // e inventar la tarifa es peor. El borrador nace sin numerar, así que no
    // se consume consecutivo.
    if (!shippingTax.applies && shippingTax.reason !== 'none') {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CALC_006,
        `La orden #${order.id} tiene una copia del impuesto del envío incoherente ` +
          `(${describeShippingTaxIncoherence(shippingTax.reason)}): no se puede ` +
          'facturar sin inventar la tarifa ni omitir un impuesto que la orden ya cobró. ' +
          'Corrige el impuesto del envío desde el detalle de la orden (Reparar impuesto del envío) y factura de nuevo.',
        { order_id: order.id, detail: `shipping_tax:${shippingTax.reason}` },
      );
    }
    const shippingBase = shippingTax.applies
      ? shippingTax.base.toNumber()
      : shippingCost;
    const shippingLine = shippingTax.applies
      ? {
          product_id: null,
          product_variant_id: null,
          description: 'Envio',
          quantity: new Prisma.Decimal(1),
          unit_price: shippingTax.base,
          discount_amount: new Prisma.Decimal(0),
          tax_amount: shippingTax.tax_amount,
          total_amount: shippingTax.gross,
          is_inclusive: false,
          applied_price_tier_name: null,
          stock_units_consumed: null,
          serial_numbers_snapshot: null,
        }
      : {
          product_id: null,
          product_variant_id: null,
          description: 'Envio',
          quantity: new Prisma.Decimal(1),
          unit_price: new Prisma.Decimal(shippingCost),
          discount_amount: new Prisma.Decimal(0),
          tax_amount: new Prisma.Decimal(0),
          total_amount: new Prisma.Decimal(shippingCost),
          applied_price_tier_name: null,
          stock_units_consumed: null,
          serial_numbers_snapshot: null,
        };
    const items =
      shippingCost > 0 ? [...productItems, shippingLine] : productItems;

    // A.4: el subtotal es Σ de BASES gravables y ya llega despejado desde
    // los canales (POS y checkout persisten la base en `unit_price`): no se
    // resta nada acá. Con líneas agregadas, idéntico a hoy; con inclusivas,
    // el total == precio porque la base + la cuota suman el publicado.
    //
    // F-056: fórmula fijada y documentada en `computeOrderInvoiceSubtotal`
    // (arriba del todo en este archivo) — ahí está el porqué de las tres
    // lecturas descartadas de ADR-04.
    // Con impuesto en el envío el subtotal suma la BASE del envío, no el
    // bruto: el impuesto viaja en `tax` y `subtotal + tax` sigue dando el total.
    // Base NETA del descuento proyectado: FAU02 compara `subtotal_amount`
    // contra Σ `LineExtensionAmount`, que ya resta el descuento de línea.
    // Sumas en coma flotante: se cierran al centavo para que la cabecera no
    // persista ruido (`8906.869999…`) ahora que las líneas llevan descuento.
    const toCents = (n: number) => Math.round(n * 100) / 100;
    const subtotal = toCents(
      computeOrderInvoiceSubtotal(projectedOrderItems, shippingBase),
    );
    const discount = toCents(
      items.reduce(
        (acc: number, item: any) => acc + Number(item.discount_amount),
        0,
      ),
    );
    const tax = toCents(
      items.reduce(
        (acc: number, item: any) => acc + Number(item.tax_amount),
        0,
      ),
    );
    // `subtotal` ya es neto del descuento de línea (ver arriba): restarlo otra
    // vez lo contaría dos veces. Sin descuento `discount` es 0 y el total es el
    // de siempre.
    const total = toCents(subtotal + tax);

    // Aggregate the order's per-line typed taxes (order_item_taxes) into invoice
    // header-level invoice_taxes, one row per (name, rate, fiscal type,
    // inclusive flag). Without this, invoices created from an order reached
    // DIAN with NO taxes and fell back to a default 19% IVA.
    // Agregación pura en `aggregateOrderTaxes` (cubierta por la matriz
    // fiscal sin DB); acá sólo se consume. `taxGroups` sobrevive como
    // `{ size }` para no tocar la decisión de split de abajo.
    const {
      order_line_taxes: orderLineTaxes,
      header_rows: invoiceTaxRows,
      distinct_group_count: distinctGroupCount,
      tax_scalar_without_breakdown: taxScalarWithoutBreakdown,
    } = aggregateOrderTaxes(projectedOrderItems);
    // F-090 (eje de código de F-053) — población 3 de `aggregateOrderTaxes`
    // (ver su docblock): líneas con `tax_amount_item` > 0 pero SIN filas
    // `order_item_taxes` no aportan nada a `invoiceTaxRows` y hoy se ven
    // IDÉNTICAS a una línea exenta correcta — la factura resultante puede
    // quedar con `invoice_items` cargando impuesto en su escalar e
    // `invoice_taxes` vacío, y nada lo señalaba. Este warn —mismo shape que
    // los demás del dominio (`[label]${formatGateCorrelation(...)} mensaje`,
    // ver `recalculateDocument`/`invoice:create-from-contract`)— es lo único
    // que hace contable en producción esta población, que es justo lo que
    // F-090 dice que hoy no se puede. No se sintetiza la fila que falta
    // (ver docblock de `aggregateOrderTaxes`): se reporta el conteo y los
    // índices para que quien investigue pueda ir directo a la línea.
    //
    // Task 3a (Agente D, 2026-09-27) — INTENTAMOS convertir esto en un throw
    // fail-closed (`INVOICING_CALC_001`), asumiendo que una línea escalar sin
    // desglose es siempre un documento internamente incoherente. Es FALSO:
    // `invoicing.service.tax-matrix.spec.ts` ("caja x24 SIN desglose: el
    // escalar cae al fallback y escala por unidades de precio ($8.000)" y
    // "línea por PESO: el multiplicador es `weight`") prueba, contra el
    // camino real, que esta MISMA población (F-090) tiene una resolución
    // deliberada y ya probada: la línea se factura con su escalar
    // `tax_amount_item` ESCALADO por `quantity / price_unit_quantity` (o por
    // `weight`), sin sintetizar una fila `order_item_taxes`/`invoice_taxes` —
    // exactamente lo que el docblock de `aggregateOrderTaxes` ya documentaba
    // ("no se sintetiza la fila que falta"). El throw rompía ambos tests.
    // Revertido en su momento: se dejó el warn original. El riesgo de
    // `HEADER_TAX_TOTAL_MISMATCH` que motivó el intento SÍ se cierra ahora
    // (Agente E, 2026-09-27, ver el bloque siguiente): el throw fail-closed
    // vuelve, pero condicionado a que NINGUNA fuente real (producto o
    // hermano de la misma orden) resuelva la tarifa — la población que
    // `tax-matrix.spec.ts` ya prueba contra el escalador de unidades de
    // precio ahora resuelve por asignación de producto (fixture actualizado
    // en esos dos tests) y nunca llega al throw.
    if (taxScalarWithoutBreakdown.count > 0) {
      this.logger.warn(
        `[invoice:create-from-order]${formatGateCorrelation({
          store_id: context.store_id ?? null,
          organization_id: context.organization_id ?? null,
          order_id: order.id,
        })} F-090: ${taxScalarWithoutBreakdown.count} línea(s) con ` +
          `tax_amount_item > 0 y sin desglose order_item_taxes (índices: ` +
          `${taxScalarWithoutBreakdown.line_indexes.join(', ')}); quedan ` +
          `fuera de invoice_taxes — no se sintetiza la fila faltante`,
      );
    }
    // F-090 remediación (Agente E, 2026-09-27) — el warn de arriba deja de
    // ser el único rastro. Cada línea de la población 3 se resuelve contra
    // UNA fuente real —la asignación de impuesto del producto primero, una
    // fila `order_item_taxes` real de un hermano de la MISMA orden después
    // (`resolveOrphanLineTax`, `./utils/orphan-line-tax.util.ts`)— y, si
    // ninguna la explica sin ambigüedad (misma tolerancia de 1 ¢ que
    // `FiscalDocumentValidator`), el documento se corta con
    // `INVOICING_CALC_001` ANTES de tocar el consecutivo DIAN. La función
    // PURA `aggregateOrderTaxes` sigue sin sintetizar nada (su docblock
    // sigue siendo cierto); esto vive acá, en el llamador con Prisma, que sí
    // tiene catálogo y hermanos reales para mirar.
    if (taxScalarWithoutBreakdown.count > 0) {
      const siblingCandidates = buildSiblingTaxCandidates(projectedOrderItems);
      const round2 = (n: number) => Math.round(n * 100) / 100;
      // Consulta SEPARADA y acotada (`select`, no `include` anidado dentro
      // de la mega-consulta de arriba) por los `product_id` de las líneas
      // huérfanas — nunca las de `orders.findFirst`. Anidar
      // `product_tax_assignments -> tax_categories -> tax_rates` DENTRO del
      // `include` gigante de `orders.findFirst` hacía que `backend-typecheck`
      // reventara por heap (medido: PASA con 6144 MB, FALLA con el techo por
      // defecto de 3072 MB de `buildcheck.sh` — ver `buildcheck-dev`) porque
      // el chequeo de tipos de Prisma es combinatorio sobre el árbol
      // COMPLETO del `include`. Esta consulta aparte, del mismo tamaño que
      // la de arriba (línea ~6828, `resolveWithholdingAmount`), no paga ese
      // costo porque su tipo no se anida dentro del otro.
      const orphanProductIds = Array.from(
        new Set(
          taxScalarWithoutBreakdown.line_indexes
            .map((i) => (projectedOrderItems[i] as any)?.product_id)
            .filter(
              (id: unknown): id is number =>
                typeof id === 'number' && Number.isFinite(id),
            ),
        ),
      );
      const orphanProducts = orphanProductIds.length
        ? await this.prisma.products.findMany({
            where: { id: { in: orphanProductIds } },
            select: {
              id: true,
              product_tax_assignments: {
                select: {
                  is_inclusive: true,
                  tax_categories: {
                    select: {
                      tax_type: true,
                      is_inclusive: true,
                      tax_rates: { select: { id: true, name: true, rate: true } },
                    },
                  },
                },
              },
            },
          })
        : [];
      const orphanProductById = new Map(orphanProducts.map((p) => [p.id, p]));
      for (const lineIndex of taxScalarWithoutBreakdown.line_indexes) {
        const sourceItem: any = projectedOrderItems[lineIndex];
        const taxable_amount = Number(sourceItem?.total_price || 0);
        const tax_amount = resolveOrderLineTaxTotal(sourceItem);
        if (tax_amount <= 0) continue; // ya descartado arriba; defensivo
        const resolution = resolveOrphanLineTax({
          taxable_amount,
          tax_amount,
          product_candidates: extractProductTaxCandidates(
            orphanProductById.get(Number(sourceItem?.product_id)),
          ),
          sibling_candidates: siblingCandidates,
        });
        if (!resolution.resolved) {
          throw new VendixHttpException(
            ErrorCodes.INVOICING_CALC_001,
            `La orden #${order.id}, línea ${lineIndex + 1}, cobra ` +
              `${tax_amount} de impuesto sin fila de desglose y ` +
              `${
                resolution.reason === 'ambiguous'
                  ? 'más de una tarifa real la explica igual de bien'
                  : 'ninguna tarifa real del producto ni de una línea hermana de la misma orden la explica'
              } — no se inventa la tarifa. No se creó la factura ni se ` +
              `usó ningún número. Revisa la asignación de impuesto del ` +
              `producto (o el desglose de la línea de origen) y factura de nuevo.`,
            {
              order_id: order.id,
              detail: `orphan_line_tax:${lineIndex}:${resolution.reason}`,
            },
          );
        }
        const resolved = resolution.resolved;
        const persistedRow: InvoiceTaxRowInput = {
          tax_rate_id: resolved.tax_rate_id,
          tax_name: resolved.tax_name,
          tax_rate: orderTaxFractionToInvoiceRate(
            resolved.tax_rate,
            resolved.tax_type,
          ),
          taxable_amount: round2(taxable_amount),
          tax_amount: round2(tax_amount),
          tax_type: resolved.tax_type,
          is_inclusive: resolved.is_inclusive,
        };
        orderLineTaxes[lineIndex] = [
          ...(orderLineTaxes[lineIndex] || []),
          persistedRow,
        ];
        const group = invoiceTaxRows.find(
          (existing) =>
            existing.tax_name === persistedRow.tax_name &&
            Number(existing.tax_rate) === Number(persistedRow.tax_rate) &&
            existing.tax_type === persistedRow.tax_type &&
            (existing.tax_rate_id ?? null) ===
              (persistedRow.tax_rate_id ?? null) &&
            (existing.is_inclusive === true) ===
              (persistedRow.is_inclusive === true),
        );
        if (group) {
          group.taxable_amount = round2(
            Number(group.taxable_amount || 0) + taxable_amount,
          );
          group.tax_amount = round2(
            Number(group.tax_amount || 0) + tax_amount,
          );
        } else {
          invoiceTaxRows.push({ ...persistedRow });
        }
      }
    }
    // La línea de ENVÍO, cuando existe, se añade al final de `items` y no
    // lleva tributos: se representa como un arreglo vacío para que el
    // alineamiento por posición contra `invoice_items` siga siendo cierto.
    //
    // Con impuesto en el envío la línea lleva SU fila (base del envío +
    // impuesto) y esa misma fila se funde en el agregado de cabecera —misma
    // clave que `aggregateOrderTaxes`: (nombre|tarifa|tipo|id|inclusivo)— para
    // que el respaldo de `persistLineTaxes` (cabecera sin vínculo) también la
    // lleve y `invoices.tax_amount` = Σ filas (FAU06).
    if (shippingCost > 0) {
      if (shippingTax.applies) {
        const row = shippingTax.tax_row;
        orderLineTaxes.push([{ ...row }]);
        const round2 = (n: number) => Math.round(n * 100) / 100;
        const group = invoiceTaxRows.find(
          (existing) =>
            existing.tax_name === row.tax_name &&
            Number(existing.tax_rate) === Number(row.tax_rate) &&
            existing.tax_type === row.tax_type &&
            (existing.tax_rate_id ?? null) === (row.tax_rate_id ?? null) &&
            (existing.is_inclusive === true) === (row.is_inclusive === true),
        );
        if (group) {
          group.taxable_amount = round2(
            Number(group.taxable_amount || 0) + Number(row.taxable_amount || 0),
          );
          group.tax_amount = round2(
            Number(group.tax_amount || 0) + Number(row.tax_amount || 0),
          );
        } else {
          invoiceTaxRows.push({ ...row });
        }
      } else {
        orderLineTaxes.push([]);
      }
    }
    // `distinctGroupCount` sólo contaba los grupos que salían de
    // `aggregateOrderTaxes`; el envío y la remediación F-090 de arriba
    // pueden fundirse en un grupo ya existente o abrir uno nuevo en
    // `invoiceTaxRows`, así que el tamaño real de después es la única
    // cuenta que no queda desactualizada (antes de estas dos fusiones,
    // `distinctGroupCount === invoiceTaxRows.length` siempre se cumplía).
    const taxGroups = { size: invoiceTaxRows.length };

    // `needsOrderLineTaxSplit`: multi-tributo O cualquier línea inclusiva.
    // Con un solo tributo AGREGADO el emisor produce el mismo XML heredándolo;
    // con uno INCLUSIVO, partir es obligatorio (incidente #81): la fila de
    // cabecera no lleva `invoice_item_id`, el prevalidador no usa la base
    // persistida y recomputa `bruto − impuesto` sobre unidades que ya son
    // netas (doble despeje). Ver `needsPersistedLineTaxes` para create/update.
    //
    // El impuesto del envío FUERZA el split: su fila tiene que quedar ligada a
    // la línea Envío (`invoice_item_id`) para que el «todo o nada» de
    // `invoice-flow`, FAU04 y la NC parcial lean bases persistidas por línea.
    // Una línea proyectada (descuento de orden o P2-1) también lo fuerza: su
    // cuota puede llevar el centavo de un bruto inalcanzable
    // (`settleToTarget`), que el prevalidador tolera por fila pero no sumado
    // con los truncados de otras líneas en una fila de cabecera.
    const split_order_line_taxes =
      needsOrderLineTaxSplit(
        taxGroups.size,
        orderLineTaxes,
        items.map((item) => 'iva_excluded' in item && item.iva_excluded === true),
      ) ||
      shippingTax.applies ||
      projectedLines.some((line) => line.reason !== 'unchanged');
    // Forma base (ver arriba): el split ya se decidió con la inclusividad de
    // ORIGEN; lo que se persiste es base + cuota, así que toda fila de
    // tributo nace `is_inclusive = false` — el gate lee `tax.is_inclusive`
    // antes que el de la línea. Montos, tarifa, tipo y `taxable_amount`
    // intactos: la cabecera, el CUFE y el XML no se mueven.
    const persistedLineTaxes: DocumentLineTaxes = orderLineTaxes.map((line) =>
      line.map((tax_item) => ({ ...tax_item, is_inclusive: false })),
    );
    const persistedHeaderTaxRows: InvoiceTaxRowInput[] = invoiceTaxRows.map(
      (tax_item) => ({ ...tax_item, is_inclusive: false }),
    );
    // Se pasa por el mapeador compartido en vez de armar el input a mano: es lo
    // único que garantiza que `tax_type` —la clave con la que el CUFE arma
    // ValImp1/2/3— nunca quede ausente, que es como ya se rompió `update()`.
    const invoiceTaxes = persistedHeaderTaxRows.map((tax_item) =>
      this.buildInvoiceTaxCreateInput(tax_item),
    );

    // El adquiriente declarado para ESTE documento sale de UNA sola fuente
    // completa — la fila `users` del pedido si hay cliente identificado, o los
    // datos que el comprador cargó como invitado (`invoice_data_requests`) — y
    // nunca se mezclan campos entre las dos. Mezclar el número de una fuente
    // con el nombre de otra es exactamente el defecto de identidad partida que
    // `resolveAcquirerRail` existe para cerrar: antes, `customer_name` caía a
    // 'Consumidor Final' y `customer_tax_id` caía a `undefined` de forma
    // independiente, y esa mitad de identidad hacía fallar la emisión DESPUÉS
    // de haber numerado (ver el docblock del resolver).
    // Misma construcción que la vista previa de facturación masiva
    // (`buildDeclaredAcquirer`): una sola fuente, una sola regla. Con
    // `force_final_consumer` (opt-in explícito del lote) el adquiriente se
    // declara vacío, o sea Consumidor final, SIN tocar la ficha del cliente.
    const acquirerSnapshot = this.buildOrderAcquirerSnapshot(order, opts);

    /**
     * CÓMO SE PAGÓ ESTA ORDEN, DICHO EN EL IDIOMA DE LA DIAN.
     *
     * Estas dos columnas quedaban en NULL en toda factura nacida de una orden,
     * así que `ubl-invoice.builder.ts` caía en sus fallbacks (`'1'` y `'10'`) y
     * CADA venta de tienda se declaraba «contado, en efectivo» — también las
     * pagadas con tarjeta y también las que no se habían cobrado. El
     * `schema.prisma` ya documentaba que `payment_form` «se propaga desde
     * `orders.payment_form`»; esta línea es esa propagación, que nunca existió.
     *
     * La política vive entera en el contrato compartido y NO se reimplementa
     * acá: es la misma que resuelve la etiqueta del tiquete POS y la columna
     * «Método de pago» de los reportes. Si divergiera, una orden podría
     * imprimirse «Tarjeta» y declararse «Efectivo».
     */
    // Consumidor final sin cobrar: contado «Acuerdo mutuo» (ver la opción).
    const resolved_means = isMutualAgreementCash(opts)
      ? MUTUAL_AGREEMENT_CASH_MEANS
      : resolveOrderDianPaymentMeans(order, asCollected(order.payments));
    const payment_form = resolved_means.payment_form;
    // Crédito: el medio lo puede declarar quien factura (modal «Facturar a
    // crédito»); con contado se queda el que salió de los pagos cobrados.
    const payment_means_code =
      payment_form === '2' && opts?.payment_means_code
        ? opts.payment_means_code
        : resolved_means.payment_means_code;
    // Crédito: el vencimiento declarado manda; si no, el de la cuenta por
    // cobrar de la orden y, en su defecto, el de la primera cuota. Sin esto el
    // XML llevaba `PaymentDueDate = issue_date` en facturas «a crédito».
    const due_date =
      payment_form === '2'
        ? (opts?.due_date ?? (await this.resolveCreditDueDate(order.id)))
        : undefined;

    const invoice_args = {
      data: {
        organization_id: context.organization_id!,
        store_id: context.store_id!,
        accounting_entity_id,
        fiscal_document_type: 'sales_invoice',
        invoice_type: 'sales_invoice',
        status: 'draft',
        ...acquirerSnapshot,
        order_id: order.id,
        invoice_number: null,
        resolution_id: null,
        subtotal_amount: new Prisma.Decimal(subtotal),
        discount_amount: new Prisma.Decimal(discount),
        tax_amount: new Prisma.Decimal(tax),
        // Plan Despacho Economía — FASE 4 paso 13. Persistir el monto del flete
        // separado del subtotal de productos. El asiento diferenciará producto
        // (4135) vs flete (414505) al validar la factura.
        //
        // Es la BASE NETA del envío: con impuesto en el envío,
        // `onInvoiceValidated` separa producto (subtotal − shipping → 4135) de
        // flete (shipping → 414505) y el impuesto va a 2408/2436 por
        // `tax_breakdown`. Sin copia es el bruto, como siempre.
        shipping_amount: new Prisma.Decimal(shippingBase),
        total_amount: new Prisma.Decimal(total),
        currency: 'COP',
        issue_date: new Date(),
        // `cac:PaymentMeans/cbc:ID` y `cbc:PaymentMeansCode`, resueltos arriba
        // desde los pagos cobrados de la orden.
        payment_form,
        payment_means_code,
        ...(due_date ? { due_date } : {}),
        created_by_user_id: context.user_id,
        invoice_items: {
          create: items,
        },
        // Igual que en `create()`: el documento multi-tributo escribe sus
        // tributos DESPUÉS, ya vinculados a la línea. Dejarlos también acá los
        // duplicaría y el impuesto del documento saldría al doble.
        ...(split_order_line_taxes || invoiceTaxes.length === 0
          ? {}
          : { invoice_taxes: { create: invoiceTaxes } }),
      },
      // Con impuestos por línea el documento completo se lee más abajo, ya con
      // sus filas de impuesto: traerlo también acá era leerlo dos veces.
      ...(split_order_line_taxes ? {} : { include: INVOICE_INCLUDE }),
    } satisfies Prisma.invoicesCreateArgs;
    // Dos toques a la vez sobre la misma venta pasaban ambos la revisión de
    // arriba y nacían dos facturas. Con la orden bloqueada (el mismo candado de
    // `validate` y de las cuentas divididas) el segundo espera, ve la primera y
    // recibe `INVOICING_CREATE_002`; el carril del POS responde su estado.
    const invoice = await this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order.id} AND store_id = ${context.store_id} FOR UPDATE`;
        const existing = await tx.invoices.findFirst({
          where: {
            order_id: order.id,
            store_id: context.store_id,
            financial_account_id: null,
            invoice_type: 'sales_invoice',
            status: { notIn: ['voided', 'cancelled'] },
            ...(reversed_invoice_ids.length > 0
              ? { id: { notIn: reversed_invoice_ids } }
              : {}),
          },
          select: { id: true, invoice_number: true, status: true },
          orderBy: { id: 'desc' },
        });
        if (existing) throw this.alreadyInvoicedError(existing);
        const draft = await tx.invoices.create(invoice_args);
        // Los impuestos por línea nacen con la factura: si fallan no queda un
        // borrador incompleto, y otro emisor nunca la ve sin ellos.
        if (split_order_line_taxes) {
          await this.persistLineTaxes(
            draft.id,
            persistedLineTaxes,
            persistedHeaderTaxRows,
            tx,
          );
        }
        return draft;
      },
      { maxWait: 10_000, timeout: 30_000 },
    );

    let created = invoice;
    if (split_order_line_taxes) {
      created =
        (await this.prisma.invoices.findFirst({
          where: { id: invoice.id },
          include: INVOICE_INCLUDE,
        })) ?? invoice;
    }

    this.event_emitter.emit('invoice.created', {
      invoice_id: created.id,
      invoice_number: created.invoice_number,
      invoice_type: 'sales_invoice',
      source: 'order',
      order_id,
    });

    this.logger.log(
      `Invoice #${created.id} created numberless from order #${order_id} (A.1: numbered at validate)`,
    );
    return created;
  }

  /**
   * Vencimiento de una orden a crédito sin plazo declarado: su cuenta por
   * cobrar, o su primera cuota. Un plazo heredado que ya venció no se declara:
   * un `PaymentDueDate` anterior a la emisión contradice el documento, y sin
   * él la factura sale como antes (vence al emitirse).
   */
  /**
   * cod-auto-invoicing S2 — recalcula forma/medio de pago (y vencimiento) de un
   * borrador de factura de ORDEN con el estado real de la orden, justo antes
   * de emitirlo. El borrador del checkout en línea nace sin cobro y el
   * resolver lo declara «crédito» sin vencimiento; al emitirse ya cobrado debe
   * salir de contado con el medio real. Mismo contrato que `createFromOrder`
   * (`resolveOrderDianPaymentMeans`), así que no hay una segunda política.
   *
   * No toca: documentos ya numerados/transmitidos, ni el Consumidor final de
   * contado «Acuerdo mutuo» (elección explícita del cajero).
   */
  async refreshOrderDraftPaymentMeans(
    invoice_id: number,
    order_id: number,
  ): Promise<void> {
    const invoice = await this.prisma.invoices.findFirst({
      where: { id: invoice_id, order_id },
      select: {
        id: true,
        status: true,
        payment_form: true,
        payment_means_code: true,
        customer_tax_id: true,
        due_date: true,
      },
    });
    if (!invoice || !['draft', 'validated'].includes(invoice.status)) return;
    if (isMutualAgreementCashInvoice(invoice)) return;

    const order = await this.prisma.orders.findFirst({
      where: { id: order_id },
      select: { id: true, payment_form: true, payments: COLLECTED_PAYMENT_MEANS_INCLUDE },
    });
    if (!order) return;

    const means = resolveOrderDianPaymentMeans(order, asCollected(order.payments));
    const due_date =
      means.payment_form === '2'
        ? (invoice.due_date ?? (await this.resolveCreditDueDate(order.id)))
        : null;
    // Un crédito ya declarado conserva el medio que eligió quien facturó.
    const payment_means_code =
      means.payment_form === '2' && invoice.payment_form === '2' && invoice.payment_means_code
        ? invoice.payment_means_code
        : means.payment_means_code;

    if (
      invoice.payment_form === means.payment_form &&
      invoice.payment_means_code === payment_means_code &&
      (invoice.due_date?.getTime() ?? null) === (due_date?.getTime() ?? null)
    ) {
      return;
    }

    await this.prisma.invoices.update({
      where: { id: invoice.id },
      data: { payment_form: means.payment_form, payment_means_code, due_date },
    });
  }

  private async resolveCreditDueDate(order_id: number): Promise<Date | null> {
    const due_date = await this.findCreditDueDate(order_id);
    if (!due_date) return null;
    const today = new Date().toISOString().slice(0, 10);
    return due_date.toISOString().slice(0, 10) < today ? null : due_date;
  }

  private async findCreditDueDate(order_id: number): Promise<Date | null> {
    const receivable = await this.prisma.accounts_receivable.findFirst({
      where: {
        source_id: order_id,
        source_type: { in: ['credit_sale', 'order'] },
      },
      orderBy: { id: 'asc' },
      select: { due_date: true },
    });
    if (receivable?.due_date) return receivable.due_date;
    const installment = await this.prisma.order_installments.findFirst({
      where: { order_id },
      orderBy: { installment_number: 'asc' },
      select: { due_date: true },
    });
    return installment?.due_date ?? null;
  }

  /** Independently invoiceable account: no new physical order or inventory line. */
  async createFromFinancialAccount(accountId: number) {
    const context = this.getContext();
    await this.assertInvoicingAreaActive(context);
    const accounting_entity_id = await this.resolveAccountingEntityIdForContext(context);
    const account = await this.prisma.order_financial_accounts.findFirst({
      where: { id: accountId, state: 'active', store_id: context.store_id },
      include: {
        // Hermanas de la división: su flete bruto reparte el impuesto del envío
        // de la orden igual que el asiento de la cuenta.
        split: { include: { source_order: true, accounts: { orderBy: { ordinal: 'asc' }, select: { id: true, shipping_cost: true } } } },
        customer: true,
        lines: {
          orderBy: { id: 'asc' },
          include: {
            taxes: { orderBy: { id: 'asc' } },
            source_order_item: { select: { products: { select: { iva_excluded: true } } } },
          },
        },
        payments: ORDER_PAYMENT_MEANS_INCLUDE,
      },
    });
    if (!account || account.split.state !== 'active' ||
        account.split.source_order.active_financial_split_id !== account.split_id) {
      throw new VendixHttpException(ErrorCodes.INVOICING_FIND_003, 'La cuenta financiera no existe o está cancelada.');
    }
    if (account.customer_id) await this.assertCustomerResolvable(account.customer_id);
    const source = account.split.source_order;
    const projected = projectFinancialAccountInvoice(account, source.order_number, {
      source_order: source,
      accounts: account.split.accounts,
    });
    const identity = resolveAcquirerRail(account.customer ?? {}).identity;
    const payments = account.role === 'paid_original'
      ? await this.prisma.payments.findMany({ where: { id: { in: account.split.original_payment_ids }, order_id: source.id }, include: { store_payment_method: { include: { system_payment_method: true } } } })
      : account.payments;
    const paid = payments.filter((p) => ['succeeded', 'captured'].includes(p.state))
      .reduce((sum, p) => sum.plus(p.amount), new Prisma.Decimal(0));
    const means = resolveOrderDianPaymentMeans(
      { ...source, grand_total: account.grand_total, total_paid: paid, remaining_balance: account.grand_total.minus(paid), payment_form: paid.gte(account.grand_total) ? '1' : '2' },
      payments,
    );
    const invoice = await this.prisma.$transaction(async (tx) => {
      // Same source lock as split/payment/cancel; duplicate requests return one draft.
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${source.id} AND store_id = ${context.store_id} FOR UPDATE`;
      const current = await tx.order_financial_accounts.findFirst({ where: { id: accountId, store_id: context.store_id }, include: { split: true } });
      if (!current || current.state !== 'active' || current.split.state !== 'active' || current.customer_id !== account.customer_id || current.customer_alias !== account.customer_alias) {
        throw new VendixHttpException(ErrorCodes.INVOICING_CREATE_003, 'La cuenta cambió; recarga antes de facturar.');
      }
      const existing = await tx.invoices.findFirst({ where: { financial_account_id: accountId, invoice_type: 'sales_invoice', status: { notIn: ['voided', 'cancelled'] }, store_id: context.store_id }, include: INVOICE_INCLUDE });
      // Documento ya numerado/transmitido (o rechazado): se devuelve tal cual.
      // Sólo un documento AÚN NO EMITIDO (`draft`/`validated`) se somete otra
      // vez a la regla de pago, para que un borrador viejo creado antes de la
      // guarda no la esquive.
      if (existing && !['draft', 'validated'].includes(existing.status)) {
        return existing;
      }
      // Una cuenta se factura DESPUÉS de cobrarse completa (también la retenida
      // «paid_original»: solo se exime si ya está pagada).
      if (paid.lt(account.grand_total)) {
        throw new VendixHttpException(FinancialSplitErrors.SPLIT_ACCOUNT_UNPAID_INVOICE);
      }
      if (existing) {
        // Borrador sin emitir y cuenta ya cobrada: se refresca forma/medio de
        // pago (un borrador viejo pudo nacer a crédito, payment_form=2). Es lo
        // menos invasivo: no se cancela ni se recrea, así no se duplica fila.
        if (
          existing.payment_form !== means.payment_form ||
          existing.payment_means_code !== means.payment_means_code
        ) {
          await tx.invoices.update({
            where: { id: existing.id },
            data: {
              payment_form: means.payment_form,
              payment_means_code: means.payment_means_code,
            },
          });
          return tx.invoices.findFirstOrThrow({ where: { id: existing.id, store_id: context.store_id }, include: INVOICE_INCLUDE });
        }
        return existing;
      }
      const created = await tx.invoices.create({
        data: {
          organization_id: context.organization_id,
          store_id: context.store_id,
          accounting_entity_id,
          financial_account_id: accountId,
          order_id: source.id,
          fiscal_document_type: 'sales_invoice', invoice_type: 'sales_invoice', status: 'draft',
          customer_id: account.customer_id,
          customer_name: identity.name,
          customer_tax_id: identity.document_number,
          customer_document_type: identity.document_type,
          customer_email: account.customer?.email,
          customer_phone: account.customer?.phone,
          customer_verification_digit: account.customer?.verification_digit,
          // Task E — `account.customer: true` ya trae el registro completo;
          // antes se dejaban caer régimen/responsabilidades/tipo de persona
          // aunque ya estaban en memoria.
          customer_tax_regime: account.customer?.tax_regime ?? undefined,
          customer_fiscal_responsibilities:
            account.customer?.fiscal_responsibilities?.length
              ? account.customer.fiscal_responsibilities
              : undefined,
          customer_person_type: account.customer?.person_type ?? undefined,
          invoice_number: null, resolution_id: null,
          subtotal_amount: projected.subtotal, discount_amount: projected.discount,
          tax_amount: projected.tax, total_amount: projected.total,
          shipping_amount: account.shipping_cost,
          currency: source.currency || 'COP', issue_date: new Date(),
          payment_form: means.payment_form, payment_means_code: means.payment_means_code,
          created_by_user_id: context.user_id,
          invoice_items: { create: projected.items.map((line) => line.data) },
        },
        include: { invoice_items: true },
      });
      for (const line of projected.items) {
        const savedLine = created.invoice_items.find((item) => item.financial_source_line_id === line.data.financial_source_line_id)!;
        for (const tax of line.taxes) {
          await tx.invoice_taxes.create({ data: { ...tax, invoice_id: created.id, invoice_item_id: savedLine.id } });
        }
      }
      return tx.invoices.findFirstOrThrow({ where: { id: created.id, store_id: context.store_id }, include: INVOICE_INCLUDE });
    });
    this.event_emitter.emit('invoice.created', { invoice_id: invoice.id, invoice_number: invoice.invoice_number, invoice_type: 'sales_invoice', source: 'financial_account', order_id: source.id, financial_account_id: accountId });
    return invoice;
  }

  /**
   * D.1 (DB-05, FB-08, ERR-07; ADR-03) — borrador de factura AIU precargada
   * desde un contrato VIGENTE (`active`), sin marcarlo como facturado.
   *
   * `invoiced` deriva sólo de aceptación fiscal verificable posterior.
   * Un contrato `active` produce un BORRADOR, pero conserva su estado
   * `active`: la aceptación fiscal es una transición posterior y
   * separada. Cualquier otro estado responde 422 `CONTRACT_STATUS_001`.
   * La idempotencia usa chequeo previo, re-chequeo transaccional bajo el mismo
   * lock de fila que la cancelación y el UNIQUE parcial de
   * `invoices.contract_id` como última defensa.
   *
   * La precarga sale ENTERA del acuerdo económico congelado de la cotización:
   * costos originales y A/I/U (incluida la línea única de `no_sumada`), la
   * configuración y versión histórica del perfil, el objeto contractual
   * explícito y el cálculo fiscal. No se reconstruye desde notas, precios de
   * catálogo, ajustes AIU ni metadatos mutables del perfil actual. Todo lo que
   * puede fallar —snapshot/version, recálculo, matriz tributaria, objeto,
   * cliente y vencimiento— ocurre antes de consumir numeración.
   *
   * Decisiones de alcance: sin retencion propia del contrato (Non-Goals del
   * plan: la que corresponda la resuelve `InvoiceFlowService` al aceptar);
   * sin periodo fiscal (paridad con `createFromOrder`); el gating por
   * industria `construction` (403 ERR-03) vive en el endpoint FB-08 (D.2),
   * igual que el de contratos vive en su controller y no en su servicio.
   */
  async createInvoiceFromContract(contract_id: number) {
    const context = this.getContext();
    await this.assertInvoicingAreaActive(context);
    const accounting_entity_id =
      await this.resolveAccountingEntityIdForContext(context);

    const contract = await this.prisma.contracts.findFirst({
      where: { id: contract_id },
    });
    if (!contract) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'Contrato no encontrado.',
        { contract_id },
      );
    }
    await this.assertNoContractInvoice(this.prisma, contract_id);
    if (contract.status !== 'active') {
      throw contractNotReadyForInvoice(contract.id, contract.status);
    }

    // Everything that can reject the frozen agreement runs before number
    // allocation. This source is immutable quote data, never a current profile,
    // product price, tenant AIU setting, or quotation notes fallback.
    const draft = buildContractAiuDraft(
      contract.snapshot as unknown as ContractAiuSnapshot,
      contract.contract_number,
      contract.id,
    );
    await this.assertFrozenContractInvoiceProfile(draft.invoice_profile);
    const config = draft.invoice_profile.config;
    const profile_issues = validateInvoiceProfileConfig(config, {
      operation_type: DIAN_INVOICE_OPERATION_TYPES.AIU,
    });
    const blocking_profile_issues = blockingIssues(profile_issues);
    if (blocking_profile_issues.length > 0) {
      throw buildProfileConfigException(blocking_profile_issues, {
        profile_id: draft.invoice_profile.profile_id,
        operation_type: DIAN_INVOICE_OPERATION_TYPES.AIU,
      });
    }
    if (!this.profileAccountingValidator) {
      throw new VendixHttpException(
        ErrorCodes.SYS_INTERNAL_001,
        'No está disponible la validación de cuentas del perfil congelado. La factura contractual se detuvo sin consumir numeración.',
        { contract_id, profile_id: draft.invoice_profile.profile_id },
      );
    }
    await this.profileAccountingValidator.assertAccountsUsable(config, {
      organization_id: Number(context.organization_id),
      store_id: Number(context.store_id),
      operation_type: DIAN_INVOICE_OPERATION_TYPES.AIU,
      profile_id: draft.invoice_profile.profile_id,
    });

    const items: CreateInvoiceItemDto[] = draft.lines.map((line) => ({
      description: line.description,
      quantity: line.quantity,
      unit_price: line.unit_price,
      discount_amount: line.discount_amount,
      unit_code: line.unit_code,
      account_code: line.account_code,
      aiu_component: line.aiu_component ?? undefined,
      taxes: line.taxes.map((tax) => ({
        tax_name: tax.tax_name,
        tax_rate: tax.tax_rate,
        tax_type: tax.tax_type as TaxFiscalType,
        is_inclusive: tax.is_inclusive,
      })),
    }));

    const aiu_context = await this.resolveAiuContext(
      DIAN_INVOICE_OPERATION_TYPES.AIU,
      items,
      draft.contract_object,
      config.aiu,
    );
    this.assertAiuBaseMatchesProfileMatrix(
      config,
      aiu_context.aiu,
      DIAN_INVOICE_OPERATION_TYPES.AIU,
      draft.invoice_profile.profile_id,
    );

    // Contract line inputs are already historical, direct economic snapshots.
    // They have no product ids or tax_rate_ids, so this performs no catalog
    // price/tax resolution and the canonical calculator reads their frozen
    // amounts/rates directly.
    const line_snapshots = await this.resolveLinePricingSnapshots(items);
    const calculated = this.recalculateDocument(
      items,
      line_snapshots,
      'invoice:create-from-contract',
      aiu_context.aiu,
      undefined,
      {
        store_id: context.store_id ?? null,
        organization_id: context.organization_id ?? null,
      },
    );
    this.assertContractCalculationMatchesFrozen(
      draft.economic.calculation,
      calculated,
      contract.id,
    );

    if (contract.customer_id == null) {
      throw new VendixHttpException(
        ErrorCodes.CUST_FIND_001,
        'El contrato no tiene un cliente contractual. Revisa la siguiente revisión de cotización contractual antes de facturar.',
        { contract_id },
      );
    }
    // `users` getter is the base client, not store-scoped. Match the customer
    // lookup contract explicitly so a legacy/foreign customer id is
    // indistinguishable from a missing one and never leaks across stores.
    const customer = await this.prisma.users.findFirst({
      where: {
        id: contract.customer_id,
        organization_id: Number(context.organization_id),
        store_users: { some: { store_id: Number(context.store_id) } },
        user_roles: { some: { roles: { name: 'customer' } } },
      },
      select: CUSTOMER_FOR_INVOICE_SELECT,
    });
    if (!customer) {
      throw new VendixHttpException(
        ErrorCodes.CUST_FIND_001,
        'El cliente del contrato no está disponible en esta tienda. Revisa una nueva revisión de cotización contractual del tenant antes de facturar.',
        { contract_id },
      );
    }
    const customer_snapshot = this.buildCustomerSnapshotFromFicha(customer);
    const acquirer = resolveAcquirerRail({
      document_type: customer_snapshot?.customer_document_type,
      document_number: customer_snapshot?.customer_tax_id,
      legal_name: customer?.legal_name,
      first_name: customer?.first_name,
      last_name: customer?.last_name,
    });
    const nit_split = this.splitInvoiceCustomerNitDv({
      document_type: customer_snapshot?.customer_document_type,
      document_number: customer_snapshot?.customer_tax_id,
      verification_digit: customer_snapshot?.customer_verification_digit,
    });

    const invoice_type = config.dian.document_type ?? 'sales_invoice';
    const issue_date = new Date();
    const foreign_currency =
      config.currency?.declare_foreign === true
        ? config.currency.code ?? undefined
        : undefined;
    const exchange_rate = await this.resolveExchangeRateForDocument({
      foreign_currency,
      issue_date: issue_date.toISOString(),
    });
    const foreign_total_amount =
      foreign_currency && exchange_rate != null && Number(exchange_rate) > 0
        ? new Prisma.Decimal(calculated.totals.total_amount)
            .dividedBy(new Prisma.Decimal(exchange_rate))
            .toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN)
        : null;
    const payment_form = config.dian.payment_method_code ?? undefined;
    const issue_civil_day = fiscalIssueDate(
      issue_date,
      await resolveStoreTimezone(this.prisma, Number(context.store_id)),
    );
    const due_date = this.resolveDueDate(
      { due_date: draft.due_date ?? undefined, payment_form },
      new Date(`${issue_civil_day}T00:00:00.000Z`),
    );

    const split_line_taxes = this.needsPersistedLineTaxes(
      calculated.header_taxes,
      calculated.lines,
      line_snapshots,
    );
    const preferred_resolution_id = await this.resolvePreferredContractResolution(
      config.dian.resolution_id,
      accounting_entity_id,
      this.toFiscalDocumentType(invoice_type),
      config.dian.resolution_number,
    );
    const invoice_notes = config.dian.header_notes?.filter(Boolean).join(' ') || undefined;

    // R5 · El generador confirma el consecutivo en su propia transacción: si la
    // transacción del contrato falla después, el número se libera.
    let assigned_number: Awaited<
      ReturnType<InvoiceNumberGenerator['generateNextNumber']>
    > | null = null;
    try {
      const invoice = await this.prisma.withoutScope().$transaction(
        async (tx: any) => {
          // Same lock tuple and order as ContractsService.updateStatus. This
          // serializes creation against cancellation; never consume the DIAN
          // number until the locked, tenant-scoped state and idempotency check
          // pass. The generator may use its own DB connection while this lock
          // remains held on the contract row.
          await tx.$queryRaw`
            SELECT id FROM contracts
            WHERE id = ${contract_id}
              AND store_id = ${context.store_id}
              AND organization_id = ${context.organization_id}
            FOR UPDATE
          `;
          const fresh = await tx.contracts.findFirst({
            where: {
              id: contract_id,
              store_id: context.store_id,
              organization_id: context.organization_id,
            },
          });
          if (!fresh) {
            throw new VendixHttpException(
              ErrorCodes.SYS_NOT_FOUND_001,
              'Contrato no encontrado.',
              { contract_id },
            );
          }
          if (fresh.status !== 'active') {
            throw contractNotReadyForInvoice(fresh.id, fresh.status);
          }
          if (
            this.canonicalJson(fresh.snapshot) !== this.canonicalJson(contract.snapshot)
          ) {
            throw new VendixHttpException(
              ErrorCodes.INVOICING_CALC_001,
              'El acuerdo económico del contrato cambió durante la preparación de la factura. Vuelve a cargar el contrato antes de intentarlo otra vez.',
              { contract_id },
            );
          }
          await this.assertNoContractInvoice(tx, contract_id);

          assigned_number =
            await this.invoice_number_generator.generateNextNumber({
              resolution_id: preferred_resolution_id,
              document_type: this.toFiscalDocumentType(invoice_type),
              accounting_entity_id,
            });
          const { invoice_number, resolution_id } = assigned_number;

          const created = await tx.invoices.create({
            data: {
              organization_id: context.organization_id,
              store_id: context.store_id,
              accounting_entity_id,
              fiscal_document_type: this.toFiscalDocumentType(invoice_type),
              invoice_number,
              invoice_type,
              status: 'draft',
              customer_id: contract.customer_id,
              customer_name:
                acquirer.identity.name ?? customer_snapshot?.customer_name ?? undefined,
              customer_tax_id: nit_split.document_number ?? undefined,
              customer_address: customer_snapshot?.customer_address ?? undefined,
              customer_email: customer_snapshot?.customer_email ?? undefined,
              customer_phone: customer_snapshot?.customer_phone ?? undefined,
              customer_document_type:
                customer_snapshot?.customer_document_type ?? undefined,
              customer_verification_digit:
                nit_split.verification_digit ?? undefined,
              customer_tax_regime:
                customer_snapshot?.customer_tax_regime ?? undefined,
              customer_fiscal_responsibilities:
                customer_snapshot?.customer_fiscal_responsibilities ?? undefined,
              customer_person_type:
                (customer_snapshot?.customer_person_type as
                  | 'NATURAL'
                  | 'JURIDICA'
                  | undefined) ?? undefined,
              contract_id: contract.id,
              resolution_id,
              operation_type: DIAN_INVOICE_OPERATION_TYPES.AIU,
              aiu_contract_object: aiu_context.contract_object,
              aiu_regime: aiu_context.aiu
                ? this.regimeStringFromTaxableBasis(aiu_context.aiu.taxable_basis)
                : undefined,
              aiu_minimum_percent: aiu_context.aiu
                ? this.resolveAiuMinimumPercent(aiu_context.aiu)
                : undefined,
              aiu_taxable_matrix: aiu_context.aiu
                ? this.buildAiuTaxableMatrix(
                    calculated.lines,
                    aiu_context.aiu,
                    'invoice:create-from-contract',
                  )
                : undefined,
              profile_id: draft.invoice_profile.profile_id,
              profile_version: draft.invoice_profile.version,
              subtotal_amount: new Prisma.Decimal(
                calculated.totals.total_before_tax,
              ),
              discount_amount: new Prisma.Decimal(
                calculated.totals.discount_amount,
              ),
              tax_amount: new Prisma.Decimal(calculated.totals.tax_amount),
              total_amount: new Prisma.Decimal(calculated.totals.total_amount),
              currency: 'COP',
              foreign_currency: foreign_currency ?? null,
              foreign_total_amount,
              exchange_rate: exchange_rate ?? null,
              exchange_rate_date: foreign_currency ? issue_date : null,
              payment_form,
              payment_means_code: config.dian.payment_means_code ?? undefined,
              due_date,
              issue_date,
              created_by_user_id: context.user_id,
              notes: invoice_notes || undefined,
              invoice_items: {
                create: items.map((item, index) =>
                  this.buildInvoiceItemCreateInput(
                    item,
                    calculated.lines[index],
                    line_snapshots[index],
                  ),
                ),
              },
              ...(split_line_taxes || calculated.header_taxes.length === 0
                ? {}
                : {
                    invoice_taxes: {
                      create: calculated.header_taxes.map((tax) =>
                        this.buildInvoiceTaxCreateInput(tax),
                      ),
                    },
                  }),
            },
            include: INVOICE_INCLUDE,
          });

          // Contract drafts are immutable economics. Persist their detail tax
          // rows in the same transaction as the header/items so no incomplete
          // draft can escape and then be impossible to repair via update().
          if (split_line_taxes) {
            await this.persistLineTaxes(
              created.id,
              calculated.lines.map((line) => line.taxes),
              calculated.header_taxes,
              tx,
            );
            return (
              (await tx.invoices.findFirst({
                where: { id: created.id },
                include: INVOICE_INCLUDE,
              })) ?? created
            );
          }
          return created;
        },
      );

      const created = invoice;

      this.event_emitter.emit('invoice.created', {
        invoice_id: created.id,
        invoice_number: created.invoice_number,
        invoice_type,
        source: 'contract',
        contract_id,
      });
      this.logger.log(
        `Invoice ${created.invoice_number} created from contract #${contract_id}`,
      );
      await this.invoice_number_generator.linkRecycled?.(
        assigned_number,
        created.id,
      );
      return created;
    } catch (error) {
      if (assigned_number) {
        await this.invoice_number_generator.releaseAfterFailedCreation?.(
          assigned_number,
          {
            organization_id: context.organization_id!,
            accounting_entity_id,
            store_id: context.store_id ?? null,
            document_type: this.toFiscalDocumentType(invoice_type),
          },
        );
      }
      if (this.isUniqueViolation(error)) {
        const winner = await this.findActiveContractInvoice(
          this.prisma,
          contract_id,
        );
        if (winner) {
          throw contractAlreadyInvoiced(
            contract_id,
            winner.id,
            winner.invoice_number,
          );
        }
      }
      throw error;
    }
  }

  private async assertFrozenContractInvoiceProfile(
    frozen: ContractAiuDraft['invoice_profile'],
  ): Promise<void> {
    const profile = await this.prisma.invoice_profiles.findFirst({
      where: { id: frozen.profile_id },
      select: { id: true },
    });
    if (!profile) throw profileNotFound(frozen.profile_id);

    // The mutable profile row proves only scoped ownership/existence. Its
    // current operation type/state/version cannot reinterpret a quote already
    // accepted against the immutable historical profile version below.
    const historical = await this.prisma.invoice_profile_versions.findFirst({
      where: { profile_id: frozen.profile_id, version: frozen.version },
      select: { version: true, config: true },
    });
    if (
      !historical ||
      this.canonicalJson(historical.config) !== this.canonicalJson(frozen.config)
    ) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CALC_001,
        `La versión ${frozen.version} del perfil AIU #${frozen.profile_id} no coincide con la configuración congelada en el contrato. La factura se detuvo para no cambiar el acuerdo ni usar una versión vigente diferente.`,
        { profile_id: frozen.profile_id, profile_version: frozen.version },
      );
    }
  }

  private canonicalJson(value: unknown): string {
    const sort = (entry: unknown): unknown => {
      if (Array.isArray(entry)) return entry.map(sort);
      if (entry && typeof entry === 'object') {
        return Object.fromEntries(
          Object.entries(entry as Record<string, unknown>)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, child]) => [key, sort(child)]),
        );
      }
      return entry;
    };
    return JSON.stringify(sort(value));
  }

  private assertContractCalculationMatchesFrozen(
    frozen: InvoiceCalculatorResult,
    actual: InvoiceCalculatorResult,
    contract_id: number,
  ): void {
    const mismatch = (field: string): never => {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CALC_001,
        `La factura recalculada no coincide con los importes AIU congelados de la cotización del contrato ${contract_id} (${field}). No se consumió numeración. Crea una nueva revisión económica y vuelve a aceptar el acuerdo.`,
        { contract_id, field },
      );
    };
    const equalMoney = (left: unknown, right: unknown) => {
      try {
        return new Prisma.Decimal(String(left ?? 0)).equals(
          new Prisma.Decimal(String(right ?? 0)),
        );
      } catch {
        return false;
      }
    };

    const totalFields: Array<keyof InvoiceCalculatorResult['totals']> = [
      'gross_subtotal',
      'discount_amount',
      'total_before_tax',
      'tax_amount',
      'tax_iva',
      'tax_inc',
      'tax_ica',
      'tax_other',
      'tax_inclusive_amount',
      'total_amount',
      'withholding_amount',
      'prepaid_amount',
    ];
    for (const field of totalFields) {
      if (!equalMoney(frozen.totals[field], actual.totals[field])) {
        mismatch(`totals.${field}`);
      }
    }
    if (frozen.lines.length !== actual.lines.length) mismatch('líneas');
    for (let index = 0; index < frozen.lines.length; index++) {
      const expected = frozen.lines[index];
      const recalculated = actual.lines[index];
      if (
        expected.description !== recalculated.description ||
        expected.aiu_component !== recalculated.aiu_component ||
        expected.omit_tax_total !== recalculated.omit_tax_total
      ) {
        mismatch(`líneas[${index}].clasificación`);
      }
      const lineMoneyFields = [
        'gross_amount',
        'discount_amount',
        'net_entered_amount',
        'line_extension_amount',
        'taxable_amount',
        'tax_amount',
        'total_amount',
      ] as const;
      for (const field of lineMoneyFields) {
        if (!equalMoney(expected[field], recalculated[field])) {
          mismatch(`líneas[${index}].${field}`);
        }
      }
      if (expected.taxes.length !== recalculated.taxes.length) {
        mismatch(`líneas[${index}].impuestos`);
      }
      for (let taxIndex = 0; taxIndex < expected.taxes.length; taxIndex++) {
        const expectedTax = expected.taxes[taxIndex];
        const actualTax = recalculated.taxes[taxIndex];
        if (
          expectedTax.tax_name !== actualTax.tax_name ||
          expectedTax.tax_type !== actualTax.tax_type ||
          expectedTax.dian_tax_code !== actualTax.dian_tax_code ||
          expectedTax.rate_basis !== actualTax.rate_basis ||
          expectedTax.is_inclusive !== actualTax.is_inclusive ||
          !equalMoney(expectedTax.tax_rate, actualTax.tax_rate) ||
          !equalMoney(expectedTax.taxable_amount, actualTax.taxable_amount) ||
          !equalMoney(expectedTax.tax_amount, actualTax.tax_amount)
        ) {
          mismatch(`líneas[${index}].impuestos[${taxIndex}]`);
        }
      }
    }
    if (Boolean(frozen.aiu) !== Boolean(actual.aiu)) mismatch('resumen AIU');
    if (frozen.aiu && actual.aiu) {
      if (frozen.aiu.taxable_basis !== actual.aiu.taxable_basis) {
        mismatch('aiu.taxable_basis');
      }
      for (const field of [
        'contract_value',
        'aiu_value',
        'taxable_base',
        'minimum_base',
      ] as const) {
        if (!equalMoney(frozen.aiu[field], actual.aiu[field])) {
          mismatch(`aiu.${field}`);
        }
      }
    }
  }

  private async resolvePreferredContractResolution(
    preferred_id: number | null | undefined,
    accounting_entity_id: number,
    document_type: string,
    preferred_number: string | null | undefined,
  ): Promise<number | undefined> {
    if (preferred_id == null) return undefined;
    const now = new Date();
    // F8 · la preferida solo vale si está asignada a la tienda (modo
    // ORGANIZATION); si no, se cae a la selección automática, que ya respeta
    // la asignación.
    const establishment = await resolveEstablishmentFilter(
      this.prisma.withoutScope(),
      {
        accounting_entity_id,
        document_type,
        store_id: this.getContext().store_id ?? null,
      },
    );
    const preferred = await this.prisma.invoice_resolutions.findFirst({
      where: activeResolutionWhere({
        accounting_entity_id,
        document_type,
        now,
        resolution_id: preferred_id,
        establishment,
      }),
      select: { id: true, current_number: true, range_to: true },
    });
    if (preferred && preferred.current_number < preferred.range_to) {
      return preferred.id;
    }
    this.logger.warn(
      `Perfil AIU prefería la resolución ${preferred_number ?? preferred_id}, pero no está vigente/disponible para accounting_entity_id=${accounting_entity_id}; se usará la resolución vigente automática.`,
    );
    return undefined;
  }

  /**
   * D.1 — factura activa ligada al contrato, o nada. El cliente es el
   * SCOPEADO o el de la transaccion: ambos exponen los mismos delegados, asi
   * que un solo metodo cubre la capa 1 (pre-chequeo) y la capa 2 (re-chequeo
   * en-tx). Espeja `assertNotAlreadyInvoiced`, pero el codigo es ERR-07
   * (`CONTRACT_INVOICE_001`, 409 con la factura para navegar a ella) y no el
   * generico de ordenes.
   */
  private async assertNoContractInvoice(
    client: {
      invoices: {
        findFirst: (args: unknown) => Promise<{
          id: number;
          invoice_number: string;
        } | null>;
      };
    },
    contract_id: number,
  ): Promise<void> {
    const existing = await this.findActiveContractInvoice(client, contract_id);
    if (existing) {
      throw contractAlreadyInvoiced(
        contract_id,
        existing.id,
        existing.invoice_number,
      );
    }
  }

  /** Factura activa (`sales_invoice`, no anulada) nacida de este contrato. */
  private async findActiveContractInvoice(
    client: {
      invoices: {
        findFirst: (args: unknown) => Promise<{
          id: number;
          invoice_number: string;
        } | null>;
      };
    },
    contract_id: number,
  ): Promise<{ id: number; invoice_number: string } | null> {
    return client.invoices.findFirst({
      where: {
        contract_id,
        invoice_type: 'sales_invoice',
        status: { notIn: ['voided', 'cancelled'] },
      },
      select: { id: true, invoice_number: true },
      orderBy: { id: 'desc' },
    }) as Promise<{ id: number; invoice_number: string } | null>;
  }

  /** `P2002` es violacion de restriccion unica (codigo estable, no mensaje). */
  private isUniqueViolation(error: unknown): boolean {
    return (error as { code?: string })?.code === 'P2002';
  }

  /**
   * QUI-1114 — corrects a DIAN-rejected invoice before resending it with the
   * SAME number (Rafael, option A): acquirer data, codes and descriptions;
   * nothing that changes the amount charged. If the amount must change, the
   * path is void + re-invoice.
   *
   * The resend (`InvoiceFlowService.send`) rebuilds the XML from the invoice
   * row, so what is written here is what the DIAN receives next:
   *  - Lines: `description` → `cbc:Description`; `unit_code` → the snapshot
   *    that wins over the live unit at send.
   *  - Acquirer: only on invoices WITHOUT a linked customer. With a customer,
   *    `resolveAcquirerIdentity` takes the customer record before the snapshot,
   *    so writing the snapshot would change nothing the DIAN sees; the
   *    correction is made in the customer record. The holder (`customer_id`)
   *    never changes here: receivables and withholdings hang from it.
   *  - A Consumidor final document stays Consumidor final: turning it into a
   *    nominative invoice (or the reverse) is a holder change, not a fix.
   *
   * The write is guarded by `status = 'rejected'` so a concurrent resend or
   * void cannot be overwritten.
   */
  async correctRejected(id: number, dto: CorrectRejectedInvoiceDto) {
    const invoice = await this.findOne(id);

    if (
      invoice.invoice_type === 'credit_note' ||
      invoice.invoice_type === 'debit_note'
    ) {
      this.assertNoteUsesSpecificRoute(invoice.invoice_type);
    }

    if (invoice.status !== 'rejected') {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_REJECTED_CORRECTION_001,
        `Solo una factura rechazada por la DIAN se corrige así. Esta factura está en estado «${invoice.status}».`,
        { invoice_id: id, status: invoice.status },
      );
    }

    const customer_keys = [
      'customer_name',
      'customer_tax_id',
      'customer_document_type',
      'customer_verification_digit',
      'customer_tax_regime',
      'customer_person_type',
      'customer_fiscal_responsibilities',
      'customer_email',
      'customer_phone',
      'customer_address',
    ] as const;
    const touched_customer_keys = customer_keys.filter(
      (key) => dto[key] !== undefined,
    );
    const items = dto.items ?? [];

    if (touched_customer_keys.length === 0 && items.length === 0) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_REJECTED_CORRECTION_001,
        'No llegó ningún dato para corregir. Puedes corregir el cliente, los códigos y las descripciones de las líneas.',
        { invoice_id: id },
      );
    }

    if (touched_customer_keys.length > 0) {
      if (invoice.contract_id != null || invoice.financial_account_id) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_REJECTED_CORRECTION_001,
          invoice.contract_id != null
            ? `El cliente de esta factura viene congelado del contrato #${invoice.contract_id}. Corrige los códigos y las descripciones aquí; si el cliente está mal, anula la factura y vuelve a facturar.`
            : 'El cliente de esta factura viene de una cuenta de la orden que no cambia. Corrige los códigos y las descripciones aquí; si el cliente está mal, anula la factura y vuelve a facturar.',
          { invoice_id: id, fields: touched_customer_keys },
        );
      }
      if (invoice.customer_id != null) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_REJECTED_CORRECTION_001,
          'Los datos del cliente de esta factura salen de su ficha: corrígelos en Clientes y vuelve a enviar la factura a la DIAN. Al reenviarla se toman los datos actualizados con el mismo número.',
          {
            invoice_id: id,
            customer_id: invoice.customer_id,
            fields: touched_customer_keys,
          },
        );
      }
      const is_final_consumer = (value: unknown) =>
        String(value ?? '').replace(/\D/g, '') ===
        DIAN_FINAL_CONSUMER_DOCUMENT_NUMBER;
      if (
        dto.customer_tax_id !== undefined &&
        is_final_consumer(invoice.customer_tax_id) !==
          is_final_consumer(dto.customer_tax_id)
      ) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_REJECTED_CORRECTION_001,
          'Pasar una factura de Consumidor final a nombre de un cliente (o al revés) cambia su titular, no es una corrección. Anula la factura y vuelve a facturar.',
          { invoice_id: id },
        );
      }
    }

    const line_ids = new Set(
      (invoice.invoice_items ?? []).map((line) => Number(line.id)),
    );
    const seen_line_ids = new Set<number>();
    for (const item of items) {
      if (!line_ids.has(item.id)) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_REJECTED_CORRECTION_001,
          `La línea #${item.id} no pertenece a esta factura.`,
          { invoice_id: id, invoice_item_id: item.id },
        );
      }
      if (seen_line_ids.has(item.id)) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_REJECTED_CORRECTION_001,
          `La línea #${item.id} llegó dos veces en la corrección.`,
          { invoice_id: id, invoice_item_id: item.id },
        );
      }
      seen_line_ids.add(item.id);
    }

    // Same NIT/DV split as the draft PATCH: a NIT typed with its DV attached
    // is stored apart, and a DV that does not match is refused before writing.
    const touches_customer_document =
      dto.customer_tax_id !== undefined ||
      dto.customer_document_type !== undefined ||
      dto.customer_verification_digit !== undefined;
    const nit_split = touches_customer_document
      ? this.splitInvoiceCustomerNitDv({
          document_type:
            dto.customer_document_type ?? invoice.customer_document_type,
          document_number: dto.customer_tax_id ?? invoice.customer_tax_id,
          verification_digit:
            dto.customer_verification_digit ??
            invoice.customer_verification_digit,
        })
      : null;

    const header_data: Prisma.invoicesUpdateManyMutationInput = {
      ...(dto.customer_name !== undefined && {
        customer_name: dto.customer_name,
      }),
      ...(nit_split && {
        customer_tax_id: nit_split.document_number,
        customer_verification_digit: nit_split.verification_digit,
      }),
      ...(dto.customer_document_type !== undefined && {
        customer_document_type: dto.customer_document_type,
      }),
      ...(dto.customer_tax_regime !== undefined && {
        customer_tax_regime: dto.customer_tax_regime,
      }),
      ...(dto.customer_person_type !== undefined && {
        customer_person_type: dto.customer_person_type,
      }),
      ...(dto.customer_fiscal_responsibilities !== undefined && {
        customer_fiscal_responsibilities: dto.customer_fiscal_responsibilities,
      }),
      ...(dto.customer_email !== undefined && {
        customer_email: dto.customer_email,
      }),
      ...(dto.customer_phone !== undefined && {
        customer_phone: dto.customer_phone,
      }),
      ...(dto.customer_address !== undefined && {
        customer_address: dto.customer_address,
      }),
      updated_at: new Date(),
    };

    await this.prisma.$transaction(async (tx) => {
      const guarded = await tx.invoices.updateMany({
        where: { id, status: 'rejected' },
        data: header_data,
      });
      if (guarded.count !== 1) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_REJECTED_CORRECTION_001,
          'La factura cambió de estado mientras la corregías (se reenvió o se anuló). Recarga el detalle antes de volver a intentarlo.',
          { invoice_id: id },
        );
      }
      for (const item of items) {
        const line_data: Prisma.invoice_itemsUpdateManyMutationInput = {
          ...(item.description !== undefined && {
            description: item.description,
          }),
          ...(item.unit_code !== undefined && {
            unit_code: item.unit_code.trim().toUpperCase(),
          }),
        };
        if (Object.keys(line_data).length === 0) continue;
        await tx.invoice_items.updateMany({
          where: { id: item.id, invoice_id: id },
          data: line_data,
        });
      }
    });

    this.logger.log(
      `Invoice #${id} corrected while rejected (lines=${items.length}, acquirer_fields=${touched_customer_keys.join(',') || 'none'})`,
    );

    return this.findOne(id);
  }

  async update(
    id: number,
    dto: UpdateInvoiceDto,
    options: { correct_support?: boolean } = {},
  ) {
    const invoice = await this.findOne(id);
    const attemptedType = (dto as UpdateInvoiceDto & { invoice_type?: string }).invoice_type;
    if (
      invoice.invoice_type === 'credit_note' ||
      invoice.invoice_type === 'debit_note' ||
      attemptedType === 'credit_note' ||
      attemptedType === 'debit_note'
    ) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_NOTE_SOURCE_001,
        'Las notas crédito y débito se crean y emiten por su flujo específico. No se pueden crear ni modificar por la edición genérica de facturas.',
        {
          invoice_id: id,
          invoice_type: invoice.invoice_type,
          attempted_invoice_type: attemptedType ?? null,
          required_route: `/store/invoicing/${attemptedType === 'debit_note' || invoice.invoice_type === 'debit_note' ? 'debit-notes' : 'credit-notes'}`,
        },
      );
    }
    if (invoice.contract_id != null) {
      const frozenContractFields = [
        'items',
        'taxes',
        'profile_id',
        'operation_type',
        'aiu_contract_object',
        'aiu_accounting_model',
        'aiu_taxable_basis',
        'aiu_enforce_minimum_base',
        'aiu_minimum_base_percent',
        'customer_id',
        'customer_name',
        'customer_tax_id',
        'customer_address',
        'customer_email',
        'customer_phone',
        'customer_document_type',
        'customer_verification_digit',
        'customer_tax_regime',
        'customer_fiscal_responsibilities',
        'customer_person_type',
        'due_date',
        'payment_form',
        'payment_means_code',
        'currency',
        'foreign_currency',
        'foreign_total_amount',
        'exchange_rate',
        'exchange_rate_date',
        'withholding_amount',
        'withholdings',
        'notes',
      ];
      const attempted = frozenContractFields.filter((key) =>
        Object.prototype.hasOwnProperty.call(dto, key),
      );
      if (attempted.length > 0) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_CALC_001,
          `La factura del contrato hereda una economía, perfil, base fiscal, cliente y condiciones congeladas del acuerdo. No se pueden editar desde la factura (${attempted.join(', ')}). Crea una nueva revisión contractual antes de facturar otra vez.`,
          { invoice_id: id, contract_id: invoice.contract_id, fields: attempted },
        );
      }
    }
    if (invoice.financial_account_id) {
      const economicKeys = ['items','taxes','customer_id','inline_customer','order_id','discount_amount','shipping_amount','withholding_amount','withholdings','operation_type','profile_id'];
      if (economicKeys.some((key) => Object.prototype.hasOwnProperty.call(dto, key))) {
        throw new VendixHttpException(ErrorCodes.INVOICING_CREATE_003, 'Los importes y el titular de esta factura provienen de una cuenta financiera inmutable. Cancela el borrador y corrige la cuenta.');
      }
    }

    // QUI-1382: un documento soporte rechazado se corrige entero y se reenvía con
    // su número: hasta que la DIAN lo acepta no hay asiento ni cuenta por pagar.
    const is_support_correction =
      options.correct_support === true &&
      invoice.status === 'rejected' &&
      invoice.invoice_type === 'support_document';

    // Only allow editing invoices in draft state
    if (invoice.status !== 'draft' && !is_support_correction) {
      // Titular de emitida: el documento ya tiene efectos fiscales y su
      // adquiriente es inmutable; la vía de corrección es la nota crédito.
      if (
        dto.customer_id !== undefined &&
        dto.customer_id !== invoice.customer_id
      ) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_STATUS_002,
          `La factura #${id} ya no está en borrador y su titular no se puede cambiar. Emite una nota crédito para corregir el adquiriente.`,
          { invoice_id: id, status: invoice.status },
        );
      }
      // QUI-1114 — a DIAN-rejected invoice is corrected through its own
      // route, which only accepts what keeps the amount charged. Say so
      // instead of the bare «cannot modify».
      if (invoice.status === 'rejected') {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_REJECTED_CORRECTION_001,
          REJECTED_INVOICE_CORRECTION_SCOPE_MESSAGE,
          { invoice_id: id, status: invoice.status },
        );
      }
      throw new VendixHttpException(ErrorCodes.INVOICING_STATUS_002);
    }

    // B.1 (F-023) — LECTURA DE REPARO del invariante header vs filas.
    //
    // `persistLineTaxes` escribe `invoice_taxes` en un segundo paso fuera de
    // transacción: un crash intermedio deja un borrador con líneas, cabecera
    // con impuesto y CERO filas hijas. El PATCH que trae líneas ya repara
    // solo (recalcula y reescribe los tributos por completo); el PATCH sin
    // líneas NO recalcula y lo dejaría huérfano hasta la validación — donde
    // ya hay número tomado. Se corta acá, ANTES de numerar, con la única
    // instrucción que repara: re-guardar INCLUYENDO las líneas.
    if (
      (!dto.items || dto.items.length === 0) &&
      (invoice.invoice_items?.length ?? 0) > 0 &&
      (invoice.invoice_taxes?.length ?? 0) === 0 &&
      Number(invoice.tax_amount ?? 0) !== 0
    ) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_PREVALIDATION_001,
        `El borrador #${id} tiene ${invoice.invoice_items.length} línea(s) con ${invoice.tax_amount} de impuesto en cabecera pero ninguna fila de impuesto registrada (escritura interrumpida entre líneas y tributos). Vuelve a guardar el documento INCLUYENDO las líneas para que el servidor regenere los impuestos; guardar sólo este cambio no lo repara.`,
        {
          invoice_id: id,
          item_count: invoice.invoice_items.length,
          tax_row_count: 0,
        },
      );
    }

    // Un rechazado nunca se contabilizó: si se corrige con otra fecha, el mes
    // de la anterior puede estar cerrado. Solo cuenta la fecha nueva.
    if (!(is_support_correction && dto.issue_date)) {
      await this.assertFiscalPeriodOpen(
        invoice.accounting_entity_id,
        invoice.issue_date,
        'update',
        Number(invoice.organization_id),
      );
    }

    if (dto.issue_date) {
      await this.assertFiscalPeriodOpen(
        invoice.accounting_entity_id,
        new Date(dto.issue_date),
        'update',
        Number(invoice.organization_id),
      );
    }

    // El que nació de una orden de compra sigue siendo del proveedor de la orden.
    if (
      invoice.invoice_type === 'support_document' &&
      invoice.purchase_order_id != null &&
      invoice.supplier_id != null &&
      dto.supplier_id !== undefined &&
      Number(dto.supplier_id) !== Number(invoice.supplier_id)
    ) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_VALIDATE_001,
        'Este documento salió de una orden de compra: su proveedor es el de la orden y no se puede cambiar.',
        { invoice_id: id, purchase_order_id: invoice.purchase_order_id },
      );
    }

    // El documento soporte lleva los datos que el proveedor tiene en su ficha.
    const support_supplier =
      invoice.invoice_type === 'support_document' &&
      (is_support_correction || dto.supplier_id !== undefined)
        ? await this.loadSupportDocumentSupplier({
            invoice_type: 'support_document',
            supplier_id: dto.supplier_id ?? invoice.supplier_id ?? undefined,
          } as CreateInvoiceDto)
        : null;

    if (
      invoice.invoice_type === 'support_adjustment_note' &&
      dto.related_invoice_id !== undefined
    ) {
      await this.findAcceptedSupportDocumentOriginal(
        dto.related_invoice_id,
        invoice.accounting_entity_id,
      );
    }

    // Misma puerta que en `create`: el PATCH escribe la MISMA columna por otra
    // puerta, y sin esto seguía siendo la vía barata para meter en una factura
    // el cliente de otra organización — o un id inexistente y su 500.
    if (dto.customer_id !== undefined) {
      await this.assertCustomerResolvable(dto.customer_id);
    }

    // Cambio de titular en borrador: refresca el snapshot del adquiriente
    // desde la ficha del nuevo cliente para no dejar nombre/documento viejos
    // con FK nueva. Los campos que el PATCH trae explícitos ganan al refresco
    // (se aplican después en `update_data`).
    let titular_snapshot: Record<string, unknown> = {};
    if (
      dto.customer_id !== undefined &&
      dto.customer_id !== invoice.customer_id
    ) {
      if (dto.customer_id != null) {
        // Task E — MISMO `select` que `create()`/`buildDraftProjection()`
        // (`CUSTOMER_FOR_INVOICE_SELECT`), en vez de una proyección propia que
        // antes faltaba `tax_regime`, `person_type` y `addresses`: el cambio
        // de titular dejaba esos tres campos del snapshot viejo intactos, con
        // FK ya apuntando al cliente nuevo.
        const new_customer = await this.prisma.users.findFirst({
          where: { id: dto.customer_id },
          select: CUSTOMER_FOR_INVOICE_SELECT,
        });
        if (new_customer) {
          // El NOMBRE y el CARRIL (consumidor final vs. nominativo) siguen
          // saliendo de `resolveAcquirerRail` — es el único que decide si el
          // número `222222222222` debe imponerse sobre un nombre real. El
          // resto del snapshot sale del helper compartido.
          const rail = resolveAcquirerRail({
            document_type: new_customer.document_type,
            document_number: new_customer.document_number,
            legal_name: new_customer.legal_name,
            first_name: new_customer.first_name,
            last_name: new_customer.last_name,
          });
          const ficha_snapshot =
            this.buildCustomerSnapshotFromFicha(new_customer);
          titular_snapshot = {
            customer_name: rail.identity.name,
            customer_tax_id: rail.identity.document_number,
            customer_document_type: rail.identity.document_type,
            customer_email: ficha_snapshot?.customer_email ?? null,
            customer_phone: ficha_snapshot?.customer_phone ?? null,
            customer_verification_digit:
              ficha_snapshot?.customer_verification_digit ?? null,
            customer_fiscal_responsibilities:
              ficha_snapshot?.customer_fiscal_responsibilities ?? null,
            customer_tax_regime: ficha_snapshot?.customer_tax_regime ?? null,
            customer_person_type:
              ficha_snapshot?.customer_person_type ?? null,
            customer_address: ficha_snapshot?.customer_address ?? null,
          };
        }
      } else {
        // Titular a null: limpia el snapshot para no dejar identidad huérfana.
        titular_snapshot = {
          customer_name: null,
          customer_tax_id: null,
          customer_document_type: null,
          customer_email: null,
          customer_phone: null,
          customer_verification_digit: null,
          customer_fiscal_responsibilities: null,
          customer_tax_regime: null,
          customer_person_type: null,
          customer_address: null,
        };
      }
    }

    // Task D#4 — split de NIT con DV pegado cuando el PATCH toca el documento
    // del adquiriente A MANO (fuera de un cambio de `customer_id`, que ya
    // llega separado desde la ficha vía `titular_snapshot`). El valor
    // EFECTIVO considera lo que el PATCH trae, y si no trae un campo, lo que
    // `titular_snapshot` acaba de fijar o, en su defecto, lo que la factura ya
    // tenía — para no perder de vista un NIT que llega pegado en un solo campo
    // mientras el otro se conserva.
    const touches_customer_document =
      dto.customer_tax_id !== undefined ||
      dto.customer_document_type !== undefined ||
      dto.customer_verification_digit !== undefined;
    const invoice_nit_split = touches_customer_document
      ? this.splitInvoiceCustomerNitDv({
          document_type:
            dto.customer_document_type ??
            (titular_snapshot.customer_document_type as
              | string
              | null
              | undefined) ??
            invoice.customer_document_type,
          document_number:
            dto.customer_tax_id ??
            (titular_snapshot.customer_tax_id as string | null | undefined) ??
            invoice.customer_tax_id,
          verification_digit:
            dto.customer_verification_digit ??
            (titular_snapshot.customer_verification_digit as
              | string
              | null
              | undefined) ??
            invoice.customer_verification_digit,
        })
      : null;

    // If items are provided, recalculate amounts and replace
    const update_data: any = {
      ...(dto.customer_id !== undefined && { customer_id: dto.customer_id }),
      ...titular_snapshot,
      ...(dto.supplier_id !== undefined && { supplier_id: dto.supplier_id }),
      ...(support_supplier ? this.supplierSnapshot(support_supplier) : {}),
      ...(dto.customer_name !== undefined && {
        customer_name: dto.customer_name,
      }),
      // Si el PATCH toca el documento, número y DV se escriben JUNTOS desde el
      // split: un `customer_tax_id: "27003183-1"` solo también fija el DV
      // derivado (1), no depende de que el PATCH traiga `customer_verification_digit`.
      ...(touches_customer_document && invoice_nit_split
        ? {
            ...((dto.customer_tax_id !== undefined ||
              invoice_nit_split.document_number !== null) && {
              customer_tax_id:
                invoice_nit_split.document_number ?? dto.customer_tax_id,
            }),
            ...((dto.customer_verification_digit !== undefined ||
              invoice_nit_split.verification_digit !== null) && {
              customer_verification_digit:
                invoice_nit_split.verification_digit ??
                dto.customer_verification_digit,
            }),
          }
        : {}),
      ...(dto.customer_address !== undefined && {
        customer_address: dto.customer_address,
      }),
      // Identidad fiscal del adquiriente. Se mapea campo a campo y no con un
      // spread del DTO a propósito: un spread arrastraría cualquier clave que
      // el DTO gane mañana hacia un `prisma.update`, y una clave que no sea
      // columna revienta en runtime — que es justo el modo de fallo que esta
      // fase viene a cerrar.
      ...(dto.customer_email !== undefined && {
        customer_email: dto.customer_email,
      }),
      ...(dto.customer_phone !== undefined && {
        customer_phone: dto.customer_phone,
      }),
      ...(dto.customer_document_type !== undefined && {
        customer_document_type: dto.customer_document_type,
      }),
      ...(dto.customer_tax_regime !== undefined && {
        customer_tax_regime: dto.customer_tax_regime,
      }),
      ...(dto.customer_fiscal_responsibilities !== undefined && {
        customer_fiscal_responsibilities: dto.customer_fiscal_responsibilities,
      }),
      // Task D — sólo tiene efecto para facturas manuales sin `customer_id`;
      // con titular vinculado, `titular_snapshot.customer_person_type` (más
      // arriba) ya fijó el valor de la ficha y éste no lo pisa salvo que el
      // PATCH lo declare explícitamente.
      ...(dto.customer_person_type !== undefined && {
        customer_person_type: dto.customer_person_type,
      }),
      ...(dto.payment_form !== undefined && {
        payment_form: dto.payment_form,
      }),
      ...(dto.payment_means_code !== undefined && {
        payment_means_code: dto.payment_means_code,
      }),
      ...(dto.operation_type !== undefined && {
        operation_type: dto.operation_type,
      }),
      ...(dto.aiu_contract_object !== undefined && {
        aiu_contract_object: dto.aiu_contract_object,
      }),
      ...(dto.foreign_currency !== undefined && {
        foreign_currency: dto.foreign_currency,
      }),
      ...(dto.foreign_total_amount !== undefined && {
        foreign_total_amount: new Prisma.Decimal(dto.foreign_total_amount),
      }),
      ...(dto.exchange_rate !== undefined && {
        exchange_rate: new Prisma.Decimal(dto.exchange_rate),
      }),
      ...(dto.exchange_rate_date !== undefined && {
        exchange_rate_date: new Date(dto.exchange_rate_date),
      }),
      ...(dto.related_invoice_id !== undefined && {
        related_invoice_id: dto.related_invoice_id,
      }),
      ...(dto.withholding_amount !== undefined && {
        withholding_amount: new Prisma.Decimal(dto.withholding_amount),
      }),
      ...(dto.issue_date && { issue_date: new Date(dto.issue_date) }),
      // Se pasa por el mismo resolutor que la creación en vez de escribir la
      // fecha cruda: editar un borrador no puede dejarlo con un vencimiento
      // anterior a su emisión, ni marcarlo a crédito sin plazo. La emisión de
      // referencia es la nueva si el PATCH la cambia, y la vigente si no.
      ...(dto.due_date !== undefined || dto.payment_form !== undefined
        ? {
            due_date: this.resolveDueDate(
              {
                due_date: dto.due_date,
                payment_form: dto.payment_form ?? invoice.payment_form ?? undefined,
              },
              dto.issue_date ? new Date(dto.issue_date) : invoice.issue_date,
            ),
          }
        : {}),
      ...(dto.currency && { currency: dto.currency }),
      ...(dto.notes !== undefined && { notes: dto.notes }),
    };

    /**
     * Cabecera de impuestos recalculada desde las líneas nuevas. Se resuelve
     * junto con los ítems porque `invoice_taxes` es un AGREGADO de
     * `invoice_items`: reemplazar las líneas y dejar la cabecera vieja produce
     * exactamente el descuadre que la DIAN rechaza.
     */
    let recalculated_header_taxes: InvoiceCalculatorResult['header_taxes'] = [];

    /**
     * Desglose por línea del documento reeditado, en el mismo orden en que se
     * van a recrear las líneas. Vacío = este PATCH no parte los tributos por
     * línea (documento de un solo tributo, o edición que no toca las líneas).
     * Ver `needsPersistedLineTaxes`.
     */
    let recalculated_line_taxes: DocumentLineTaxes = [];

    if (dto.items && dto.items.length > 0) {
      // Mismo motor y misma política que `create()`. Editar un borrador no
      // puede ser una vía para persistir aritmética que la creación rechaza.
      const line_snapshots = await this.resolveLinePricingSnapshots(dto.items);
      // Mismo catálogo y misma autoridad que en `create()`: editar un borrador
      // no puede ser la vía para meter una tarifa que la creación corrige.
      const tax_catalog = await this.resolveTenantTaxRateCatalog(dto.items);
      // Mismo régimen de AIU que la creación. El tipo de operación es el que
      // trae el PATCH si lo cambia, y el persistido si no: editar un borrador
      // no puede convertir un contrato AIU en una venta estándar por omisión.
      // La factura que YA congeló un perfil sigue leyendo ESA versión, no la
      // vigente del perfil.
      //
      // Es la mitad que hace cierta la promesa de F.3: «editar el perfil después
      // no altera el XML proyectado de la factura ya creada». Si el PATCH
      // volviera a resolver el perfil por su `current_version`, editar el perfil
      // y luego tocar una línea del borrador migraría el documento a un régimen
      // distinto en silencio — y `profile_version` seguiría diciendo la versión
      // vieja, con lo cual la procedencia declarada sería falsa. Peor que no
      // tener las columnas.
      //
      // Cambiar de perfil NO es una edición: `UpdateInvoiceDto` no acepta
      // `profile_id` a propósito. Quien quiera otro perfil descarta el borrador
      // y lo crea de nuevo, que es la única forma de que los importes y la
      // procedencia se recalculen juntos.
      // C.7 — se necesita la CONFIG completa (no sólo `.aiu`) para poder
      // reusar la compuerta base↔matriz del perfil; `loadFrozenProfileAiu`
      // sólo devolvía la sección AIU porque antes de C.7 nadie más la
      // necesitaba. Una sola consulta: `frozen_profile_aiu` se deriva de
      // `frozen_profile_config`, no se vuelve a leer la tabla.
      const frozen_profile_config = await this.loadFrozenProfileConfig(
        invoice.profile_id,
        invoice.profile_version,
      );
      const frozen_profile_aiu = frozen_profile_config?.aiu ?? null;
      const aiu_context = await this.resolveAiuContext(
        dto.operation_type ?? invoice.operation_type,
        dto.items,
        // Mismo criterio que el tipo de operación: el del PATCH si lo trae, el
        // persistido si no. Editar un borrador no puede borrar por omisión el
        // objeto del contrato con el que se validó la nota CAV03.
        dto.aiu_contract_object ?? invoice.aiu_contract_object,
        frozen_profile_aiu,
        // C.7 — mismo criterio: el del PATCH si lo trae, el persistido si no.
        // Editar un borrador no puede borrar por omisión un control que la
        // factura ya tenía apartado del perfil.
        //
        // `invoice.aiu_regime` NO es una `AiuTaxableBasis`: es lo que
        // `regimeStringFromTaxableBasis` escribió al crear (un régimen legal
        // —'et_462_1'/'decreto_1372_1992'— o, si la base fue 'subtotal', esa
        // misma palabra porque no tiene régimen). Invertirlo a mano sería el
        // 4º sitio que decide lo mismo. En vez de eso se reusa
        // `resolveAiuTaxableBasis` pasándole el string crudo en LAS DOS
        // posiciones que acepta: si es una base válida ('subtotal') gana esa
        // rama; si no, la función la interpreta como régimen y la traduce
        // igual que en la creación. `enforce_minimum_base` no tiene columna
        // propia —nunca la tuvo, ni antes de C.7— así que su ausencia en el
        // PATCH siempre cae en `source` dentro de `resolveAiuContext`.
        {
          taxable_basis:
            dto.aiu_taxable_basis ??
            (invoice.aiu_regime
              ? resolveAiuTaxableBasis({
                  regime: invoice.aiu_regime as AiuVatRegimeLiteral,
                  taxable_basis: invoice.aiu_regime as AiuTaxableBasis,
                })
              : undefined),
          enforce_minimum_base: dto.aiu_enforce_minimum_base,
          minimum_base_percent:
            dto.aiu_minimum_base_percent ??
            (invoice.aiu_minimum_percent != null
              ? Number(invoice.aiu_minimum_percent)
              : undefined),
        },
      );
      // C.7 — la MISMA compuerta que corre al guardar el perfil, reusada acá.
      this.assertAiuBaseMatchesProfileMatrix(
        frozen_profile_config,
        aiu_context.aiu,
        dto.operation_type ?? invoice.operation_type,
        invoice.profile_id,
      );
      const calculated = this.recalculateDocument(
        dto.items,
        line_snapshots,
        `invoice:update:${id}`,
        aiu_context.aiu,
        tax_catalog,
        // B.1 (F-063) — acá la factura YA existe: correlación completa.
        {
          store_id: invoice.store_id ?? null,
          organization_id: invoice.organization_id ?? null,
          invoice_id: id,
        },
      );
      // La línea que ya declaraba una cuota truncada al vender (envío gravado,
      // precio con impuesto incluido) la conserva: re-guardar el borrador no
      // puede mover el total un centavo. Ver `pinPersistedLineQuotas`.
      const pinned_quotas = pinPersistedLineQuotas(
        calculated,
        (invoice.invoice_taxes ?? []) as PersistedLineTaxRow[],
        dto.items as ReadonlyArray<{ taxes?: DeclaredLineTax[] | null }>,
      );
      // EL SNAPSHOT SE REFRESCA EN CADA EDICIÓN QUE TOCA LÍNEAS.
      //
      // Dejarlo quieto sería peor que no tenerlo: los importes de abajo se
      // reescriben con el régimen que acaba de resolver `resolveAiuContext`, y
      // un snapshot viejo describiría una gravabilidad que ya no es la de los
      // importes que quedan persistidos. El snapshot vale por coincidir con los
      // números del documento, no por ser antiguo.
      //
      // El caso no-AIU no se resuelve acá sino en la puerta de más abajo, que
      // corre aunque el PATCH no traiga líneas.
      if (aiu_context.aiu) {
        update_data.aiu_regime = this.regimeStringFromTaxableBasis(
          aiu_context.aiu.taxable_basis,
        );
        update_data.aiu_minimum_percent =
          this.resolveAiuMinimumPercent(aiu_context.aiu) ?? null;
        update_data.aiu_taxable_matrix = this.buildAiuTaxableMatrix(
          calculated.lines,
          aiu_context.aiu,
          `invoice:update:${id}`,
        );
        // Se persiste el objeto RESUELTO, no el crudo del PATCH, que es lo que
        // ya hace `create()`. Sin esto las dos puntas divergían: crear con el
        // objeto de la tienda lo congelaba en la columna, y editar la misma
        // factura sin mandarlo la dejaba con el crudo —o con nada—.
        update_data.aiu_contract_object = aiu_context.contract_object;
      }

      recalculated_header_taxes = calculated.header_taxes;
      // Una cuota pineada sólo sobrevive a la PRÓXIMA edición si su fila queda
      // ligada a la línea: se fuerza el desglose, igual que `createFromOrder`.
      recalculated_line_taxes =
        pinned_quotas > 0 ||
        this.needsPersistedLineTaxes(
          calculated.header_taxes,
          calculated.lines,
          line_snapshots,
        )
        ? calculated.lines.map((line) => line.taxes)
        : [];

      update_data.subtotal_amount = new Prisma.Decimal(
        calculated.totals.total_before_tax,
      );
      update_data.discount_amount = new Prisma.Decimal(
        calculated.totals.discount_amount,
      );
      update_data.tax_amount = new Prisma.Decimal(calculated.totals.tax_amount);
      update_data.total_amount = new Prisma.Decimal(
        calculated.totals.total_amount,
      );
      if (invoice.invoice_type === 'support_adjustment_note') {
        await assertAdjustmentFitsOriginal(
          this.prisma,
          await this.findAcceptedSupportDocumentOriginal(
            dto.related_invoice_id ?? invoice.related_invoice_id!,
            invoice.accounting_entity_id,
          ),
          calculated.totals,
          id,
        );
      }

      await this.applySupportDetails(
        update_data,
        invoice,
        dto,
        calculated.header_taxes,
      );

      // Mismo mapeo que `create()`, a propósito: ver la nota de
      // `buildInvoiceItemCreateInput`. Aquí se perdían `is_inclusive` y el
      // agregado de `taxes[]` por línea al editar un borrador.
      update_data.invoice_items = {
        create: dto.items.map((item, index) =>
          this.buildInvoiceItemCreateInput(
            item,
            calculated.lines[index],
            line_snapshots[index],
          ),
        ),
      };
    }

    const replaces_items = Boolean(dto.items?.length);
    if (!replaces_items) {
      await this.applySupportDetails(update_data, invoice, dto);
    }

    // La cabecera se reescribe cuando la recalculó el motor O cuando el cliente
    // mandó `dto.taxes` explícitamente. El primer caso es nuevo y necesario:
    // antes, editar las líneas dejaba intacta la cabecera de impuestos vieja.
    // Con líneas nuevas SIEMPRE: si quedaron sin impuesto, conservar el IVA
    // viejo descuadraba el documento y ya no se podía enviar (QUI-1382).
    const replaces_taxes =
      replaces_items || recalculated_header_taxes.length > 0 || !!dto.taxes;
    if (replaces_taxes) {
      // `recalculated_line_taxes` no vacío = documento multi-tributo: sus filas
      // se escriben DESPUÉS del update, cuando las líneas recreadas ya tienen
      // id. Acá no se escribe nada a propósito — hacerlo dejaría el agregado Y
      // el desglose en la misma tabla, y todo consumidor suma sin filtrar.
      const write_header_rows = recalculated_line_taxes.length === 0;

      if (write_header_rows && recalculated_header_taxes.length > 0) {
        update_data.invoice_taxes = {
          create: recalculated_header_taxes.map((tax_item) =>
            this.buildInvoiceTaxCreateInput(tax_item),
          ),
        };
      } else if (write_header_rows && dto.taxes && dto.taxes.length > 0) {
        // Aquí se perdía `tax_type`, con el que el CUFE arma ValImp1/2/3: una
        // factura editada y luego emitida producía una huella distinta de la
        // misma factura emitida sin editar.
        update_data.invoice_taxes = {
          create: dto.taxes.map((tax_item) =>
            this.buildInvoiceTaxCreateInput({
              ...tax_item,
              // QUI-INC — el default se resuelve contra la fila fuente, que en
              // este carril es el propio DTO. Ver `resolveDeclaredTaxType`.
              tax_type: this.resolveDeclaredTaxType(tax_item),
            }),
          ),
        };
      }
    }

    // PUERTA: un documento que NO es AIU no puede quedarse con datos AIU.
    //
    // Corre fuera del bloque de líneas a propósito: un PATCH puede cambiar
    // `operation_type` sin mandar `items`, y por ese camino el recálculo ni se
    // ejecuta. Las cuatro columnas describen un contrato AIU —el régimen de
    // base gravable, su piso, la matriz de gravabilidad y el objeto del
    // contrato—; en una venta estándar ninguna aplica, y dejarlas es dejar
    // datos fiscales que contradicen el documento que los lleva. Hoy la emisión
    // no los lee (`resolveAiuEmissionContext` corta antes en todo documento
    // no-AIU), pero eso es una salvaguarda del lector, no una razón para
    // persistir basura: cualquier reporte, exportación o auditoría que lea la
    // columna directamente vería un contrato AIU donde no hay ninguno.
    //
    // `Prisma.DbNull` y no `undefined`: en una columna JSON `undefined` significa
    // "no la toques", que es exactamente el bug.
    const resulting_operation_type =
      dto.operation_type ?? invoice.operation_type;
    if (
      (resulting_operation_type || '').trim() !==
      DIAN_INVOICE_OPERATION_TYPES.AIU
    ) {
      update_data.aiu_regime = null;
      update_data.aiu_minimum_percent = null;
      update_data.aiu_taxable_matrix = Prisma.DbNull;
      update_data.aiu_contract_object = null;
    }

    const write = async (db: any) => {
      if (replaces_items) {
        await db.invoice_items.deleteMany({ where: { invoice_id: id } });
      }
      if (replaces_taxes) {
        await db.invoice_taxes.deleteMany({ where: { invoice_id: id } });
      }
      const updated = await db.invoices.update({
        where: { id },
        data: update_data,
        include: INVOICE_INCLUDE,
      });

      // Desglose por línea del documento reeditado. Va después del update porque
      // las líneas se borraron y se recrearon dentro de él: los ids anteriores ya
      // no existen. El borrado previo no choca contra la FK porque es
      // `ON DELETE SET NULL` — con RESTRICT, borrar las líneas antes que los
      // tributos habría devuelto P2003 en TODA edición de borrador.
      if (recalculated_line_taxes.length === 0) return updated;
      await this.persistLineTaxes(
        id,
        recalculated_line_taxes,
        recalculated_header_taxes,
        db,
      );
      return (
        (await db.invoices.findFirst({
          where: { id },
          include: INVOICE_INCLUDE,
        })) ?? updated
      );
    };
    // La corrección se guarda entera o no se guarda, y nunca durante un envío.
    const refreshed = is_support_correction
      ? await this.prisma.$transaction(async (tx: any) => {
          await this.claimSupportCorrection(tx, invoice);
          return write(tx);
        })
      : await write(this.prisma);

    this.logger.log(`Invoice #${id} (${refreshed.invoice_number}) updated`);
    return refreshed;
  }

  /** Datos del proveedor que viajan en el documento soporte. */
  private supplierSnapshot(supplier: {
    name: string;
    tax_id: string | null;
    document_type: string | null;
    verification_digit: string | null;
    addresses?: unknown;
  }) {
    const nit = this.splitInvoiceCustomerNitDv({
      document_type: supplier.document_type,
      document_number: supplier.tax_id,
      verification_digit: supplier.verification_digit,
    });
    return {
      customer_name: supplier.name,
      customer_tax_id: nit.document_number,
      customer_document_type: supplier.document_type,
      customer_verification_digit: nit.verification_digit,
      ...(supplier.addresses ? { customer_address: supplier.addresses } : {}),
    };
  }

  /** Cuenta del gasto y retenciones al editar un documento soporte. */
  private async applySupportDetails(
    update_data: any,
    invoice: any,
    dto: UpdateInvoiceDto,
    taxes = invoice.invoice_taxes,
  ): Promise<void> {
    if (invoice.invoice_type !== 'support_document') return;
    const account = await assertChangedAccountCode(
      dto.expense_account_code,
      invoice.expense_account_code,
      (code) => this.assertSupportExpenseAccount(code),
    );
    if (account !== undefined) update_data.expense_account_code = account;

    const stored = Array.isArray(invoice.supplier_withholdings)
      ? (invoice.supplier_withholdings as PracticedWithholdingLine[])
      : null;
    const concept_ids =
      dto.withholding_concept_ids ??
      (dto.items?.length || dto.issue_date
        ? stored?.map((line) => line.concept_id!)
        : undefined);
    if (!concept_ids) {
      assertWithholdingHasConcept(dto.withholding_amount);
      // Un valor escrito a mano (documentos anteriores) no sobrevive a la
      // edición: al aceptarse queda el de la configuración fiscal.
      if (dto.items?.length || dto.withholding_amount !== undefined) {
        update_data.withholding_amount = new Prisma.Decimal(0);
      }
      return;
    }
    const lines = await this.resolveSupportWithholdings(
      concept_ids,
      new Date(dto.issue_date ?? invoice.issue_date),
      {
        total_before_tax: update_data.subtotal_amount ?? invoice.subtotal_amount,
        tax_amount: update_data.tax_amount ?? invoice.tax_amount,
        total_amount: update_data.total_amount ?? invoice.total_amount,
      },
      taxes,
    );
    update_data.supplier_withholdings = lines;
    update_data.withholding_amount = this.withheldTotal(lines);
  }

  /**
   * La corrección no pisa un documento que se reenvió o anuló mientras tanto.
   * Primero toma la fila y después mira si hay un envío en curso; `send()` hace
   * lo contrario (reserva el envío y después toma la fila), así que de dos a la
   * vez como mucho sigue uno.
   */
  private async claimSupportCorrection(
    db: any,
    { id, organization_id }: { id: number; organization_id: number },
  ): Promise<void> {
    const claimed = await db.invoices.updateMany({
      where: { id, status: 'rejected' },
      // El PDF guardado mostraba los datos sin corregir.
      data: { updated_at: new Date(), pdf_url: null },
    });
    if (claimed.count === 1) {
      const in_flight = await db.fiscal_transmissions.findFirst({
        where: {
          organization_id,
          source_type: 'invoice',
          source_id: id,
          transmission_status: 'submitted',
        },
        select: { id: true },
      });
      if (!in_flight) return;
      throw new VendixHttpException(ErrorCodes.FISCAL_SEND_IN_PROGRESS);
    }
    throw new VendixHttpException(
      ErrorCodes.INVOICING_REJECTED_CORRECTION_001,
      'El documento cambió mientras lo corregías. Recárgalo antes de volver a intentarlo.',
      { invoice_id: id },
    );
  }

  async remove(id: number) {
    const invoice = await this.findOne(id);

    // Only allow deleting invoices in draft state
    if (invoice.status !== 'draft') {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_STATUS_002,
        'Only draft invoices can be deleted',
      );
    }

    await this.assertFiscalPeriodOpen(
      invoice.accounting_entity_id,
      invoice.issue_date,
      'delete',
      Number(invoice.organization_id),
    );

    // R5 · Borrador nunca enviado: su número vuelve a la bolsa en la MISMA
    // transacción del borrado (si el borrado falla, no se libera nada).
    // `findOne` ya validó el tenant; sin scope para leer la resolución aunque
    // sea compartida (sin tienda).
    await this.prisma.withoutScope().$transaction(async (tx: any) => {
      // QUI-1370: what the person said about the refunds goes with the draft.
      if (invoice.invoice_type === 'credit_note') {
        await tx.credit_note_refund_answers?.deleteMany({ where: { credit_note_id: id } });
      }
      await tx.invoices.delete({
        where: { id },
      });
      if (tx.invoice_number_recycles) {
        await releaseDiscardedDocumentNumber(tx, invoice, 'draft_deleted', {
          document_survives: false,
          released_by_user_id:
            RequestContextService.getContext()?.user_id ?? null,
        });
      }
    });

    this.logger.log(`Invoice #${id} (${invoice.invoice_number}) deleted`);
  }

  async getStats(date_from?: string, date_to?: string) {
    const where: Prisma.invoicesWhereInput = {
      // Exclude credit/debit notes from main stats
      invoice_type: {
        in: ['sales_invoice', 'purchase_invoice', 'export_invoice'],
      },
      ...(date_from && {
        issue_date: {
          gte: new Date(date_from),
          ...(date_to && { lte: new Date(date_to) }),
        },
      }),
    };

    const [countsByStatus, totalAmount, pendingAmount] = await Promise.all([
      this.prisma.invoices.groupBy({
        by: ['status'],
        where,
        _count: { id: true },
        _sum: { total_amount: true },
      }),
      this.prisma.invoices.aggregate({
        where: {
          ...where,
          status: { in: ['accepted'] },
        },
        _sum: { total_amount: true },
        _count: { id: true },
      }),
      this.prisma.invoices.aggregate({
        where: {
          ...where,
          status: { in: ['draft', 'validated', 'sent'] },
        },
        _sum: { total_amount: true },
        _count: { id: true },
      }),
    ]);

    const counts_by_status: Record<string, { count: number; amount: number }> =
      {
        draft: { count: 0, amount: 0 },
        validated: { count: 0, amount: 0 },
        sent: { count: 0, amount: 0 },
        accepted: { count: 0, amount: 0 },
        rejected: { count: 0, amount: 0 },
        cancelled: { count: 0, amount: 0 },
        voided: { count: 0, amount: 0 },
      };

    for (const row of countsByStatus) {
      if (row.status) {
        counts_by_status[row.status] = {
          count: row._count.id,
          amount: Number(row._sum.total_amount || 0),
        };
      }
    }

    return {
      total_accepted_amount: Number(totalAmount._sum.total_amount || 0),
      total_accepted_count: totalAmount._count.id,
      total_pending_amount: Number(pendingAmount._sum.total_amount || 0),
      total_pending_count: pendingAmount._count.id,
      counts_by_status,
    };
  }

  /**
   * QUI-690 — Aggregates per-line `taxes[]` into header `invoice_taxes` rows
   * keyed by `(tax_name, tax_rate, tax_type, is_inclusive)`. Each unique
   * bucket gets a single row with summed `taxable_amount` and `tax_amount`.
   * Items without `taxes[]` fall back to legacy single `tax_amount`. The
   * `is_inclusive` flag travels with each bucket so the UBL builder can emit
   * `TaxInclusiveIndicator` correctly.
   */
  /**
   * Mapeadores de persistencia compartidos por `create()` y `update()`.
   *
   * POR QUÉ EXISTEN
   * ---------------
   * Las dos rutas escriben las MISMAS tablas y habían divergido en tres puntos,
   * todos silenciosos:
   *
   *   1. `invoice_items.is_inclusive` — la creación lo persistía, la
   *      actualización no. Editar un borrador borraba la marca de precio con
   *      IVA incluido y la línea pasaba a facturarse como si el impuesto fuera
   *      adicional.
   *   2. Los `taxes[]` por línea — la creación los agregaba en
   *      `line_tax_amount`, la actualización sólo miraba el `tax_amount` plano.
   *      Un borrador con impuestos tipados perdía su importe al editarse.
   *   3. `invoice_taxes.tax_type` — la creación escribía el tipo fiscal, la
   *      actualización lo dejaba en NULL. **Éste es el peor**: el CUFE clasifica
   *      los impuestos por `tax_type` para armar `ValImp1/2/3` (IVA/INC/ICA del
   *      Anexo Técnico 1.9 §11.2). Con el tipo en NULL, la misma factura emitida
   *      tras editarse producía una huella distinta de la que producía sin
   *      editarse — y la DIAN rechaza por CUFE incorrecto habiendo gastado ya el
   *      consecutivo.
   *
   * Ninguna de las tres daba error al guardar. Por eso el mapeo vive en un solo
   * sitio: no es limpieza, es la única forma de que no vuelvan a separarse.
   *
   * LOS IMPORTES YA NO SE LEEN DEL DTO
   * ----------------------------------
   * Este mapeador recibe la línea YA RECALCULADA por `InvoiceCalculatorService`
   * y la escribe tal cual. Antes derivaba el impuesto de línea sumando lo que
   * mandara el cliente, y el formulario del panel manda literalmente
   * `tax_amount: 0` confiando en que el backend recalcula. No recalculaba: la
   * factura se persistía con IVA cero, el asiento salía descuadrado y el
   * `ValImp1` del hash CUFE —que la DIAN recomputa desde el XML recibido—
   * quedaba mal, con el consecutivo ya gastado.
   */
  private buildInvoiceItemCreateInput(
    item: CreateInvoiceItemDto,
    line: CalculatedLine,
    snapshot: InvoiceLinePricingSnapshot,
  ) {
    return buildInvoiceItemCreateInputPersistence(item, line, snapshot);
  }

  /**
   * Impuestos declarados A NIVEL DE DOCUMENTO (`dto.taxes`), y sólo cuando el
   * calculador no produjo ninguno de línea. Es el carril heredado: aquí no hay
   * base de la que derivar nada, así que los importes que manda el cliente son
   * la única fuente que existe.
   *
   * Por eso ESTE es el punto donde `taxable_amount` y `tax_amount` vuelven a ser
   * obligatorios, aunque el DTO los declare opcionales: en el carril normal —el
   * de impuestos por línea— los deriva `InvoiceCalculatorService` a partir de
   * precio, cantidad, descuento e `is_inclusive`; aquí no hay línea a la que
   * mirar.
   *
   * Falla en vez de rellenar con cero. Un cero inventado aquí no se nota: se
   * persiste, viaja al XML como `cbc:TaxAmount`, entra en el `ValImp1` del CUFE
   * y sale a la DIAN como la afirmación de que la operación no causó impuesto.
   * El descuadre aparece cuando la DIAN recalcula, y para entonces el
   * consecutivo autorizado ya está gastado.
   */
  private buildDocumentLevelTaxRows(taxes: CreateInvoiceTaxDto[]) {
    return taxes.map((tax_item, index) => {
      const missing = [
        tax_item.taxable_amount === undefined || tax_item.taxable_amount === null
          ? 'taxable_amount'
          : null,
        tax_item.tax_amount === undefined || tax_item.tax_amount === null
          ? 'tax_amount'
          : null,
      ].filter((field): field is string => field !== null);

      if (missing.length > 0) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_CALC_001,
          `El impuesto «${tax_item.tax_name}» se declaró a nivel de documento sin ${missing.join(' ni ')}. ` +
            'Los impuestos de documento no tienen línea de la que derivar la base, así que hay que enviarlos ' +
            'calculados. Si lo que quieres es que el servidor los calcule, declara el impuesto dentro de la ' +
            'línea (`items[].taxes[]`) en vez de en `taxes[]` del documento.',
          { tax_index: index, tax_name: tax_item.tax_name, missing },
        );
      }

      return this.buildInvoiceTaxCreateInput({
        ...tax_item,
        tax_type: this.resolveDeclaredTaxType(tax_item),
        taxable_amount: tax_item.taxable_amount as number,
        tax_amount: tax_item.tax_amount as number,
      });
    });
  }

  /**
   * QUI-INC — tipo fiscal de un impuesto DECLARADO por el cliente A NIVEL DE
   * DOCUMENTO (`dto.taxes[]`, en `create()` vía `buildDocumentLevelTaxRows` y
   * en `update()`). Los impuestos de LÍNEA no pasan por aquí: los normaliza el
   * motor (`InvoiceCalculatorService.normalizeTaxType`) después de que
   * `applyTaxCatalogToLine` haya dejado ganar al catálogo.
   *
   * Acá el `?? 'iva'` SÍ es legítimo y es el único sitio donde lo es en este
   * carril: la fila fuente ES el DTO. No hay ningún paso previo que haya
   * podido perder el tipo en el camino, así que «ausente» significa
   * inequívocamente «el cliente no declaró tipo» — y para esa ausencia la
   * regla canónica de `vendix-tax-typing` («sin tipar significa IVA») es la
   * lectura correcta, la misma que aplica `InvoiceCalculatorService
   * .normalizeTaxType`. Lo que estaba mal era resolverlo AGUAS ABAJO, en
   * `buildInvoiceTaxCreateInput`, donde las filas del motor y las de la orden
   * —que ya traen el tipo resuelto contra su propia fila fuente— pasaban por
   * el mismo `??` y una ausencia por pérdida se veía igual que una ausencia
   * por declaración.
   */
  private resolveDeclaredTaxType(
    tax: CreateInvoiceTaxDto,
  ): TaxFiscalType | string {
    return tax.tax_type ?? TaxFiscalType.IVA;
  }

  private buildInvoiceTaxCreateInput(tax: InvoiceTaxRowInput) {
    return buildInvoiceTaxCreateInputPersistence(tax);
  }

  /**
   * ¿Este documento tiene que persistir su desglose de tributos POR LÍNEA?
   *
   * ## El problema que resuelve
   *
   * El emisor UBL escribe un `cac:TaxSubtotal` por cada tributo DE LA LÍNEA.
   * `invoice_taxes` guardaba los tributos AGREGADOS por cabecera, así que el
   * emisor no tenía de dónde sacar ese desglose y caía al camino histórico:
   * heredarle a TODA línea el PRIMER tributo del documento. En una cuenta mixta
   * IVA + INC eso hace que todas las líneas declaren el esquema de la primera —
   * la cuenta de restaurante sale entera como IVA 19 % o entera como INC 8 %— y
   * la DIAN recompone los impuestos desde lo que recibe.
   *
   * ## La decisión de modelado, y por qué NO es "siempre por línea"
   *
   * Un documento usa UNA sola forma, nunca las dos:
   *
   * · **Un solo tributo ⇒ fila agregada de cabecera** (`invoice_item_id` NULL),
   *   exactamente como hasta hoy. Con un único tributo el camino histórico del
   *   emisor produce EXACTAMENTE el mismo XML —misma base, mismo importe, mismo
   *   esquema—, así que partirlo por línea no cambiaría un byte del documento y
   *   sí multiplicaría por N las filas que leen el PDF (`invoice-pdf.builder`
   *   imprime una línea por fila), el detalle del panel y los reportes. Cero
   *   beneficio a cambio de ruido en todo lo demás.
   *
   * · **Dos o más tributos ⇒ una fila por (línea × tributo)** y ninguna fila
   *   agregada. La cabecera no desaparece: se DERIVA sumando, que es
   *   literalmente lo que ya hacen todos los consumidores de esta tabla
   *   (`buildTaxTotals` agrupa por esquema DIAN y suma; el prevalidador suma;
   *   la exógena, el ICA y las declaraciones de IVA/INC suman). Como se suman
   *   valores YA truncados —los mismos que `aggregateHeaderTaxes` sumaba— el
   *   `cac:TaxTotal` de cabecera sale idéntico al centavo y la regla FAS01b
   *   sigue cuadrando.
   *
   * ## Lo que se descartó
   *
   * Conservar las filas agregadas Y añadir además las de línea. Ningún
   * consumidor filtra por `invoice_item_id`, así que el impuesto del documento
   * saldría al DOBLE: `cac:TaxTotal` duplicado (rechazo DIAN inmediato),
   * `HEADER_TAX_TOTAL_MISMATCH` en el prevalidador y declaraciones fiscales
   * infladas. No es una opción "más segura", es la única que rompe todo.
   */
  private needsPersistedLineTaxes(
    header_taxes: CalculatedTax[],
    lines: CalculatedLine[],
    snapshots: readonly InvoiceLinePricingSnapshot[],
  ): boolean {
    return needsPersistedLineTaxesPersistence(
      header_taxes,
      lines.map((line, index) => ({
        ...line,
        iva_excluded: snapshots[index]?.iva_excluded,
      })),
    );
  }

  /**
   * Escribe las filas de `invoice_taxes` DESPUÉS de que existan los ids de las
   * líneas, que es la única forma de poder apuntarles.
   *
   * ## Por qué esto no va dentro del `create` anidado
   *
   * `invoices.create({ data: { invoice_items: { create: [...] } } })` no
   * devuelve los ids de las líneas hasta que el INSERT termina, y
   * `invoice_taxes.invoice_item_id` los necesita. De ahí la segunda escritura.
   *
   * La ruta histórica usa el Prisma store-scoped por defecto. La emisión desde
   * contrato puede pasar el cliente transaccional BASE: allí header/items ya
   * incluyen `store_id` explícito y las filas tributarias se confirman o
   * revierten junto con el borrador económico inmutable.
   *
   * ## El alineamiento por posición
   *
   * `orderBy: { id: 'asc' }` reproduce el orden en que Prisma insertó las
   * líneas del `create` anidado, que es el orden de `dto.items`. Si los conteos
   * no coinciden —única forma de que el alineamiento sea mentira— NO se
   * inventa un vínculo: se escriben las filas agregadas de cabecera, que es el
   * comportamiento histórico y deja el documento fiscalmente correcto aunque
   * pierda el desglose.
   */
  private async persistLineTaxes(
    invoice_id: number,
    line_taxes: DocumentLineTaxes,
    fallback_header_taxes: InvoiceTaxRowInput[],
    client: any = this.prisma,
  ): Promise<void> {
    const items = await client.invoice_items.findMany({
      where: { invoice_id },
      select: { id: true },
      orderBy: { id: 'asc' },
    });

    const aligned = items.length === line_taxes.length;

    if (!aligned) {
      this.logger.warn(
        `Invoice #${invoice_id}: persisted ${items.length} items for ${line_taxes.length} calculated lines; ` +
          `falling back to header-aggregated invoice_taxes (the emitter will reconstruct the per-line breakdown)`,
      );
    }

    // Una sola forma de fila para los dos caminos: `invoice_item_id: undefined`
    // es exactamente "columna no informada" para Prisma, o sea la fila de
    // cabecera de siempre.
    const rows = aligned
      ? line_taxes.flatMap((taxes, index) =>
          taxes.map((tax) => ({
            ...this.buildInvoiceTaxCreateInput(tax),
            invoice_id,
            invoice_item_id: items[index].id as number | undefined,
          })),
        )
      : fallback_header_taxes.map((tax) => ({
          ...this.buildInvoiceTaxCreateInput(tax),
          invoice_id,
          invoice_item_id: undefined as number | undefined,
        }));

    if (rows.length === 0) return;

    // `createMany` y no `create` anidado: `invoice_taxes` es un modelo
    // RELACIONAL en el scoping de tienda (se filtra por `invoice.store_id` en
    // lectura), así que el create pasa sin que la extensión le inyecte nada.
    const written = await client.invoice_taxes.createMany({ data: rows });

    // B.1 (F-023) — verificación de lectura del segundo paso: si el
    // `createMany` no persistió nada habiendo filas que escribir, el
    // borrador queda con cabecera con impuesto y cero filas hijas. Se
    // registra en voz alta (la lectura de reparo en `update()` y la puerta
    // aritmética de `invoice-flow.validate()` lo atajan después); NO se
    // lanza acá porque el consecutivo YA se tomó y un reintento del cliente
    // quemaría otro número por un documento que existe y se repara
    // re-guardando con líneas.
    if (written.count === 0) {
      this.logger.error(
        `Invoice #${invoice_id}: invoice_taxes.createMany wrote 0 rows for ${rows.length} calculated rows; ` +
          `draft left with header tax and no child rows (F-023 orphan — repair by re-saving with lines)`,
      );
    }
  }

  /**
   * Fecha de vencimiento del documento.
   *
   * Dejaba de existir cuando el usuario no la escribía (`due_date: null`), y en
   * una factura de contado eso no es "sin vencimiento": es que vence el mismo
   * día en que se emite. La columna en NULL rompe dos cosas aguas abajo — el
   * cálculo de cartera vencida no tiene contra qué comparar, y
   * `cac:PaymentMeans/cbc:PaymentDueDate` queda sin valor que emitir.
   *
   * Tres casos:
   * · Fecha explícita ⇒ se respeta, venga de donde venga.
   * · Crédito (`payment_form = '2'`) sin fecha ⇒ **error**. Una venta a crédito
   *   sin plazo no es una omisión de captura, es una contradicción: el plazo es
   *   precisamente lo que la distingue de una de contado.
   * · Todo lo demás (contado, o forma de pago sin declarar) ⇒ `issue_date`.
   *   El default DIAN de la forma de pago es contado, así que un documento que
   *   no dice nada vence al emitirse.
   */
  private resolveDueDate(
    dto: { due_date?: string; payment_form?: string },
    issue_date: Date,
  ): Date {
    const is_credit = dto.payment_form === '2';

    if (!dto.due_date) {
      if (is_credit) {
        throw new VendixHttpException(
          ErrorCodes.SYS_VALIDATION_001,
          'La factura está marcada como venta a crédito pero no tiene fecha de vencimiento. Indica el plazo de pago o cambia la forma de pago a contado.',
        );
      }
      return issue_date;
    }

    const due_date = new Date(dto.due_date);
    if (
      Number.isNaN(due_date.getTime()) ||
      due_date.toISOString().slice(0, 10) < issue_date.toISOString().slice(0, 10)
    ) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        `La fecha de vencimiento (${dto.due_date}) no es válida o es anterior a la fecha de emisión. Corrige una de las dos.`,
      );
    }
    return due_date;
  }

  /**
   * Que toda tarifa referenciada EXISTA y sea de este tenant — antes de tomar
   * el consecutivo.
   *
   * ## Por qué acá y no en el DTO
   *
   * `@IsNumber()` sólo dice que es un número. La existencia es una pregunta a
   * la base de datos, y `invoice_taxes.tax_rate_id` tiene FK a `tax_rates(id)`:
   * un identificador que no existe lo rechaza Postgres, pero lo rechaza en el
   * INSERT, y para ese momento `InvoiceNumberGenerator.generateNextNumber()` ya
   * corrió y `invoice_resolutions.current_number` ya avanzó. El resultado
   * medido era un `SYS_INTERNAL_001` sin campo culpable, con un consecutivo
   * autorizado gastado en una factura que nunca llegó a existir.
   *
   * ## Por qué el error es fácil de cometer
   *
   * `GET /store/taxes` devuelve `tax_categories` con sus `tax_rates` ANIDADAS.
   * Las dos filas tienen `id`, y `89` puede ser una categoría y `72` su tarifa.
   * Mandar el de la categoría es un error de una línea que ninguna capa de
   * tipos ataja.
   *
   * ## Por qué también se comprueba la pertenencia
   *
   * El FK acepta cualquier `tax_rates.id` del sistema, incluido el de otra
   * organización. Una tarifa ajena entraría al documento y a su XML sin que
   * nada la marcara. Se acepta cuando la tarifa cuelga de una categoría de la
   * organización, o cuando la propia tarifa apunta a esta tienda: las tarifas
   * de alcance ORGANIZACIÓN viven con `store_id = NULL`, así que exigir la
   * tienda a secas dejaría fuera al catálogo compartido.
   *
   * ## Por qué además DEVUELVE el catálogo
   *
   * Validar la pertenencia y luego calcular con la tarifa que mandó el cliente
   * deja abierta la mitad del hueco que este dominio vino a cerrar. Medido con
   * `curl` contra la tienda 3: un cuerpo con `tax_rate_id: 1` —«IVA General»,
   * 19 % en el catálogo— y `tax_rate: 0` persistía una factura con IVA CERO,
   * exactamente el mismo desenlace que el `tax_amount: 0` que motivó
   * `InvoiceCalculatorService`, sólo que un nivel más arriba: no se falsea la
   * cuota, se falsea la tarifa de la que la cuota se deriva.
   *
   * Por eso, cuando la línea SEÑALA una fila del catálogo, la tarifa y la
   * clasificación fiscal salen de esa fila y no del cuerpo del request. El
   * identificador es la afirmación fuerte —«este es el impuesto que el
   * comerciante creó»—; `tax_rate` y `tax_type` que lo acompañan son la copia
   * que el formulario arrastra, y una copia sólo puede estar rancia.
   *
   * Sin `tax_rate_id` no hay nada que consultar y manda el cuerpo: es el camino
   * del impuesto puntual (`curl`, importaciones, herramientas de IA), y
   * bloquearlo obligaría a dar de alta en el catálogo cada tributo de una sola
   * vez.
   */
  private async resolveTenantTaxRateCatalog(
    items: CreateInvoiceItemDto[],
  ): Promise<TenantTaxCatalog> {
    const referenced = new Set<number>();
    for (const item of items ?? []) {
      for (const tax of item.taxes ?? []) {
        if (typeof tax.tax_rate_id === 'number') referenced.add(tax.tax_rate_id);
      }
    }
    const catalog = new Map<number, TenantTaxRateSnapshot>();
    const empty: TenantTaxCatalog = {
      rates: catalog,
      assignment_inclusive: new Map(),
    };
    if (referenced.size === 0) return empty;

    const context = this.getContext();
    const organization_id = Number(context.organization_id);
    const store_id =
      context.store_id != null ? Number(context.store_id) : null;

    const rows = await this.prisma.withoutScope().tax_rates.findMany({
      where: { id: { in: [...referenced] } },
      select: {
        id: true,
        store_id: true,
        tax_category_id: true,
        rate: true,
        name: true,
        is_inclusive: true,
        tax_categories: {
          select: {
            organization_id: true,
            store_id: true,
            tax_type: true,
            is_inclusive: true,
          },
        },
      },
    });

    const owned = rows.filter((row) => {
      const category = row.tax_categories;
      if (category?.organization_id === organization_id) return true;
      if (store_id != null && row.store_id === store_id) return true;
      return store_id != null && category?.store_id === store_id;
    });

    const rejected = [...referenced].filter(
      (id) => !owned.some((row) => row.id === id),
    );
    if (rejected.length > 0) {
      // B.1 (F-031) — MENSAJE ÚNICO: la rama anterior distinguía «no existe»
      // de «es de otra organización», y la lectura es `withoutScope` — un
      // oráculo cross-tenant (probar ids ajenos dice cuáles existen). El
      // detalle tampoco separa: sólo la lista rechazada, sin el split
      // `missing_*` que delataba existencia.
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CALC_002,
        `El documento referencia ${rejected.length === 1 ? 'una tarifa de impuesto que no está en el catálogo de esta tienda' : 'tarifas de impuesto que no están en el catálogo de esta tienda'}: ` +
          `${rejected.join(', ')}. Selecciona el impuesto desde el catálogo de la tienda, revisando que sea el de la TARIFA y no el de la categoría que la contiene.`,
        { rejected_tax_rate_ids: rejected },
      );
    }

    for (const row of owned) {
      catalog.set(row.id, {
        // `tax_rates.rate` es `Decimal(6,5)` y guarda una FRACCIÓN (0.19). La
        // columna no podría siquiera representar `19`: con escala 5 su máximo
        // es 9,99999. `CreateInvoiceTaxDto.tax_rate` y `invoice_taxes.tax_rate`
        // hablan en PORCENTAJE, así que la conversión va acá, una sola vez, en
        // espacio Decimal — que es donde ya se rompió una vez esta frontera.
        tax_rate: new Prisma.Decimal(row.rate).times(100),
        // El tipo fiscal es de la CATEGORÍA: es la columna con la que
        // `UblCommonBuilder.resolveTaxCodeFromTax` reparte ValImp1/2/3 y los
        // `cac:TaxSubtotal`. Tomarlo del catálogo es lo que hace que un
        // impuesto que el comerciante llamó «Tributo municipal propio» se
        // clasifique por lo que ES y no por cómo se llama.
        tax_type: row.tax_categories?.tax_type ?? null,
        tax_name: row.name,
        is_inclusive: row.is_inclusive ?? row.tax_categories?.is_inclusive ?? null,
        tax_category_id: row.tax_category_id,
      });
    }

    // A.4 (F-020, nivel medio): la asignación producto↔categoría aporta su
    // `is_inclusive` entre el override de línea y el default del catálogo.
    // Un solo batch (no N+1) por los productos y categorías en juego; el
    // scoping de tenant lo pone la extensión (`product_tax_assignments` se
    // filtra vía `products.store_id`).
    const assignment_inclusive = new Map<string, boolean>();
    const productIds = new Set<number>();
    for (const item of items ?? []) {
      if (typeof item.product_id === 'number') productIds.add(item.product_id);
    }
    const categoryIds = new Set<number>();
    for (const snapshot of catalog.values()) {
      categoryIds.add(snapshot.tax_category_id);
    }
    if (productIds.size > 0 && categoryIds.size > 0) {
      const assignmentRows =
        await this.prisma.product_tax_assignments.findMany({
          where: {
            product_id: { in: [...productIds] },
            tax_category_id: { in: [...categoryIds] },
          },
          select: {
            product_id: true,
            tax_category_id: true,
            is_inclusive: true,
          },
        });
      for (const assignment of assignmentRows) {
        assignment_inclusive.set(
          `${assignment.product_id}|${assignment.tax_category_id}`,
          assignment.is_inclusive ?? false,
        );
      }
    }

    return { rates: catalog, assignment_inclusive };
  }

  /**
   * Aplica el catálogo sobre los impuestos declarados en una línea.
   *
   * Devuelve la entrada del motor aritmético ya con la verdad del comerciante
   * dentro. Registra —sin bloquear— cuando el cuerpo del request afirmaba otra
   * tarifa u otro tipo: el formulario del panel arrastra una copia del catálogo
   * y quedarse rancia es su modo normal de fallar, no un intento de fraude.
   */
  private applyTaxCatalogToLine(
    taxes: CreateInvoiceTaxDto[] | undefined,
    catalog: TenantTaxCatalog,
    label: string,
    line_index: number,
    product_id?: number | null,
  ): InvoiceCalculatorTaxInput[] | undefined {
    if (!taxes) return undefined;

    return taxes.map((tax) => {
      const known =
        typeof tax.tax_rate_id === 'number'
          ? catalog.rates.get(tax.tax_rate_id)
          : undefined;

      if (!known) {
        return {
          tax_rate_id: tax.tax_rate_id,
          tax_name: tax.tax_name,
          tax_rate: tax.tax_rate,
          tax_type: tax.tax_type,
          taxable_amount: tax.taxable_amount,
          tax_amount: tax.tax_amount,
          is_inclusive: tax.is_inclusive,
        };
      }

      if (!known.tax_rate.equals(new Prisma.Decimal(tax.tax_rate ?? 0))) {
        this.logger.warn(
          `[${label}] Tarifa divergente en línea ${line_index + 1} para tax_rate_id=${tax.tax_rate_id}: ` +
            `cliente=${tax.tax_rate} catálogo=${known.tax_rate.toString()} (gana el catálogo)`,
        );
      }
      const declared_type = (tax.tax_type ?? '').trim().toLowerCase();
      const catalog_type = (known.tax_type ?? '').trim().toLowerCase();
      if (catalog_type && declared_type && declared_type !== catalog_type) {
        this.logger.warn(
          `[${label}] Tipo fiscal divergente en línea ${line_index + 1} para tax_rate_id=${tax.tax_rate_id}: ` +
            `cliente=${declared_type} catálogo=${catalog_type} (gana el catálogo)`,
        );
      }

      // A.4 (F-020): precedencia override-línea > asignación >
      // catálogo/tasa. La asignación sólo ata cuando la línea trae
      // `product_id` y la tarifa está en el catálogo (su categoría es la
      // llave); sin esos anclajes manda el default del catálogo.
      const assignment_inclusive =
        known != null && typeof product_id === 'number'
          ? catalog.assignment_inclusive.get(
              `${product_id}|${known.tax_category_id}`,
            )
          : undefined;

      return {
        tax_rate_id: tax.tax_rate_id,
        // El nombre del catálogo es el que el comerciante ve en su pantalla de
        // impuestos; el del request es el que tenía cuando se cargó el modal.
        tax_name: known.tax_name || tax.tax_name,
        tax_rate: known.tax_rate,
        tax_type: known.tax_type ?? tax.tax_type,
        taxable_amount: tax.taxable_amount,
        tax_amount: tax.tax_amount,
        // `is_inclusive` SÍ admite el override explícito de la línea: el mismo
        // impuesto se cobra por dentro o por fuera del precio según cómo se
        // capturó la venta, y `schema.prisma` ya lo documenta así sobre
        // `tax_rates.is_inclusive`. La asignación pone el valor por producto
        // y el catálogo sólo el default.
        is_inclusive:
          tax.is_inclusive ?? assignment_inclusive ?? known.is_inclusive,
      };
    });
  }

  /**
   * QUI-1490 — con impuesto incluido, la base sale del precio y la calcula el
   * servidor. La pantalla manda la suya en `taxable_amount`; leída como base
   * fija, la línea se salta el núcleo y se guarda con un centavo distinto del
   * que la persona vio. Se conservan la base de una retención (su base es
   * propia) y la línea AIU `'contrato'`, que grava una parte de su valor.
   */
  private dropClientInclusiveBase(
    item: CreateInvoiceItemDto,
    taxes: InvoiceCalculatorTaxInput[] | undefined,
  ): InvoiceCalculatorTaxInput[] | undefined {
    if (!taxes || item.aiu_component === 'contrato') return taxes;
    const is_retention = (tax: InvoiceCalculatorTaxInput) =>
      RETENTION_TAX_TYPES.has((tax.tax_type ?? '').trim().toLowerCase());
    const has_inclusive = taxes.some(
      (tax) =>
        !is_retention(tax) &&
        (tax.is_inclusive ?? item.is_inclusive) === true,
    );
    if (!has_inclusive) return taxes;
    return taxes.map((tax) =>
      is_retention(tax) ? tax : { ...tax, taxable_amount: undefined },
    );
  }

  /**
   * Legacy read-only endpoint. It returns explicit document defaults only;
   * it never reads `store_settings.invoicing.aiu`.
   */
  async getAiuSettingsView(): Promise<{
    regime: 'et_462_1' | 'decreto_1372_1992';
    contract_object: string;
    enforce_minimum_base: boolean;
    minimum_base_percent: number;
    /** Cadena exacta que iría en `cbc:Note` de la línea de Administración. */
    note: string;
    note_length: number;
    note_valid: boolean;
    note_min_length: number;
    note_max_length: number;
    note_prefix: string;
    /** Always true: the removed settings section no longer owns these values. */
    is_default: boolean;
  }> {
    this.getContext();
    // Legacy settings stay stored for data compatibility but no longer control
    // fiscal behavior. The document/profile is the source of truth.
    const regime = 'et_462_1' as const;
    const contract_object = '';
    const note = buildAiuNote(contract_object);

    return {
      regime,
      contract_object,
      enforce_minimum_base: true,
      minimum_base_percent: 10,
      note,
      note_length: note.length,
      note_valid:
        note.length >= DIAN_AIU_NOTE_MIN_LENGTH &&
        note.length <= DIAN_AIU_NOTE_MAX_LENGTH,
      note_min_length: DIAN_AIU_NOTE_MIN_LENGTH,
      note_max_length: DIAN_AIU_NOTE_MAX_LENGTH,
      note_prefix: DIAN_AIU_NOTE_PREFIX,
      is_default: true,
    };
  }

  /**
   * Resuelve TODO lo que el AIU cambia en un documento: el régimen de base
   * gravable que usa el motor y la nota legal que va en la línea de
   * Administración.
   *
   * ## Por qué el régimen es configuración y no una constante
   *
   * Hay dos bases gravables incompatibles y NINGUNA se puede deducir del
   * producto facturado:
   *
   * · **E.T. art. 462-1** (aseo y cafetería, vigilancia, servicios temporales
   *   de empleo): la base es el AIU COMPLETO (A+I+U) y no puede ser menor al
   *   10 % del valor del contrato.
   * · **Decreto 1372/1992 art. 3** (construcción de bien inmueble): la base es
   *   SÓLO la Utilidad.
   *
   * La misma empresa de servicios puede tener contratos de los dos tipos. Elegir
   * el equivocado no produce ningún error visible: la DIAN acepta el documento
   * y la factura declara menos IVA del debido, corregible sólo con nota crédito
   * y ya con la sanción corriendo. Por eso la elección es explícita del
   * comerciante, con default `et_462_1` — el que declara MÁS IVA, porque
   * sobre-declarar se recupera y sub-declarar se sanciona.
   *
   * ## Y por qué se valida el objeto del contrato acá
   *
   * La regla CAV03 exige que la nota de la línea de Administración empiece por
   * el literal `DIAN_AIU_NOTE_PREFIX` y mida entre 20 y 5.000 caracteres. Es un
   * dato de negocio que no está en el documento sino en el contrato, así que
   * vive en la configuración de la tienda y se valida antes de tomar el
   * consecutivo.
   *
   * ## Qué devuelve, y qué hace cada cosa
   *
   * · `aiu` — entra al motor y decide qué líneas gravan.
   * · `note` — la cadena YA COMPUESTA que la línea de Administración debe
   *   llevar en `cbc:Note`. Acá sólo se VALIDA (fallar temprano es lo que
   *   ahorra el consecutivo); quien la escribe en el XML es la capa de emisión,
   *   que la recompone con la misma `buildAiuNote` desde la misma
   *   configuración, así que las dos no pueden divergir.
   */
  /**
   * Matriz de gravabilidad AIU que se CONGELA en el documento.
   *
   * No es telemetría: es el dato que faltaba. `InvoiceCalculatorService` sabe
   * qué componentes entran a la base gravable del régimen —eso lo decide
   * `isAiuTaxable`— pero **no sabe a qué tarifa**, porque la tarifa depende del
   * bien o servicio y ese servicio no tiene el catálogo. Por eso, ante una
   * línea gravable que llegó SIN impuesto, lo único que podía hacer era
   * reportar el hecho con los tres importes en cero: no podía afirmar cuánto
   * debía. El resultado es una factura que sale sub-declarada y que la DIAN
   * ACEPTA, porque un XML internamente consistente con menos IVA del debido es
   * un XML válido — el error solo se corrige después con nota crédito.
   *
   * Esta matriz deja ese hueco por escrito y legible por máquina en
   * `taxable_without_rate`, en vez de dejarlo en una línea de log. Es lo que
   * consume el rechazo `INVOICING_AIU_004` y lo que la versión del perfil de
   * facturación va a poder completar con la tarifa que hoy nadie aporta.
   *
   * Se congela junto al régimen por la misma razón que `aiu_contract_object`:
   * lo que se declaró tiene que quedar legible tal como se declaró, aunque la
   * configuración cambie entre la captura y la firma.
   */
  /**
   * Porcentaje del piso legal que rige para ESTE documento, o `undefined` cuando
   * no rige ninguno.
   *
   * Un solo sitio para la regla, consumido por la creación, la edición y la
   * matriz. Tenerla escrita tres veces es cómo `enforce_minimum_base !== false`
   * se convierte en `?? false` en una de las tres y la factura queda declarando
   * un piso que no es el que se le aplicó.
   */
  /**
   * `taxable_basis` → cadena que se persiste en `invoices.aiu_regime`.
   *
   * La columna es libre (`String? @db.VarChar(30)`, no un enum de Postgres) y
   * hoy guarda literales de régimen legal (`'et_462_1'`, `'decreto_1372_1992'`)
   * más el literal nuevo `'subtotal'` — que no tiene régimen, así que
   * `regimeFromTaxableBasis` devuelve `null` y se usa `basis` tal cual.
   * `InvoiceFlowService.resolveAiuRegimeForEmission` es quien vuelve a leer
   * esta misma columna al emitir.
   */
  private regimeStringFromTaxableBasis(basis: AiuTaxableBasis): string {
    return regimeFromTaxableBasis(basis) ?? basis;
  }

  private resolveAiuMinimumPercent(
    aiu: InvoiceCalculatorAiuInput,
  ): Prisma.Decimal | undefined {
    if (aiu.taxable_basis !== 'aiu' || aiu.enforce_minimum_base === false) {
      return undefined;
    }
    return aiu.minimum_base_percent != null
      ? new Prisma.Decimal(String(aiu.minimum_base_percent))
      : DEFAULT_AIU_MINIMUM_PERCENT;
  }

  private buildAiuTaxableMatrix(
    lines: CalculatedLine[],
    aiu: InvoiceCalculatorAiuInput,
    stage: string,
  ): Prisma.InputJsonValue {
    const by_component = new Map<
      string,
      {
        component: string;
        taxable: boolean;
        lines: number;
        taxable_amount: Prisma.Decimal;
        tax_amount: Prisma.Decimal;
        rates: Array<Record<string, string>>;
      }
    >();

    for (const line of lines) {
      const component = line.aiu_component;
      // Una línea SIN componente en un documento AIU es la porción de COSTO
      // reembolsable del contrato. La matriz está indexada POR COMPONENTE, así
      // que no tiene casilla donde ponerla y se omite.
      //
      // Bajo `'aiu'` y `'utilidad'` la omisión además es correcta de fondo: esa
      // línea no grava. Bajo `'subtotal'` sí grava —el contrato entero es la
      // base— y entonces la matriz describe sólo el A+I+U del documento, no toda
      // su base gravable. No es un hueco de control: la única casilla con
      // consecuencia, `taxable_without_rate`, alimenta `INVOICING_AIU_004`, y
      // ese caso —línea en la base sin tarifa— ya no llega hasta acá porque
      // `recalculateDocument` lo rechaza ANTES de persistir. Cuando la matriz
      // necesite declarar el costo habrá que darle un bucket `'costo'`, que es
      // el que `AIU_TAXABLE_BUCKETS_BY_BASIS.subtotal` ya contempla.
      if (!component) continue;

      const entry =
        by_component.get(component) ??
        {
          component,
          // `omit_tax_total` es el flag que el calculador YA derivó del
          // régimen. Se lee de ahí en vez de recalcularlo: dos derivaciones
          // del mismo hecho es exactamente cómo se desincronizan.
          taxable: !line.omit_tax_total,
          lines: 0,
          taxable_amount: new Prisma.Decimal(0),
          tax_amount: new Prisma.Decimal(0),
          rates: [],
        };

      entry.lines += 1;
      // `taxable_amount` de la línea, NO `line_extension_amount`. El campo se
      // llama «base gravable» y hasta acá guardaba el importe de la línea: en el
      // Modelo 2 (`'sumada'`) los dos coinciden —cada componente es una línea y
      // grava por entero o no grava—, así que la diferencia no se notaba. En el
      // Modelo 1 (`'no_sumada'`) la línea ES el contrato y su base es una
      // fracción: la matriz de la factura 63 (`FVJL11`) declaraba «contrato ·
      // Grava · Base $2.328.800» donde la base real es $69.864, y esa fila la
      // lee el operador en el panel de la factura antes de decidir si emite.
      //
      // Es la MISMA cifra que va al XML (`cbc:TaxableAmount`), y sale del mismo
      // campo del calculador, así que la matriz y el documento ya no pueden
      // discrepar. Una línea que calla su grupo trae `'0.00'` acá, que es lo que
      // corresponde y lo que ya venía pasando por otra vía.
      entry.taxable_amount = entry.taxable_amount.plus(
        new Prisma.Decimal(line.taxable_amount),
      );
      entry.tax_amount = entry.tax_amount.plus(
        new Prisma.Decimal(line.tax_amount),
      );

      for (const tax of line.taxes) {
        const key = `${tax.tax_type}|${tax.dian_tax_code}|${tax.tax_rate}|${tax.rate_basis}`;
        if (entry.rates.some((r) => r.key === key)) continue;
        entry.rates.push({
          key,
          tax_type: tax.tax_type,
          dian_tax_code: tax.dian_tax_code,
          tax_rate: tax.tax_rate,
          rate_basis: tax.rate_basis,
        });
      }

      by_component.set(component, entry);
    }

    const components = Array.from(by_component.values()).map((entry) => ({
      component: entry.component,
      taxable: entry.taxable,
      lines: entry.lines,
      taxable_amount: entry.taxable_amount.toFixed(2),
      tax_amount: entry.tax_amount.toFixed(2),
      // `key` era solo para deduplicar; no viaja al documento.
      rates: entry.rates.map(({ key: _key, ...rate }) => rate),
    }));

    // ESPEJO EXACTO de `InvoiceCalculatorService.summarizeAiu`. Las dos
    // condiciones importan y no son las obvias:
    //
    // · `!== false`, no `=== true`: el piso está activo POR DEFECTO bajo
    //   `et_462_1`. Solo se apaga declarándolo explícitamente. Escribirlo como
    //   `?? false` registraba «piso apagado» en documentos donde el motor SÍ lo
    //   aplicó — la matriz afirmaba lo contrario de lo que pasó.
    // · Bajo `decreto_1372_1992` NUNCA aplica: el Decreto no fija piso sobre la
    //   utilidad del constructor y trasplantarle el 10 % del 462-1 rechazaría
    //   facturas de construcción legales.
    //
    // El porcentaje se guarda ya resuelto, con el default aplicado, para que la
    // re-verificación antes de firmar lea el mismo número y no vuelva a
    // derivarlo.
    const minimum_enforced =
      aiu.taxable_basis === 'aiu' && aiu.enforce_minimum_base !== false;
    const minimum_percent =
      aiu.minimum_base_percent != null
        ? new Prisma.Decimal(String(aiu.minimum_base_percent))
        : DEFAULT_AIU_MINIMUM_PERCENT;

    return {
      taxable_basis: aiu.taxable_basis,
      /**
       * VENTANA DE TRANSICIÓN — la matriz escribe las DOS claves.
       *
       * `taxable_basis` es la nueva y la que manda: es la pregunta que la UI le
       * hace al operador y la única que puede expresar `'subtotal'`. `regime` es
       * la vieja, y se sigue escribiendo porque `aiu_taxable_matrix` es un
       * `jsonb` con FILAS YA ESCRITAS y con lectores vivos: el panel de
       * trazabilidad de la factura (`invoice-detail`) lee `matrix.regime`, y al
       * quitarla leía `undefined` — o sea que un documento emitido, que sí dejó
       * constancia de su base gravable, aparecía en pantalla como si no la
       * hubiera dejado. Eso es peor que un dato viejo: es un dato ausente sobre
       * un hecho fiscal que ocurrió.
       *
       * Se deriva con `regimeFromTaxableBasis`, NO con
       * `regimeStringFromTaxableBasis`: acá `'subtotal'` tiene que salir como
       * `null` explícito y no colapsado al literal. `null` dice la verdad —esa
       * base no tiene régimen legal al que citar— mientras que escribir
       * `'subtotal'` en un campo llamado `regime` haría que un lector viejo lo
       * tratara como un régimen desconocido y cayera a su rama por defecto.
       *
       * `regime` se retira cuando no queden lectores, y sólo entonces: primero
       * los consumidores pasan a `taxable_basis`, después se deja de escribir.
       * Al revés —que es lo que pasó— el dato desaparece de la pantalla antes de
       * que nadie note que lo estaba usando.
       */
      regime: regimeFromTaxableBasis(aiu.taxable_basis),
      stage,
      minimum: {
        enforced: minimum_enforced,
        percent: minimum_enforced ? minimum_percent.toFixed(2) : null,
      },
      components,
      /**
       * Componentes que el régimen SÍ grava y que aun así no declararon
       * ninguna tarifa. Cada uno es IVA que el documento debía declarar y no
       * declara. Vacío es lo correcto; no vacío es la brecha de ADR-3.
       */
      taxable_without_rate: components
        .filter((c) => c.taxable && c.rates.length === 0)
        .map((c) => c.component),
    } as Prisma.InputJsonValue;
  }

  /**
   * PERFIL CONGELADO — resuelve la versión vigente de un perfil de facturación
   * y la devuelve para que la factura la persista en
   * `(profile_id, profile_version)`.
   *
   * ## Qué problema cierra
   *
   * Sin esto, la configuración fiscal de un documento se lee de
   * `store_settings.invoicing.aiu` en CADA paso: al calcular, al validar, y otra
   * vez al construir el XML días después. Entre la captura y la transmisión la
   * tienda puede cambiar de régimen, y entonces el XML declara una gravabilidad
   * que contradice los importes que lleva dentro — rechazo por FAU04 con el
   * consecutivo ya gastado, o peor, aceptación con el IVA equivocado.
   *
   * Con un perfil, la configuración sale de `invoice_profile_versions.config`,
   * que es **append-only**: `commitVersion` inserta la versión N+1 y no toca la
   * N. Editar el perfil mañana no altera ninguna factura ya emitida, y
   * reconstruir el documento desde su versión reproduce exactamente el XML que
   * la DIAN validó. Eso es el objetivo del plan, y estas dos columnas son
   * dónde vive.
   *
   * ## Por qué se lee por `current_version` y no por `orderBy version desc`
   *
   * `current_version` es el puntero que `commitVersion` mantiene dentro de la
   * misma transacción que inserta la fila, así que es lo que «vigente»
   * SIGNIFICA. Un `orderBy desc` devolvería la fila más alta que exista, que en
   * una transacción a medias puede no ser la publicada. La diferencia sólo se
   * nota en el caso raro, y en el caso raro es la que congela la configuración
   * equivocada.
   *
   * ## Por qué las cuatro puertas rechazan en vez de caer al flujo manual
   *
   * Caer a `store_settings` cuando el usuario pidió un perfil es la opción
   * cómoda y la peligrosa: las TRES bases gravables del AIU gravan porciones
   * INCOMPATIBLES del contrato (`'aiu'` / E.T. 462-1 grava A+I+U completo;
   * `'utilidad'` / Decreto 1372/1992 grava sólo la Utilidad; `'subtotal'`
   * declina el tratamiento AIU y grava el contrato ENTERO, costo reembolsable
   * incluido), así que la sustitución cambia el IVA declarado sin dejar rastro
   * de que hubo sustitución. Entre la primera y la tercera la diferencia es de
   * un orden de magnitud —el 10 % del contrato contra el 100 %— y el usuario
   * vería un 201. Ver `INVOICING_PROFILE_006`, `_008` y `_009`.
   *
   * ## Aislamiento
   *
   * El `findFirst` va por el cliente SCOPEADO (`StorePrismaService` lista
   * `invoice_profiles` en sus modelos por tienda), así que un id de otro tenant
   * no encuentra fila y sale por el 404 idéntico de `profileNotFound` — el mismo
   * que devuelve un id inexistente, para que el endpoint no sea un oráculo de
   * enumeración.
   */
  /**
   * Configuración COMPLETA de una versión YA congelada en una factura.
   *
   * Distinta de `resolveProfileSnapshot` en lo único que importa: aquí NO se
   * consulta el estado del perfil ni su `current_version`. La versión ya está
   * elegida y es inmutable, así que desactivar el perfil, renombrarlo o
   * publicarle diez versiones nuevas no puede cambiar lo que esta factura
   * reproduce. Aplicar las puertas de la emisión acá haría que desactivar un
   * perfil rompiera la edición de borradores que ya lo referencian, que es
   * exactamente lo contrario de lo que el congelado promete.
   *
   * Devuelve `null` cuando la factura no tiene perfil (flujo manual) o cuando la
   * versión referenciada no aparece. Este segundo caso no puede ocurrir por la
   * API —la FK compuesta con `onDelete: Restrict` lo impide— y por eso NO se
   * convierte en excepción: si alguien lo produjera por SQL, fallar acá dejaría
   * la factura inservible para siempre. Se devuelve `null` y el documento cae al
   * flujo manual, que es degradación visible en las columnas `aiu_*` y no
   * pérdida de acceso al documento.
   *
   * C.7 — devuelve la config ENTERA, no sólo `.aiu` (que es todo lo que hacía
   * falta antes de este paso): `assertAiuBaseMatchesProfileMatrix` necesita
   * también `taxes.rules`, congelado en la misma fila. `.aiu` se sigue
   * derivando en el call site con `frozen_profile_config?.aiu ?? null` — una
   * sola consulta, un solo sitio que lee `invoice_profile_versions`.
   */
  private async loadFrozenProfileConfig(
    profile_id: number | null | undefined,
    profile_version: number | null | undefined,
  ): Promise<InvoiceProfileConfig | null> {
    if (profile_id == null || profile_version == null) return null;

    const row = await this.prisma.invoice_profile_versions.findFirst({
      where: { profile_id, version: profile_version },
      select: { config: true },
    });
    if (!row) return null;

    return row.config as unknown as InvoiceProfileConfig;
  }

  /**
   * C.7 — compuerta base↔matriz en la ESCRITURA del documento, con el MISMO
   * código que usa el perfil.
   *
   * ## Por qué existe
   *
   * Antes de C.7 la base gravable (`taxable_basis`) de un documento AIU era
   * EXACTAMENTE la que declaraba el perfil o la tienda que lo emite —
   * `resolveAiuContext` la copiaba, nunca la recibía del documento—. La tabla
   * de tributos por bucket del perfil (`config.taxes.rules`) se valida
   * CONTRA esa base al guardar el perfil (`TAX_MATRIX_CONTRADICTS_REGIME`,
   * en `validateTaxSection`), así que mientras el documento no podía
   * apartarse de la base, esa validación de guardado bastaba: la base del
   * documento y la de la matriz SIEMPRE coincidían por construcción.
   *
   * C.7 rompe esa garantía: el documento ahora puede declarar una base
   * distinta de la que el perfil congeló. Si lo hace, la matriz del perfil
   * —pensada para OTRA base— puede quedar contradiciendo la base real de
   * ESTE documento sin que nada lo note; es la misma contradicción que
   * `TAX_MATRIX_CONTRADICTS_REGIME` existe para atajar, sólo que en el
   * momento equivocado (guardado del perfil, no emisión del documento).
   *
   * ## Por qué se reusa `validateInvoiceProfileConfig` entero, filtrado
   *
   * No se escribe una segunda regla que decida lo mismo. Se arma un
   * `InvoiceProfileConfig` idéntico al congelado salvo por `aiu.taxable_basis`
   * —que pasa a ser la base EFECTIVA de este documento, ya resuelta por
   * `resolveAiuContext`— y se corre el validador COMPLETO del perfil sobre
   * él. El resultado trae issues de OTRAS secciones (formato, DIAN, retención,
   * moneda…) que no describen nada de este documento —haber estado bien al
   * congelar el perfil no cambia con la base—, así que se descartan: sólo
   * `TAX_MATRIX_CONTRADICTS_REGIME` importa acá. Filtrar es más seguro que
   * exportar y llamar sólo `validateTaxSection`: esa función NO está
   * exportada porque el archivo se espeja byte a byte al frontend
   * (`invoice-profile-config.contract.spec.ts`), y exportarla obligaría a
   * copiar el archivo mirror en este mismo commit. `validateInvoiceProfileConfig`
   * ya está exportada para el editor del perfil — no hace falta tocar el
   * archivo espejado en absoluto.
   *
   * `undefined`/sin perfil/perfil sin `taxes.rules`: no hay matriz que pueda
   * contradecir nada, y el flujo manual (o un perfil sin tributos declarados)
   * queda idéntico a como estaba antes de C.7 — la puerta 4 del checklist.
   */
  private assertAiuBaseMatchesProfileMatrix(
    profile_config: InvoiceProfileConfig | null | undefined,
    effective_aiu: InvoiceCalculatorAiuInput | undefined,
    operation_type: string | null | undefined,
    profile_id: number | null | undefined,
  ): void {
    if (!profile_config?.aiu || !profile_config.taxes?.rules?.length) return;
    if (!effective_aiu) return;

    const merged_config: InvoiceProfileConfig = {
      ...profile_config,
      aiu: {
        ...profile_config.aiu,
        taxable_basis: effective_aiu.taxable_basis,
      },
    };
    const issues = validateInvoiceProfileConfig(merged_config, {
      operation_type: operation_type ?? '',
    });
    const matrix_issues = issues.filter(
      (issue) => issue.code === 'TAX_MATRIX_CONTRADICTS_REGIME',
    );
    if (matrix_issues.length === 0) return;

    throw buildProfileConfigException(matrix_issues, {
      profile_id,
      operation_type: operation_type ?? '',
    });
  }

  private async resolveProfileSnapshot(
    profile_id: number | null | undefined,
    operation_type: string | null | undefined,
  ): Promise<{
    profile_id: number;
    version: number;
    config: InvoiceProfileConfig;
  } | null> {
    if (profile_id == null) return null;

    const profile = await this.prisma.invoice_profiles.findFirst({
      where: { id: profile_id },
      select: {
        id: true,
        name: true,
        operation_type: true,
        state: true,
        current_version: true,
      },
    });
    if (!profile) throw profileNotFound(profile_id);

    if (profile.state !== 'active') {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_PROFILE_006,
        `El perfil «${profile.name}» está inactivo y no puede usarse para emitir. ` +
          `Actívalo, o elige otro perfil del catálogo.`,
        {
          profile_id,
          state: profile.state,
          operation_type: profile.operation_type,
        },
      );
    }

    // El tipo de operación del DOCUMENTO. `undefined` equivale a '10'
    // (estándar) — la misma equivalencia que aplica el builder UBL, donde NULL
    // en `invoices.operation_type` significa CustomizationID '10'. Resolverla
    // acá evita que una factura estándar sin el campo explícito choque contra
    // un perfil estándar por una diferencia que no existe.
    const document_operation_type =
      (operation_type || '').trim() || DIAN_INVOICE_OPERATION_TYPES.STANDARD;

    if (profile.operation_type !== document_operation_type) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_PROFILE_008,
        `El perfil «${profile.name}» es para operaciones de tipo ` +
          `${profile.operation_type} y esta factura declara tipo ` +
          `${document_operation_type}. Cambia el tipo de operación de la ` +
          `factura, o elige un perfil de tipo ${document_operation_type}.`,
        {
          profile_id,
          profile_operation_type: profile.operation_type,
          invoice_operation_type: document_operation_type,
        },
      );
    }

    const version = await this.prisma.invoice_profile_versions.findFirst({
      where: { profile_id, version: profile.current_version },
      select: { version: true, config: true },
    });

    if (!version) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_PROFILE_009,
        `El perfil «${profile.name}» todavía no tiene una versión guardada, así ` +
          `que no hay configuración que congelar en la factura. Abre el perfil ` +
          `y guárdalo una vez.`,
        { profile_id, current_version: profile.current_version },
      );
    }

    return {
      profile_id,
      version: version.version,
      config: version.config as unknown as InvoiceProfileConfig,
    };
  }

  private async resolveAiuContext(
    operation_type: string | null | undefined,
    items: Array<{ aiu_component?: string | null }>,
    /**
     * Objeto explícito declarado en ESTE documento/acuerdo.
     */
    invoice_contract_object?: string | null,
    /**
     * Configuración AIU de la VERSIÓN del perfil bajo el que se timbra. Cuando
     * llega, `store_settings.invoicing.aiu` NO se lee: la configuración de un
     * documento fiscal sale de lo que quedó congelado, nunca de configuración
     * viva. Ausente ⇒ flujo manual, idéntico a antes de los perfiles.
     */
    profile_aiu?: ProfileAiuConfig | null,
    /**
     * C.7 — los TRES controles que el perfil/documento congela pero que ESTE
     * documento puede apartar: base gravable, exigencia del piso y su
     * porcentaje. MISMA precedencia que `invoice_contract_object`: ganan
     * sobre `profile_aiu`/los defaults del documento.
     * Ausencia de cualquiera de los tres ⇒ lo que diga la fuente, NUNCA un
     * valor fijo — ver `resolveAiuTaxableBasis`, la única función que decide
     * la ausencia de `taxable_basis` en todo el archivo.
     */
    invoice_aiu_overrides?: {
      taxable_basis?: AiuTaxableBasis | null;
      enforce_minimum_base?: boolean | null;
      minimum_base_percent?: number | null;
    },
  ): Promise<{
    aiu?: InvoiceCalculatorAiuInput;
    note?: string;
    /** El objeto que ganó, ya normalizado. Es lo que se persiste. */
    contract_object?: string;
  }> {
    const is_aiu =
      (operation_type || '').trim() === DIAN_INVOICE_OPERATION_TYPES.AIU;

    if (!is_aiu) {
      // Un componente AIU en un documento que no es AIU no es inofensivo: la
      // columna se persistiría, nadie la leería, y la línea saldría gravada
      // como una venta normal. Quien la marcó cree que está facturando un
      // contrato AIU. Se corta explícito en vez de ignorarla.
      const marked = items.findIndex((item) => item.aiu_component);
      if (marked >= 0) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_AIU_003,
          `La línea ${marked + 1} está marcada como componente AIU pero el documento no es un contrato AIU. ` +
            `Cambia el tipo de operación a AIU (código ${DIAN_INVOICE_OPERATION_TYPES.AIU}) o quita la marca de la línea.`,
          { line_index: marked, operation_type: operation_type ?? null },
        );
      }
      return {};
    }

    // Fuente fiscal: configuración congelada del perfil o defaults explícitos
    // del documento manual. Legacy `store_settings.invoicing.aiu` permanece en
    // BD para compatibilidad, pero ya no se lee ni influye en facturación.
    const source: {
      regime?: ProfileAiuConfig['regime'];
      taxable_basis?: AiuTaxableBasis | null;
      contract_object?: string;
      enforce_minimum_base?: boolean;
      minimum_base_percent?: number | string;
      /** Full frozen profile components; document defaults have no A/I/U split. */
      components?: ProfileAiuConfig['components'];
      components_basis?: AiuComponentsBasis | null;
    } = profile_aiu ?? {
      regime: 'et_462_1',
      contract_object: '',
      enforce_minimum_base: true,
      minimum_base_percent: '10.00',
    };

    // Con perfil, si no trae `taxable_basis` (snapshot previo al campo), se
    // deriva del régimen congelado. Sin perfil, el fallback es el default
    // explícito del documento, nunca una preferencia tenant viva.
    // Precedencia documento → perfil/default, MISMA regla que `contract_object`
    // dos líneas más abajo. `resolveAiuTaxableBasis` es la MISMA función que
    // usa el perfil para resolver su propia ausencia — no se escribe un
    // cuarto punto de decisión: si el documento no manda `taxable_basis`, se
    // le pasa `undefined` y la función cae en `source.taxable_basis` tal como
    // hacía antes de C.7.
    const taxable_basis = resolveAiuTaxableBasis({
      regime: source.regime ?? 'et_462_1',
      taxable_basis:
        invoice_aiu_overrides?.taxable_basis ?? source.taxable_basis,
    });

    // Precedencia documento → perfil/tienda. El objeto de la fuente no
    // desaparece: es el DEFAULT, para que quien factura un solo contrato no
    // tenga que reescribirlo en cada documento.
    const contract_object =
      (invoice_contract_object || '').trim() ||
      (source.contract_object || '').trim();
    // MISMA función que usa la emisión: lo que se valida acá es exactamente la
    // cadena que va a viajar en `cbc:Note`. Ver `buildAiuNote`.
    const note = buildAiuNote(contract_object);

    if (
      note.length < DIAN_AIU_NOTE_MIN_LENGTH ||
      note.length > DIAN_AIU_NOTE_MAX_LENGTH
    ) {
      // EL CONSEJO DEPENDE DE QUIÉN MANDA, y por eso el mensaje se bifurca.
      //
      // Con perfil, `store_settings` NO se lee —ver la fuente de configuración
      // más arriba—, así que mandar al usuario a «la configuración de
      // facturación de la tienda» sería un consejo FALSO: puede escribirlo ahí,
      // guardar, reintentar, y recibir el mismo 422 sin entender por qué. El
      // objeto vacío en un perfil es legítimo (`AIU_CONTRACT_OBJECT_EMPTY` es un
      // aviso, no un bloqueo, justo para que una empresa con varios contratos lo
      // declare por factura), así que las dos salidas reales son: escribirlo en
      // ESTA factura, o ponérselo al perfil.
      const guidance = profile_aiu
        ? `El objeto acordado debe estar en el snapshot del contrato o en el perfil de facturación congelado. ` +
          `La configuración general de la tienda no es fuente fiscal de facturas AIU.`
        : `Completa el objeto del contrato en esta factura. La configuración general de la tienda no es fuente fiscal de facturas AIU.`;
      throw new VendixHttpException(
        ErrorCodes.INVOICING_AIU_002,
        `El objeto del contrato AIU falta o no tiene la longitud que exige la DIAN: la nota de la ` +
          `línea de Administración debe medir entre ${DIAN_AIU_NOTE_MIN_LENGTH} y ${DIAN_AIU_NOTE_MAX_LENGTH} ` +
          `caracteres contando el prefijo obligatorio «${DIAN_AIU_NOTE_PREFIX}». ` +
          guidance,
        {
          note_length: note.length,
          has_contract_object: !!contract_object,
          // Qué fuente gobernó. Sin esto el frontend no puede saber a qué
          // pantalla mandar al usuario, y adivinarlo es la mitad del defecto.
          config_source: profile_aiu ? 'profile' : 'document_default',
        },
      );
    }

    return {
      note,
      contract_object,
      aiu: {
        // Default explícito y conservador: bajo `'aiu'` tributa el AIU
        // completo. Una tienda que no configuró nada declara de más, no de
        // menos.
        taxable_basis,
        // Precedencia, no sustitución: `?? ` sólo entra si el documento NO
        // mandó el campo. Un `false` explícito del documento SÍ tiene que
        // ganar, por eso se compara contra `null`/`undefined`, no con
        // falsy — ver el tipo de `invoice_aiu_overrides` arriba.
        enforce_minimum_base:
          invoice_aiu_overrides?.enforce_minimum_base ??
          source.enforce_minimum_base,
        // Se pasa TAL CUAL, sin convertir a `number`. El calculador acepta
        // `DianNumericInput`, así que el porcentaje del perfil —un `string`
        // decimal exacto, por diseño del contrato— llega intacto. Convertirlo a
        // float acá reintroduciría el error binario que el contrato evita
        // guardando los porcentajes como cadena. El del documento SÍ es
        // `number` (el DTO lo valida como tal, ver `create-invoice.dto.ts`);
        // el calculador acepta ambos por `DianNumericInput`.
        minimum_base_percent:
          invoice_aiu_overrides?.minimum_base_percent ??
          source.minimum_base_percent,
        // D.4 — sólo presentes con perfil (ver el comentario de `source`
        // arriba). El calculador ya sabe leerlos ausentes.
        components: source.components,
        components_basis: source.components_basis,
      },
    };
  }

  /**
   * Retención total del documento, resuelta automáticamente desde la
   * configuración fiscal de LAS DOS PARTES al crear la factura.
   *
   * ## Qué se evalúa
   *
   * · **suffered** — el adquiriente, si es agente retenedor, retiene al emisor.
   *   Depende del cliente (`users.is_withholding_agent`, régimen, tipo de
   *   persona) Y del emisor (un autorretenedor no se deja retener).
   * · **self** — AUTORRETENCIÓN. Nace de una calidad del EMISOR
   *   (`is_self_withholder`, Decreto 2201/2016), así que aplica igual en una
   *   venta anónima de mostrador. No es un caso de `practiced`: no hay menor
   *   salida de caja hacia nadie — el cliente paga el 100 % del documento y la
   *   tienda reconoce a la vez un gasto y un pasivo propios.
   *
   * Las dos son mutuamente excluyentes por construcción: ambas leen
   * `tenant.is_self_withholder` con signo opuesto, así que un concepto no puede
   * salir por los dos caminos.
   *
   * ## Por qué acá NO se persiste `withholding_calculations`
   *
   * Esas filas ya las escribe `InvoiceFlowService.resolveWithholdingForInvoice`
   * al ACEPTAR el documento, y `persistWithholdingLines` no es idempotente
   * («Idempotency is the caller's responsibility»). Escribirlas también acá
   * duplicaría cada retención de toda factura que se cree y se acepte, que es
   * el camino normal. Este método sólo CALCULA el agregado que va en
   * `invoices.withholding_amount` —el dato que la factura necesita mostrar y
   * declarar antes de ser aceptada—.
   *
   * ## Degrada siempre
   *
   * Cualquier fallo devuelve `null` y la creación continúa con el
   * `withholding_amount` que mandó el cliente. Una factura no se cae porque el
   * catálogo de conceptos esté incompleto.
   *
   * ⚠️ La retención NO se resta de `total_amount` (Anexo 1.9 §11.9.1): la DIAN
   * valida `cbc:PayableAmount` sin mirar `cac:WithholdingTaxTotal`, y restarla
   * descuadra el documento. Vale para los tres roles.
   */
  /**
   * Proyecta `dto.items` + su snapshot de catálogo + el recálculo del motor a
   * lo que `resolveSufferedByOperation` necesita para agrupar bienes vs
   * servicios: `product_type` sale del snapshot (ya resuelto por
   * `resolveLinePricingSnapshots` en la MISMA consulta a `products` que
   * resuelve `account_code`/`unit_code` — no agrega una consulta nueva);
   * `base`/`ivaAmount` salen del recálculo por línea (`line_extension_amount`
   * / `tax_amount`), no del agregado del documento, porque cada línea aporta
   * su parte al grupo al que pertenece.
   */
  private buildWithholdingOperationItems(
    items: CreateInvoiceItemDto[],
    snapshots: InvoiceLinePricingSnapshot[],
    lines: CalculatedLine[],
  ): Array<{ product_type?: string | null; base: number; ivaAmount: number }> {
    return items.map((_item, index) => ({
      product_type: snapshots[index]?.product_type ?? null,
      base: Number(lines[index]?.line_extension_amount ?? 0),
      ivaAmount: Number(lines[index]?.tax_amount ?? 0),
    }));
  }

  private async resolveWithholdingAmount(params: {
    organization_id?: number;
    store_id?: number;
    customer_id?: number | null;
    /** Base agregada del documento. Sólo la usa `self` (autorretención). */
    base: string;
    issue_date: Date;
    /**
     * Una entrada por línea del documento (mismo orden que `dto.items`), con
     * su `product_type` (bien vs servicio), su base neta y su IVA — para que
     * `resolveSufferedByOperation` agrupe la retención POR TIPO DE OPERACIÓN
     * en vez de resolverla sobre el agregado del documento entero. `self`
     * (autorretención) sigue usando `base`: no depende de lo vendido, sólo de
     * la calidad del emisor.
     */
    items: Array<{
      product_type?: string | null;
      base: number;
      ivaAmount: number;
    }>;
  }): Promise<Prisma.Decimal | null> {
    if (typeof params.organization_id !== 'number') return null;

    try {
      const base = Number(params.base);
      // Step 8 — año civil de emisión en la zona de la tienda.
      const on_date = await this.resolveCivilDate(params.issue_date, {
        store_id: params.store_id ?? null,
        organization_id: params.organization_id ?? null,
      });
      const year = Number(on_date.slice(0, 4));

      const [suffered, self] = await Promise.all([
        this.withholdingFlow.resolveSufferedByOperation({
          organization_id: params.organization_id,
          store_id: params.store_id ?? null,
          customer_id: params.customer_id ?? null,
          items: params.items,
          year,
          on_date,
        }),
        this.withholdingFlow.resolveSelf({
          organization_id: params.organization_id,
          store_id: params.store_id ?? null,
          base,
          year,
          on_date,
        }),
      ]);

      const lines = [...suffered.lines, ...self.lines];
      if (lines.length === 0) return null;

      return lines.reduce(
        (total, line) => total.plus(new Prisma.Decimal(line.amount)),
        new Prisma.Decimal(0),
      );
    } catch (error) {
      this.logger.error(
        `Resolución automática de retenciones falló al crear la factura; se conserva el valor declarado: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  /**
   * Valida y persiste retenciones DECLARADAS POR EL CLIENTE al crear la factura.
   *
   * ## Por qué existe y no basta el cálculo automático
   *
   * El cálculo automático (`resolveWithholdingAmount` → `WithholdingFlowService`)
   * corre al ACEPTAR el documento y mira la configuración del tenant: si la
   * tienda es retenedor, retiene automáticamente lo que el catálogo del
   * contribuyente diga. Eso es lo correcto para el 95 % de los casos, pero NO
   * cuando el cliente ya hizo el cálculo en su sistema contable y declara
   * explícitamente cuánto retuvo, contra qué concepto, y con qué tarifa. Esa
   * declaración es la que este método honra.
   *
   * ## Por qué se valida y se persiste, no se persiste y se valida
   *
   * El `concept_id` que llega del cliente puede ser:
   *   - correcto y del tenant → se persiste tal cual, con el `withholding_type`
   *     y `concept_code` del catálogo, y el `account_role` calculado.
   *   - de otro tenant → se rechaza con `INVOICING_WITHHOLDING_002` y nombre del
   *     concepto, NO un 400 genérico de class-validator que lo deja sin saber
   *     qué concepto está mal.
   *   - inexistente → mismo error, distinto mensaje. Dos errores distintos para
   *     dos modos de fallo distintos: el cliente depura uno y otro.
   *
   * ## Por qué se valida la aritmética
   *
   * `amount` puede venir del cliente o se recalcula server-side (mismo
   * truncado ROUND_DOWN que `dian-money.util.ts`). Si viene y difiere más de un
   * centavo del producto `base × rate`, se rechaza: una diferencia mayor ya no
   * es truncado, es un dato mal capturado. Esa diferencia es la que un
   * comerciante puede ver entre lo que su sistema de contabilidad dice y lo
   * que el documento declara.
   *
   * ## Por qué NO se resta de `PayableAmount`
   *
   * §11.9.1 del Anexo 1.9: la DIAN valida `cbc:PayableAmount` sin mirar
   * `cac:WithholdingTaxTotal`. Restarla descuadra el documento. Vale para los
   * tres roles.
   */
  private async applyClientDeclaredWithholdings(params: {
    organization_id: number;
    store_id?: number | null;
    accounting_entity_id?: number | null;
    invoice_id: number;
    customer_id?: number | null;
    declared: InvoiceWithholdingInputDto[];
    year: number;
    client?: Prisma.TransactionClient;
    /**
     * Documento soporte: quedan en el propio documento y se registran cuando la
     * DIAN lo acepta. Registrarlas aquí las contaba dos veces.
     */
    on_document?: boolean;
  }): Promise<Prisma.Decimal> {
    if (params.declared.length === 0) {
      return new Prisma.Decimal(0);
    }

    // Una sola lectura para todos los conceptos declarados: deduplicar por id,
    //   pedir `with { tenant_scope }`, y fallar entero si ALGUNO no pertenece.
    const conceptIds = [...new Set(params.declared.map((w) => w.concept_id))];
    const concepts = await (params.client ?? this.prisma).withholding_concepts.findMany({
      where: {
        id: { in: conceptIds },
        organization_id: params.organization_id,
        is_active: true,
      },
      select: {
        id: true,
        code: true,
        withholding_type: true,
        account_code: true,
        name: true,
      },
    });
    const conceptById = new Map<
      number,
      {
        id: number;
        code: string;
        withholding_type: string;
        account_code: string | null;
        name: string;
      }
    >(concepts.map((c) => [c.id, c]));

    const missing = conceptIds.filter((id) => !conceptById.has(id));
    if (missing.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_WITHHOLDING_002,
        `Las siguientes retenciones referencian conceptos que no existen, están inactivos o pertenecen a otra tienda: ${missing.join(', ')}. Revisa la lista de conceptos en Contabilidad → Retenciones.`,
        { missing_concept_ids: missing, invoice_id: params.invoice_id },
      );
    }

    const lines: WithholdingLine[] = [];
    let aggregated = new Prisma.Decimal(0);

    for (const w of params.declared) {
      const concept = conceptById.get(w.concept_id)!;
      const rate = new Prisma.Decimal(w.rate);
      const base = new Prisma.Decimal(w.base_amount);
      const computed = base.times(rate).toDP(2, Prisma.Decimal.ROUND_DOWN);

      if (w.amount != null) {
        const declared = new Prisma.Decimal(w.amount);
        if (!declared.minus(computed).abs().lessThanOrEqualTo('0.01')) {
          throw new VendixHttpException(
            ErrorCodes.INVOICING_WITHHOLDING_003,
            `La retención del concepto «${concept.code}» (${concept.name}) declara ${declared.toFixed(2)} sobre una base de ${base.toFixed(2)} al ${rate.times(100).toFixed(2)} %, pero esa base y esa tarifa dan ${computed.toFixed(2)}. La diferencia mayor a 1 centavo ya no es truncado: revisa la captura.`,
            {
              invoice_id: params.invoice_id,
              concept_id: concept.id,
              declared: declared.toFixed(2),
              computed: computed.toFixed(2),
            },
          );
        }
      }

      const amount = computed;
      aggregated = aggregated.plus(amount);

      lines.push({
        withholding_type: concept.withholding_type as WithholdingTypeValue,
        concept_code: concept.code,
        concept_id: concept.id,
        rate: rate.toNumber(),
        base: base.toNumber(),
        amount: amount.toNumber(),
        role: w.role,
        account_role: buildWithholdingAccountRole(
          w.role,
          concept.withholding_type as WithholdingTypeValue,
        ),
        account_code: concept.account_code ?? null,
      });
    }

    if (params.on_document) {
      const practiced_lines = lines.filter((l) => l.role === 'practiced');
      await (params.client ?? this.prisma).invoices.update({
        where: { id: params.invoice_id },
        data: {
          supplier_withholdings:
            practiced_lines as unknown as Prisma.InputJsonValue,
        },
      });
      return practiced_lines.reduce(
        (sum, line) => sum.plus(line.amount),
        new Prisma.Decimal(0),
      );
    }

    // Separar practiced y suffered en dos batches: `persistWithholdingLines`
    // escribe UNA de las dos columnas por batch (`supplier_id` o
    // `customer_id`), y mezclarlas en una sola llamada deja la mitad sin la
    // contraparte.
    const practiced = lines.filter((l) => l.role === 'practiced');
    const suffered = lines.filter((l) => l.role === 'suffered');
    const selfLines = lines.filter((l) => l.role === 'self');

    // La factura es el documento del cliente (no documento soporte), así que
    //   - practiced: la tienda RETUVO al CLIENTE → el cliente es la contraparte.
    //   - suffered:  la tienda FUE RETENIDA por el cliente → el cliente es la
    //     contraparte también, pero se anota en `customer_id` que es el camino
    //     que el flujo de aceptación ya usa para este rol.
    // Creación con UUID: todos los hijos usan la misma tx que la factura.
    if (practiced.length > 0) {
      await this.withholdingFlow.persistWithholdingLines({
        ...(params.client ? { client: params.client } : {}),
        organization_id: params.organization_id,
        store_id: params.store_id ?? null,
        accounting_entity_id: params.accounting_entity_id ?? null,
        invoice_id: params.invoice_id,
        customer_id: params.customer_id ?? null,
        role: 'practiced',
        uvt_value_used: 0,
        year: params.year,
        lines: practiced,
      });
    }
    if (suffered.length > 0) {
      await this.withholdingFlow.persistWithholdingLines({
        ...(params.client ? { client: params.client } : {}),
        organization_id: params.organization_id,
        store_id: params.store_id ?? null,
        accounting_entity_id: params.accounting_entity_id ?? null,
        invoice_id: params.invoice_id,
        customer_id: params.customer_id ?? null,
        role: 'suffered',
        uvt_value_used: 0,
        year: params.year,
        lines: suffered,
      });
    }
    // self no entra al DTO por ahora; el motor de aceptación lo cubre.
    if (selfLines.length > 0) {
      await this.withholdingFlow.persistWithholdingLines({
        ...(params.client ? { client: params.client } : {}),
        organization_id: params.organization_id,
        store_id: params.store_id ?? null,
        accounting_entity_id: params.accounting_entity_id ?? null,
        invoice_id: params.invoice_id,
        role: 'self',
        uvt_value_used: 0,
        year: params.year,
        lines: selfLines,
      });
    }

    return aggregated;
  }

  /**
   * Completa la tasa de cambio cuando el documento declara divisa y no trae
   * tasa, consultando la TRM oficial.
   *
   * DEGRADA SIEMPRE. Si la fuente externa no responde, `resolveExchangeRate`
   * devuelve `null` y este método devuelve `undefined`: la emisión continúa con
   * lo que el usuario haya escrito. Una factura NO se cae por una llamada HTTP
   * a un portal de datos abiertos; el error sólo lo lanza quien necesite la
   * tasa para emitir (el builder omite `cac:PaymentExchangeRate` sin ella).
   *
   * La divisa NO cambia la moneda del documento: la factura se emite siempre en
   * COP (Res. DIAN 000042/2020 art. 73; Oficios 901544 y 903436 de 2020;
   * Concepto 1509 de 2024).
   */
  private async resolveExchangeRateForDocument(dto: {
    foreign_currency?: string;
    exchange_rate?: number;
    exchange_rate_date?: string;
    issue_date: string;
  }): Promise<Prisma.Decimal | undefined> {
    if (dto.exchange_rate != null) return new Prisma.Decimal(dto.exchange_rate);
    if (!dto.foreign_currency) return undefined;

    const resolved = await this.trm.resolveExchangeRate({
      currency: dto.foreign_currency,
      // La fecha de la tasa es la de la operación cuando no se declara otra:
      // la TRM del día en que se causó, no la de hoy.
      date: dto.exchange_rate_date || dto.issue_date,
    });

    return resolved?.rate;
  }

  /**
   * Tasa de cambio para la UI — la MISMA resolución que usa la creación.
   *
   * ## Por qué existe
   *
   * `TrmService` resolvía la TRM oficial desde el primer día, pero ningún
   * controlador lo exponía: el formulario de factura pedía la tasa a mano, así
   * que el comerciante tenía que ir a buscarla a `datos.gov.co` y transcribirla.
   * Una tasa transcrita mal produce una `cbc:CalculationRate` (FAR06) mal
   * declarada, y la DIAN valida el grupo `cac:PaymentExchangeRate` completo.
   *
   * ## Por qué devuelve `null` en vez de lanzar
   *
   * Tres casos legítimos responden «no hay tasa» y ninguno es un error del
   * request: divisa COP (no hay conversión que declarar, y la DIAN RECHAZA un
   * `SourceCurrencyBaseRate` de 1,00 — FAR03), divisa distinta de USD sin
   * cotización cruzada, y una caída momentánea de `datos.gov.co`. El formulario
   * necesita distinguirlos de un fallo suyo: con `null` ofrece el campo
   * editable y explica por qué está vacío; con una excepción pintaría un toast
   * rojo sobre una consulta auxiliar que no bloquea nada.
   *
   * NO se cachea aquí: `TrmService` ya cachea por día y sin TTL, porque la TRM
   * de una fecha publicada es inmutable.
   */
  async getExchangeRateQuote(query: {
    currency: string;
    date?: string;
    usd_cross_rate?: number;
  }): Promise<{
    currency: string;
    date: string;
    rate: string | null;
    source: string | null;
    trm: { value: string; valid_from: string; valid_to: string } | null;
  }> {
    const currency = (query.currency || '').trim().toUpperCase();
    // Sin fecha, la de hoy EN LA ZONA DE LA TIENDA: la TRM es un dato con
    // calendario colombiano, y resolverla en UTC adelanta el día a partir de
    // las 19:00 hora local, pidiendo la tasa de mañana —que aún no existe—.
    const context = this.getContext();
    const timezone =
      context.store_id != null
        ? await resolveStoreTimezone(this.prisma, Number(context.store_id))
        : await resolveOrganizationTimezone(
            this.prisma.withoutScope(),
            Number(context.organization_id),
          );
    const date = query.date || localDateString(new Date(), timezone);

    const resolved = await this.trm.resolveExchangeRate({
      currency,
      date,
      ...(query.usd_cross_rate != null
        ? { usd_cross_rate: query.usd_cross_rate }
        : {}),
    });

    return {
      currency,
      date,
      rate: resolved ? resolved.rate.toString() : null,
      source: resolved?.source ?? null,
      trm: resolved?.trm
        ? {
            value: resolved.trm.value.toString(),
            valid_from: resolved.trm.valid_from,
            valid_to: resolved.trm.valid_to,
          }
        : null,
    };
  }

  /**
   * Recalcula el documento entero y decide qué divergencias bloquean.
   *
   * Sustituye al viejo `calculateAmounts`, que sumaba en coma flotante y
   * persistía el impuesto que mandara el cliente. Toda la aritmética vive ahora
   * en `InvoiceCalculatorService` —`Prisma.Decimal`, truncado hoja por hoja,
   * base despejada en precios inclusivos— y acá sólo queda la POLÍTICA: qué se
   * hace con la diferencia entre lo que afirmó el cliente y lo que calculó el
   * servidor.
   *
   * ## La política, en tres niveles
   *
   * · `untaxed_line_with_amount` ⇒ **bloquea**. Es el único caso irrecuperable:
   *   la línea declara importe de impuesto y ninguna tarifa de la que
   *   derivarlo. No hay nada que recalcular, y un importe suelto no puede
   *   producir un `cac:TaxSubtotal` válido (la DIAN exige `cbc:Percent`). Se
   *   corta acá, antes de que se gaste numeración autorizada.
   *
   * · `line_tax` ⇒ **gana el servidor, sin bloquear**. El contrato declara el
   *   `tax_amount` del cliente como informativo, y el formulario del panel manda
   *   `tax_amount: 0` a propósito esperando el recálculo: bloquear haría fallar
   *   toda factura del módulo. Se registra en el log con la línea y ambos
   *   valores, que es lo que hace auditable el recálculo.
   *
   * · `withholding_as_tax` / `withholding_amount` ⇒ **se registran**. La
   *   retención llegó infiltrada en `items[].taxes[]`; el motor ya la sacó del
   *   cálculo del documento para que un "ReteICA" no contamine el `ValImp3` del
   *   CUFE clasificándose como ICA.
   */
  private recalculateDocument(
    items: CreateInvoiceItemDto[],
    snapshots: InvoiceLinePricingSnapshot[],
    label: string,
    /**
     * Régimen de base gravable del AIU, resuelto por `resolveAiuContext` desde
     * la configuración de la tienda. Ausente ⇒ documento normal: el motor no
     * mira `aiu_component` y toda línea tributa como siempre.
     */
    aiu?: InvoiceCalculatorAiuInput,
    /**
     * Catálogo `tax_rates` de la tienda, ya validado por
     * `resolveTenantTaxRateCatalog`, más la verdad por asignación (A.4,
     * F-020). Cuando una línea señala una de sus filas, la tarifa y el tipo
     * fiscal salen de ahí y no del cuerpo del request. Vacío ⇒ ninguna
     * línea referenció el catálogo y manda lo declarado.
     */
    tax_catalog: TenantTaxCatalog = {
      rates: new Map(),
      assignment_inclusive: new Map(),
    },
    /**
     * B.1 (F-063) — correlación espejo↔motor: quién y qué produjo el
     * bloqueo/aviso (tienda, organización, factura). Viaja en los warns y en
     * el `details` de los 422 para unir el espejo contra el motor sin
     * re-ejecutar a mano. Opcional con default vacío: cero regresión para
     * los llamadores que no la pasan (los 4 carriles la pasan).
     */
    correlation: GateCorrelation = {},
  ): InvoiceCalculatorResult {
    const gate_correlation = formatGateCorrelation(correlation);
    const correlation_details = gateCorrelationDetails(correlation);
    const with_correlation = correlation_details
      ? { correlation: correlation_details }
      : {};
    const result = this.calculator.calculate({
      ...(aiu ? { aiu } : {}),
      items: items.map((item, index) => ({
        description: item.description,
        quantity: item.quantity,
        unit_price: item.unit_price,
        discount_amount: item.discount_amount,
        aiu_component: item.aiu_component,
        // La *price unit* entra al cálculo, no sólo al snapshot. Si el motor
        // ignorara el divisor, `invoices.total_amount` saldría N veces mayor
        // que el `cbc:PayableAmount` que emite el XML —que sí divide— y la
        // diferencia viajaría además dentro del `ValTot` del CUFE.
        price_unit_quantity: snapshots[index]?.price_unit_quantity,
        is_inclusive: item.is_inclusive,
        tax_amount: item.tax_amount,
        taxes: this.dropClientInclusiveBase(
          item,
          this.applyTaxCatalogToLine(
            item.taxes,
            tax_catalog,
            label,
            index,
            item.product_id,
          ),
        ),
      })),
    });

    // Huella corta de correlación (F-065): identifica la entrada que produjo
    // el bloqueo sin volcar el payload. FNV-1a de 32 bits — correlación, no
    // criptografía — definida acá para no sacar nada de esta región.
    // (`store/order/invoice/request` no existen en esta firma privada; viajan
    // en el `label` del llamador. Hilo pendiente para B.1.)
    const hashLineInput = (line: unknown): string => {
      try {
        const text = JSON.stringify(line ?? null);
        let hash = 0x811c9dc5;
        for (let index = 0; index < text.length; index++) {
          hash ^= text.charCodeAt(index);
          hash = Math.imul(hash, 0x01000193);
        }
        return (hash >>> 0).toString(16).padStart(8, '0');
      } catch {
        return 'unhashable';
      }
    };

    const orphan = result.divergences.find(
      (divergence) => divergence.scope === 'untaxed_line_with_amount',
    );
    if (orphan) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CALC_001,
        `La línea ${orphan.line_index + 1}${
          orphan.line_description ? ` («${orphan.line_description}»)` : ''
        } declara un impuesto de ${orphan.received} pero no declara ninguna tarifa. Agrega el impuesto con su tarifa (por ejemplo IVA 19%) o deja el importe en cero: sin tarifa la DIAN no puede validar el documento.`,
        {
          line_index: orphan.line_index,
          received: orphan.received,
          ...with_correlation,
        },
      );
    }

    // A.2 (ADR-04, F-060) — bruto inclusivo inalcanzable ⇒ **bloquea**.
    //
    // Espejo del bloque `untaxed_line_with_amount` de arriba: el calculador
    // es puro e informa, y este es el único gate pre-numeración — todos los
    // carriles (`create`, `update`, `create-from-contract`, `validate-draft`)
    // recalculan ANTES de `generateNextNumber`. Sin este find, el scope nuevo
    // caía en el warn agregado de abajo y el corto se numeraba: el bug con
    // un log que nadie alerta (F-026).
    const unclosed = result.divergences.find(
      (divergence) => divergence.scope === 'unclosed_residual',
    );
    if (unclosed) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CALC_005,
        `La línea ${unclosed.line_index + 1}${
          unclosed.line_description ? ` («${unclosed.line_description}»)` : ''
        }: el valor de ${unclosed.expected} con impuesto incluido ` +
          `no se puede repartir entre base e impuesto con las tarifas elegidas. Revisa la tarifa de cada impuesto de esa línea y vuelve a intentarlo; no se gastó numeración.`,
        {
          line_index: unclosed.line_index,
          expected: unclosed.expected,
          received: unclosed.received,
          difference: unclosed.difference,
          detail: unclosed.detail,
          input_hash: hashLineInput(items[unclosed.line_index]),
          ...with_correlation,
        },
      );
    }

    // A.2 (F-034, F-036, F-037) — entrada numérica inválida ⇒ **bloquea**.
    //
    // Misma región y misma forma que el anterior: los totales de la línea
    // conservan la coerción legacy por compatibilidad, así que sin este
    // throw nacerían en cero silencioso — una línea que la DIAN acepta y
    // nadie cobra. El `detail` trae el código fail-closed del kernel.
    const invalid = result.divergences.find(
      (divergence) => divergence.scope === 'invalid_line_input',
    );
    if (invalid) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CALC_006,
        `La línea ${invalid.line_index + 1}${
          invalid.line_description ? ` («${invalid.line_description}»)` : ''
        }: ${describeInvalidLineInput(invalid.detail)}. No se gastó numeración.`,
        {
          line_index: invalid.line_index,
          expected: invalid.expected,
          received: invalid.received,
          difference: invalid.difference,
          detail: invalid.detail,
          input_hash: hashLineInput(items[invalid.line_index]),
          ...with_correlation,
        },
      );
    }

    // D.4 — Modelo 1 (`'contrato'`) mezclado con Modelo 2 (líneas por
    // componente) ⇒ **bloquea**, ANTES del piso legal: ese chequeo necesita un
    // AIU bien formado, y la mezcla dice precisamente que no lo hay.
    //
    // Lo que ya NO bloquea es que el documento traiga VARIAS líneas
    // `'contrato'`. Un contrato AIU factura varios servicios, y exigir un solo
    // renglón obligaba a consolidarlos en uno, borrando el detalle que el
    // cliente firmó. El cuadre de totales no depende de cuántas líneas Modelo 1
    // haya —cada una declara su propia base gravable y el piso legal se
    // contrasta contra la suma—; lo que sí lo rompe es mezclar los dos modelos,
    // porque una línea `'contrato'` lleva el AIU DENTRO de su importe mientras
    // que las líneas por componente lo suman APARTE: el mismo AIU quedaría
    // contado dos veces y el piso del 10 % sin saber contra qué contrato
    // compararse.
    //
    // La mezcla se deriva de `items` y no de `result.divergences` para que la
    // regla de negocio —qué documento se rechaza— viva en el flujo de emisión y
    // no dependa de cómo el calculador decida reportar. El calculador ya no
    // cuenta líneas `'contrato'` ni corta antes de evaluar la mezcla
    // (`checkAiuContratoMutualExclusion`), así que su divergencia señala hoy el
    // mismo índice que este escaneo; leerla funcionaría, pero ataría el
    // rechazo a un detalle de reporte que puede cambiar sin que nadie mire
    // aquí. El `logger.warn` de más abajo es el que vigila que las dos
    // lecturas no se separen.
    const contrato_line_index = items.findIndex(
      (item) => item.aiu_component === 'contrato',
    );
    const componente_line_index = items.findIndex(
      (item) => item.aiu_component != null && item.aiu_component !== 'contrato',
    );
    if (contrato_line_index >= 0 && componente_line_index >= 0) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_AIU_007,
        `La línea ${componente_line_index + 1} declara el componente ` +
          `«${items[componente_line_index].aiu_component}» (Modelo 2: el AIU se factura en líneas ` +
          `separadas de administración/imprevistos/utilidad que SUMAN al total) mientras que la línea ` +
          `${contrato_line_index + 1} declara el componente «contrato» (Modelo 1: el AIU ya viene ` +
          `contenido DENTRO del valor del contrato y no suma). Los dos modelos son mutuamente ` +
          `excluyentes en un mismo documento: combinarlos contaría el mismo AIU dos veces y dejaría sin ` +
          `definir cuánto vale el AIU que el piso legal del 10% necesita comparar contra el contrato. ` +
          `Usa sólo líneas «contrato» —pueden ser varias, una por servicio del contrato— o sólo líneas ` +
          `por componente sin ninguna «contrato».`,
        {
          line_index: componente_line_index,
          contrato_line_index,
          ...with_correlation,
        },
      );
    }

    // AIU por debajo del piso legal ⇒ **bloquea**.
    //
    // No se infla la base en silencio: el AIU es un valor PACTADO en el
    // contrato, y subirlo por cuenta propia cambiaría la cifra que el cliente
    // firmó. Tampoco se deja pasar: bajo el art. 462-1 del E.T. el AIU no puede
    // ser menor al 10 % del valor del contrato, y una factura que lo incumple la
    // DIAN la ACEPTA —declara menos IVA del debido y el faltante aparece
    // después, con sanción e intereses—. El único desenlace correcto es parar
    // acá, antes de gastar numeración, y decir cuál de las dos cosas corregir.
    const aiu_floor = result.divergences.find(
      (divergence) => divergence.scope === 'aiu_base_below_minimum',
    );
    if (aiu_floor) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_AIU_001,
        `El AIU declarado (${aiu_floor.received}) es menor al mínimo legal de ${aiu_floor.expected}, ` +
          `que es el 10% del valor del contrato exigido por el artículo 462-1 del Estatuto Tributario ` +
          `para aseo y cafetería, vigilancia y servicios temporales de empleo. Sube el AIU o, si el ` +
          `contrato es de construcción de bien inmueble, cambia el régimen de AIU en la configuración ` +
          `de facturación de la tienda: ahí la base gravable es sólo la utilidad y este piso no aplica.`,
        {
          aiu_value: aiu_floor.received,
          minimum_base: aiu_floor.expected,
          difference: aiu_floor.difference,
          ...with_correlation,
        },
      );
    }

    // Componente AIU que el régimen GRAVA y que llegó sin ningún impuesto
    // declarado ⇒ **bloquea**.
    //
    // Es el caso simétrico del piso legal y hace exactamente el mismo daño, por
    // la misma vía: la DIAN ACEPTA el documento. Un XML que declara menos IVA
    // del debido pero es internamente consistente pasa la validación, y el
    // faltante sólo se corrige después con nota crédito, o aparece en una
    // fiscalización con sanción e intereses. Nada de eso es recuperable
    // cambiando el borrador: la numeración ya se gastó.
    //
    // Y a diferencia de `line_tax`, acá el servidor NO puede ganar: la tarifa
    // depende del bien o servicio y `InvoiceCalculatorService` no tiene el
    // catálogo, así que lo único que podía hacer era reportar el hecho con los
    // tres importes en cero —no puede afirmar CUÁNTO faltaba—. Entre emitir
    // sub-declarando y no emitir, no emitir es la única opción defendible.
    //
    // Esto NO rompe el formulario del panel, que es lo que hacía inviable
    // bloquear el caso simétrico: el panel pone IVA en TODAS las líneas por
    // defecto, así que el motor le quita el impuesto a las que el régimen no
    // grava (`aiu_untaxable_line_declares_tax`, que sigue sin bloquear) y
    // ninguna línea gravable se queda sin tarifa. Lo que este bloqueo corta es
    // el cliente que declara IVA sólo en Administración y deja Imprevistos y
    // Utilidad limpios: la factura 83 en producción, corta por 95.000 COP.
    //
    // Un servicio realmente exento o excluido se declara con tarifa 0, no
    // omitiendo el impuesto. La DIAN distingue las dos cosas —exento emite
    // `cac:TaxTotal` con `cbc:Percent` en 0,00, excluido no lo emite— y
    // colapsarlas borraría la diferencia justo donde cambia el resultado.
    const aiu_untaxed = result.divergences.find(
      (divergence) => divergence.scope === 'aiu_taxable_line_without_tax',
    );
    if (aiu_untaxed) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_AIU_004,
        `La línea ${aiu_untaxed.line_index + 1}${
          aiu_untaxed.line_description
            ? ` («${aiu_untaxed.line_description}»)`
            : ''
        } ${
          // Sin componente la línea es la porción de COSTO reembolsable, y sólo
          // llega acá bajo la base `'subtotal'`, que grava el contrato entero.
          // Llamarla «el componente AIU» —como hacía el `?? 'AIU'`— mandaba al
          // operador a buscar un componente que la línea no tiene.
          aiu_untaxed.tax_type
            ? `es el componente «${aiu_untaxed.tax_type}» del contrato`
            : `es la porción de costo reembolsable del contrato (sin componente AIU)`
        }, que bajo la base gravable configurada ` +
          `SÍ hace parte de la base del IVA, y no declara ningún impuesto. ` +
          `No se emite el documento: la DIAN lo aceptaría declarando menos IVA del debido y el ` +
          `faltante sólo se corregiría después con nota crédito. Declara el impuesto de esta línea ` +
          `con su tarifa (por ejemplo IVA 19%); si el servicio es exento o excluido, declárala con ` +
          `tarifa 0 —no la dejes sin impuesto—. Si lo que no corresponde es que esta porción ` +
          `grave, cambia la base gravable de AIU en la configuración de facturación de la tienda: ` +
          `bajo el Decreto 1372/1992 sólo la Utilidad hace parte de la base, y la base Subtotal ` +
          `grava el contrato completo incluido el costo reembolsable.`,
        {
          line_index: aiu_untaxed.line_index,
          aiu_component: aiu_untaxed.tax_type ?? null,
        },
      );
    }

    // A.2 (F-065, F-064) — warns agregados por documento con evidencia del
    // absorb. Los scopes bloqueantes ya lanzaron arriba; lo que llega acá es
    // informativo (gana el servidor). Un warn con conteos por scope, centavos
    // absorbidos y las 3 peores líneas; el detalle por línea va a debug con
    // su huella de correlación. (`store/order/invoice/request` no existen en
    // esta firma; el `label` del llamador es la correlación disponible.)
    if (result.divergences.length > 0) {
      const counts = new Map<string, number>();
      for (const divergence of result.divergences) {
        counts.set(
          divergence.scope,
          (counts.get(divergence.scope) ?? 0) + 1,
        );
      }
      const absorbed_cents = result.lines.reduce(
        (acc, line) => acc + (line.absorb?.residual_absorbed_cents ?? 0),
        0,
      );
      const rank = (value: string): number => {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? Math.abs(parsed) : 0;
      };
      const worst = [...result.divergences]
        .sort((a, b) => rank(b.difference) - rank(a.difference))
        .slice(0, 3);
      // B.1 (F-063) — el sufijo de correlación une el warn con el
      // documento sin re-ejecutar: la etiqueta ya decía el carril, ahora
      // dice también la tienda, la organización y la factura.
      this.logger.warn(
        `[${label}]${gate_correlation} ${result.divergences.length} divergencia(s) cliente↔servidor ` +
          `(${[...counts.entries()].map(([scope, count]) => `${scope}×${count}`).join(', ')}) ` +
          `en ${result.lines.length} línea(s); absorbido=${absorbed_cents}¢ (gana el servidor). ` +
          `Peores: ${worst.map((divergence) => `L${divergence.line_index + 1}/${divergence.scope}/${divergence.difference}`).join(' | ')}`,
      );
      for (const divergence of result.divergences) {
        this.logger.debug?.(
          `[${label}]${gate_correlation} Divergencia ${divergence.scope} en línea ${divergence.line_index + 1}: ` +
            `cliente=${divergence.received} servidor=${divergence.expected} ` +
            `(gana el servidor) detail=${divergence.detail ?? '-'} ` +
            `input_hash=${hashLineInput(items[divergence.line_index])}`,
        );
      }
    }

    return result;
  }

  /**
   * Resuelve, por línea, los atributos que describen QUÉ se vendió, en qué
   * escala y contra qué cuenta se contabiliza: la *price unit*, el código de
   * unidad UN/ECE y la cuenta PUC de ingreso.
   *
   * Los dos primeros no se aceptan del request. `price_unit_quantity` no está
   * siquiera en el DTO: es un atributo del producto, y permitir que entre por el
   * cuerpo del request dejaría facturar un producto de $28.000 el kilo como
   * $28.000 el gramo. `unit_code` sí está en el DTO —hay casos legítimos de
   * override— pero sólo se respeta si el cliente lo declaró explícitamente; si
   * no, se deriva de la unidad de stock del producto.
   *
   * ## Por qué la cuenta se CONGELA acá y no se resuelve al contabilizar
   *
   * `AutoEntryService.resolveInvoiceRevenueLines` sabe resolver la cascada
   * `línea → variante → producto → mapping`, así que dejar la columna en NULL
   * «funciona». Lo que no funciona es la promesa: entre CREAR la factura y
   * ACEPTARLA (que es cuando nace el asiento) el producto puede remaparse, y el
   * asiento saldría contra una cuenta distinta de la que el operador vio al
   * facturar, sin que nada lo delate — el asiento cuadra igual, sólo que el
   * ingreso quedó en otra subcuenta. Congelarla acá cierra esa ventana.
   *
   * La cascada de `resolveInvoiceRevenueLines` NO cambia: para las filas
   * históricas —donde la columna es NULL— sigue resolviendo en vivo, que es
   * exactamente lo que documenta el schema.
   *
   * Una sola consulta por tabla para toda la factura. Sin producto (líneas
   * libres, que el módulo permite) los tres quedan en `undefined`, que es el
   * comportamiento histórico: divisor 1, `EA` al emitir y mapping por defecto.
   */
  private async resolveLinePricingSnapshots(
    items: CreateInvoiceItemDto[],
  ): Promise<InvoiceLinePricingSnapshot[]> {
    const product_ids = Array.from(
      new Set(
        items
          .map((item) => item.product_id)
          .filter((id): id is number => typeof id === 'number'),
      ),
    );
    const variant_ids = Array.from(
      new Set(
        items
          .map((item) => item.product_variant_id)
          .filter((id): id is number => typeof id === 'number'),
      ),
    );

    const products = product_ids.length
      ? await this.prisma.products.findMany({
          where: { id: { in: product_ids } },
          select: {
            id: true,
            price_unit_quantity: true,
            account_code: true,
            // C6: la categoría entra a la cascada después del producto.
            product_categories: {
              select: { categories: { select: { account_code: true, state: true } } },
              orderBy: { category_id: 'asc' },
            },
            stock_uom: { select: { code: true } },
            // Retención sufrida POR TIPO DE OPERACIÓN (decisión del dueño
            // 2026-09-26): una sola consulta por lote, reusando este join
            // que ya trae `products` por `product_id` — evita un N+1 sólo
            // para clasificar bienes vs servicios en
            // `resolveWithholdingAmount`.
            product_type: true,
            iva_excluded: true,
          },
        })
      : [];
    const product_by_id = new Map<
      number,
      {
        id: number;
        price_unit_quantity: number | null;
        account_code: string | null;
        product_categories?: Array<{
          categories: { account_code: string | null; state?: string | null } | null;
        }>;
        stock_uom: { code: string } | null;
        product_type: string | null;
        iva_excluded: boolean;
      }
    >(products.map((p) => [p.id, p]));

    // La variante es la unidad realmente vendida, así que su cuenta gana sobre
    // la del producto. Consulta aparte y sólo si alguna línea la usa: la
    // mayoría de facturas no lleva variantes.
    const variants = variant_ids.length
      ? await this.prisma.product_variants.findMany({
          where: { id: { in: variant_ids } },
          select: { id: true, account_code: true },
        })
      : [];
    const variant_by_id = new Map<
      number,
      { id: number; account_code: string | null }
    >(variants.map((v) => [v.id, v]));

    // Artículo que el catálogo de ESTA tienda no devuelve ⇒ no sigue.
    //
    // Las dos consultas de arriba van por `this.prisma`, que scopea `products`
    // por tienda y `product_variants` por relación, así que "no está en el
    // mapa" significa a la vez «no existe» y «es de otra tienda». Antes de esta
    // puerta las dos cosas se colaban por caminos distintos y ambas malas: el
    // id inexistente reventaba en la FK de `invoice_items` como un 500 —después
    // de que `generateNextNumber` ya hubiera gastado el consecutivo—, y el id
    // de otra tienda satisfacía la FK y quedaba escrito en la factura.
    //
    // Se lanza aquí y no en el `create` porque este resolutor es el único punto
    // por el que pasan LOS DOS carriles de escritura (`create` y `update`), que
    // es el mismo motivo por el que `UpdateInvoiceDto` deriva de `CreateInvoiceDto`.
    const rejected_products = product_ids.filter((id) => !product_by_id.has(id));
    const rejected_variants = variant_ids.filter((id) => !variant_by_id.has(id));
    if (rejected_products.length > 0 || rejected_variants.length > 0) {
      const parts = [
        rejected_products.length
          ? `producto(s) ${rejected_products.join(', ')}`
          : null,
        rejected_variants.length
          ? `variante(s) ${rejected_variants.join(', ')}`
          : null,
      ].filter(Boolean);
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CALC_003,
        `El documento referencia ${parts.join(' y ')} que no existen en el catálogo de esta tienda. ` +
          'Selecciónalos desde el buscador de productos, o deja la línea sin producto si es un ítem libre.',
        {
          rejected_product_ids: rejected_products,
          rejected_product_variant_ids: rejected_variants,
        },
      );
    }

    return items.map((item) => {
      const product =
        item.product_id != null
          ? product_by_id.get(item.product_id)
          : undefined;
      const variant =
        item.product_variant_id != null
          ? variant_by_id.get(item.product_variant_id)
          : undefined;

      // `1` es el default de la columna y significa "precio por unidad": no
      // aporta nada guardarlo y NULL ya es esa misma semántica en el snapshot.
      const price_unit = product?.price_unit_quantity ?? null;

      // Misma precedencia que aplica `resolveInvoiceRevenueLines`, en el mismo
      // orden y a propósito: si las dos difirieran, congelar acá cambiaría la
      // cuenta en vez de sólo fijarla. El override explícito de la línea manda
      // sobre el catálogo — es el único de los tres que el usuario declaró para
      // ESTA factura.
      const account_code = (
        item.account_code ??
        variant?.account_code ??
        product?.account_code ??
        firstCategoryAccountCode(product?.product_categories) ??
        ''
      ).trim();

      return {
        price_unit_quantity:
          price_unit != null && price_unit > 1 ? price_unit : undefined,
        unit_code:
          item.unit_code ??
          (product?.stock_uom?.code
            ? resolveUneceUnitCode(product.stock_uom.code)
            : undefined),
        account_code: account_code || undefined,
        // `null` cuando la línea no referencia un producto del catálogo
        // (ítem libre/manual): `resolveWithholdingAmount` lo trata igual que
        // `physical`/`prepared` — cuenta como bien, nunca como servicio.
        product_type: product?.product_type ?? null,
        iva_excluded: product?.iva_excluded === true,
      };
    });
  }
}

/**
 * Lo que se congela de cada línea: la escala del precio, la unidad vendida y la
 * cuenta PUC de ingreso. Se resuelve del catálogo al facturar —`account_code`
 * admite además el override explícito de la línea—, nunca del request a secas.
 */
interface InvoiceLinePricingSnapshot {
  price_unit_quantity?: number;
  unit_code?: string;
  /** Cuenta ya resuelta: línea → variante → producto. `undefined` ⇒ mapping. */
  account_code?: string;
  /**
   * `products.product_type` de la línea (`physical` | `service` | `prepared`),
   * o `null` cuando la línea no referencia un producto del catálogo. Consumida
   * por `resolveWithholdingAmount` para agrupar bienes vs servicios
   * (`WithholdingFlowService.resolveSufferedByOperation`).
   */
  product_type?: string | null;
  /** Producto marcado «Excluido de IVA» (QUI-1208). */
  iva_excluded?: boolean;
}

/**
 * Una fila del catálogo `tax_rates` de la tienda, ya normalizada al vocabulario
 * del documento fiscal. Es la VERDAD del impuesto que el comerciante creó.
 *
 * Se construye en `resolveTenantTaxRateCatalog`, que además comprueba la
 * pertenencia al tenant. Sólo entran filas ya validadas.
 */
interface TenantTaxRateSnapshot {
  /**
   * Tarifa en PORCENTAJE (19 = 19 %), convertida desde la fracción que guarda
   * `tax_rates.rate`. En `Decimal` para que la conversión ×100 no herede el
   * error de coma flotante que el resto del dominio se esmera en no tener.
   */
  tax_rate: Prisma.Decimal;
  /** `tax_categories.tax_type` — la clasificación con la que se arman ValImp1/2/3. */
  tax_type: string | null;
  tax_name: string;
  /** Default del catálogo; la línea puede sobrescribirlo. */
  is_inclusive: boolean | null;
  /** Categoría dueña de la tarifa — llave para atar la asignación por producto. */
  tax_category_id: number;
}

/**
 * Catálogo de tarifas del tenant + verdad por asignación (A.4, F-020).
 *
 * `assignment_inclusive` (`${product_id}|${tax_category_id}` →
 * `is_inclusive`) es el NIVEL MEDIO de la precedencia
 * override-línea > asignación > catálogo/tasa: el comerciante pudo marcar
 * el impuesto como incluido para ESE producto aunque el catálogo diga otra
 * cosa. Sólo existe cuando la línea trae `product_id` Y señala una tarifa
 * del catálogo — sin esos dos anclajes no hay a qué atar la asignación y
 * no se inventa ningún vínculo.
 */
interface TenantTaxCatalog {
  /** Tarifas validadas por `tax_rate_id`. */
  rates: Map<number, TenantTaxRateSnapshot>;
  assignment_inclusive: Map<string, boolean>;
}
