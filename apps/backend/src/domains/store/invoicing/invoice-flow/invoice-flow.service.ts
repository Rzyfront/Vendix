import { ORDER_REFERENCE_SELECT, invoiceXmlNote } from '../../print-formats/lib/order-reference';
import {
  adjustPayable,
  PracticedRow,
  adjustmentWithholdingLines,
  adjustmentWithholdingScalar,
  adjustmentPayableReduction,
  assertAdjustmentFitsOriginal,
} from '../support-documents/support-document-adjustment.util';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertFiscalDateOpenForInvoicing } from '../../accounting/fiscal-periods/fiscal-period-lifecycle.service';
import { CreditNoteBalanceService } from '../credit-notes/credit-note-balance.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { FiscalGateService } from '../../../../common/services/fiscal-gate.service';
import {
  StoredTechnicalKey,
  TechnicalKeyVaultService,
} from '../../../../common/services/technical-key-vault.service';
import { hasColombianPostalCode } from '../utils/support-document-precheck.util';
import { RESOLUTION_PUBLIC_SELECT } from '../utils/technical-key.util';
import {
  VendixHttpException,
  ErrorCodes,
  ErrorCodeEntry,
} from 'src/common/errors';
import { buildTaxBreakdown } from 'src/common/interfaces/tax-breakdown.interface';
import {
  InvoiceProviderAdapter,
  ProviderInvoiceData,
  ProviderInvoiceTax,
  ProviderResponse,
  StatusResponse,
} from '../providers/invoice-provider.interface';
import {
  absorbInclusiveLine,
  clearInclusiveLine,
  dianAmount,
  dianLineExtension,
  dianRate,
  dianSum,
  toDecimal,
  describeInvalidLineInput,
} from '../utils/dian-money.util';
import type { DianClearedLineAmounts } from '../utils/dian-money.util';
import {
  buildAiuNote,
  DIAN_AIU_NOTE_MAX_LENGTH,
  DIAN_AIU_NOTE_MIN_LENGTH,
  DIAN_AIU_NOTE_PREFIX,
  UblCommonBuilder,
} from '../providers/dian-direct/xml/ubl-common.builder';
import type {
  DianDocumentExtras,
  DianExchangeRateDeclaration,
  ProviderInvoiceWithholding,
  UblDocumentLine,
} from '../providers/dian-direct/xml/ubl-common.builder';
import { DIAN_INVOICE_OPERATION_TYPES } from '../providers/dian-direct/constants/dian-document-types';
import { DIAN_TAX_CODES } from '../providers/dian-direct/constants/dian-tax-codes';
import type { AiuVatRegime } from '../../settings/interfaces/store-settings.interface';
import {
  isAiuLineTaxable,
  taxableBasisFromRegime,
} from '../profiles/invoice-profile-config.contract';
import type {
  AiuLineComponent,
  AiuTaxableBasis,
} from '../profiles/invoice-profile-config.contract';
import { InvoiceProviderResolver } from '../providers/invoice-provider-resolver.service';
import { InvoiceNumberGenerator } from '../utils/invoice-number-generator';
import { currentFiscalEntityId } from '../utils/current-fiscal-entity.util';
import { orderCollectionEntityId } from '../../accounting/auto-entries/origin-entity.util';
import {
  assertDraftLinesStillSold,
  billsOrderLines,
} from '../utils/order-refunded-lines.util';
import {
  ORDER_ROUTE_RETURNS,
  undeliveredValue,
  type OrderRouteReturns,
} from '../../dispatch-routes/utils/route-returned-units.util';
import { VOID_REFUND_STATES } from '../utils/order-kept-lines.util';
import { InvoiceRetryQueueService } from '../services/invoice-retry-queue.service';
import { FiscalTransmissionLedgerService } from '../services/fiscal-transmission-ledger.service';
import {
  WithholdingFlowService,
  WithholdingResolution,
} from '../../withholding-tax/withholding-flow.service';
import { supportDocumentIva } from '../../withholding-tax/practiced-withholding-lines';
import { LateWithholdingService } from '../../withholding-tax/late-withholding.service';
import { AccountingEntryFailureService } from '../../accounting/auto-entries/accounting-entry-failure.service';
import { SUPPORT_SETTLEMENT_KEY } from '../support-documents/support-document-settlement.constants';
import { discountPurchaseInTx } from '../../accounts-payable/utils/ap-purchase-discount.util';
import type { PurchaseDueTerms } from '../../accounts-payable/utils/ap-due-date.util';
import { lockPurchaseOrderRow } from '../../orders/purchase-orders/purchase-order-row-lock';
import {
  WithholdingLine,
  WithholdingRoleValue,
} from 'src/common/interfaces/withholding-breakdown.interface';
import {
  DEFAULT_STORE_TIMEZONE,
  fiscalIssueDate,
  fiscalIssueTime,
  resolveOrganizationTimezone,
  resolveStoreTimezone,
} from '../../../../common/utils/store-timezone.util';
import { startRead } from '../../../../common/utils/start-read.util';
import { colombiaToday } from '../../../../common/services/official-fiscal-resolver';
import { resolveInvoiceControl } from '../../../../common/helpers/invoice-control.helper';
// `Strict`, no la tolerante: acá el valor viaja a la DIAN y un `EA` de relleno
// declara piezas donde hubo kilos. La versión que devuelve `null` permite
// rechazar el documento en vez de emitirlo con una unidad inventada.
import { resolveUneceUnitCodeStrict } from '../../products/services/uom-uncefact.util';
import { CUSTOMER_FOR_INVOICE_SELECT } from '../utils/customer-invoice-data.adapter';
import {
  resolveAcquirerIdentity,
  ResolvedAcquirerIdentity,
} from '../utils/acquirer-identity.resolver';
import { onlyDigits } from '../../../../common/utils/nit.util';
import {
  AcquirerIdentificationMode,
  CustomerFiscalAddressInput,
  CustomerFiscalIdentityFinding,
  CustomerFiscalIdentityInput,
  CustomerFiscalIdentityReport,
  CustomerFiscalIdentityValidator,
  DIAN_FINAL_CONSUMER_DOCUMENT_NUMBER,
} from '../validators/customer-fiscal-identity.validator';
import {
  FiscalDocumentFinding,
  FiscalDocumentFindingCategory,
  FiscalDocumentReport,
  FiscalDocumentValidationInput,
  FiscalDocumentValidator,
  judgesZeroValueLines,
} from '../validators/fiscal-document.validator';
import {
  FiscalDocumentType,
  isFiscalDocumentType,
  toFiscalDocumentType,
} from '../fiscal-document-requirements';
import {
  resolveIncResponsibility,
  resolveVatResponsibility,
} from '../../../../common/helpers/vat-responsibility.helper';
import { normalizeFiscalResponsibilityCode } from '../../../../common/constants/fiscal-responsibilities';
import type {
  DraftEmitReadinessReport,
  EmitReadinessFinding,
  EmitReadinessVerdict,
} from './emit-readiness.contract';
import { FiscalProductionReadinessService } from '../providers/fiscal-production-readiness.service';
import {
  PlanEmissionDocument,
  PlanEmissionGateService,
} from '../../subscriptions/services/plan-emission-gate.service';
import {
  emissionDocumentFor,
  invoicingAreaError,
} from '../services/invoice-emission-gate.service';
import {
  EMIT_READINESS_CTA,
  exceptionToFinding,
} from '../utils/exception-to-finding.util';
import { tryResolveInvoiceControl } from '../../../../common/helpers/invoice-control.helper';
import { assertNoteOriginalHasNoAcceptedRadianEvent } from '../utils/invoice-radian-note-coherence';
import { markContractFiscalAcceptance } from '../../contracts/contract-invoice-lifecycle';
import { isMutualAgreementCashInvoice } from '../../payments/order-payment-means.contract';
import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';
import { consumeApproval } from '../../workflows/gates/approval-gate';
import { enforceInvoiceVoidApproval } from '../invoice-approval-gate';
import {
  burnInvoiceNumber,
  classifyDiscardedNumber,
  dianVerdictFromStatus,
  documentLeftForDian,
  releaseDiscardedDocumentNumber,
  type DianVerdict,
  type DiscardEvidence,
  type NumberRecycleReason,
} from '../utils/invoice-number-recycle.util';

/**
 * Re-export del hallazgo unificado. La definición vive en
 * `emit-readiness.contract.ts`, junto al veredicto que la usa, para que la
 * puerta del borrador (`validate-draft`) y la del documento persistido
 * (`:id/emit-readiness`) no puedan derivar. Se re-exporta acá porque este
 * archivo es el que los consumidores ya importaban.
 */
export type { EmitReadinessFinding, DraftEmitReadinessReport };

/**
 * Lo que responde `GET /store/invoicing/:id/emit-readiness`.
 *
 * Es {@link EmitReadinessVerdict} —el núcleo común con `validate-draft`— MÁS lo
 * que sólo tiene sentido sobre una fila ya escrita, y con los campos de
 * identidad además APLANADOS en la raíz (contrato heredado que se conserva a
 * propósito: el formulario ya lo consume así).
 */
export type EmitReadinessReport = Omit<
  CustomerFiscalIdentityReport,
  'findings' | 'blockers' | 'warnings' | 'emittable'
> &
  EmitReadinessVerdict & {
  invoice_id: number;
  // A.1: numberless drafts exist — readiness over an unvalidated draft reports null.
  invoice_number: string | null;
  status: string;
  /**
   * Las transiciones legales desde el estado actual — lo mismo que aplica
   * `validateTransition`.
   *
   * Se publica porque hasta ahora `getValidTransitions()` existía y NADIE lo
   * exponía: el panel deducía qué botones pintar y acertaba a medias, que es
   * como «Anular» acabó ofreciéndose sobre borradores para que el backend
   * contestara 400 al pulsarlo.
   */
  valid_transitions: InvoiceStatus[];
  /**
   * Cómo se deshace ESTE documento ahora mismo. La respuesta a «ya no quiero
   * esta factura», que es distinta de «¿puedo emitirla?» y es la que faltaba.
   */
  discard_route: InvoiceDiscardRoute;
};

type InvoiceStatus =
  | 'draft'
  | 'validated'
  | 'sent'
  | 'accepted'
  | 'rejected'
  | 'cancelled'
  | 'voided';

/**
 * P7b · Reemisiones automáticas máximas de un mismo envío cuando la DIAN
 * rechaza por número ya usado (cada una quema el número rechazado).
 */
export const MAX_DUPLICATE_REISSUES = 3;

/**
 * P7b · Texto de una regla de rechazo que dice que el NÚMERO ya existe ante la
 * DIAN. La Regla 90 («procesado anteriormente») se trata aparte, con GetStatus:
 * solo es duplicado si nuestro documento no está aceptado.
 */
export const DUPLICATE_NUMBER_RULE_TEXT =
  /(n[uú]mero|consecutivo)[^.]{0,80}(ya (existe|fue (usado|utilizado|emitido|procesado))|duplicad|repetid)/i;

const VALID_TRANSITIONS: Record<InvoiceStatus, InvoiceStatus[]> = {
  draft: ['validated', 'cancelled'],
  validated: ['sent', 'cancelled'],
  sent: ['accepted', 'rejected'],
  // Un documento ACEPTADO por la DIAN no se anula: se corrige con una nota
  // crédito. `void()` ya lo rechazaba sin excepción, así que declarar aquí
  // `['voided']` no habilitaba nada — sólo mentía. Y la mentira sí tenía
  // consecuencia: esta tabla es lo que `getValidTransitions` publica como
  // «acciones disponibles», y el frontend pintaba «Anular» sobre una factura
  // aceptada para que el backend contestara 409 al pulsarla.
  accepted: [],
  rejected: ['sent', 'voided'],
  cancelled: [],
  voided: [],
};

/**
 * CÓMO SE DESHACE ESTE DOCUMENTO — la pregunta que el operador hace de verdad.
 *
 * `VALID_TRANSITIONS` responde «¿qué transiciones existen?», que es la pregunta
 * del diseñador. Quien está frente a la pantalla pregunta otra cosa: «esta
 * factura me está estorbando, ¿cómo la quito para volver a facturar la orden?».
 * Traducir una a otra a ojo es lo que produjo el atasco reportado —«me dice que
 * primero debo cancelarla, pero no hay forma de cancelarla»—: el panel ofrecía
 * «Anular» sobre un BORRADOR, cuya salida real se llama `cancel`, y el backend
 * contestaba «transición inválida» sin decir cuál era la buena.
 *
 * Las tres salidas NO son sinónimos, y confundirlas tiene consecuencia fiscal:
 *
 * - `cancel` — el documento nunca se transmitió. Se descarta y ya. Su
 *   consecutivo queda como hueco en la numeración autorizada (se tomó al
 *   CREAR), y eso es irreversible: por eso descartar es barato en trámite pero
 *   nunca gratis.
 * - `void` — la DIAN lo recibió y lo RECHAZÓ. No existe fiscalmente, así que se
 *   anula sin nota, pero se conserva la evidencia del rechazo.
 * - `credit_note` — la DIAN lo ACEPTÓ. Existe. No se borra ni se anula: se
 *   reversa con una nota crédito, que es un documento nuevo con su propio
 *   consecutivo. Ver la guarda explícita al principio de `void()`.
 * - `adjustment_note` — lo mismo que `credit_note`, pero para el documento
 *   soporte (QUI-683): uno aceptado por la DIAN se corrige con una nota de
 *   ajuste al documento soporte (tipo 95), que referencia su CUDS. La nota
 *   crédito es de la factura de venta y no aplica sobre un CUDS.
 */
export interface InvoiceDiscardRoute {
  /**
   * La acción que SÍ funciona sobre este documento ahora mismo, o `null` cuando
   * el estado es terminal y no hay nada que deshacer.
   */
  action: 'cancel' | 'void' | 'credit_note' | 'adjustment_note' | null;
  /** Rótulo exacto que el panel debe pintar en el botón. */
  label: string;
  /** Por qué ésa y no otra, en español y sin nombres de enum. */
  reason: string;
  /**
   * ¿Descartarlo libera la orden de origen para volver a facturarla?
   *
   * Es la única propiedad que le importa a quien llegó aquí por el 409 de
   * `INVOICING_CREATE_002`. `true` sólo para `cancel` y `void`, que son los dos
   * estados que `assertNotAlreadyInvoiced` excluye de «ya facturado»
   * (`invoicing.service.ts`). Una nota crédito parcial o aún no aceptada NO
   * libera la orden. Solo una nota crédito TOTAL ya aceptada por la DIAN
   * (`CreditNoteBalanceService.isFullyReversedByAcceptedNotes`) la libera para
   * cambiar el titular y re-facturar, pero eso no es una ruta de descarte: la
   * factura original conserva su estado `accepted`.
   */
  releases_source_document: boolean;
}

/** La salida de cada estado. Derivada de `VALID_TRANSITIONS`, no paralela a ella. */
const DISCARD_ROUTES: Record<InvoiceStatus, InvoiceDiscardRoute> = {
  draft: {
    action: 'cancel',
    label: 'Descartar borrador',
    reason:
      'El borrador nunca se transmitió a la DIAN, así que se descarta sin nota. El consecutivo que ya tomó queda como hueco en la numeración autorizada y no se recupera.',
    releases_source_document: true,
  },
  validated: {
    action: 'cancel',
    label: 'Descartar documento',
    reason:
      'El documento está validado pero todavía no se transmitió a la DIAN, así que se descarta sin nota.',
    releases_source_document: true,
  },
  sent: {
    action: null,
    label: 'Esperando respuesta de la DIAN',
    reason:
      'El documento ya salió hacia la DIAN y su respuesta aún no llega. No se descarta mientras esté en tránsito: hasta saber si lo aceptó o lo rechazó, anularlo por nuestra cuenta dejaría la contabilidad diciendo una cosa y la DIAN otra.',
    releases_source_document: false,
  },
  accepted: {
    action: 'credit_note',
    label: 'Emitir nota crédito',
    reason:
      'La DIAN aceptó este documento, así que existe fiscalmente y no se anula ni se borra: se reversa con una nota crédito, que consume su propio consecutivo.',
    releases_source_document: false,
  },
  rejected: {
    action: 'void',
    label: 'Anular',
    reason:
      'La DIAN rechazó el documento, así que no existe fiscalmente y se anula sin nota crédito. Corrige lo que la DIAN señaló y reintenta el envío: reintentar reutiliza el MISMO consecutivo, no toma uno nuevo.',
    releases_source_document: true,
  },
  cancelled: {
    action: null,
    label: 'Ya descartado',
    reason:
      'El documento ya fue descartado. La orden de origen quedó libre para volver a facturarse.',
    releases_source_document: true,
  },
  voided: {
    action: null,
    label: 'Ya anulado',
    reason:
      'El documento ya fue anulado. La orden de origen quedó libre para volver a facturarse.',
    releases_source_document: true,
  },
};

/** Tipos que la DIAN identifica por CUDS y que se corrigen con nota de ajuste. */
const SUPPORT_DOCUMENT_TYPES: ReadonlySet<string> = new Set([
  'purchase_invoice',
  'support_document',
  'support_adjustment_note',
]);

/**
 * La salida de un documento soporte ACEPTADO (QUI-683). Política de producto:
 * un soporte aceptado no se anula, se corrige con nota de ajuste. Los demás
 * estados del soporte comparten la tabla de arriba: descartar un borrador o
 * anular un rechazo son idénticos para cualquier tipo.
 */
const SUPPORT_ACCEPTED_DISCARD_ROUTE: InvoiceDiscardRoute = {
  action: 'adjustment_note',
  label: 'Emitir nota de ajuste',
  reason:
    'La DIAN aceptó este documento soporte, así que existe fiscalmente y no se anula ni se borra: se corrige con una nota de ajuste al documento soporte, que referencia su CUDS y consume su propio consecutivo.',
  releases_source_document: false,
};

/**
 * La salida de ESTE documento: la de su estado, salvo el soporte aceptado, que
 * se corrige con nota de ajuste en vez de nota crédito. Es la única entrada a
 * `DISCARD_ROUTES` — leer la tabla directo devolvía «nota crédito» sobre un
 * CUDS.
 */
export function resolveDiscardRoute(invoice: {
  status: string;
  invoice_type?: string | null;
}): InvoiceDiscardRoute {
  if (
    invoice.status === 'accepted' &&
    SUPPORT_DOCUMENT_TYPES.has(String(invoice.invoice_type ?? ''))
  ) {
    return SUPPORT_ACCEPTED_DISCARD_ROUTE;
  }
  return DISCARD_ROUTES[invoice.status as InvoiceStatus];
}

/**
 * Respuesta de `GET store/invoicing/:id/dian-status` (QUI-683): lo que la DIAN
 * contesta HOY sobre la llave fiscal guardada, sin tocar la fila. `local_status`
 * va al lado para que la pantalla pueda señalar una diferencia.
 */
export interface InvoiceDianStatusReport {
  invoice_id: number;
  invoice_number: string;
  invoice_type: string;
  /** CUDS, CUFE o CUDE según el tipo — la columna `invoices.cufe`. */
  document_key: string;
  document_key_label: 'CUDS' | 'CUFE' | 'CUDE';
  local_status: string;
  /**
   * `unavailable` cuando la DIAN no respondió (timeout o respuesta ilegible):
   * no es un rechazo y no se pinta como tal.
   */
  dian_status: 'accepted' | 'rejected' | 'pending' | 'unavailable';
  dian_status_code: string | null;
  message: string | null;
  rules: Array<{ code: string; text: string; severity: string }>;
  checked_at: string;
}

/**
 * Un motivo de rechazo tal como lo publica la DIAN: el código de la regla
 * (`FAB10a`, `FAU01`…) y su texto. El proveedor los deja en
 * `provider_response.provider_data.dian_errors[]`.
 *
 * Se declara aquí, estructuralmente, en vez de importar `DianValidationError` de
 * `providers/dian-direct/`: `provider_data` es la bolsa libre de CADA proveedor,
 * así que este flujo no puede depender del tipo de uno solo. Lee lo que reconoce
 * y descarta el resto.
 */
interface DianRejectionReason {
  code?: string;
  message: string;
  severity?: string;
}

/** Lo que la DIAN dijo del documento, listo para viajar en `details`. */
interface DianRejectionEvidence {
  dian_errors: DianRejectionReason[];
  dian_status_code?: string;
  dian_status_description?: string;
}

/**
 * Tope del mensaje del proveedor que se devuelve al cliente. Un `Error` de
 * transporte trae una línea; uno de una librería XML puede traer el documento
 * entero, y el `message` de la respuesta HTTP no es sitio para eso.
 */
const PROVIDER_MESSAGE_MAX_LENGTH = 500;

/**
 * El payload del proveedor MÁS lo que la Fase 6 declara: tipo de operación,
 * tasa de cambio, retenciones y los tributos POR LÍNEA.
 *
 * Los tres bloques viven en `DianDocumentExtras` / `UblLineTaxExtras` y no en
 * `ProviderInvoiceData` porque el contrato base es el de CUALQUIER proveedor,
 * mientras que estos campos describen exigencias del Anexo Técnico DIAN. Todos
 * son opcionales, así que un proveedor que los ignore recibe exactamente el
 * mismo payload de antes.
 */
type DianProviderInvoiceData = ProviderInvoiceData &
  DianDocumentExtras & { items: UblDocumentLine[] };

/**
 * Una resolución de retenciones junto con el rol que la produjo.
 *
 * Existe porque el XML y la contabilidad tienen que declarar EXACTAMENTE las
 * mismas retenciones. La resolución corre UNA vez, antes de transmitir —el
 * `cac:WithholdingTaxTotal` la necesita para armar el documento— y las mismas
 * líneas se persisten después de la aceptación. Resolver dos veces (una para el
 * XML y otra para el asiento) permitiría que el documento emitido y el asiento
 * contable declararan retenciones distintas si la configuración fiscal cambiara
 * entre ambos instantes.
 */
interface WithholdingBatch {
  role: WithholdingRoleValue;
  resolution: WithholdingResolution;
  /** Año de la fecha del documento: fija la UVT y la fila persistida. */
  year: number;
  /**
   * R9 · DT-76 — la retención practicada no se pudo calcular porque falta la
   * UVT del año. Al persistir, la compra del documento soporte queda con una
   * retención tardía pendiente.
   */
  uvt_missing?: boolean;
  /** Las eligió la tienda en el documento: mandan aunque la lista esté vacía. */
  chosen?: boolean;
  /** Nota de ajuste: devuelve lo retenido en el documento original. */
  reversal?: boolean;
  /** Valor que devuelve la nota si el original no guardó el desglose. */
  scalar?: number;
}

/**
 * Códigos con los que la DIAN todavía no da un resultado: 98 «en proceso» y 66
 * «no encontrado». No son un rechazo: el documento puede quedar aceptado.
 */
const DIAN_IN_PROCESS_CODES = ['98', '66'];
const DIAN_NOT_FOUND_CODE = '66';
/** La DIAN confirmó que no tiene el envío: ya no hay nada que preguntarle. */
const DIAN_DOCUMENT_NOT_FOUND = 'DIAN_DOCUMENT_NOT_FOUND';
/** Antes de este tiempo, «no encontrado» puede ser solo demora de la DIAN. */
const DIAN_NOT_FOUND_GRACE_MS = 2 * 60 * 1000;

const dianStatusCode = (provider_data: unknown): string =>
  String(
    (provider_data as { dian_status_code?: unknown } | null | undefined)
      ?.dian_status_code ?? '',
  ).trim();

interface UnconfirmedSupportAttempt {
  cuds: string;
  sent_at: Date | null;
  /** Lo que se transmitió en ese envío. */
  response: ProviderResponse;
}

export type SupportDocumentOutcome =
  | 'accepted'
  | 'rejected'
  | 'not_received'
  | 'in_process';

/**
 * Valor persistido en `invoices.aiu_regime`. Espejo local de `AiuVatRegime`
 * (`settings/interfaces/store-settings.interface.ts`) con `'subtotal'`
 * agregado: la tercera base gravable, que declina el tratamiento AIU y no
 * tiene régimen legal asociado. No se amplía `AiuVatRegime` en su archivo de
 * origen porque esa interfaz sólo describe el AJUSTE DE TIENDA (2 valores,
 * `'subtotal'` nunca es un default de tienda, ver
 * `InvoicingService.getAiuSettingsView`) — el tercer valor sólo llega vía
 * snapshot de perfil o de factura, nunca vía ajuste vivo.
 */
type AiuRegimeSnapshot = AiuVatRegime | 'subtotal';

/** Texto legible de {@link AiuRegimeSnapshot} para mensajes al operador. */
function describeAiuRegime(regime: AiuRegimeSnapshot): string {
  switch (regime) {
    case 'et_462_1':
      return 'el régimen E.T. art. 462-1 (AIU completo)';
    case 'decreto_1372_1992':
      return 'el régimen Decreto 1372/1992 (sólo la utilidad)';
    case 'subtotal':
      return 'la base Subtotal (sin tratamiento AIU)';
  }
}

/**
 * Lo que el AIU cambia en la EMISIÓN: la base gravable declarada que decide
 * qué líneas gravan, y la nota legal de la línea de Administración.
 *
 * Se recompone acá, desde la misma configuración y con la misma `buildAiuNote`
 * que usó `InvoicingService` al crear el documento, porque la nota no se
 * persiste en ninguna columna. Ver la nota de `resolveAiuContext` allá.
 */
interface AiuEmissionContext {
  /**
   * Sigue llamándose `regime` porque así se llama la columna que lo persiste
   * (`invoices.aiu_regime`), pero desde que existe `'subtotal'` ya no es
   * siempre un régimen legal: puede ser la ausencia deliberada de uno.
   */
  regime: AiuRegimeSnapshot;
  /** Cadena YA COMPUESTA para `cbc:Note` de la línea de Administración. */
  note: string;
  /**
   * De dónde salió el régimen. No es adorno de log: `settings` significa que el
   * XML se está construyendo con configuración VIVA que pudo cambiar después de
   * que se calcularon los importes que el documento lleva dentro. Cuando la
   * DIAN rechaza por descuadre de base gravable, esto es lo que dice si el
   * documento se emitió con su propio régimen o con el que la tienda tenía en
   * ese instante.
   */
  regime_source: 'snapshot';
  /**
   * Piso legal que rige para ESTE documento, ya resuelto: el porcentaje si
   * aplica, `null` si no aplica ninguno. Viene del snapshot de la factura
   * cuando existe, para que la re-verificación antes de firmar compare contra
   * el mismo número con el que se calculó y no contra el ajuste de hoy.
   */
  minimum_percent: Prisma.Decimal | null;
}

/**
 * Tope de tributos de cabecera sobre los que se intenta reconstruir el desglose
 * por línea. La reconstrucción enumera subconjuntos (2^n), así que un documento
 * con muchos tributos distintos se deja en el camino histórico en vez de gastar
 * tiempo exponencial en el envío.
 */
const LINE_TAX_MAX_CANDIDATES = 6;

/** Tolerancia de un centavo al contrastar el impuesto reconstruido de una línea. */
const ONE_CENT = '0.01';

/**
 * `RESOLUTION_PUBLIC_SELECT` se importa de `../utils/technical-key.util` (E.9,
 * 2026-08-25) en vez de declararse aquí: era la TERCERA copia idéntica —junto
 * a la canónica y a la que tenía `invoicing.service.ts` antes de este mismo
 * cambio—, las 16 claves y el mismo orden en las tres, sin nada que lo
 * garantizara. La razón de la lista blanca (y qué tres columnas de clave
 * técnica excluye y por qué) está documentada una sola vez allá.
 *
 * A DIFERENCIA DE `invoicing.service.ts`, ESTE SERVICIO SÍ NECESITA LA ClTec —
 * sin ella no hay CUFE—. No viaja en `RESOLUTION_PUBLIC_SELECT`: se lee aparte,
 * por su id y sólo con las dos columnas del vault, en
 * `revealResolutionTechnicalKey()`, que es el único punto de este archivo donde
 * el secreto entra en memoria.
 *
 * Lo que el emisor SÍ resuelve desde estos campos públicos es el bloque
 * `sts:InvoiceControl` (`resolveInvoiceControl`, que consume `resolution_number`,
 * `prefix`, `range_from`, `range_to`, `valid_from`, `valid_to` e `is_active`) y
 * el `resolution_number` de `provider_data`. Todos están abajo: un `undefined`
 * silencioso en cualquiera de ellos vuelve a producir el bloque de autorización
 * vacío del 14/08/2026, que quemó un consecutivo autorizado irrecuperable.
 */

const INVOICE_INCLUDE = {
  order: { select: ORDER_REFERENCE_SELECT },
  invoice_items: true,
  invoice_taxes: true,
  // `accounting_entity_id`: quién es HOY el dueño de la numeración (QUI-1451).
  resolution: {
    select: { ...RESOLUTION_PUBLIC_SELECT, accounting_entity_id: true },
  },
  customer: {
    // Step 8 — Anexo 19 wiring. La lista de campos vive en
    // `CUSTOMER_FOR_INVOICE_SELECT`, junto al tipo que produce, porque la
    // comparte con la proyección de borrador (`buildDraftProjection`). Ver el
    // docblock de esa constante.
    select: CUSTOMER_FOR_INVOICE_SELECT,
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
      issue_date: true,
      accounting_entity_id: true,
      cufe: true,
      status: true,
    },
  },
};

/**
 * Borrador huérfano (B.1, F-023): líneas con impuesto en cabecera y cero
 * filas en `invoice_taxes`. Puro para el spec de B.1.
 */
export function isOrphanedDraftTaxes(
  items: unknown[],
  taxes: unknown[],
  header_tax: Prisma.Decimal,
): boolean {
  return (
    (items?.length ?? 0) > 0 &&
    (taxes?.length ?? 0) === 0 &&
    !header_tax.isZero()
  );
}

/**
 * Veredicto de una línea del borrador contra el kernel vigente (B.1, F-027).
 *
 * - `skip`: no juzgable (AIU, sin filas, sin tasa inclusiva) — el camino
 *   exclusivo/agregado/AIU es byte-idéntico antes y después del fix.
 * - `ok`: el snapshot coincide con el recómputo que cierra.
 * - `invalid_line_input` / `unclosed_residual`: falla cerrada del kernel.
 * - `pre_fix_residual`: el total cierra pero el REPARTO es de la regla
 *   anterior (base a >½¢ del kernel).
 */
export type DraftLineJudgment =
  | { kind: 'skip' }
  | { kind: 'ok' }
  | { kind: 'invalid_line_input'; invalid_inputs: string[] }
  | {
      kind: 'unclosed_residual';
      kernel_gross: Prisma.Decimal;
      kernel_closed_total: Prisma.Decimal;
    }
  | {
      kind: 'pre_fix_residual';
      snapshot_base: Prisma.Decimal;
      snapshot_quota: Prisma.Decimal;
      kernel_base: Prisma.Decimal;
      kernel_quota: Prisma.Decimal;
    };

export function judgeDraftLineSnapshot(
  item: any,
  taxes: any[],
): DraftLineJudgment {
  if (item?.aiu_component != null) return { kind: 'skip' };
  const header_rows = (taxes ?? []).filter(
    (tax) => tax?.invoice_item_id == null,
  );
  const linked = (taxes ?? []).filter(
    (tax) =>
      tax?.invoice_item_id != null &&
      Number(tax.invoice_item_id) === Number(item?.id),
  );
  // Filas de cabecera (histórico de un solo tributo) valen para todas las
  // líneas; desglose por línea, sólo para su línea.
  const line_taxes = linked.length > 0 ? linked : header_rows;
  if (line_taxes.length === 0) return { kind: 'skip' };

  const rates = line_taxes.map((tax) => ({
    rate: Number(tax?.tax_rate ?? 0),
    // Espejo de `resolveRateBasis` del motor: sin `rate_basis` el ICA (y su
    // retención) van POR MIL.
    rate_basis: (() => {
      const type = String(tax?.tax_type ?? '').trim().toLowerCase();
      return type === 'ica' || type === 'reteica' ? 'per_mil' : 'percent';
    })(),
    tax_type: String(tax?.tax_type ?? 'iva'),
    is_inclusive:
      tax?.is_inclusive === true
        ? true
        : tax?.is_inclusive === false
          ? false
          : item?.is_inclusive === true,
  }));
  if (!rates.some((rate) => rate.is_inclusive === true))
    return { kind: 'skip' };

  const divisor_raw = Number(item?.price_unit_quantity ?? 1);
  const divisor =
    Number.isFinite(divisor_raw) && divisor_raw > 0 ? divisor_raw : 1;
  const gross = toDecimal(item?.quantity ?? 0)
    .times(toDecimal(item?.unit_price ?? 0))
    .dividedBy(divisor)
    .minus(toDecimal(item?.discount_amount ?? 0));

  // El MISMO neto que calculó el motor al guardar: truncado a centavos. Con el
  // valor crudo el núcleo redondea, y una cantidad decimal (1,3333 × 45.990)
  // esperaba un centavo que el motor nunca guarda (QUI-1490).
  const kernel = absorbInclusiveLine({
    gross: dianLineExtension({
      quantity: item?.quantity ?? 0,
      unit_price: item?.unit_price ?? 0,
      discount_amount: item?.discount_amount ?? 0,
      price_unit_quantity: item?.price_unit_quantity,
    }),
    quantity: item?.quantity ?? 0,
    unit_price: item?.unit_price ?? 0,
    discount_amount: item?.discount_amount ?? 0,
    rates,
  });

  if (kernel.invalid_inputs.length > 0) {
    return { kind: 'invalid_line_input', invalid_inputs: kernel.invalid_inputs };
  }
  // F-076: carve-outs que el motor exime del kernel (`!omit_tax_total &&
  // !is_contrato_line && !has_fixed_base`, calculator §975). `aiu_component`
  // (incluido 'contrato') ya salió arriba; `omit_tax_total` en no-AIU siempre
  // es falso. Queda la base fija: su cuota NO deriva de la base de la línea
  // sino de una base anclada, así que juzgarla por cierre del kernel es falso
  // bloqueo. Detección sin reimplementar AIU: si alguna cuota inclusiva del
  // snapshot es inconsistente con trunc(base_línea × r) pero consistente con
  // OTRA base a >½¢ de distancia, la línea es esculpida ⇒ skip. Las líneas
  // normales (pre y post-fix) siempre cumplen cuota == trunc(base_línea × r)
  // y jamás se saltean; la basura ya salió como invalid arriba.
  const snapshot_base_for_carve = toDecimal(item?.total_amount ?? 0).minus(
    toDecimal(item?.tax_amount ?? 0),
  );
  // `rates` corre 1:1 con `line_taxes` (construido arriba): la fracción sale
  // de la base declarada (F-067), nunca del crudo. Sin monto en la fila NO
  // hay evidencia de esculpido (las filas reales de `invoice_taxes` sí traen
  // `tax_amount`); con UNA sola tasa, el total del item es la cuota de esa
  // fila y sirve de fallback.
  const snapshot_quota_total = toDecimal(item?.tax_amount ?? 0);
  const kernel_quota_total = kernel.quotas.reduce(
    (acc: Prisma.Decimal, quota) => acc.plus(quota.quota),
    new Prisma.Decimal(0),
  );
  // QUI-1490 — línea cuyo centavo fue a la cuota: es la del motor, no una
  // esculpida, aunque su cuota no sea `trunc(base × r)`.
  if (
    kernel.settled_cents > 0 &&
    snapshot_base_for_carve.equals(kernel.base) &&
    snapshot_quota_total.equals(kernel_quota_total)
  ) {
    return { kind: 'ok' };
  }
  const looks_carved = line_taxes.some((tax, index) => {
    const mapping = rates[index] as unknown as { rate?: unknown; rate_basis?: unknown };
    const raw_rate = Number(mapping?.rate ?? 0);
    if (!Number.isFinite(raw_rate) || raw_rate <= 0) return false;
    const basis = String(mapping?.rate_basis ?? 'percent');
    const fraction =
      basis === 'per_mil' ? raw_rate / 1000 : basis === 'fraction' ? raw_rate : raw_rate / 100;
    if (!(fraction > 0)) return false;
    const row_quota =
      tax?.tax_amount ??
      (line_taxes.length === 1 ? item?.tax_amount : undefined);
    if (row_quota == null) return false;
    const snapshot_quota = toDecimal(row_quota);
    const trunc_of_line = snapshot_base_for_carve
      .times(fraction)
      .times(100)
      .floor()
      .dividedBy(100);
    if (snapshot_quota.equals(trunc_of_line)) return false;
    const implied_base = snapshot_quota.dividedBy(fraction);
    return implied_base.minus(snapshot_base_for_carve).abs().greaterThan(0.005);
  });
  if (looks_carved) return { kind: 'skip' };
  // Forma base: `createFromOrder` persistió `unit_price` YA despejado (la base
  // que el canal cobró) con `is_inclusive = true` — contra el contrato del
  // schema, que lee ese flag como «impuesto DENTRO de `unit_price`». Si
  // `qty × unit_price ÷ div − descuento` (el `gross` de arriba, ya neto del
  // descuento) ES `total − impuesto`, ese "bruto" es en realidad la base:
  // despejarlo otra vez facturaba de menos y bloqueaba toda línea POS
  // inclusiva con INVOICING_CALC_005. En un bruto real la igualdad es
  // imposible con cuota > 0 (bruto = base + Σ cuotas; `tax_amount` del ítem
  // es esa Σ también con varias filas); con cuota cero no hay evidencia y el
  // juicio sigue igual. Va DESPUÉS del carve-out de base fija (su veredicto
  // manda) y ANTES del cierre del kernel, que es justo lo que doble-despeja.
  // Centavos exactos en Decimal, nunca flotantes.
  const declared_quota = toDecimal(item?.tax_amount ?? 0);
  const declared_base = toDecimal(item?.total_amount ?? 0).minus(
    declared_quota,
  );
  if (
    declared_quota.greaterThan(0) &&
    gross
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
      .equals(declared_base.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP))
  ) {
    return { kind: 'ok' };
  }
  if (!kernel.closed_exactly) {
    return {
      kind: 'unclosed_residual',
      kernel_gross: kernel.gross,
      kernel_closed_total: kernel.closed_total,
    };
  }

  // El total cierra: lo que puede ser viejo es el REPARTO (`total − impuesto`
  // es la base que se declaró en una línea inclusiva).
  const snapshot_base = toDecimal(item?.total_amount ?? 0).minus(
    toDecimal(item?.tax_amount ?? 0),
  );
  const base_drift = kernel.base.minus(snapshot_base).abs();
  // Con el centavo en la cuota la base no cambia: un borrador corto (total un
  // centavo por debajo del precio) sólo se delata por su cuota.
  const short_quota =
    kernel.settled_cents > 0 && !snapshot_quota_total.equals(kernel_quota_total);
  if (short_quota || base_drift.greaterThan(new Prisma.Decimal('0.005'))) {
    return {
      kind: 'pre_fix_residual',
      snapshot_base,
      snapshot_quota: snapshot_quota_total,
      kernel_base: kernel.base,
      kernel_quota: kernel_quota_total,
    };
  }
  return { kind: 'ok' };
}

@Injectable()
export class InvoiceFlowService {
  private readonly logger = new Logger(InvoiceFlowService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly resolver: InvoiceProviderResolver,
    private readonly event_emitter: EventEmitter2,
    private readonly retry_queue: InvoiceRetryQueueService,
    private readonly fiscal_ledger: FiscalTransmissionLedgerService,
    private readonly fiscal_gate: FiscalGateService,
    private readonly withholdingFlow: WithholdingFlowService,
    private readonly acquirerIdentity: CustomerFiscalIdentityValidator,
    private readonly fiscalDocument: FiscalDocumentValidator,
    private readonly technicalKeyVault: TechnicalKeyVaultService,
    private readonly invoice_number_generator: InvoiceNumberGenerator,
    private readonly creditNoteBalance: CreditNoteBalanceService,
    // Opcional: sólo lo necesita el bloque del emisor de `validate-draft`. Los
    // specs que construyen el servicio con `new` sin él siguen funcionando (el
    // bloque del emisor se omite).
    @Optional()
    private readonly fiscalReadiness?: FiscalProductionReadinessService,
    // QUI-680: el plan bloquea transmitir/aceptar si no incluye la emisión.
    // Opcional por los specs que construyen con `new` y contextos sin
    // `SubscriptionsModule`; sin él no se consulta el plan.
    @Optional()
    private readonly planEmissionGate?: PlanEmissionGateService,
    // R9 · DT-76 — retención tardía. Opcional por los specs que construyen
    // con `new`; sin él la falta de UVT solo se registra en el log, como antes.
    @Optional()
    private readonly lateWithholding?: LateWithholdingService,
    // Solo para encolar el reintento de los efectos de un documento soporte.
    @Optional()
    private readonly moduleRef?: ModuleRef,
  ) {}

  /**
   * Familia de hallazgo → código de error. Es todo el cableado HTTP de la
   * prevalidación, y vive AQUÍ y no en el validador a propósito: aquel es puro y
   * no conoce transporte, igual que `CustomerFiscalIdentityValidator`.
   *
   * Cuatro códigos para ~30 hallazgos porque lo que el operador necesita saber es
   * a qué pantalla ir; el hallazgo exacto viaja completo en `details.blockers[]`.
   */
  private static readonly PREVALIDATION_ERROR_CODES: Record<
    FiscalDocumentFindingCategory,
    ErrorCodeEntry
  > = {
    arithmetic: ErrorCodes.INVOICING_PREVALIDATION_001,
    resolution: ErrorCodes.INVOICING_PREVALIDATION_002,
    technical_key: ErrorCodes.INVOICING_PREVALIDATION_003,
    content: ErrorCodes.INVOICING_PREVALIDATION_004,
  };

  /**
   * Con qué bloqueante se redacta el mensaje cuando hay varios.
   *
   * No es el primero de la lista: el orden lo decide QUÉ HAY QUE ARREGLAR
   * ANTES. Una resolución vencida invalida el documento entero, así que mandar
   * a corregir el descuadre de una línea sería mandar a corregir lo que no
   * importa todavía. La aritmética va última porque suele ser consecuencia del
   * contenido (una línea sin cantidad descuadra el total), no su causa.
   *
   * Los demás bloqueantes NO se pierden: viajan completos en `details.blockers`.
   */
  private static readonly PREVALIDATION_CATEGORY_PRECEDENCE: FiscalDocumentFindingCategory[] =
    ['resolution', 'technical_key', 'content', 'arithmetic'];

  /**
   * Resuelve el desglose de retenciones (Bloque C) SIN persistir nada.
   *
   * - documento soporte → CASO 1 `practiced`: el tenant compró y puede retener
   *   al proveedor (pasivo 2365/2367/2368).
   * - documento de venta → CASO 2 `suffered` (el cliente, si es agente
   *   retenedor, retiene al tenant — activo 1355xx) **y** CASO 3 `self`
   *   (AUTORRETENCIÓN, pasivo propio 2365/2368).
   *
   * ## Por qué `self` va acá y no era opcional añadirlo
   *
   * La autorretención nace de una calidad del EMISOR (Decreto 2201/2016 para
   * renta; régimen municipal para ICA), no de la contraparte: aplica igual en
   * una venta de mostrador anónima. `InvoicingService.resolveWithholdingAmount`
   * YA la sumaba al crear la factura, así que `invoices.withholding_amount`
   * incluía la autorretención mientras que este flujo —el único que persiste
   * `withholding_calculations` y el único que alimenta el asiento— sólo resolvía
   * `suffered`. Resultado: un agregado que nadie podía descomponer, sin fila de
   * cálculo y sin asiento del pasivo frente a la DIAN.
   *
   * ## Degrada, nunca lanza
   *
   * Cualquier fallo devuelve `[]` para NUNCA romper la emisión ni la aceptación
   * (contrato cero-regresión). Una retención que no se pudo resolver deja el
   * documento SIN `cac:WithholdingTaxTotal`, que es exactamente el
   * comportamiento histórico y no es motivo de rechazo: la DIAN valida
   * `cbc:PayableAmount` sin mirar ese grupo (Anexo 1.9 §11.9.1).
   *
   * La excepción es la nota de ajuste: sin leer lo retenido en la compra saldría
   * sin devolverlo, así que falla antes de enviarse y se puede reintentar.
   */
  /**
   * Proyecta `invoice_items` (ya cargadas por `INVOICE_INCLUDE`) a lo que
   * `resolveSufferedByOperation` necesita para agrupar bienes vs servicios:
   * `product_type` sale de UNA sola consulta a `products` por lote (nunca
   * por línea) filtrada por los `product_id` distintos de la factura;
   * `base`/`ivaAmount` de cada línea salen de `total_amount − tax_amount` /
   * `tax_amount` (invariante: `total_amount = line_extension + tax_amount`,
   * la misma que persiste `InvoicingService.recalculateDocument`). `products`
   * es `store_scoped` en `StorePrismaService`, así que el filtro de tienda ya
   * lo aplica la extensión — igual que `InvoicingService.
   * resolveLinePricingSnapshots`, que resuelve esta misma tabla.
   */
  private async buildSufferedOperationItems(
    invoice_items: Array<{
      product_id?: number | null;
      total_amount: Prisma.Decimal | number | string | null;
      tax_amount: Prisma.Decimal | number | string | null;
    }>,
  ): Promise<
    Array<{ product_type?: string | null; base: number; ivaAmount: number }>
  > {
    const product_ids = Array.from(
      new Set(
        invoice_items
          .map((item) => item.product_id)
          .filter((id): id is number => typeof id === 'number'),
      ),
    );

    const products = product_ids.length
      ? await this.prisma.products.findMany({
          where: { id: { in: product_ids } },
          select: { id: true, product_type: true },
        })
      : [];
    const product_type_by_id = new Map<number, string | null>(
      products.map((p) => [p.id, p.product_type]),
    );

    return invoice_items.map((item) => {
      const tax_amount = Number(item.tax_amount ?? 0);
      const total_amount = Number(item.total_amount ?? 0);
      return {
        product_type:
          item.product_id != null
            ? (product_type_by_id.get(item.product_id) ?? null)
            : null,
        base: total_amount - tax_amount,
        ivaAmount: tax_amount,
      };
    });
  }

  /** Fecha civil ('YYYY-MM-DD') del documento, en la zona de la tienda. */
  private async documentDate(invoice: any): Promise<string> {
    if (!invoice.issue_date) return colombiaToday();
    const issued = new Date(invoice.issue_date);
    try {
      const timezone = await this.resolveTimezone(invoice);
      return this.formatIssueDate(issued, timezone);
    } catch {
      return issued.toISOString().slice(0, 10);
    }
  }

  private async resolveWithholdingBatches(
    invoice: any,
    is_support_document: boolean,
  ): Promise<WithholdingBatch[]> {
    const on_date = await this.documentDate(invoice);
    const year = Number(on_date.slice(0, 4));
    try {
      const organization_id = Number(invoice.organization_id);
      const store_id =
        invoice.store_id != null ? Number(invoice.store_id) : null;
      const base = Number(invoice.subtotal_amount);
      const ivaAmount = Number(invoice.tax_amount);

      if (invoice.invoice_type === 'support_adjustment_note') {
        return [await this.resolveAdjustmentWithholding(invoice, year)];
      }
      if (is_support_document && Array.isArray(invoice.supplier_withholdings)) {
        return [
          {
            role: 'practiced',
            resolution: {
              lines: invoice.supplier_withholdings as WithholdingLine[],
              uvt_value_used: 0,
              counterparty_type: null,
            },
            chosen: true,
            year,
          },
        ];
      }
      if (is_support_document) {
        const supplier_id =
          invoice.supplier_id != null ? Number(invoice.supplier_id) : null;
        const practiced = await this.withholdingFlow.resolvePracticed({
          organization_id,
          store_id,
          supplier_id,
          base,
          ivaAmount,
          items: await this.buildSufferedOperationItems(
            invoice.invoice_items ?? [],
          ),
          year,
          on_date,
        });
        return [{ role: 'practiced', resolution: practiced, year }];
      }

      // El cliente sale directo de `invoices.customer_id` (cargado en
      // INVOICE_INCLUDE). Si la venta es de mostrador/anónima → null →
      // `resolveSuffered` devuelve []. `resolveSelf` NO recibe contraparte a
      // propósito: ver arriba.
      const customer_id =
        invoice.customer_id != null ? Number(invoice.customer_id) : null;
      // Retención POR TIPO DE OPERACIÓN (decisión del dueño 2026-09-26):
      // bienes y servicios se agrupan aparte, cada uno con su propia base e
      // IVA. `self` sigue usando el agregado del documento — no depende de lo
      // vendido, sólo de la calidad del emisor.
      const items = await this.buildSufferedOperationItems(
        invoice.invoice_items ?? [],
      );
      const [suffered, self] = await Promise.all([
        this.withholdingFlow.resolveSufferedByOperation({
          organization_id,
          store_id,
          customer_id,
          items,
          year,
          on_date,
        }),
        // L1: no `appliesTo` on purpose. `applies_to` classifies what a
        // PURCHASE is (purchase/service/rent/fees); the self-withholding is a
        // quality of the issuer applied on the document aggregate, so there is
        // no operation type to filter by (same reason `resolveSelf` takes no
        // counterparty).
        this.withholdingFlow.resolveSelf({
          organization_id,
          store_id,
          base,
          year,
          on_date,
        }),
      ]);

      return [
        { role: 'suffered', resolution: suffered, year },
        { role: 'self', resolution: self, year },
      ];
    } catch (error) {
      if (invoice.invoice_type === 'support_adjustment_note') {
        this.logger.error(
          `Could not read the withholding to return for support adjustment note #${invoice.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        throw new VendixHttpException(ErrorCodes.SYS_BUSY_001);
      }
      if (is_support_document && LateWithholdingService.isUvtMissing(error)) {
        this.logger.warn(
          `UVT missing for support document #${invoice.id}; its practiced withholding stays pending (R9).`,
        );
        return [
          {
            role: 'practiced',
            resolution: { lines: [], uvt_value_used: 0, counterparty_type: null },
            uvt_missing: true,
            year,
          },
        ];
      }
      this.logger.error(
        `Withholding resolution failed for invoice #${invoice.id}; degrading to empty breakdown: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return [];
    }
  }

  /**
   * Persiste las filas `withholding_calculations` de cada lote y devuelve las
   * líneas que quedaron efectivamente registradas, para adjuntarlas como
   * `withholding_breakdown` en el evento contable.
   *
   * Un lote cuya persistencia falle NO aporta sus líneas al desglose: el asiento
   * automático posteará una línea por retención, y hacerlo sin la fila de
   * cálculo que la respalda dejaría un saldo en la declaración sin nada detrás.
   * El fallo se registra y la aceptación del documento continúa.
   */
  private async persistWithholdingBatches(
    invoice: any,
    batches: WithholdingBatch[],
    /** Con transacción, un fallo la revierte entera en vez de perder la línea. */
    client?: Prisma.TransactionClient,
  ): Promise<WithholdingLine[]> {
    const organization_id = Number(invoice.organization_id);
    const store_id = invoice.store_id != null ? Number(invoice.store_id) : null;
    const accounting_entity_id =
      invoice.accounting_entity_id != null
        ? Number(invoice.accounting_entity_id)
        : null;
    const invoice_id = Number(invoice.id);
    const supplier_id =
      invoice.supplier_id != null ? Number(invoice.supplier_id) : null;
    const customer_id =
      invoice.customer_id != null ? Number(invoice.customer_id) : null;

    const order_id = invoice.order_id != null ? Number(invoice.order_id) : null;

    const persisted: WithholdingLine[] = [];

    for (const batch of batches) {
      if (batch.uvt_missing) {
        await this.registerLateWithholding(invoice, batch.year);
        continue;
      }
      if (batch.resolution.lines.length === 0) continue;

      try {
        // PR #858 hallazgo 2 — el cobro de la orden (`flow/pay` o POS) ya
        // persistió la retención SUFRIDA con `invoice_id: null` y su
        // `order_id`. Insertarla otra vez al aceptar la factura la duplicaba
        // (el certificado suma todas las filas `suffered` del cliente y el
        // año). Si existen, se ENLAZAN a esta factura y no se inserta nada.
        // `practiced`/`self` siguen como antes. Sin orden, o sin filas
        // previas (filas históricas sin `order_id`), se inserta como siempre.
        if (batch.role === 'suffered' && order_id != null) {
          const prior = await this.prisma.withholding_calculations.findMany({
            where: {
              organization_id,
              order_id,
              role: 'suffered',
              invoice_id: null,
            },
            select: { id: true },
          });
          if (prior.length > 0) {
            await this.prisma.withholding_calculations.updateMany({
              where: { id: { in: prior.map((row) => row.id) } },
              data: {
                invoice_id,
                ...(accounting_entity_id != null
                  ? { accounting_entity_id }
                  : {}),
              },
            });
            // Payload de `invoice.accepted` intacto respecto del histórico:
            // la sufrida sigue viajando en `withholding_breakdown` (el asiento
            // no se toca en este cambio; ver `findPriorSaleRecognition`).
            persisted.push(...batch.resolution.lines);
            continue;
          }
        }

        await this.withholdingFlow.persistWithholdingLines({
          organization_id,
          store_id,
          accounting_entity_id,
          invoice_id,
          // `persistWithholdingLines` ya decide por rol cuál de las dos columnas
          // escribe; se le pasan las dos y él descarta la que no aplica. `self`
          // no escribe ninguna: la autorretención no tiene contraparte.
          supplier_id,
          customer_id,
          role: batch.role,
          counterparty_type: batch.resolution.counterparty_type,
          uvt_value_used: batch.resolution.uvt_value_used ?? 0,
          year: batch.year,
          lines: batch.resolution.lines,
          ...(batch.reversal ? { reversal: true } : {}),
          ...(client ? { client } : {}),
        });
        persisted.push(...batch.resolution.lines);
      } catch (error) {
        if (client) throw error;
        this.logger.error(
          `Failed to persist '${batch.role}' withholding lines for invoice #${invoice.id}; they are dropped from the accounting breakdown: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    return persisted;
  }

  /**
   * Resuelve Y persiste el desglose de retenciones en un solo paso.
   *
   * Es el camino de `accept()`, que no transmite y por tanto no necesita las
   * líneas antes de armar el XML. `send()` NO usa este método: allí la
   * resolución tiene que ocurrir ANTES de transmitir, porque el
   * `cac:WithholdingTaxTotal` del documento se construye con ella.
   */
  private async resolveWithholdingForInvoice(
    updated: any,
    is_support_document: boolean,
  ): Promise<WithholdingLine[]> {
    const batches = await this.resolveWithholdingBatches(
      updated,
      is_support_document,
    );
    return this.persistWithholdingBatches(updated, batches);
  }

  /**
   * Traduce las líneas resueltas al contrato que el builder UBL escribe en
   * `cac:WithholdingTaxTotal`.
   *
   * ## ⚠️ LAS DOS TARIFAS NO ESTÁN EN LA MISMA UNIDAD
   *
   * `WithholdingLine.rate` es una **fracción** (`0.025`) — así la guarda
   * `withholding_concepts.rate` y así la multiplica el calculador
   * (`amount = base × rate`). `ProviderInvoiceWithholding.rate` es un
   * **porcentaje formateado** (`'2.50'`), porque va directo a `cbc:Percent`.
   *
   * Sin el `× 100` la DIAN recibe una retención del **0,025 %** donde hubo una
   * del 2,5 %. Y el documento es sintácticamente válido —el importe retenido va
   * aparte y es correcto—, así que nada lo rechaza: la tarifa equivocada sólo
   * aparece al cruzar la declaración, meses después.
   *
   * Las retenciones en cero se descartan: `cbc:Percent` sin importe no declara
   * nada y el builder las filtraría igual.
   */
  private toProviderWithholdings(
    lines: WithholdingLine[],
  ): ProviderInvoiceWithholding[] {
    return lines
      .filter((line) => Number(line.amount) > 0)
      .map((line) => ({
        withholding_type: line.withholding_type,
        concept_code: line.concept_code,
        // FRACCIÓN → PORCENTAJE. Ver el bloque de arriba antes de tocar esto.
        rate: dianRate(toDecimal(line.rate).times(100)),
        base: dianAmount(line.base),
        amount: dianAmount(line.amount),
      }));
  }

  /**
   * Defensa en profundidad del gate fiscal de FACTURACIÓN.
   *
   * El ModuleFlowGuard ya bloquea la entrada HTTP, pero send()/accept()
   * también pueden ser invocados por rutas internas (reintentos en cola,
   * auto-emisión desde POS) que no pasan por el controller.
   *
   * F2 (DT-4): primero el plan (QUI-680, `PLAN_MODULE_NOT_INCLUDED`, con el
   * texto del documento), después el área (`INVOICING_AREA_001`, F2-R8: antes
   * era un `ForbiddenException` sin código). Fail-closed ante área inactiva.
   * La habilitación no se pide aquí: el documento ya está numerado y F2 no
   * agrega candados a send/accept (F2-R14).
   */
  private async assertInvoicingAreaActive(
    invoice: {
      organization_id: number | null;
      store_id: number | null;
      invoice_type?: string | null;
      invoice_number?: string | null;
    },
    document: PlanEmissionDocument = emissionDocumentFor(invoice.invoice_type),
  ): Promise<void> {
    await this.planEmissionGate?.assertIncludes(
      'invoicing',
      {
        organization_id: invoice.organization_id,
        store_id: invoice.store_id,
      },
      { document, document_number: invoice.invoice_number ?? null },
    );

    const enabled = await this.fiscal_gate.isAreaEnabled(
      Number(invoice.organization_id),
      invoice.store_id != null ? Number(invoice.store_id) : null,
      'invoicing',
    );
    if (!enabled) throw invoicingAreaError(invoice);
  }

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) {
      // B.1 (F-029) — 400 tipado en vez de 500 crudo.
      throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
    }
    return context;
  }

  /**
   * PUERTA DE PAGO — una factura que nace de una orden no se emite mientras la
   * orden deba saldo (pagos `succeeded`/`captured` < `grand_total`), salvo que
   * sea venta a crédito (`orders.payment_form === '2'`). Facturar dinero que no
   * entró dejó una factura aceptada sobre una orden sin un solo pago (orden
   * 9117). Aplica sólo a documentos de VENTA con `order_id`; notas, documentos
   * soporte y facturas manuales (sin orden) no pasan por aquí. Todo camino de
   * emisión (POS, webhook, solicitud de datos, manual) cruza `validate()`/`send()`.
   * Devuelve el saldo pendiente (string) o `null` cuando no hay bloqueo.
   */
  private async resolveUnpaidOrderBalance(invoice: {
    order_id?: number | null;
    invoice_type?: string | null;
    payment_form?: string | null;
    payment_means_code?: string | null;
    customer_tax_id?: string | null;
  }): Promise<string | null> {
    if (invoice.order_id == null) return null;
    // Contado «Acuerdo mutuo» (nominativa o Consumidor final): el cajero decidió emitirla
    // sin el pago registrado (la orden conserva su saldo y se cobra después).
    if (isMutualAgreementCashInvoice(invoice)) return null;
    if (
      !['sales_invoice', 'export_invoice', 'pos_equivalent_document'].includes(
        String(invoice.invoice_type),
      )
    ) {
      return null;
    }
    const order = await this.prisma.orders.findFirst({
      where: { id: Number(invoice.order_id) },
      select: {
        grand_total: true,
        payment_form: true,
        dispatch_notes: ORDER_ROUTE_RETURNS,
        payments: {
          select: {
            state: true,
            amount: true,
            withheld_amount: true,
            refunds: UNITLESS_REFUNDS,
          },
        },
      },
    });
    if (!order || order.payment_form === '2') return null;
    const { remaining } = computeOrderUnpaidBalance(order);
    return remaining.greaterThanOrEqualTo(0.01) ? remaining.toFixed(2) : null;
  }

  private async assertOrderPaidForEmission(invoice: {
    id?: number;
    order_id?: number | null;
    invoice_type?: string | null;
    payment_form?: string | null;
    payment_means_code?: string | null;
    customer_tax_id?: string | null;
  }): Promise<void> {
    const remaining = await this.resolveUnpaidOrderBalance(invoice);
    if (remaining !== null) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_ORDER_UNPAID_001,
        undefined,
        { order_id: invoice.order_id, remaining_balance: remaining },
      );
    }
  }

  private async getInvoice(id: number) {
    const invoice = await this.prisma.invoices.findFirst({
      where: { id },
      include: INVOICE_INCLUDE,
    });

    if (!invoice) {
      throw new VendixHttpException(ErrorCodes.INVOICING_FIND_001);
    }

    return invoice;
  }

  /**
   * Persists fiscal acceptance and its contract projection atomically. This
   * transaction uses the raw client, so both invoice writes/read explicitly
   * carry id + store + organization to preserve tenant isolation.
   */
  private async persistAcceptedInvoiceAndContract(
    invoice: any,
    data: Prisma.invoicesUpdateManyMutationInput,
  ) {
    if (invoice.invoice_type === 'credit_note' || invoice.invoice_type === 'debit_note') {
      return this.creditNoteBalance.transition(
        invoice.id,
        data,
        INVOICE_INCLUDE,
        'none',
      );
    }
    // Non-contract invoices retain the established scoped update path; only
    // contract-backed acceptance needs the cross-row atomic transition.
    if (invoice.contract_id == null) {
      return this.prisma.invoices.update({
        where: { id: invoice.id },
        data,
        include: INVOICE_INCLUDE,
      });
    }

    return this.prisma.withoutScope().$transaction(async (tx: any) => {
      const where = {
        id: invoice.id,
        store_id: invoice.store_id,
        organization_id: invoice.organization_id,
        status: invoice.status,
      };
      const result = await tx.invoices.updateMany({ where, data });
      if (result.count !== 1) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_STATUS_001,
          'La factura cambió durante la confirmación fiscal. Vuelve a consultar su estado antes de reintentar.',
          { invoice_id: invoice.id, expected_status: invoice.status },
        );
      }

      const updated = await tx.invoices.findFirst({
        where: {
          id: invoice.id,
          store_id: invoice.store_id,
          organization_id: invoice.organization_id,
        },
        include: INVOICE_INCLUDE,
      });
      if (!updated) {
        throw new VendixHttpException(ErrorCodes.INVOICING_FIND_001);
      }

      await markContractFiscalAcceptance(tx, updated);
      return updated;
    });
  }

  private validateTransition(
    currentStatus: string,
    targetStatus: InvoiceStatus,
  ): void {
    const valid_targets =
      VALID_TRANSITIONS[currentStatus as InvoiceStatus] || [];
    if (!valid_targets.includes(targetStatus)) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_STATUS_001,
        `Invalid state transition: cannot change from '${currentStatus}' to '${targetStatus}'. ` +
          `Valid transitions from '${currentStatus}': [${valid_targets.join(', ') || 'none (terminal state)'}]`,
      );
    }
  }

  private toProviderEvidence(response: ProviderResponse): Record<string, any> {
    return {
      success: response.success,
      tracking_id: response.tracking_id,
      cufe: response.cufe ?? null,
      cude: response.cude ?? null,
      cuds: response.cuds ?? null,
      cune: response.cune ?? null,
      qr_code: response.qr_code ?? null,
      xml_document: response.xml_document ?? null,
      pdf_url: response.pdf_url ?? null,
      message: response.message ?? null,
      provider_data: response.provider_data ?? null,
    };
  }

  /**
   * Extrae de la respuesta del proveedor lo que la DIAN dijo del documento.
   *
   * POR QUÉ EXISTE. El motivo real del rechazo —«Valor del CUFE no está calculado
   * correctamente», medido en producción— SÍ llegaba y SÍ quedaba guardado en
   * `invoices.provider_response.provider_data.dian_errors[]`. Lo que no llegaba
   * era al operador: la excepción viajaba con `details` de dos campos
   * (`invoice_id`, `tracking_id`) y el texto se quedaba en la fila. Quien emitía
   * leía «documento rechazado» y no tenía nada que corregir, mientras la causa
   * estaba escrita a un JOIN de distancia.
   *
   * `provider_data` es la bolsa libre del proveedor, así que se lee a la
   * defensiva: lo que no tenga la forma esperada se descarta en vez de romper la
   * ruta de error, que es el peor sitio donde puede fallar algo.
   */
  private extractDianRejection(
    response: ProviderResponse,
  ): DianRejectionEvidence {
    const data = (response.provider_data ?? null) as Record<
      string,
      unknown
    > | null;
    if (!data || typeof data !== 'object') return { dian_errors: [] };

    const raw: unknown[] = Array.isArray(data.dian_errors)
      ? (data.dian_errors as unknown[])
      : [];

    const dian_errors = raw.reduce<DianRejectionReason[]>((acc, entry) => {
      if (!entry || typeof entry !== 'object') return acc;
      const row = entry as Record<string, unknown>;
      const message = typeof row.message === 'string' ? row.message.trim() : '';
      // Un motivo sin texto no le dice nada a nadie; el código solo no basta.
      if (!message) return acc;

      const reason: DianRejectionReason = { message };
      if (typeof row.code === 'string' && row.code) reason.code = row.code;
      if (typeof row.severity === 'string' && row.severity) {
        reason.severity = row.severity;
      }
      acc.push(reason);
      return acc;
    }, []);

    const evidence: DianRejectionEvidence = { dian_errors };
    if (typeof data.dian_status_code === 'string') {
      evidence.dian_status_code = data.dian_status_code;
    }
    if (typeof data.dian_status_description === 'string') {
      evidence.dian_status_description = data.dian_status_description;
    }
    return evidence;
  }

  /**
   * Mensaje del rechazo, en orden de fidelidad decreciente: el que compuso el
   * proveedor (ya trae los motivos de la DIAN concatenados), los motivos crudos,
   * la descripción del estado, y solo al final la frase genérica del catálogo.
   */
  private dianRejectionMessage(
    response: ProviderResponse,
    evidence: DianRejectionEvidence,
  ): string {
    const provider_message = response.message?.trim();
    if (provider_message) return provider_message;

    // Las advertencias no rechazan un documento: si hay motivos bloqueantes, el
    // mensaje habla de ellos y no de una nota al margen.
    const blocking = evidence.dian_errors.filter(
      (reason) => reason.severity !== 'warning',
    );
    const reasons = (blocking.length ? blocking : evidence.dian_errors).map(
      (reason) => (reason.code ? `${reason.code}: ${reason.message}` : reason.message),
    );
    if (reasons.length) {
      return `La DIAN rechazó el documento — ${reasons.join(' | ')}`;
    }

    if (evidence.dian_status_description) {
      return `La DIAN rechazó el documento (${
        evidence.dian_status_code ?? 'sin código'
      }): ${evidence.dian_status_description}`;
    }

    return ErrorCodes.INVOICING_PROVIDER_004.devMessage;
  }

  private fiscalDocumentType(invoice_type: string) {
    if (invoice_type === 'purchase_invoice') return 'support_document';
    if (invoice_type === 'export_invoice') return 'sales_invoice';
    return invoice_type as any;
  }

  private configurationType(invoice_type: string) {
    if (
      invoice_type === 'purchase_invoice' ||
      invoice_type === 'support_document' ||
      invoice_type === 'support_adjustment_note'
    ) {
      return 'support_document';
    }
    // The DIAN habilita the software per document type, each with its own set de
    // pruebas and its own `enablement_status`. Falling back to 'invoicing' here
    // would let a store habilitado only for FEV appear ready to emit DE.
    if (this.isEquivalentDocumentType(invoice_type)) {
      return 'equivalent_document';
    }
    return 'invoicing';
  }

  private isSupportDocumentType(invoice_type: string): boolean {
    return (
      invoice_type === 'purchase_invoice' ||
      invoice_type === 'support_document' ||
      invoice_type === 'support_adjustment_note'
    );
  }

  /**
   * ¿El documento declara `sts:InvoiceControl`? Todos salvo la nota de ajuste
   * del documento soporte, cuya serie NAS es interna (Res. 000167/2021 no
   * define el grupo para ella). El documento soporte en sí lo exige.
   */
  private requiresInvoiceControl(invoice_type: string): boolean {
    return invoice_type !== 'support_adjustment_note';
  }

  private isEquivalentDocumentType(invoice_type: string): boolean {
    return (
      invoice_type === 'pos_equivalent_document' ||
      invoice_type === 'equivalent_adjustment_note'
    );
  }

  private assertSupportDocumentReady(invoice: any): void {
    if (
      invoice.invoice_type === 'purchase_invoice' ||
      invoice.invoice_type === 'support_document' ||
      invoice.invoice_type === 'support_adjustment_note'
    ) {
      if (!invoice.supplier_id || !invoice.supplier) {
        throw new VendixHttpException(
          ErrorCodes.FISCAL_CONFIG_INCOMPLETE,
          'Support documents require a supplier.',
          { invoice_id: invoice.id },
        );
      }
      if (!invoice.supplier.tax_id && !invoice.customer_tax_id) {
        throw new VendixHttpException(
          ErrorCodes.FISCAL_CONFIG_INCOMPLETE,
          'Support document supplier requires tax_id.',
          { invoice_id: invoice.id, supplier_id: invoice.supplier_id },
        );
      }
    }
  }

  private assertProviderSupports(provider: any, invoice_type: string): void {
    if (
      (invoice_type === 'purchase_invoice' ||
        invoice_type === 'support_document') &&
      typeof provider.sendSupportDocument !== 'function'
    ) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_DOCUMENT_UNSUPPORTED,
        'The resolved fiscal provider cannot send support documents.',
        { invoice_type },
      );
    }

    if (
      invoice_type === 'support_adjustment_note' &&
      typeof provider.sendSupportAdjustmentNote !== 'function'
    ) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_DOCUMENT_UNSUPPORTED,
        'The resolved fiscal provider cannot send support adjustment notes.',
        { invoice_type },
      );
    }

    // Refused BEFORE a consecutive is spent: a DE number the provider cannot
    // transmit is a hole in an authorized range that the DIAN never lets us
    // reuse. Cheaper to fail loudly here than to burn the number.
    if (
      invoice_type === 'pos_equivalent_document' &&
      typeof provider.sendEquivalentDocument !== 'function'
    ) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_DOCUMENT_UNSUPPORTED,
        'The resolved fiscal provider cannot send POS equivalent documents.',
        { invoice_type },
      );
    }

    if (
      invoice_type === 'equivalent_adjustment_note' &&
      typeof provider.sendEquivalentAdjustmentNote !== 'function'
    ) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_DOCUMENT_UNSUPPORTED,
        'The resolved fiscal provider cannot send equivalent adjustment notes.',
        { invoice_type },
      );
    }
  }

  /**
   * DIAN reads `IssueDate` + `IssueTime` as one local instant, and both feed the
   * CUFE. Deriving them from `toISOString()` names the UTC wall clock while the
   * appended offset claims it is local — the document then declares an instant
   * hours away from the real one, and rolls a whole day between 00:00Z and the
   * offset. Both fields must come from the same tz-aware conversion.
   */
  /**
   * `issue_date` / `due_date` NO guardan un instante: guardan una fecha civil
   * escrita a medianoche UTC (verificado en dev — las 120 facturas de la tienda
   * 3 tienen `2026-08-16 00:00:00` exacto). Aplicarle a ese valor la conversión
   * instante→hora local lo empuja al día ANTERIOR: `2026-08-15 19:00-05:00`.
   *
   * Es decir, cada factura le declaraba a la DIAN una fecha un día antes de la
   * capturada, en `cbc:IssueDate` y en el `FecFac` del CUFE a la vez. Como los
   * dos salían del mismo error, eran coherentes entre sí y el hash no fallaba
   * — por eso nadie lo vio: el documento se aceptaba, sólo que fechado mal.
   *
   * La fecha civil se lee por sus componentes UTC, que es como el resto de la
   * app trata esta columna (`dateOnlyPeriodSql`). Corregir en cambio lo que se
   * ESCRIBE movería los cubos de analítica de toda factura creada de noche.
   *
   * PERO LA COLUMNA NO ES HOMOGÉNEA. En dev, 22 de 80 facturas SÍ guardan una
   * hora real, y una de ellas (id 81, `2026-08-16 00:01:09`) cae en la ventana
   * en que el día UTC y el civil de Bogotá difieren: ese instante son las 19:01
   * del día 15. Leerla por componentes UTC declararía el 16 mientras
   * `formatIssueTime` —que para ese caso sí convierte a hora local— declararía
   * las 19:01-05:00. El par quedaría contradiciéndose a sí mismo dentro del
   * mismo documento, y ambos campos entran al CUFE.
   *
   * Por eso la bifurcación es la MISMA que la de `formatIssueTime`, y tiene que
   * seguir siéndolo: si el valor trae hora real es un instante y se convierte a
   * la fecha civil de la zona; si es medianoche UTC es una fecha de calendario
   * y se lee tal cual. Sin `timezone` no hay conversión posible, así que la
   * ausencia del parámetro mantiene la lectura UTC.
   */
  private formatIssueDate(value: Date, timezone?: string): string {
    // Delegado a `fiscalIssueDate` (store-timezone.util.ts, Step 8) para que
    // los demás lectores de la fecha fiscal (dian-events, invoice-delivery,
    // fiscal-document.validator) compartan la MISMA bifurcación. El wrapper
    // se conserva (en vez de reemplazar las llamadas internas) porque es
    // privado y no cuesta nada mantenerlo.
    return fiscalIssueDate(value, timezone);
  }

  /**
   * `HorFac` sí exige una hora real, y la columna de fecha no la tiene. El
   * instante honesto es el de creación de la factura — pero sólo vale si cae en
   * la MISMA fecha civil que se declara; en una factura con fecha retroactiva
   * tomaría la hora de otro día. Ahí se emite `00:00:00` con el desfase real de
   * esa fecha, que es lo único que el dato respalda.
   *
   * Si algún día la columna llega a guardar una hora de verdad, la primera rama
   * la usa tal cual y esto deja de aplicar solo.
   */
  private formatIssueTime(
    value: Date,
    timezone: string,
    created_at?: Date | null,
  ): string {
    // Delegado a `fiscalIssueTime` (store-timezone.util.ts, Step 8) — misma
    // razón que `formatIssueDate`.
    return fiscalIssueTime(value, timezone, created_at);
  }

  /** Timezone of the emitting tenant: store first, organization as fallback. */
  private async resolveTimezone(invoice: {
    store_id: number | bigint | null;
    organization_id: number | bigint | null;
  }): Promise<string> {
    if (invoice.store_id != null) {
      return resolveStoreTimezone(this.prisma, Number(invoice.store_id));
    }
    if (invoice.organization_id != null) {
      return resolveOrganizationTimezone(
        this.prisma.withoutScope(),
        Number(invoice.organization_id),
      );
    }
    return DEFAULT_STORE_TIMEZONE;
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

  private async resolveTransmissionConfigId(
    invoice: any,
  ): Promise<number | null> {
    if (!invoice.accounting_entity_id) return null;
    // QUI-1451: la configuración que de verdad transmite hoy.
    const accounting_entity_id = await currentFiscalEntityId(
      this.prisma.withoutScope(),
      invoice,
    );
    const allowed_statuses = ['testing', 'test_set_passed', 'enabled'] as const;
    const findConfig = (entity_id: number) =>
      this.prisma.withoutScope().dian_configurations.findFirst({
        where: {
          organization_id: invoice.organization_id,
          accounting_entity_id: entity_id,
          configuration_type: this.configurationType(invoice.invoice_type),
          operation_mode: 'own_software',
          enablement_status: { in: [...allowed_statuses] },
        },
        select: { id: true },
        orderBy: [{ is_default: 'desc' }, { created_at: 'desc' }],
      });
    const config =
      (await findConfig(accounting_entity_id)) ??
      // Misma alternativa que `resolveOwnSoftwareConfig`.
      (accounting_entity_id !== invoice.accounting_entity_id
        ? await findConfig(invoice.accounting_entity_id)
        : null);
    return config?.id ?? null;
  }

  /**
   * R9 · DT-76 — la compra del documento soporte queda con su retención
   * practicada pendiente: el próximo pago la descuenta si aún hay saldo; si ya
   * se pagó, decide el contador. Sin compra (o sin proveedor) no hay a qué
   * pago engancharla: queda solo el aviso en el log. Nunca rompe la aceptación.
   */
  private async registerLateWithholding(
    invoice: any,
    year: number,
  ): Promise<void> {
    if (!this.lateWithholding) return;
    if (invoice.purchase_order_id == null || invoice.supplier_id == null) {
      this.logger.warn(
        `Support document #${invoice.id} has no purchase order; its pending withholding cannot be tracked.`,
      );
      return;
    }
    try {
      await this.lateWithholding.registerPending({
        organization_id: Number(invoice.organization_id),
        store_id: invoice.store_id != null ? Number(invoice.store_id) : null,
        accounting_entity_id:
          invoice.accounting_entity_id != null
            ? Number(invoice.accounting_entity_id)
            : null,
        purchase_order_id: Number(invoice.purchase_order_id),
        supplier_id: Number(invoice.supplier_id),
        invoice_id: Number(invoice.id),
        year,
        base_amount: Number(invoice.subtotal_amount),
        iva_amount: Number(invoice.tax_amount),
      });
    } catch (error) {
      this.logger.error(
        `Failed to register late withholding for support document #${invoice.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** Lo que la nota de ajuste devuelve de lo retenido en el documento original. */
  private async resolveAdjustmentWithholding(
    note: any,
    year: number,
    client: Pick<
      Prisma.TransactionClient,
      'invoices' | 'withholding_calculations'
    > = this.prisma,
  ): Promise<WithholdingBatch> {
    const [original, rows] = await Promise.all([
      client.invoices.findFirst({
        where: { id: note.related_invoice_id },
        select: {
          subtotal_amount: true,
          tax_amount: true,
          withholding_amount: true,
          invoice_taxes: { select: { tax_type: true, tax_amount: true } },
        },
      }),
      client.withholding_calculations.findMany({
        where: {
          role: 'practiced',
          OR: [
            { invoice_id: note.related_invoice_id },
            {
              invoice: {
                related_invoice_id: note.related_invoice_id,
                invoice_type: 'support_adjustment_note',
              },
            },
          ],
        },
        include: {
          concept: { select: { code: true, name: true, account_code: true } },
        },
        orderBy: { id: 'asc' },
      }),
    ]);
    const practiced = rows.filter(
      (row) => row.invoice_id === note.related_invoice_id,
    );
    const lines = original
      ? adjustmentWithholdingLines(
          {
            ...note,
            iva_amount: supportDocumentIva(note.tax_amount, note.invoice_taxes),
          },
          {
            ...original,
            iva_amount: supportDocumentIva(
              original.tax_amount,
              original.invoice_taxes,
            ),
          },
          practiced,
          rows.filter((row) => row.invoice_id !== note.related_invoice_id),
        )
      : [];
    return {
      role: 'practiced',
      resolution: { lines, uvt_value_used: 0, counterparty_type: null },
      reversal: true,
      scalar:
        original && practiced.length === 0
          ? adjustmentWithholdingScalar(note, original)
          : 0,
      year,
    };
  }

  /**
   * Contabilidad, declaración y cuenta por pagar usan las retenciones que
   * quedaron registradas; el documento guarda ese mismo valor.
   */
  private async syncSupportWithholding(
    updated: any,
    batches: WithholdingBatch[],
    persisted: WithholdingLine[],
    tx: Prisma.TransactionClient,
  ) {
    const batch = batches.find((item) => item.role === 'practiced');
    if (!persisted.length && !batch?.chosen && !batch?.reversal) return updated;
    const amount = persisted.length
      ? persisted.reduce(
          (sum, line) => sum.plus(line.amount),
          new Prisma.Decimal(0),
        )
      : new Prisma.Decimal(batch?.scalar ?? 0);
    if (amount.equals(new Prisma.Decimal(updated.withholding_amount ?? 0))) {
      return updated;
    }
    return tx.invoices.update({
      where: { id: updated.id },
      data: { withholding_amount: amount },
      include: INVOICE_INCLUDE,
    });
  }

  /**
   * QUI-1421 — la compra cuya deuda cambia este documento soporte o su nota, ya
   * bloqueada: antes que la retención tardía y la cuenta, igual que los pagos.
   *
   * `null` si el documento no viene de una compra, o si es de los anteriores a
   * QUI-1421 y tiene su propia cuenta por pagar: esa se sigue ajustando.
   */
  private async lockSupportPurchase(
    tx: Prisma.TransactionClient,
    accepted: any,
    is_note: boolean,
  ): Promise<{ id: number; due_terms?: PurchaseDueTerms } | null> {
    const document = is_note
      ? await tx.invoices.findFirst({
          where: {
            id: accepted.related_invoice_id,
            organization_id: accepted.organization_id,
          },
          select: { id: true, purchase_order_id: true },
        })
      : accepted;
    if (!document?.purchase_order_id) return null;
    const own_payable = await tx.accounts_payable.findFirst({
      where: {
        organization_id: accepted.organization_id,
        source_type: 'support_document',
        source_id: document.id,
      },
      select: { id: true },
    });
    if (own_payable) return null;
    const id = Number(document.purchase_order_id);
    return { id, due_terms: await lockPurchaseOrderRow(tx, id) };
  }

  /**
   * QUI-1421 — la deuda de una compra es una sola y nace al recibirla. Su
   * documento soporte solo le descuenta lo retenido; la nota de ajuste, lo que
   * devuelve menos la retención que deja sin efecto. Devuelve la parte que bajó
   * una deuda ya castigada.
   */
  private async discountSupportFromPurchase(
    tx: Prisma.TransactionClient,
    document: any,
    is_note: boolean,
    purchase: { id: number; due_terms?: PurchaseDueTerms },
  ): Promise<number> {
    const withheld = new Prisma.Decimal(document.withholding_amount ?? 0);
    const number = document.invoice_number ?? '';
    const { written_off, in_favor } = await discountPurchaseInTx(tx, {
      purchase_order_id: purchase.id,
      amount: is_note
        ? new Prisma.Decimal(document.total_amount ?? 0).minus(withheld)
        : withheld,
      method: is_note ? 'adjustment_note' : 'withholding',
      reference: document.invoice_number ?? null,
      notes: is_note
        ? `Nota de ajuste ${number}`
        : `Retención del documento soporte ${number}`,
      date: document.issue_date ? new Date(document.issue_date) : new Date(),
      user_id: this.getContext().user_id ?? null,
      due_terms: purchase.due_terms,
    });
    if (in_favor > 0) {
      this.logger.warn(
        `Support document #${document.id}: ${in_favor} exceeds what purchase order #${purchase.id} still owes`,
      );
    }
    return written_off;
  }

  /**
   * La nota de ajuste baja la cuenta por pagar de la compra que corrige; no
   * crea una deuda nueva.
   */
  private async applyAdjustmentToAccountsPayable(
    tx: Prisma.TransactionClient,
    note: any,
    /** Retención que un pago ya había descontado: no estaba en esta cuenta. */
    late: PracticedRow[] = [],
  ): Promise<{ payable_id: number; written_off: number } | null> {
    const [original, practiced] = await Promise.all([
      tx.invoices.findFirst({
        where: {
          id: note.related_invoice_id,
          organization_id: note.organization_id,
        },
        select: { withholding_amount: true },
      }),
      tx.withholding_calculations.findMany({
        where: { role: 'practiced', invoice_id: note.related_invoice_id },
        select: { withholding_amount: true },
      }),
    ]);
    const reduction = adjustmentPayableReduction(
      note,
      original?.withholding_amount,
      [...practiced, ...late].map((row) => row.withholding_amount),
    );
    // Con la fila bloqueada, igual que al registrar un pago: ninguno pisa al otro.
    const [payable] = await tx.$queryRaw<
      Array<{
        id: number;
        original_amount: Prisma.Decimal;
        paid_amount: Prisma.Decimal;
        balance: Prisma.Decimal;
        status: string;
        notes: string | null;
      }>
    >`
      SELECT id, original_amount, paid_amount, balance, status::text AS status, notes
      FROM accounts_payable
      WHERE organization_id = ${note.organization_id}
        AND source_type = 'support_document'
        AND source_id = ${note.related_invoice_id}
      ORDER BY id
      LIMIT 1
      FOR NO KEY UPDATE`;
    if (!payable) {
      this.logger.error(
        `Support adjustment note #${note.id}: document #${note.related_invoice_id} has no account payable to reduce`,
      );
      return null;
    }
    const { in_favor, written_off, ...next } = adjustPayable(payable, reduction);
    const remark =
      `Nota de ajuste ${note.invoice_number}: -${reduction.toFixed(2)}` +
      (in_favor.greaterThan(0)
        ? ` (saldo a favor ${in_favor.toFixed(2)}: cóbralo o crúzalo con el proveedor)`
        : '');
    await tx.accounts_payable.update({
      where: { id: payable.id },
      data: {
        ...next,
        notes: [payable.notes, remark].filter(Boolean).join('\n'),
        updated_at: new Date(),
      },
    });
    return { payable_id: payable.id, written_off: written_off.toNumber() };
  }

  /**
   * La retención que quedó pendiente por falta de UVT no tiene `invoice_id`: la
   * nota le baja la base o, si un pago ya la descontó, la suma a lo que devuelve.
   */
  private async includeLateWithholding(
    tx: Prisma.TransactionClient,
    note: any,
    batches: WithholdingBatch[],
  ): Promise<{ batches: WithholdingBatch[]; late: PracticedRow[] }> {
    const original = await this.lateWithholding?.adjustForSupportNote(tx, note);
    if (!original) return { batches, late: [] };
    const organization_id = Number(note.organization_id);
    const [late, earlier] = await Promise.all([
      tx.withholding_calculations.findMany({
        where: {
          organization_id,
          role: 'practiced',
          purchase_order_id: original.purchase_order_id,
        },
        include: {
          concept: { select: { code: true, name: true, account_code: true } },
        },
        orderBy: { id: 'asc' },
      }),
      tx.withholding_calculations.findMany({
        where: {
          organization_id,
          role: 'practiced',
          invoice: {
            related_invoice_id: note.related_invoice_id,
            invoice_type: 'support_adjustment_note',
          },
        },
      }),
    ]);
    const lines = adjustmentWithholdingLines(note, original, late, earlier);
    return {
      late,
      batches: batches.map((batch) =>
        batch.reversal
          ? {
              ...batch,
              resolution: {
                ...batch.resolution,
                lines: [...batch.resolution.lines, ...lines],
              },
            }
          : batch,
      ),
    };
  }

  /**
   * Deja abierto en la bandeja de fallos contables lo que falta por hacer, antes
   * de guardar la aceptación: si el proceso se corta, queda constancia y se
   * completa desde ahí. {@link settleAcceptedSupport} lo cierra.
   */
  private async openSupportSettlement(
    invoice: any,
    batches: WithholdingBatch[],
  ): Promise<number> {
    const failures = this.prisma.withoutScope().accounting_entry_failures;
    const source = {
      organization_id: Number(invoice.organization_id),
      source_type: SUPPORT_SETTLEMENT_KEY,
      source_id: Number(invoice.id),
    };
    const event_payload = {
      batches,
      organization_id: source.organization_id,
      store_id: invoice.store_id ?? null,
      user_id: this.getContext().user_id ?? null,
    } as unknown as Prisma.InputJsonValue;
    const open = await failures.findFirst({
      where: { ...source, resolved_at: null },
      select: { id: true },
    });
    if (open) {
      await failures.update({ where: { id: open.id }, data: { event_payload } });
      return open.id;
    }
    const row = await failures.create({
      data: {
        ...source,
        store_id: invoice.store_id ?? null,
        handler_key: SUPPORT_SETTLEMENT_KEY,
        event_payload,
        error_message: `PENDING_SETTLEMENT: el documento soporte ${invoice.invoice_number ?? ''} fue aceptado y falta aplicar su cuenta por pagar, retención y asiento.`,
      },
    });
    return row.id;
  }

  /** Efectos que un documento soporte aceptado tiene sin aplicar, si los hay. */
  private openSettlement(organization_id: number, source_id: number) {
    return this.prisma.withoutScope().accounting_entry_failures.findFirst({
      where: {
        organization_id,
        source_type: SUPPORT_SETTLEMENT_KEY,
        source_id,
        resolved_at: null,
      },
      select: { id: true },
    });
  }

  /**
   * Una nota no puede bajar una deuda que aún no existe: si a su compra le
   * faltan efectos, se aplican primero. Si fallan, el error deja la nota
   * pendiente en la bandeja, y al reintentarla se completan los dos.
   */
  private async settleOriginalFirst(note: any): Promise<void> {
    const original_id = Number(note.related_invoice_id);
    const open = await this.openSettlement(
      Number(note.organization_id),
      original_id,
    );
    if (open) await this.completeSupportSettlement(original_id);
  }

  /**
   * Las retenciones de la nota se leyeron antes de enviarla. Si entonces la
   * compra no tenía ninguna registrada, se leen otra vez con ella ya aplicada.
   */
  private refreshReversals(
    note: any,
    batches: WithholdingBatch[],
    tx: Prisma.TransactionClient,
  ): Promise<WithholdingBatch[]> {
    return Promise.all(
      batches.map((batch) =>
        batch.reversal && batch.resolution.lines.length === 0
          ? this.resolveAdjustmentWithholding(note, batch.year, tx)
          : batch,
      ),
    );
  }

  /**
   * Efectos de un documento soporte aceptado, con un solo valor retenido:
   * registra las retenciones, con ellas deja la cuenta por pagar y avisa a
   * contabilidad. Todo o nada, y una sola vez: la misma transacción cierra su
   * registro en la bandeja. `null` si otro proceso ya los aplicó.
   */
  private async settleAcceptedSupport(
    accepted: any,
    settlement_id: number,
    tracking_id?: string,
  ): Promise<any | null> {
    const is_note = accepted.invoice_type === 'support_adjustment_note';
    if (is_note) await this.settleOriginalFirst(accepted);
    const settled = await this.prisma.withoutScope().$transaction(
      async (tx: Prisma.TransactionClient) => {
        const [row] = await tx.$queryRaw<
          Array<{
            event_payload: { batches: WithholdingBatch[] };
            resolved_at: Date | null;
          }>
        >`
          SELECT event_payload, resolved_at
          FROM accounting_entry_failures
          WHERE id = ${settlement_id}
          FOR UPDATE`;
        if (!row || row.resolved_at) return null;
        const purchase = await this.lockSupportPurchase(tx, accepted, is_note);

        const { batches, late } = is_note
          ? await this.includeLateWithholding(
              tx,
              accepted,
              await this.refreshReversals(
                accepted,
                row.event_payload.batches,
                tx,
              ),
            )
          : { batches: row.event_payload.batches, late: [] };
        const withholding_breakdown = await this.persistWithholdingBatches(
          accepted,
          batches,
          tx,
        );
        const updated = await this.syncSupportWithholding(
          accepted,
          batches,
          withholding_breakdown,
          tx,
        );
        let written_off_amount = 0;
        if (purchase) {
          written_off_amount = await this.discountSupportFromPurchase(
            tx,
            updated,
            is_note,
            purchase,
          );
        } else if (is_note) {
          const applied = await this.applyAdjustmentToAccountsPayable(
            tx,
            updated,
            late,
          );
          written_off_amount = applied?.written_off ?? 0;
        } else {
          await this.ensureSupportDocumentAccountsPayable(updated, tx);
        }
        await tx.accounting_entry_failures.update({
          where: { id: settlement_id },
          data: { resolved_at: new Date() },
        });
        return {
          updated,
          withholding_breakdown,
          written_off_amount,
          purchase_order_id: is_note ? undefined : purchase?.id,
        };
        // Espera a que terminen los pagos que tengan la cuenta bloqueada.
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
    if (!settled) return null;
    await this.emitAccepted(settled.updated, true, {
      withholding_breakdown: settled.withholding_breakdown,
      written_off_amount: settled.written_off_amount,
      purchase_order_id: settled.purchase_order_id,
      tracking_id,
    });
    return settled.updated;
  }

  /**
   * El documento ya está aceptado: si sus efectos fallan no se devuelve un
   * error, quedan en la bandeja y se reintentan solos.
   */
  private async settleOrQueueSupport(
    accepted: any,
    settlement_id: number,
    tracking_id?: string,
  ): Promise<any> {
    try {
      return (
        (await this.settleAcceptedSupport(
          accepted,
          settlement_id,
          tracking_id,
        )) ?? accepted
      );
    } catch (error) {
      this.logger.error(
        `Support document #${accepted.id} was accepted but its effects failed (failure #${settlement_id}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      try {
        await this.moduleRef
          ?.get(AccountingEntryFailureService, { strict: false })
          .enqueueRetry(settlement_id);
      } catch (queue_error) {
        this.logger.error(
          `Could not enqueue the retry of failure #${settlement_id}: ${
            queue_error instanceof Error
              ? queue_error.message
              : String(queue_error)
          }`,
        );
      }
      return accepted;
    }
  }

  /**
   * Completa los efectos que un documento soporte aceptado dejó pendientes. Lo
   * usan el reintento de la bandeja y la consulta de estado; sin pendiente, o
   * si ya se aplicaron, no hace nada.
   */
  async completeSupportSettlement(id: number): Promise<void> {
    const invoice = await this.getInvoice(id);
    const open = await this.openSettlement(Number(invoice.organization_id), id);
    if (!open) return;
    if (invoice.status !== 'accepted') {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_STATUS_002,
        'El documento soporte aún no está aceptado. Consulta su estado en la DIAN.',
        { invoice_id: id, invoice_status: invoice.status },
      );
    }
    await this.settleAcceptedSupport(
      invoice,
      open.id,
      invoice.provider_response?.tracking_id ?? undefined,
    );
  }

  private async ensureSupportDocumentAccountsPayable(
    invoice: any,
    tx: Prisma.TransactionClient,
  ) {
    if (!invoice.supplier_id) return null;

    const net_payable = Math.max(
      0,
      Number(invoice.total_amount || 0) -
        Number(invoice.withholding_amount || 0),
    );
    const issue_date = invoice.issue_date
      ? new Date(invoice.issue_date)
      : new Date();
    const due_date = invoice.due_date ? new Date(invoice.due_date) : issue_date;

    const existing = await tx.accounts_payable.findFirst({
      where: {
        organization_id: invoice.organization_id,
        source_type: 'support_document',
        source_id: invoice.id,
      },
      select: { id: true },
    });

    const data = {
      organization_id: invoice.organization_id,
      store_id: invoice.store_id,
      supplier_id: invoice.supplier_id,
      source_type: 'support_document',
      source_id: invoice.id,
      document_number: invoice.invoice_number,
      original_amount: net_payable,
      balance: net_payable,
      currency: invoice.currency || 'COP',
      issue_date,
      due_date,
      status: net_payable > 0 ? 'open' : 'paid',
      notes: 'Generated from accepted electronic support document',
    };

    if (existing) {
      return tx.accounts_payable.update({
        where: { id: existing.id },
        data,
      });
    }

    return tx.accounts_payable.create({ data });
  }

  /**
   * Puerta aritmética pre-numeración del borrador (B.1, F-027 + F-023).
   *
   * Dos borradores que el prevalidador no alcanza —porque corre post-número—:
   *
   * 1. HUÉRFANO: líneas con impuesto en cabecera y cero filas en
   *    `invoice_taxes` (crash entre los dos pasos de `persistLineTaxes`).
   *    Reparación: re-guardar INCLUYENDO las líneas (el `update()` con líneas
   *    recalcula y reescribe los tributos); guardar sin líneas no lo repara.
   * 2. PRE-FIX CON RESIDUO: línea inclusiva cuyo snapshot trae la base de la
   *    regla anterior (p. ej. 2777.77 + 222.22) mientras el kernel vigente
   *    cierra el mismo total en otra base (2777.78 + 222.22). Re-validar así
   *    emitiría dos aritméticas distintas para el mismo precio cobrado.
   *    Reparación: editar o re-guardar las líneas (el motor recalcula con la
   *    regla vigente); re-validar lo mismo repite el rechazo.
   *
   * Pura en lo que juzga (`judgeDraftLineSnapshot` + `isOrphanedDraftTaxes`,
   * exportadas para el spec): lee el snapshot, no recalcula el documento ni
   * escribe nada. Bloquea con la familia `INVOICING_CALC_00X` y el mismo
   * `details` (`line_index` + `expected`/`received`) que el gate de creación,
   * para que el frontend nombre LA línea igual en los dos caminos.
   */
  private assertDraftArithmeticClosable(invoice: any): void {
    const items: any[] = invoice.invoice_items ?? [];
    const taxes: any[] = invoice.invoice_taxes ?? [];

    // Caso 1 — huérfano (F-023).
    const header_tax = toDecimal(invoice.tax_amount ?? 0);
    if (isOrphanedDraftTaxes(items, taxes, header_tax)) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_PREVALIDATION_001,
        `El borrador #${invoice.id} tiene ${items.length} línea(s) con ${dianAmount(header_tax)} de impuesto en cabecera pero ninguna fila de impuesto registrada (escritura interrumpida entre líneas y tributos). Vuelve a guardar el documento INCLUYENDO las líneas para que el servidor regenere los impuestos; validar así quemaría el consecutivo en un rechazo.`,
        {
          invoice_id: invoice.id,
          item_count: items.length,
          tax_row_count: 0,
        },
      );
    }

    // Caso 2 — residuo pre-fix, línea por línea (F-027).
    items.forEach((item, line_index) => {
      const judgment = judgeDraftLineSnapshot(item, taxes);
      if (judgment.kind === 'skip' || judgment.kind === 'ok') return;
      const label = `La línea ${line_index + 1}${item?.description ? ` («${item.description}»)` : ''} del borrador`;
      if (judgment.kind === 'invalid_line_input') {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_CALC_006,
          `${label}: ${judgment.invalid_inputs.map(describeInvalidLineInput).join('; ')}. No se gastó numeración.`,
          {
            line_index,
            detail: judgment.invalid_inputs.join(', '),
            invoice_id: invoice.id,
          },
        );
      }
      if (judgment.kind === 'unclosed_residual') {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_CALC_005,
          `${label}: el valor de ${dianAmount(judgment.kernel_gross)} con impuesto incluido no se puede repartir entre base e impuesto con las tarifas elegidas. Revisa la tarifa de cada impuesto de esa línea y vuelve a intentarlo; no se gastó numeración.`,
          {
            line_index,
            expected: dianAmount(judgment.kernel_gross),
            received: dianAmount(judgment.kernel_closed_total),
            difference: dianAmount(
              judgment.kernel_closed_total.minus(judgment.kernel_gross),
            ),
            invoice_id: invoice.id,
          },
        );
      }
      // Borrador guardado un centavo por debajo del precio (QUI-1490): al
      // volver a guardarlo el motor lleva ese centavo a la cuota.
      if (judgment.snapshot_base.equals(judgment.kernel_base)) {
        const expected = judgment.kernel_base.plus(judgment.kernel_quota);
        const received = judgment.snapshot_base.plus(judgment.snapshot_quota);
        throw new VendixHttpException(
          ErrorCodes.INVOICING_CALC_005,
          `${label} quedó guardada por ${dianAmount(received)} y su valor es ${dianAmount(expected)}. Abre el borrador y guárdalo otra vez: el total se corrige solo, sin cambiar el precio.`,
          {
            line_index,
            expected: dianAmount(expected),
            received: dianAmount(received),
            difference: dianAmount(received.minus(expected)),
            detail: 'pre_fix_residual',
            invoice_id: invoice.id,
          },
        );
      }
      // `pre_fix_residual`: el total cierra, lo viejo es el REPARTO.
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CALC_005,
        `${label} es un borrador de la regla anterior: declara base ${dianAmount(judgment.snapshot_base)} + cuota ${dianAmount(judgment.snapshot_quota)}, pero la regla vigente cierra el mismo total en base ${dianAmount(judgment.kernel_base)} + cuota ${dianAmount(judgment.kernel_quota)}. Edita la línea o vuelve a guardar incluyendo las líneas para recalcular con la regla vigente; validar así emitiría dos aritméticas distintas para el mismo precio cobrado.`,
        {
          line_index,
          expected: dianAmount(judgment.kernel_base),
          received: dianAmount(judgment.snapshot_base),
          difference: dianAmount(
            judgment.snapshot_base.minus(judgment.kernel_base),
          ),
          detail: 'pre_fix_residual',
          invoice_id: invoice.id,
        },
      );
    });
  }

  /**
   * Gate de identidad del EMISOR para la emisión agéntica (F-30, paso 11).
   *
   * Responde «¿puede este comercio emitir este documento?» desde la única
   * fuente válida — la casilla 53 declarada en `fiscal_data` — sin leer jamás
   * `tax_regime` como autoridad (vocabulario derogado; la lista manda y el
   * régimen solo se consulta cuando la lista viene vacía, dentro del propio
   * resolver). Fail-closed: sin señal fiscal, `can_emit` es `false`.
   *
   * Lectura parametrizada por la factura (org/tienda del documento, no del
   * contexto ciego): `store_settings` primero y `organization_settings` como
   * respaldo, el mismo patrón de `WithholdingFlowService`. No lanza por causa
   * fiscal — devuelve los flags y es la tool quien bloquea con CTA al wizard;
   * solo lanza `INVOICING_FIND_001` si la factura no existe.
   */
  async getIssuerEmissionGate(invoice_id: number): Promise<{
    invoice_id: number;
    invoice_number: string | null;
    status: string;
    tax_responsibilities: string[];
    vat_responsible: boolean;
    vat_indeterminate: boolean;
    vat_reason: string;
    vat_message: string;
    inc_responsible: boolean;
    inc_indeterminate: boolean;
    can_emit: boolean;
  }> {
    const invoice = await this.getInvoice(invoice_id);

    let fiscal: Record<string, unknown> | null = null;
    if (invoice.store_id) {
      fiscal = await this.readSettingsFiscalData('store', invoice.store_id);
    }
    if (!fiscal) {
      fiscal = await this.readSettingsFiscalData(
        'organization',
        invoice.organization_id,
      );
    }

    const vat = resolveVatResponsibility(fiscal);
    const inc = resolveIncResponsibility(fiscal);
    const declared = Array.isArray(
      (fiscal as { tax_responsibilities?: unknown } | null)
        ?.tax_responsibilities,
    )
      ? (
          (fiscal as { tax_responsibilities: unknown[] }).tax_responsibilities ??
          []
        )
          .map((code) =>
            typeof code === 'string'
              ? normalizeFiscalResponsibilityCode(code)
              : null,
          )
          .filter((code): code is string => code !== null)
      : [];

    return {
      invoice_id: invoice.id,
      invoice_number: invoice.invoice_number ?? null,
      status: invoice.status,
      tax_responsibilities: declared,
      vat_responsible: vat.responsible,
      vat_indeterminate: vat.indeterminate,
      vat_reason: vat.reason,
      vat_message: vat.message,
      inc_responsible: inc.responsible,
      inc_indeterminate: inc.indeterminate,
      can_emit: vat.responsible,
    };
  }

  /** Lee `settings.fiscal_data` de store u organización (scope-safe). */
  private async readSettingsFiscalData(
    scope: 'store' | 'organization',
    scope_id: number,
  ): Promise<Record<string, unknown> | null> {
    const row =
      scope === 'store'
        ? await this.prisma.store_settings.findFirst({
            where: { store_id: scope_id },
            select: { settings: true },
          })
        : await this.prisma.organization_settings.findFirst({
            where: { organization_id: scope_id },
            select: { settings: true },
          });
    const settings = row?.settings;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return null;
    }
    const fiscal = (settings as Record<string, unknown>).fiscal_data;
    if (!fiscal || typeof fiscal !== 'object' || Array.isArray(fiscal)) {
      return null;
    }
    return fiscal as Record<string, unknown>;
  }

  async validate(id: number) {
    // Solo para decidir el camino: el documento completo se lee dentro de cada
    // pasada, con la orden ya bloqueada.
    const target = await this.prisma.invoices.findFirst({
      where: { id },
      select: {
        status: true,
        order_id: true,
        store_id: true,
        invoice_type: true,
        financial_account_id: true,
      },
    });
    if (!target) throw new VendixHttpException(ErrorCodes.INVOICING_FIND_001);
    this.validateTransition(target.status, 'validated');
    if (!billsOrderLines(target)) {
      const invoice = await this.getInvoice(id);
      this.validateTransition(invoice.status, 'validated');
      return this.validateDraft(id, invoice);
    }

    // QUI-1261 — the refund locks the order row first, and so does this: the
    // second to arrive re-reads the state the first one left. A draft without a
    // number takes two passes, each with its own lock: the first numbers it and
    // commits, the second judges it again and leaves it `validated`, the status
    // that makes the refund refuse (`assertOrderNotInvoiceLocked`). A refund
    // that lands in between is caught by the second pass, and the draft keeps
    // its number.
    const validated =
      (await this.validateOrderDraftPass(id, target)) ??
      (await this.validateOrderDraftPass(id, target));
    if (!validated) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_VALIDATE_001,
        'La factura cambió mientras se validaba. Inténtalo de nuevo.',
      );
    }
    return validated;
  }

  /**
   * One pass of `validate()` over a draft that bills an order, under the order
   * row lock. Returns `null` when the pass was spent on numbering.
   *
   * The trigger `financial_invoice_source_guard` locks the order again on every
   * write to `invoices`, so while `tx` lives those writes must go through `tx`:
   * from any other connection they would wait for this very transaction.
   */
  private async validateOrderDraftPass(
    id: number,
    target: { order_id: number | null; store_id: number | null },
  ) {
    const numbering: {
      spent?: Awaited<ReturnType<InvoiceFlowService['takeDraftNumber']>>;
    } = {};
    let validated: Awaited<ReturnType<InvoiceFlowService['markDraftValidated']>> | null;
    try {
      validated = await this.prisma.withoutScope().$transaction(
        async (tx: Prisma.TransactionClient) => {
          await tx.$queryRaw`SELECT id FROM orders WHERE id = ${target.order_id} AND store_id = ${target.store_id} FOR UPDATE`;
          const invoice = await this.getInvoice(id);
          this.validateTransition(invoice.status, 'validated');
          // Ya numerado, esta pasada termina en la prevalidación: sus lecturas
          // arrancan con las de las compuertas y se juzgan después de ellas.
          const prevalidation = invoice.invoice_number
            ? startRead(() => this.runFiscalDocumentPrevalidation(invoice))
            : undefined;
          // Las dos se esperan SIEMPRE antes de lanzar: la segunda lee por `tx`
          // y no puede quedar en vuelo mientras la transacción se deshace.
          const [gates, still_sold] = await Promise.allSettled([
            this.assertDraftNumberable(id, invoice),
            // Last gate before a consecutive is spent.
            assertDraftLinesStillSold(tx, {
              id,
              order_id: Number(invoice.order_id),
              invoice_items: invoice.invoice_items,
            }),
          ]);
          if (gates.status === 'rejected') throw gates.reason;
          if (still_sold.status === 'rejected') throw still_sold.reason;
          if (invoice.invoice_number) {
            return this.markDraftValidated(id, invoice, tx, prevalidation);
          }
          // The generator commits the consecutive on its own connection and
          // never writes `orders` nor `invoices`.
          const { assigned } = (numbering.spent =
            await this.takeDraftNumber(invoice));
          await tx.invoices.update({
            where: { id },
            data: {
              invoice_number: assigned.invoice_number,
              resolution_id: assigned.resolution_id,
            },
          });
          return null;
        },
        { maxWait: 10_000, timeout: 30_000 },
      );
    } catch (error) {
      // R5 · Number confirmed, draft not saved (the commit included). Released
      // only now, with the order lock gone.
      if (numbering.spent) await this.releaseDraftNumber(numbering.spent);
      throw error;
    }
    if (numbering.spent) await this.linkDraftNumber(id, numbering.spent);
    return validated;
  }

  /** Gates, numbering and `validated` for a draft that bills no order lines. */
  private async validateDraft(
    id: number,
    draft: Awaited<ReturnType<InvoiceFlowService['getInvoice']>>,
  ) {
    let invoice = draft;
    await this.assertDraftNumberable(id, invoice);
    if (!invoice.invoice_number) {
      const spent = await this.takeDraftNumber(invoice);
      try {
        invoice = await this.prisma.invoices.update({
          where: { id },
          data: {
            invoice_number: spent.assigned.invoice_number,
            resolution_id: spent.assigned.resolution_id,
          },
          include: INVOICE_INCLUDE,
        });
      } catch (error) {
        // R5 · El número quedó confirmado pero el borrador no lo recibió.
        await this.releaseDraftNumber(spent);
        throw error;
      }
      await this.linkDraftNumber(id, spent);
    }
    return this.markDraftValidated(id, invoice);
  }

  /** Every gate that must pass before a consecutive is spent. Read-only. */
  private async assertDraftNumberable(
    id: number,
    invoice: Awaited<ReturnType<InvoiceFlowService['getInvoice']>>,
  ): Promise<void> {
    // Tres lecturas independientes: arrancan juntas y se juzgan en orden.
    const order_paid = startRead(() => this.assertOrderPaidForEmission(invoice));
    const period_open = startRead(() =>
      this.assertFiscalPeriodOpen(
        invoice.accounting_entity_id,
        invoice.issue_date,
        'validate',
        Number(invoice.organization_id),
      ),
    );
    // QUI-680: `validate()` puede numerar un borrador sin número (más abajo),
    // y un consecutivo gastado no se devuelve. Un borrador creado antes de
    // bajar a un plan sin FE no puede gastarlo: el plan se juzga antes.
    await this.planEmissionGate?.assertIncludes(
      'invoicing',
      {
        organization_id: invoice.organization_id,
        store_id: invoice.store_id,
      },
      { document: emissionDocumentFor(invoice.invoice_type) },
    );
    await order_paid;
    await period_open;

    if (!invoice.invoice_items || invoice.invoice_items.length === 0) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_VALIDATE_001,
        'La factura no tiene ninguna línea. Agrega al menos un producto o servicio antes de validarla.',
      );
    }

    // B.1 (F-027/F-023) — PUERTA ARITMÉTICA PRE-NUMERACIÓN. El prevalidador
    // (ERR-02) corre DESPUÉS de tomar el número —la resolución se mide contra
    // el número—, así que lo que él bloquee ya gastó consecutivo. Esta puerta
    // juzga ANTES de numerar los dos borradores que el prevalidador no puede
    // ver: el huérfano sin filas de impuesto (crash entre los dos pasos de
    // escritura) y el pre-fix con residuo (aritmética de la regla anterior).
    this.assertDraftArithmeticClosable(invoice);

    // QUI-1161 — LÍNEA EN $0, TAMBIÉN ANTES DE NUMERAR. La DIAN la rechaza
    // (FAW01) y el prevalidador completo la ve sólo después de tomar el
    // consecutivo. No depende del número, así que se juzga acá.
    this.assertNoZeroValueLines(invoice);

    // PUERTA DE IDENTIDAD FISCAL DEL ADQUIRIENTE.
    //
    // Hasta acá `validate()` sólo contaba ítems: el módulo entero no tenía UNA
    // sola verificación del adquiriente, y los huecos los tapaban los builders
    // inventando `Consumidor Final` / `222222222222` / `Bogotá`. Eso no produce
    // un error, produce un documento legalmente emitido que declara datos que
    // nadie verificó.
    //
    // Se corta acá y no en `send()` porque `validated` es el último estado en
    // que el documento todavía se puede corregir sin nota. Los avisos NO
    // bloquean: son ausencias que hacen al documento decir menos, no decir algo
    // falso (ver la regla de severidad del validador).
    const identity = this.acquirerIdentity.validate(
      this.buildAcquirerIdentityInput(invoice),
    );

    if (!identity.emittable) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_VALIDATE_001,
        `No se puede validar el documento: ${identity.blockers[0].problem} ${identity.blockers[0].fix}`,
        {
          blockers: identity.blockers,
          warnings: identity.warnings,
        },
      );
    }

    for (const warning of identity.warnings) {
      this.logger.warn(
        `Invoice #${id} — ${warning.code} (${warning.field}): ${warning.problem}`,
      );
    }

    // Legacy numberless notes must be source-resolvable before consuming a new
    // consecutive. The balance service owns persisted-source reconstruction;
    // it caps credit notes and validates debit-note source precision without a cap.
    if (
      !invoice.invoice_number &&
      (invoice.invoice_type === 'credit_note' || invoice.invoice_type === 'debit_note')
    ) {
      await this.creditNoteBalance.assertNoteBeforeNumbering(id);
    }
  }

  // A.1 CP-facturacion-fixes — THE numbering point. Numberless drafts (automatic
  // order-driven creation) get their consecutive HERE: after the cheap gates
  // (period, lines, identity) and before fiscal prevalidation, which measures the
  // range against the number. Already-numbered documents (manual create, re-validate)
  // keep theirs. Abandoned drafts never reach this line, so they burn nothing.
  private async takeDraftNumber(
    invoice: Awaited<ReturnType<InvoiceFlowService['getInvoice']>>,
  ) {
    // Same mapping as `InvoicingService.toFiscalDocumentType` (kept local to
    // avoid a service cycle): numberless drafts are order-driven sales invoices,
    // but the line must stay correct if another type ever arrives numberless.
    const document_type =
      invoice.invoice_type === 'purchase_invoice'
        ? 'support_document'
        : invoice.invoice_type === 'export_invoice'
          ? 'sales_invoice'
          : invoice.invoice_type;
    const assigned = await this.invoice_number_generator.generateNextNumber({
      document_type,
      accounting_entity_id: invoice.accounting_entity_id,
      // F8 · la tienda de la FACTURA, no la de la petición: en modo
      // organización la resolución se elige por la tienda que emite.
      store_id: invoice.store_id,
    });
    return {
      assigned,
      owner: {
        organization_id: invoice.organization_id,
        accounting_entity_id: invoice.accounting_entity_id,
        store_id: invoice.store_id ?? null,
        document_type,
      },
    };
  }

  private async releaseDraftNumber(
    spent: Awaited<ReturnType<InvoiceFlowService['takeDraftNumber']>>,
  ): Promise<void> {
    await this.invoice_number_generator.releaseAfterFailedCreation?.(
      spent.assigned,
      spent.owner,
    );
  }

  private async linkDraftNumber(
    id: number,
    spent: Awaited<ReturnType<InvoiceFlowService['takeDraftNumber']>>,
  ): Promise<void> {
    await this.invoice_number_generator.linkRecycled?.(spent.assigned, id);
    this.logger.log(
      `Invoice #${id} numbered ${spent.assigned.invoice_number} at validate (A.1 deferred numbering)`,
    );
  }

  /**
   * QUI-1451 · Un borrador de antes del cambio al modo de la organización se
   * emite con la numeración que ahora es de ella: pasa a su entidad en la misma
   * escritura que lo valida, y así su impuesto y su asiento quedan donde se
   * declaran. Una nota se queda con su factura, y un borrador cuyo pedido ya se
   * cobró se queda donde ese cobro acreditó la cartera. La numeración ya leída dice si
   * cambió de dueño, sin una consulta más en el caso normal.
   */
  private async draftEntityChange(
    invoice: Awaited<ReturnType<InvoiceFlowService['getInvoice']>>,
  ): Promise<{ accounting_entity_id?: number }> {
    const owner = invoice.resolution?.accounting_entity_id;
    if (
      !owner ||
      !invoice.accounting_entity_id ||
      owner === invoice.accounting_entity_id ||
      invoice.related_invoice_id != null
    ) {
      return {};
    }
    const current = await currentFiscalEntityId(
      this.prisma.withoutScope(),
      invoice,
    );
    if (current !== owner) return {};
    const collected_in =
      invoice.order_id != null
        ? await orderCollectionEntityId(this.prisma.withoutScope(), {
            organization_id: Number(invoice.organization_id),
            order_id: invoice.order_id,
            financial_account_id: invoice.financial_account_id,
          })
        : undefined;
    return collected_in === invoice.accounting_entity_id
      ? {}
      : { accounting_entity_id: owner };
  }

  /** Fiscal prevalidation of a numbered draft and its step to `validated`. */
  private async markDraftValidated(
    id: number,
    invoice: Awaited<ReturnType<InvoiceFlowService['getInvoice']>>,
    order_tx?: Prisma.TransactionClient,
    /** Prevalidación de ESTE mismo `invoice` ya arrancada por el llamador. */
    prevalidation?: Promise<FiscalDocumentReport | null>,
  ) {
    // PREVALIDACIÓN FISCAL — la segunda mitad de la misma puerta.
    //
    // La identidad juzga a QUIÉN se le factura; esto juzga QUÉ se declara: que
    // las cuentas cuadren como las recompone la DIAN (FAU14, TaxSubtotal,
    // PayableAmount), que la resolución respalde el consecutivo y que la ClTec
    // esté completa. Va DESPUÉS de la identidad a propósito: un adquiriente sin
    // identificar es el defecto más barato de corregir de los dos.
    //
    // Y va acá y no en `send()` porque después de `send()` el consecutivo ya se
    // gastó: el 14/08/2026 una ClTec de 38 caracteres hizo rechazar una factura
    // real y quemó un consecutivo autorizado que no se recupera.
    await this.assertFiscalDocumentEmittable(invoice, { prevalidation });

    const moved = await this.draftEntityChange(invoice);
    const updated = invoice.invoice_type === 'credit_note' || invoice.invoice_type === 'debit_note'
      ? await this.creditNoteBalance.reserveValidation(id, INVOICE_INCLUDE)
      : await (order_tx ?? this.prisma).invoices.update({
          where: { id },
          data: { status: 'validated', ...moved },
          include: INVOICE_INCLUDE,
        });

    this.logger.log(`Invoice #${id} (${updated.invoice_number}) validated`);
    return updated;
  }

  /**
   * Qué le falta a este documento para poder emitirse — SIN cambiar nada.
   *
   * Existe para que el usuario vea el problema mientras todavía está en el
   * formulario, en vez de descubrirlo al pulsar «Validar» o, peor, en el
   * rechazo de la DIAN. Es exactamente el mismo veredicto que aplica
   * `validate()`, producido por el mismo validador: una segunda lista de
   * requisitos escrita aparte se desincroniza el primer día.
   */
  async getEmitReadiness(
    id: number,
    /** Lo que ACABA de devolver `validate(id)`, para no leerlo otra vez. */
    just_validated?: Awaited<ReturnType<InvoiceFlowService['validate']>>,
  ): Promise<EmitReadinessReport> {
    const invoice =
      just_validated?.id === id ? just_validated : await this.getInvoice(id);
    const customer_id: number | null =
      invoice.customer_id != null ? Number(invoice.customer_id) : null;
    // MISMA decoración y MISMO bloque del emisor que `validate-draft`: la
    // factura persistida y el borrador tienen que decir lo mismo.
    const identity = this.decorateIdentityReport(
      this.acquirerIdentity.validate(this.buildAcquirerIdentityInput(invoice)),
      customer_id,
    );
    // Documento, emisor y saldo se leen a la vez y se juzgan en orden. El
    // emisor solo se consulta si el tipo se emite a la DIAN, como siempre.
    const issuer_readiness = this.resolveFiscalDocumentType(invoice)
      ? startRead(() => this.collectIssuerReadiness(invoice))
      : undefined;
    const pending_balance = startRead(() =>
      this.resolveUnpaidOrderBalance(invoice),
    );
    const raw_fiscal_document =
      await this.runFiscalDocumentPrevalidation(invoice);
    const fiscal_document = raw_fiscal_document
      ? this.decorateFiscalDocumentReport(raw_fiscal_document)
      : null;
    const issuer = fiscal_document
      ? await this.collectDraftIssuerFindings(
          invoice,
          fiscal_document,
          issuer_readiness,
        )
      : [];
    const unpaid_balance = await pending_balance;
    const findings: EmitReadinessFinding[] = [
      ...identity.findings,
      ...(fiscal_document?.findings ?? []),
      ...issuer,
      ...(unpaid_balance !== null
        ? [
            {
              code: 'ORDER_UNPAID',
              severity: 'blocker' as const,
              field: 'order.remaining_balance',
              problem: `La orden tiene saldo pendiente de ${unpaid_balance}.`,
              fix: 'Registra el pago de la orden antes de emitir la factura, o márcala como venta a crédito.',
              target: 'config' as const,
            },
          ]
        : []),
    ];
    const blockers = findings.filter((f) => f.severity === 'blocker');
    const warnings = findings.filter((f) => f.severity === 'warning');

    return {
      // Los campos de identidad siguen aplanados en la raíz: es el contrato que
      // ya consume el formulario y romperlo no aporta nada.
      ...identity,
      // `emittable` es el AND de TODAS las fuentes (identidad, documento fiscal
      // y emisor), y las listas aplanadas se unen por la misma razón: «no se
      // puede emitir» con la lista vacía es la desincronización que este
      // endpoint existe para evitar. `identity` y `fiscal_document` se conservan
      // intactos para quien necesite distinguir la puerta de origen.
      emittable: blockers.length === 0,
      findings,
      blockers,
      warnings,
      identity,
      fiscal_document,
      invoice_id: invoice.id,
      invoice_number: invoice.invoice_number,
      status: invoice.status,
      has_items: (invoice.invoice_items?.length ?? 0) > 0,
      valid_transitions: this.getValidTransitions(invoice.status),
      discard_route: resolveDiscardRoute(invoice),
    };
  }

  /**
   * LO MISMO, PERO ANTES DE QUE EXISTA LA FACTURA.
   *
   * `getEmitReadiness` sólo se puede consultar sobre una fila ya escrita, y en
   * el carril avanzado esa fila NACE con su consecutivo autorizado puesto
   * (`InvoicingService.create` llama a `generateNextNumber` justo antes del
   * INSERT). Consecuencia: hasta acá, la única forma de saber si un documento
   * iba a poder emitirse era crearlo — y si no podía, el número ya estaba
   * gastado y Vendix no tiene forma de explicarle a la DIAN un hueco de
   * numeración.
   *
   * Esta puerta juzga una PROYECCIÓN en memoria del documento —la que arma
   * `InvoicingService.buildDraftProjection` a partir del mismo DTO que crearía
   * la factura— con los MISMOS dos validadores y los MISMOS constructores de
   * entrada (`buildAcquirerIdentityInput`, `buildFiscalDocumentInput`). Reusar
   * los constructores es el punto entero: una segunda lista de requisitos
   * escrita aparte se desincroniza el primer día y la pantalla acabaría
   * diciendo «todo listo» sobre algo que `validate()` rechaza un clic después.
   *
   * NO ESCRIBE NADA y NO NUMERA. El número que lleva la proyección es el que
   * `generateNextNumber` asignaría (`prefix` + siguiente cursor), calculado por
   * lectura: sirve para que la regla de rango del prevalidador tenga algo real
   * que medir, y se descarta con la proyección.
   *
   * ## Qué contesta (MOTOR ÚNICO de prevalidación)
   *
   * Las puertas de datos del request —periodo fiscal cerrado, aritmética que no
   * cuadra, perfil inactivo, régimen AIU contradictorio, cliente de otro
   * tenant— siguen lanzando `VendixHttpException` desde `buildDraftProjection`
   * con el mismo texto que «Crear factura». Esta puerta, cuando recibe la
   * función de proyección, ATRAPA esas excepciones y las traduce con
   * `exceptionToFinding` (código → campo, `target`, `cta`): el mensaje es el
   * real, la tabla sólo añade a dónde ir. Un error desconocido se relanza.
   *
   * Si la proyección tiene éxito se suma el bloque del emisor (configuración
   * DIAN, certificado, resolución vigente hoy, identidad fiscal, TRM) y lo que
   * la proyección recolectó (NIT/DV, producto en línea, retenciones).
   *
   * Los 400 de class-validator (forma del DTO) no pasan por aquí.
   */
  async getDraftEmitReadiness(
    source:
      | any
      | (() => Promise<{
          invoice: any;
          resolution_secret: StoredTechnicalKey | null;
          collected_findings?: EmitReadinessFinding[];
        }>),
    options: {
      /**
       * La fila de `invoice_resolutions` con sus DOS columnas de clave, tal
       * como salió de la base. Se recibe cruda y se abre ACÁ, con el mismo
       * vault que usa `revealResolutionTechnicalKey`, para que la ClTec en
       * claro no exista fuera de este servicio ni pase por el controlador.
       * `null` cuando no hay resolución que respalde el documento.
       *
       * Se ignora cuando `source` es la función de proyección: ella la trae.
       */
      resolution_secret?: StoredTechnicalKey | null;
      /** Hallazgos ya recolectados por la proyección (Hueco 3). */
      collected_findings?: EmitReadinessFinding[];
    } = {},
  ): Promise<DraftEmitReadinessReport> {
    // MOTOR ÚNICO. `source` puede ser el borrador ya proyectado o la función que
    // lo proyecta. Con la función, un rechazo de las puertas de datos
    // (`INVOICING_CALC_*`, `INVOICING_AIU_*`, período cerrado...) NO se lanza:
    // se convierte en el hallazgo que la pantalla sabe pintar y lleva al campo.
    // Un error desconocido se relanza: un 500 real no es un requisito.
    let invoice: any = source;
    let resolution_secret = options.resolution_secret ?? null;
    let collected = options.collected_findings ?? [];
    if (typeof source === 'function') {
      try {
        const projection = await source();
        invoice = projection.invoice;
        resolution_secret = projection.resolution_secret;
        collected = projection.collected_findings ?? [];
      } catch (error) {
        const finding = exceptionToFinding(error);
        if (!finding) throw error;
        return this.buildProjectionFailureVerdict(finding);
      }
    }

    const customer_id: number | null =
      invoice.customer_id != null ? Number(invoice.customer_id) : null;

    const raw_identity = this.acquirerIdentity.validate(
      this.buildAcquirerIdentityInput(invoice),
    );
    // Por la BÓVEDA, no por la columna plana: mismo motivo que en
    // `revealResolutionTechnicalKey`. Validar una clave distinta de la que se
    // va a hashear es lo que dejó pasar la ClTec de 38 caracteres.
    const raw_fiscal_document = await this.runFiscalDocumentPrevalidation(
      invoice,
      undefined,
      this.technicalKeyVault.reveal(resolution_secret),
    );

    // Destino de cada hallazgo. Los de identidad se corrigen en la FICHA cuando
    // la factura la trae (`resolveAcquirerIdentity` le da prioridad), y en el
    // formulario cuando no.
    const identity = this.decorateIdentityReport(raw_identity, customer_id);
    const fiscal_document = raw_fiscal_document
      ? this.decorateFiscalDocumentReport(raw_fiscal_document)
      : null;

    const extra: EmitReadinessFinding[] = [...collected];
    if (fiscal_document) {
      // Sin `fiscal_document` el tipo no se emite a la DIAN: no hay emisor,
      // resolución ni TRM que juzgar.
      const issuer = await this.collectDraftIssuerFindings(
        invoice,
        fiscal_document,
      );
      extra.push(...issuer);
    }

    const findings: EmitReadinessFinding[] = [
      ...identity.findings,
      ...(fiscal_document?.findings ?? []),
      ...extra,
    ];
    const blockers = findings.filter((f) => f.severity === 'blocker');
    const warnings = findings.filter((f) => f.severity === 'warning');

    const verdict: EmitReadinessVerdict = {
      // MISMO AND que `getEmitReadiness`, más lo recolectado. Un `emittable` que
      // mirara una sola puerta dejaría al usuario con «no se puede emitir» y la
      // lista vacía.
      emittable: blockers.length === 0,
      findings,
      blockers,
      warnings,
      has_items: (invoice.invoice_items?.length ?? 0) > 0,
      identity,
      fiscal_document,
    };

    return verdict;
  }

  /**
   * Veredicto cuando la PROYECCIÓN misma no se pudo armar. No hay documento que
   * pasar por los validadores, así que `identity` va vacío y `fiscal_document`
   * `null`; lo único que dice el veredicto es el bloqueante.
   */
  private buildProjectionFailureVerdict(
    finding: EmitReadinessFinding,
  ): DraftEmitReadinessReport {
    const blockers = [finding];
    return {
      emittable: false,
      findings: [finding],
      blockers,
      warnings: [],
      has_items: false,
      identity: {
        emittable: true,
        mode: 'final_consumer',
        findings: [],
        blockers: [],
        warnings: [],
        normalized: null,
      },
      fiscal_document: null,
    };
  }

  private decorateIdentityReport<
    R extends {
      findings: any[];
      blockers: any[];
      warnings: any[];
    },
  >(report: R, customer_id: number | null): R {
    const decorate = (finding: any): EmitReadinessFinding =>
      customer_id != null
        ? {
            ...finding,
            target: 'config',
            cta: EMIT_READINESS_CTA.customer(customer_id),
            details: { ...(finding.details ?? {}), customer_id },
          }
        : { ...finding, target: 'form' };
    return {
      ...report,
      findings: report.findings.map(decorate),
      blockers: report.blockers.map(decorate),
      warnings: report.warnings.map(decorate),
    };
  }

  private decorateFiscalDocumentReport<
    R extends {
      findings: any[];
      blockers: any[];
      warnings: any[];
    },
  >(report: R): R {
    // Numeración y clave técnica se corrigen en la configuración de
    // resoluciones; contenido y aritmética, en el formulario.
    const decorate = (finding: any): EmitReadinessFinding =>
      finding.category === 'resolution' || finding.category === 'technical_key'
        ? {
            ...finding,
            target: 'config',
            cta: EMIT_READINESS_CTA.resolutions,
          }
        : { ...finding, target: 'form' };
    return {
      ...report,
      findings: report.findings.map(decorate),
      blockers: report.blockers.map(decorate),
      warnings: report.warnings.map(decorate),
    };
  }

  private async collectIssuerReadiness(
    invoice: any,
  ): Promise<EmitReadinessFinding[]> {
    if (!this.fiscalReadiness || !invoice.accounting_entity_id) return [];
    return this.fiscalReadiness.collectIssuerReadiness({
      organization_id: invoice.organization_id,
      store_id: invoice.store_id ?? null,
      accounting_entity_id: invoice.accounting_entity_id,
      configuration_type: this.configurationType(invoice.invoice_type),
      document_type: invoice.fiscal_document_type,
    });
  }

  /**
   * BLOQUE DEL EMISOR de `validate-draft`: lo que hoy sólo se descubría en
   * `send()`. Sólo base de datos y configuración local — nada de red.
   *
   * - Configuración DIAN, certificado, habilitación e identidad fiscal del
   *   emisor: `FiscalProductionReadinessService.collectIssuerReadiness`.
   * - Resolución vigente HOY, rango y prefijo: la variante no-throw de
   *   `resolveInvoiceControl`, que `send()` ejecuta (salvo documento soporte,
   *   que no cuelga de una resolución DIAN).
   * - TRM: la misma regla que `buildExchangeRateDeclaration`.
   *
   * Si el prevalidador del documento ya reportó un bloqueante de numeración, se
   * omiten los hallazgos de `resolution*` del emisor: dirían lo mismo dos veces.
   */
  private async collectDraftIssuerFindings(
    invoice: any,
    fiscal_document: { blockers: Array<{ category?: string }> },
    /** Lectura del emisor ya arrancada por el llamador. */
    issuer_readiness?: Promise<EmitReadinessFinding[]>,
  ): Promise<EmitReadinessFinding[]> {
    const out: EmitReadinessFinding[] = [
      ...(await (issuer_readiness ?? this.collectIssuerReadiness(invoice))),
    ];

    if (this.requiresInvoiceControl(invoice.invoice_type)) {
      const control = tryResolveInvoiceControl(
        invoice.resolution,
        'America/Bogota',
        new Date(),
        {
          resolution_id: invoice.resolution?.id ?? undefined,
          document_type: invoice.invoice_type,
        },
      );
      if (control.error) {
        const finding = exceptionToFinding(control.error);
        if (!finding) throw control.error;
        out.push(finding);
      }
    }

    try {
      this.buildExchangeRateDeclaration(invoice);
    } catch (error) {
      const finding = exceptionToFinding(error);
      if (!finding) throw error;
      out.push(finding);
    }

    const numbering_already_reported = fiscal_document.blockers.some(
      (b) => b.category === 'resolution',
    );
    const deduped = out.filter(
      (f) =>
        !(numbering_already_reported && (f.field ?? '').startsWith('resolution')),
    );
    // La misma causa puede llegar por dos caminos (readiness y control).
    const seen = new Set<string>();
    return deduped.filter((f) => {
      const key = `${f.code}|${f.field ?? ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /**
   * ÚNICO PUNTO DE ESTE ARCHIVO DONDE LA ClTec ENTRA EN MEMORIA.
   *
   * `INVOICE_INCLUDE` ya NO la trae: publicarla en toda respuesta de facturación
   * la ponía en el navegador, y con la 14.ª entrada del hash del CUFE en la mano
   * se puede recomputar el fiscal key de cualquier documento emitido bajo esa
   * resolución. Pero el emisor sí la necesita —sin ella no hay CUFE—, así que en
   * vez de arrastrarla «por si acaso» se lee AQUÍ, donde se usa, y sólo con las
   * dos columnas que el vault necesita para abrirla.
   *
   * SE LEE POR LA FACTURA, NO POR `invoice_resolutions` DIRECTAMENTE, y eso es
   * deliberado: `invoices` es store-scoped y `invoice_resolutions` es
   * fiscal-entity-scoped, dos filtros de tenant DISTINTOS. Consultando por el
   * mismo `where: { id }` y el mismo accessor con el que ya se cargó el
   * documento, la fila que devuelve esta lectura es por construcción la misma
   * resolución que `resolveInvoiceControl` va a declarar. Preguntarle a la otra
   * tabla abriría la posibilidad de que un scope resolviera y el otro no, y una
   * ClTec `null` donde había una produce un CUFE mal calculado — el fallo del
   * 14/08/2026, que quema un consecutivo autorizado irrecuperable.
   *
   * NUNCA se registra el valor: los diagnósticos de este dominio reportan su
   * LONGITUD (ver `assertTechnicalKeyShape` y el rechazo de
   * `dian-direct.provider.ts`), nunca el secreto.
   *
   * @returns la ClTec en claro, o `null` si el documento no cuelga de una
   *   resolución o la resolución no tiene clave. `null` NO se disfraza de cadena
   *   vacía: quien la exige tiene que poder distinguir «no hay» de «hay pero
   *   está mal formada».
   */
  private async revealResolutionTechnicalKey(
    invoice_id: number,
  ): Promise<string | null> {
    const row = await this.prisma.invoices.findFirst({
      where: { id: invoice_id },
      select: {
        resolution: {
          select: {
            // Sólo las dos que el vault abre. La huella NO se lee: no sirve para
            // revelar y su única función es la correlación entre filas, que vive
            // en `fiscal-production-readiness.service.ts`.
            technical_key: true,
            technical_key_encrypted: true,
          },
        },
      },
    });

    // Por el vault, no por la columna: la copia cifrada es la que se escribe
    // hoy, y el emisor tiene que hashear la MISMA clave que el prevalidador
    // juzgó. Leer una y hashear la otra es el desajuste que rechazó una factura
    // en producción.
    return this.technicalKeyVault.reveal(row?.resolution);
  }

  /**
   * Corre el prevalidador fiscal sobre una factura ya cargada con
   * `INVOICE_INCLUDE`. Devuelve `null` cuando el `invoice_type` no tiene
   * traducción a documento fiscal: no hay nada que prevalidar contra la DIAN, y
   * dejar escapar el `Error` de `toFiscalDocumentType` lo degradaría a un
   * `SYS_INTERNAL_001` ("Error interno del servidor") delante del comerciante.
   */
  private async runFiscalDocumentPrevalidation(
    invoice: any,
    /**
     * Ver {@link FiscalDocumentValidationInput.signing_date}. `undefined` en
     * todo llamador salvo el reenvío de un `rejected` en `send()`.
     */
    signing_date?: Date | null,
    /**
     * ClTec YA revelada por el llamador. Sólo la aporta la puerta del borrador
     * (`getDraftEmitReadiness`), porque su documento todavía no tiene fila y
     * `revealResolutionTechnicalKey` lee POR `invoice.id`. Se distingue
     * `undefined` («no la aportó, léela») de `null` («la busqué y no hay»):
     * colapsar los dos haría que un borrador sin clave cayera a la lectura por
     * id, encontrara `null` de todos modos y ocultara que el llamador ya lo
     * sabía.
     */
    revealed_technical_key?: string | null,
  ): Promise<FiscalDocumentReport | null> {
    const document_type = this.resolveFiscalDocumentType(invoice);
    if (!document_type) return null;

    // Tres lecturas independientes: zona horaria, unidades y ClTec.
    const pending_unit_codes = startRead(() =>
      this.resolveLineUnitCodes(invoice.invoice_items || []),
    );
    const pending_technical_key = startRead(() =>
      revealed_technical_key !== undefined
        ? revealed_technical_key
        : this.revealResolutionTechnicalKey(invoice.id),
    );
    const timezone = await this.resolveTimezone(invoice);
    // MISMO resolutor de unidades que `send()`. Si el prevalidador juzgara una
    // unidad distinta de la que se va a emitir, aprobaría documentos que la
    // DIAN rechaza y al revés.
    const unit_code_by_item = await pending_unit_codes;
    // La ClTec ya no viaja en `INVOICE_INCLUDE` (ver `RESOLUTION_PUBLIC_SELECT`).
    // El prevalidador la exige: su regla `technical_key` es la que atrapó la
    // clave de 38 caracteres antes de gastar el consecutivo, y sin cargarla acá
    // esa regla se apagaría en silencio contra un `undefined` — el peor de los
    // desenlaces, porque el documento pasaría la puerta y lo rechazaría la DIAN.
    const technical_key = await pending_technical_key;

    return this.fiscalDocument.validate(
      this.buildFiscalDocumentInput(
        invoice,
        document_type,
        timezone,
        unit_code_by_item,
        technical_key,
        signing_date,
      ),
    );
  }

  /**
   * Prevalidación como PUERTA: el mismo informe, pero lanzando.
   *
   * Los avisos no bloquean —son ausencias que hacen al documento decir menos,
   * no decir algo falso— pero sí se registran: son la lista de lo que hoy se
   * emite a medias.
   */
  /**
   * Plazo, en horas, dentro del cual un documento ya rechazado se puede volver
   * a transmitir con su fecha original.
   *
   * POR QUÉ 48: es el plazo de transmisión que fija la DIAN para la factura
   * electrónica de venta (Res. 000042/2020, art. 22). Pasado ese punto el
   * documento no se rechaza por la fecha de firma —hoy firma con la suya— sino
   * por llegar fuera de término, y ese rechazo cuesta el consecutivo otra vez.
   * Cortar acá es recuperable; que lo corte la DIAN no lo es.
   */
  private static readonly RESEND_WINDOW_HOURS = 48;

  /**
   * Compuerta de reenvío: el documento todavía está dentro del plazo.
   *
   * Se juzga contra el MISMO instante que va a viajar en el XML y que el
   * firmante va a estampar —`cbc:IssueDate` + `cbc:IssueTime`, armados con los
   * mismos dos helpers que alimentan `provider_data`—, no contra `created_at`
   * ni contra la fecha suelta. Cualquier otro reloj volvería a abrir la grieta
   * que este cambio cierra: dos partes del envío juzgando hechos distintos.
   *
   * NO aplica al primer envío. Ahí el documento nunca ha gastado el consecutivo
   * ante la DIAN y bloquearlo cambiaría un flujo vivo; el reenvío, en cambio,
   * ya viene de un rechazo y es el único camino donde un segundo fallo deja un
   * hueco irrecuperable en la numeración autorizada.
   */
  private async assertResendWindowOpen(invoice: any): Promise<void> {
    const timezone = await this.resolveTimezone(invoice);
    const issue_day = this.formatIssueDate(invoice.issue_date, timezone);
    const issue_time = this.formatIssueTime(
      invoice.issue_date,
      timezone,
      invoice.created_at,
    );
    const instant = new Date(`${issue_day}T${issue_time}`);
    // Fecha ilegible: no se inventa un bloqueo. La prevalidación que sigue —y
    // el esquema del propio XML— tienen mejor información para decidir.
    if (Number.isNaN(instant.getTime())) return;

    const elapsed_hours = (Date.now() - instant.getTime()) / (60 * 60 * 1000);
    if (elapsed_hours <= InvoiceFlowService.RESEND_WINDOW_HOURS) return;

    throw new VendixHttpException(
      ErrorCodes.INVOICING_PREVALIDATION_004,
      `No se puede reenviar el documento: fue generado el ${issue_day} y ya ` +
        `pasaron ${Math.floor(elapsed_hours)} horas, más de las ` +
        `${InvoiceFlowService.RESEND_WINDOW_HOURS} que la DIAN da para ` +
        `transmitirlo. Reenviarlo con esa fecha lo haría rechazar por llegar ` +
        `fuera de término y gastaría el consecutivo una segunda vez. ` +
        (invoice.invoice_type === 'support_document'
          ? `Corrígelo con la fecha de hoy y vuelve a enviarlo: conserva su número.`
          : `Anúlalo y emite uno nuevo con la fecha de hoy.`),
      {
        invoice_id: invoice.id,
        invoice_number: invoice.invoice_number,
        issue_date: issue_day,
        elapsed_hours: Math.floor(elapsed_hours),
        window_hours: InvoiceFlowService.RESEND_WINDOW_HOURS,
        timezone,
      },
    );
  }

  private async assertFiscalDocumentEmittable(
    invoice: any,
    options?: {
      /**
       * Ver {@link FiscalDocumentValidationInput.signing_date}. Sólo lo pasa
       * `send()`, con `new Date()`, al revalidar un reenvío `rejected`.
       */
      signing_date?: Date | null;
      /**
       * Verbo del mensaje de error («validar» por defecto). `send()` pasa
       * «reenviar» para que el cajero no lea «no se puede validar» sobre un
       * documento que ya está `rejected` y validado hace rato.
       */
      action_label?: string;
      /**
       * `true` SÓLO cuando `send()` revalida un reenvío `rejected` (ver su
       * único call site). Existe porque el `fix` genérico de `FAD09e`
       * (`ISSUE_DATE_AFTER_SIGNING_DATE`) le dice al operador «actualiza la
       * fecha de emisión en {SCREEN_DOCUMENT_HEADER}» — instrucción correcta
       * cuando `validate()` la lanza sobre un `draft` editable, pero
       * IRREALIZABLE aquí: `InvoicingService.update()` rechaza cualquier
       * factura que no esté en `draft`, y `VALID_TRANSITIONS.rejected` no
       * contempla volver a `draft`. Sin este flag el operador recibía una
       * orden que no podía ejecutar y el documento quedaba varado.
       */
      is_resend?: boolean;
      /** Informe de este mismo documento ya en curso; sin él se corre acá. */
      prevalidation?: Promise<FiscalDocumentReport | null>;
    },
  ): Promise<void> {
    const report = await (options?.prevalidation ??
      this.runFiscalDocumentPrevalidation(invoice, options?.signing_date));
    if (!report) return;

    if (!report.emittable) {
      const blocker = this.pickLeadingBlocker(report.blockers);
      const error_code =
        InvoiceFlowService.PREVALIDATION_ERROR_CODES[blocker.category];
      const action = options?.action_label ?? 'validar';
      // Ver el docblock de `options.is_resend`: el texto genérico de
      // `fiscal-document.validator.ts` no cambia (sigue sirviendo a
      // `validate()` sobre un `draft`), sólo se sustituye lo que se le
      // muestra al operador en ESTE camino, donde esa instrucción es
      // imposible de seguir. El consecutivo ya se pierde en los dos caminos
      // (reenvío rechazado de nuevo, o anulación) — anular es el que además
      // deja al operador con un camino real hacia adelante.
      const fix =
        options?.is_resend && blocker.code === 'ISSUE_DATE_AFTER_SIGNING_DATE'
          ? invoice.invoice_type === 'support_document'
            ? 'Corrige el documento con la fecha de hoy y vuelve a enviarlo: conserva su número.'
            : 'Este documento ya fue rechazado por la DIAN y su fecha de emisión ya no se puede editar. Anúlalo y emite uno nuevo con la fecha de hoy.'
          : blocker.fix;

      throw new VendixHttpException(
        error_code,
        `No se puede ${action} el documento: ${blocker.problem} ${fix}`,
        {
          invoice_id: invoice.id,
          document_type: report.document_type,
          blockers: report.blockers,
          warnings: report.warnings,
          // Los importes que el XML REALMENTE va a declarar. Sin ellos, un
          // descuadre obliga a reconstruir a mano la aritmética del emisor.
          computed: report.computed,
        },
      );
    }

    for (const warning of report.warnings) {
      this.logger.warn(
        `Invoice #${invoice.id} — ${warning.code} (${warning.field}): ${warning.problem}`,
      );
    }
  }

  /**
   * QUI-1161 — una línea en $0 no llega a numerarse.
   *
   * La DIAN rechaza (FAW01) la línea de valor cero sin precio de referencia, y
   * el prevalidador completo (`assertFiscalDocumentEmittable`) corre DESPUÉS de
   * tomar el consecutivo: lo que él bloquee ya gastó número. Esta puerta juzga
   * esa única regla antes, con el MISMO validador y las MISMAS líneas que se
   * van a emitir (`fiscalLineInputs`), y lanza el mismo código de contenido
   * (`INVOICING_PREVALIDATION_004`) con el hallazgo completo en `blockers`.
   *
   * La unidad de medida no interviene en el importe, por eso no se resuelve
   * acá: ahorrar esa consulta es lo que permite correr la puerta tan temprano.
   */
  private assertNoZeroValueLines(invoice: any): void {
    const document_type = this.resolveFiscalDocumentType(invoice);
    if (!document_type || !judgesZeroValueLines(document_type)) return;

    const blockers = this.fiscalDocument.zeroValueLineFindings({
      document_type,
      items: this.fiscalLineInputs(invoice, new Map()),
    });
    if (blockers.length === 0) return;

    const [leading] = blockers;
    throw new VendixHttpException(
      InvoiceFlowService.PREVALIDATION_ERROR_CODES[leading.category],
      `No se puede validar el documento: ${leading.problem} ${leading.fix}`,
      {
        invoice_id: invoice.id,
        document_type,
        blockers,
        warnings: [],
      },
    );
  }

  /** El bloqueante que redacta el mensaje (ver PREVALIDATION_CATEGORY_PRECEDENCE). */
  private pickLeadingBlocker(
    blockers: FiscalDocumentFinding[],
  ): FiscalDocumentFinding {
    for (const category of InvoiceFlowService.PREVALIDATION_CATEGORY_PRECEDENCE) {
      const match = blockers.find((finding) => finding.category === category);
      if (match) return match;
    }
    return blockers[0];
  }

  /**
   * `invoices.fiscal_document_type` manda; el `invoice_type` es el fallback
   * histórico (las filas anteriores a la columna no lo tienen). `null` = este
   * documento no se emite a la DIAN.
   */
  private resolveFiscalDocumentType(invoice: {
    fiscal_document_type?: string | null;
    invoice_type: string;
  }): FiscalDocumentType | null {
    if (
      invoice.fiscal_document_type &&
      isFiscalDocumentType(invoice.fiscal_document_type)
    ) {
      return invoice.fiscal_document_type;
    }
    try {
      return toFiscalDocumentType(invoice.invoice_type);
    } catch {
      return null;
    }
  }

  /**
   * Las líneas tal como se van a emitir, en el contrato del prevalidador.
   * Una sola traducción para el prevalidador completo y para la puerta previa
   * a la numeración (`assertNoZeroValueLines`): si cada una armara sus líneas,
   * podrían discrepar sobre qué línea vale cero.
   */
  private fiscalLineInputs(
    invoice: any,
    unit_code_by_item: Map<number, string>,
  ): NonNullable<FiscalDocumentValidationInput['items']> {
    // El validador tiene que juzgar la MISMA línea que se va a emitir. Si el
    // emisor despeja el precio de una línea inclusiva y el validador no, el
    // gate aprueba un documento distinto del que viaja —o bloquea uno sano— y
    // deja de ser una puerta.
    const inclusive_overrides = this.resolveInclusiveLineOverrides(invoice);

    return (invoice.invoice_items || []).map((item: any, index: number) => ({
      line_number: index + 1,
      description: item.description,
      quantity: item.quantity,
      unit_price:
        inclusive_overrides.get(item.id)?.unit_price ?? item.unit_price,
      discount_amount:
        inclusive_overrides.get(item.id)?.discount_amount ??
        item.discount_amount,
      tax_amount: item.tax_amount,
      price_unit_quantity: this.resolveEmittedPriceUnitQuantity(item),
      unit_code: item.unit_code ?? unit_code_by_item.get(item.id) ?? null,
      aiu_component: item.aiu_component ?? null,
    }));
  }

  /**
   * Traduce la fila persistida al contrato del prevalidador, con la MISMA
   * precedencia con la que `send()` arma `provider_data`.
   *
   * Dos cosas que NO son cosméticas:
   *
   * - `price_unit_quantity` se gatea igual que en `send()`: sólo viaja cuando la
   *   cantidad está en unidad mínima. Si la línea se vendió por presentación,
   *   `unit_price` ya es el precio del paquete y volver a dividir declararía un
   *   importe N veces menor — y el prevalidador vería un descuadre inventado.
   * - `unit_code` se deja en `null` cuando no hay ninguno, en vez de rellenarlo
   *   con `EA`: el validador distingue «no declara unidad» (aviso, el emisor
   *   caerá a `EA` y eso en una línea por pieza es correcto) de «declara una
   *   unidad que no existe» (bloqueante, se emitiría `EA` tapando metros).
   */
  private buildFiscalDocumentInput(
    invoice: any,
    document_type: FiscalDocumentType,
    timezone: string,
    unit_code_by_item: Map<number, string>,
    /**
     * ClTec EN CLARO, ya revelada por el vault. Llega como parámetro y no se
     * lee de `invoice.resolution` porque esa relación ya no la trae: se carga
     * aparte, en el punto de uso (`revealResolutionTechnicalKey`). Obligatorio
     * a propósito —sin valor por defecto— para que un llamador nuevo no pueda
     * omitirla y apagar la regla `technical_key` del prevalidador sin notarlo.
     */
    technical_key: string | null,
    /**
     * Instante de firma — SÓLO lo aporta `send()` al revalidar un reenvío
     * `rejected`, y con `new Date()` porque ahí «ahora» sí es el momento real
     * de la firma (ver {@link FiscalDocumentValidationInput.signing_date}).
     * `validate()` sigue sin pasarlo: la regla `FAD09e` se queda dormida ahí a
     * propósito.
     */
    signing_date?: Date | null,
  ): FiscalDocumentValidationInput {
    return {
      document_type,
      invoice_number: invoice.invoice_number,
      issue_date: invoice.issue_date,
      // Ver el docblock del parámetro `signing_date` de esta función: sin
      // esta línea el parámetro llegaba, pero el objeto que de verdad juzga
      // `FiscalDocumentValidator` nunca lo llevaba puesto, y `checkSigningDate`
      // se apagaba en silencio (`if (!signing_date || !issue_date) return [];`)
      // incluso en el único llamador que sí lo aporta.
      signing_date,
      timezone,
      currency: invoice.currency,
      operation_type: invoice.operation_type,
      subtotal_amount: invoice.subtotal_amount,
      discount_amount: invoice.discount_amount,
      tax_amount: invoice.tax_amount,
      withholding_amount: invoice.withholding_amount,
      total_amount: invoice.total_amount,
      items: this.fiscalLineInputs(invoice, unit_code_by_item),
      taxes: (invoice.invoice_taxes || []).map((tax: any) => ({
        tax_name: tax.tax_name,
        tax_type: tax.tax_type,
        tax_rate: tax.tax_rate,
        taxable_amount: tax.taxable_amount,
        tax_amount: tax.tax_amount,
      })),
      resolution: invoice.resolution
        ? {
            id: invoice.resolution.id,
            resolution_number: invoice.resolution.resolution_number,
            prefix: invoice.resolution.prefix,
            range_from: invoice.resolution.range_from,
            range_to: invoice.resolution.range_to,
            current_number: invoice.resolution.current_number,
            valid_from: invoice.resolution.valid_from,
            valid_to: invoice.resolution.valid_to,
            is_active: invoice.resolution.is_active,
            // La REVELADA por el vault, no `invoice.resolution.technical_key`:
            // esa propiedad ya no existe en el objeto cargado —
            // `RESOLUTION_PUBLIC_SELECT` la excluye a propósito para que el
            // secreto no viaje en ninguna respuesta— y leerla devuelve
            // `undefined`, con lo que la regla `technical_key` del prevalidador
            // bloqueaba TODA factura de venta con `TECHNICAL_KEY_REQUIRED`
            // aunque la resolución tuviera su clave de 40 hex bien guardada.
            technical_key,
          }
        : null,
    };
  }

  /**
   * Arma lo que el validador va a juzgar, con la MISMA precedencia con la que
   * `send()` arma `provider_data`: ficha viva del cliente → snapshot de la
   * factura → proveedor (documento soporte). Si el gate juzgara otros datos que
   * los que se emiten, aprobaría documentos que la DIAN rechaza y viceversa.
   *
   * ## De dónde sale `identification_mode`
   *
   * El validador lo exige sin valor por defecto, a propósito: es la pieza que
   * convierte al Consumidor Final en una decisión en vez de un fallback. Hoy la
   * factura no tiene columna donde declararlo, así que la decisión se deriva
   * acá, explícita y en un solo sitio: un documento SIN cliente asociado y SIN
   * identificación persistida es una venta de mostrador —el carril legítimo del
   * POS (§D del plan)—; cualquier otra cosa es nominativa y tiene que
   * identificar a su adquiriente.
   *
   * La derivación es correcta pero implícita: mientras el emisor no pueda
   * declarar el modo, no hay forma de distinguir «venta a consumidor final» de
   * «se me olvidó poner el cliente». Una columna `invoices.acquirer_mode`
   * cerraría esa ambigüedad; queda anotada, no adivinada.
   */
  private buildAcquirerIdentityInput(
    invoice: any,
  ): CustomerFiscalIdentityInput {
    // Fuente ÚNICA de identidad — la MISMA función que `send()` llama para
    // armar `provider_data.customer_*` (ver Step 8 más abajo), con los MISMOS
    // dos argumentos. Ver el JSDoc de `acquirer-identity.resolver.ts` para el
    // incidente que esto cierra: antes, `document_type`/`verification_digit`/
    // `email`/`phone`/`tax_regime`/`tax_responsibilities`/`person_type` sólo
    // tenían fallback al snapshot AQUÍ (en el validador) pero no en `send()`
    // (en la emisión) — así que el gate podía aprobar un documento con datos
    // que la transmisión real nunca llegaba a declarar.
    const identity: ResolvedAcquirerIdentity = resolveAcquirerIdentity({
      snapshot: invoice,
      customer: invoice.customer ?? undefined,
    });

    // El `supplier` (documento soporte / factura legacy sin `customer`) NO es
    // parte de la regla ficha↔snapshot que resuelve `resolveAcquirerIdentity`
    // —es una tercera fuente, histórica, y sólo aplica cuando ni la ficha ni
    // el snapshot dijeron nada— así que se aplica COMO CAPA ADICIONAL encima
    // del resultado ya resuelto, nunca dentro del resolver compartido.
    const document_type =
      identity.document_type_literal ?? invoice.supplier?.document_type ?? null;
    const document_number =
      identity.document_number ?? invoice.supplier?.tax_id ?? null;

    // El número oficial de Consumidor Final cuenta como «sin identificar» aun
    // cuando SÍ viaja un valor: desde que `InvoicingService.createFromOrder`
    // persiste la identidad resuelta por `resolveAcquirerRail`, una venta
    // anónima de mostrador guarda `customer_tax_id = '222222222222'` en vez de
    // dejarlo vacío — a propósito, para que `dian-direct.provider.ts` lo
    // reconozca como consumidor final en `send()`. Si aquí sólo se mirara
    // `!document_number`, esa misma venta llegaría en modo `nominative` y
    // `CustomerFiscalIdentityValidator` la bloquearía con
    // `IMPLICIT_FINAL_CONSUMER` — el documento se quedaría atascado en `draft`
    // por una identidad que en realidad SÍ es válida.
    const is_final_consumer_sentinel =
      onlyDigits(document_number) === DIAN_FINAL_CONSUMER_DOCUMENT_NUMBER;

    // El sentinel MANDA sobre `customer_id`. Una venta con alias crea una fila
    // de cliente por nombre (`POST /store/customers/resolve` con
    // `matched_by: 'name'`) que no trae documento, así que la orden llega con
    // `customer_id` poblado y `resolveAcquirerRail` resuelve consumidor final.
    // Si `customer_id` pudiera vetar al sentinel, esa venta caería en modo
    // `nominative` y `IMPLICIT_FINAL_CONSUMER` la bloquearía — con el
    // consecutivo ya tomado. Un cliente sin documento identificatorio no es un
    // adquiriente nominativo ante la DIAN por el mero hecho de tener fila.
    const mode: AcquirerIdentificationMode =
      is_final_consumer_sentinel ||
      (!invoice.customer_id && !invoice.supplier_id && !document_number)
        ? 'final_consumer'
        : 'nominative';

    // `invoice.customer_address` es JSONB y el histórico guardó ahí tanto un
    // objeto como una cadena suelta. Una cadena es la línea de dirección y nada
    // más: no trae municipio ni país, y hay que dejar que el validador lo
    // reporte en vez de leer propiedades de un `string` y obtener `undefined`
    // silencioso en cada campo.
    const raw_address =
      invoice.customer?.addresses?.[0] ??
      invoice.customer_address ??
      invoice.supplier?.addresses?.[0] ??
      null;
    const address = this.normalizeCustomerAddressForFiscalCheck(raw_address);

    // `other_addresses` — el UNIVERSO de direcciones reales del cliente,
    // aparte de la ya intentada como `address` (la primaria/`[0]`). Cuando se
    // popula, `CustomerFiscalIdentityValidator.checkAddress` escala el aviso
    // `ADDRESS_REQUIRED` a un bloqueante `ADDRESS_UNRESOLVABLE` si ninguna
    // candidata rescata la emisión.
    //
    // Task B (2026-09-28) — DIAN Res. 000165/2023 art. 69, modificado por el
    // art. 3 de la Res. 000202/2025: lo MÁXIMO que el emisor puede exigirle
    // al adquiriente para facturar a su nombre es nombre/razón social, tipo y
    // número de identificación, y correo (para la entrega; la DIAN ofrece su
    // propia base de consulta). La DIRECCIÓN NO está en esa lista — ni
    // siquiera para persona jurídica, ni para factura manual — así que no es
    // un dato cuya ausencia pueda bloquear la emisión de NINGÚN adquiriente.
    // (El art. 11 num. 12 sólo pide «dirección del lugar de entrega» cuando
    // la venta ocurre FUERA del establecimiento del vendedor — un supuesto
    // distinto, de despacho, no de identificación fiscal.)
    //
    // P1-A (`baa9a4294`) había convertido esto en bloqueante para JURÍDICA
    // (código DIAN 31) y factura MANUAL (sin `order_id`/`sales_order_id`),
    // razonando que la DIAN cruza el municipio del adquiriente jurídico en
    // exógena/retenciones. Cierto, pero ese cruce es sobre un dato que la ley
    // le prohíbe al comerciante exigir; bloquear la NUMERACIÓN por su
    // ausencia deja sin poder facturar a un adquiriente legítimo (ej.
    // borrador PAVS14: persona natural con NIT, factura manual, sin
    // dirección). Se revierte aquí para TODO carril — jurídica, manual y
    // POS/ecommerce por igual —, siempre en `undefined`: `checkAddress` cae
    // al aviso no bloqueante `ADDRESS_REQUIRED`, nunca a `ADDRESS_UNRESOLVABLE`.
    // El aviso sigue existiendo para que la UI ofrezca capturarla cuando el
    // cliente la dé voluntariamente. La emisión (`acquirer-address.resolver
    // .ts`) declara sólo lo que exista realmente del cliente — nunca la
    // dirección de la tienda emisora (ver su JSDoc).
    const other_addresses: CustomerFiscalAddressInput[] | undefined = undefined;

    return {
      identification_mode: mode,
      document_type,
      document_number,
      verification_digit:
        identity.verification_digit ?? invoice.supplier?.verification_digit ?? null,
      // CRUDO, sin derivar: si viene basura reconocible ni como '1'/'2' ni
      // como 'NATURAL'/'JURIDICA', el validador debe poder avisarlo
      // (`resolvePersonType`/`PERSON_TYPE_UNKNOWN`) en vez de que este método
      // ya se lo trague resuelto.
      person_type: identity.person_type_raw,
      legal_name: identity.name ?? invoice.supplier?.name ?? null,
      first_name: identity.first_name,
      last_name: identity.last_name,
      tax_regime: identity.tax_regime ?? invoice.supplier?.tax_regime ?? null,
      tax_responsibilities: identity.tax_responsibilities.length
        ? identity.tax_responsibilities
        : null,
      email: identity.email,
      phone: identity.phone,
      address,
      other_addresses,
    };
  }

  /**
   * Normaliza una fila de dirección (forma `users.addresses` /
   * `invoice.customer_address` JSONB) al contrato de
   * `CustomerFiscalIdentityInput.address` /
   * `CustomerFiscalIdentityInput.other_addresses`. Extraído para que la
   * dirección primaria Y cada una de las `other_addresses` compartan
   * EXACTAMENTE el mismo mapeo de campos — antes sólo la primaria lo tenía.
   */
  private normalizeCustomerAddressForFiscalCheck(
    raw: any,
  ): CustomerFiscalAddressInput | null {
    const record =
      typeof raw === 'string'
        ? { address_line: raw }
        : (raw as Record<string, any> | null | undefined);
    if (!record) return null;
    return {
      address_line: record.address_line1 ?? record.address_line ?? null,
      // `municipality_code` es el DANE de 5 dígitos; el departamento son
      // sus dos primeros. No se inventa: si el municipio no está, el
      // departamento tampoco, y el validador lo reporta.
      city_code: record.municipality_code ?? record.city_code ?? null,
      city_name: record.city ?? record.city_name ?? null,
      department_code:
        record.department_code ??
        (record.municipality_code
          ? String(record.municipality_code).slice(0, 2)
          : null),
      department_name: record.state_province ?? record.department_name ?? null,
      country_code: record.country_code ?? null,
      postal_code: record.postal_code ?? null,
    };
  }

  /**
   * Código UN/ECE por línea, resuelto contra la ESCALA de la cantidad que la
   * línea declara — no contra la unidad de stock del producto.
   *
   * La distinción no es cosmética: la DIAN valida la coherencia entre cantidad
   * y unidad. Un cable cuyo stock vive en milímetros vendido como "3 metros"
   * lleva `quantity = 3`; declararlo con la unidad de stock diría "3
   * milímetros" y describiría una venta 1.000 veces menor que la real.
   *
   * Tres casos, en este orden:
   * 1. Línea vendida por presentación (`stock_units_consumed` presente): la
   *    cantidad cuenta presentaciones. Si el factor de la presentación coincide
   *    con una unidad del catálogo en la misma dimensión —"Metro" = 1.000 mm—
   *    se declara esa unidad (`MTR`). Si no coincide con ninguna —"Caja x12" de
   *    un producto contable, "Rollo 20 m"— se declara `EA`: son 3 paquetes, y
   *    ningún código de longitud describe eso sin mentir.
   * 2. Sin presentación: la cantidad ya está en la unidad mínima, así que la
   *    unidad de stock es coherente (`3000` + `MMT`).
   * 3. Producto sin unidad de stock declarada: `EA`, y es CORRECTO — el producto
   *    se cuenta por unidades. Se escribe en el mapa EXPLÍCITAMENTE, no se deja
   *    ausente: es la diferencia entre "resolví que son unidades" y "no pude
   *    resolverlo", que es justo lo que el emisor necesita distinguir.
   *
   * Dos consultas para toda la factura —productos y catálogo— en vez de una
   * por línea.
   *
   * ═══ QUÉ SIGNIFICA UNA LÍNEA AUSENTE DEL MAPA ═══
   * Que NO se pudo resolver, y entonces el emisor rechaza el documento
   * (`DIAN_UNIT_CODE_001`) en vez de rellenar con `EA`. Sólo ocurre en dos
   * casos, ambos anómalos:
   *   · el producto de la línea no es legible desde el documento (fila ausente
   *     o fuera del alcance del tenant), luego su unidad es desconocida;
   *   · la unidad SÍ existe en `units_of_measure` pero no tiene equivalencia
   *     UN/ECE en `uom-uncefact.util.ts` — un catálogo que creció sin actualizar
   *     la tabla. Antes eso se emitía como `EA` en silencio.
   * La línea SIN producto (texto libre) ni siquiera entra aquí: el emisor le
   * pone `EA`, que para ella es la unidad correcta.
   *
   * ═══ POR QUÉ YA NO HAY `catch {}` ═══
   * Había uno, vacío, con el argumento de que "la factura se emite con `EA` en
   * vez de no emitirse". Pero `@unitCode` es un campo que la DIAN valida contra
   * catálogo y contra la cantidad: un fallo de lectura convertía TODA la factura
   * en un documento que declara piezas donde hubo kilos, aceptado e
   * irreversible. Y al tragarse el error, impedía siquiera diagnosticarlo. Ahora
   * se registra con `logger.error` y se lanza `DIAN_UNIT_CODE_002` (503): la
   * emisión es reintentable, un documento falso ante la DIAN no.
   */
  private async resolveLineUnitCodes(
    items: Array<{
      id: number;
      product_id?: number | null;
      quantity?: any;
      stock_units_consumed?: number | null;
    }>,
  ): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    const productIds = Array.from(
      new Set(
        items
          .map((i) => i.product_id)
          .filter((id): id is number => typeof id === 'number'),
      ),
    );
    if (productIds.length === 0) return out;

    try {
      const products = await this.prisma.products.findMany({
        where: { id: { in: productIds } },
        select: { id: true, stock_uom_id: true },
      });

      /**
       * Productos LEÍDOS que no declaran unidad de stock. Se cuentan por
       * unidades, así que su `EA` está resuelto, no inventado. El conjunto se
       * construye antes de cualquier otra lectura porque es la respuesta
       * completa cuando NINGÚN producto de la factura tiene unidad — el caso de
       * la inmensa mayoría del histórico.
       */
      const productsWithoutUnit = new Set<number>(
        products
          .filter((p: any) => p.stock_uom_id == null)
          .map((p: any) => Number(p.id)),
      );

      const uomIds: number[] = Array.from(
        new Set(
          products
            .map((p: any) => p.stock_uom_id)
            .filter((id: any): id is number => typeof id === 'number'),
        ),
      );
      if (uomIds.length === 0) {
        for (const item of items) {
          if (item.product_id == null) continue;
          if (productsWithoutUnit.has(item.product_id)) out.set(item.id, 'EA');
        }
        return out;
      }

      const stockUnits = await this.prisma.units_of_measure.findMany({
        where: { id: { in: uomIds } },
        select: { id: true, code: true, dimension: true, factor_to_base: true },
      });
      const stockUnitById = new Map<
        number,
        { code: string; dimension: string; factor: number }
      >(
        stockUnits.map((u: any) => [
          Number(u.id),
          {
            code: String(u.code),
            dimension: String(u.dimension),
            // El factor de la unidad de STOCK, que es lo que traduce la escala
            // de la presentación a unidades BASE de la dimensión.
            factor: Number(u.factor_to_base ?? 1) || 1,
          },
        ]),
      );

      // El catálogo de una dimensión son unas pocas filas; traerlo entero
      // evita una consulta por escala distinta dentro de la misma factura.
      const dimensions = Array.from(
        new Set(Array.from(stockUnitById.values()).map((u) => u.dimension)),
      );
      const siblings = await this.prisma.units_of_measure.findMany({
        where: { dimension: { in: dimensions as any } },
        select: { code: true, dimension: true, factor_to_base: true },
      });
      /** `dimension|factor` → código del catálogo con ese factor exacto. */
      const codeByScale = new Map<string, string>(
        siblings.map((u: any) => [
          `${u.dimension}|${Number(u.factor_to_base)}`,
          String(u.code),
        ]),
      );

      const stockUnitByProduct = new Map<
        number,
        { code: string; dimension: string; factor: number } | null
      >(
        products.map((p: any) => [
          p.id,
          p.stock_uom_id != null
            ? (stockUnitById.get(p.stock_uom_id) ?? null)
            : null,
        ]),
      );

      for (const item of items) {
        if (item.product_id == null) continue;

        // Producto legible pero SIN unidad de stock: se cuenta por unidades y
        // `EA` es la declaración correcta. Se escribe en el mapa para que el
        // emisor sepa que está resuelto y no lo confunda con un fallo.
        if (productsWithoutUnit.has(item.product_id)) {
          out.set(item.id, 'EA');
          continue;
        }

        const stockUnit = stockUnitByProduct.get(item.product_id);
        // Ausente ⇒ el producto no se pudo leer, o su unidad no tiene código
        // UN/ECE. No se inventa: la línea queda fuera del mapa y el emisor
        // rechaza el documento nombrándola.
        if (!stockUnit) continue;

        const quantity = Number(item.quantity ?? 0);
        const consumed = item.stock_units_consumed;
        if (consumed != null && quantity > 0) {
          // `consumed / quantity` da la escala en unidades de STOCK; el catálogo
          // indexa por `factor_to_base`, que está en unidades BASE. Multiplicar
          // por el factor de la unidad de stock es lo que hace conmensurables
          // las dos: con la unidad mínima como unidad de stock (factor 1) la
          // conversión es la identidad, pero con `cm` como unidad de stock una
          // presentación de 3 m daba `300 / 3 = 100`, ninguna unidad de longitud
          // tiene factor 100, y la línea caía a `EA` — "3 unidades" donde se
          // vendieron 3 metros, justo el error que este resolutor evita.
          const scale = (Number(consumed) / quantity) * stockUnit.factor;
          const scaleCode = codeByScale.get(`${stockUnit.dimension}|${scale}`);
          if (!scaleCode) {
            // La escala no corresponde a ninguna unidad del catálogo: son N
            // paquetes ("Caja x12", "Rollo 20 m") y `EA` los describe sin
            // mentir. Resuelto, no inventado.
            out.set(item.id, 'EA');
            continue;
          }
          // `Strict`: si la unidad del catálogo no tiene equivalencia UN/ECE se
          // deja la línea SIN resolver en vez de degradarla a `EA`.
          const scaleUnece = resolveUneceUnitCodeStrict(scaleCode);
          if (scaleUnece) out.set(item.id, scaleUnece);
          continue;
        }
        const unece = resolveUneceUnitCodeStrict(stockUnit.code);
        if (unece) out.set(item.id, unece);
      }
    } catch (error) {
      // Ya NO se traga el error. Ver el bloque "POR QUÉ YA NO HAY `catch {}`"
      // de la cabecera: emitir toda la factura con `EA` porque falló una
      // lectura produce un documento falso ante la DIAN, e irreversible.
      this.logger.error(
        `resolveLineUnitCodes: fallo al leer el catálogo de unidades para ${productIds.length} producto(s) ` +
          `de ${items.length} línea(s). El documento NO se emite con unidades inventadas.`,
        error instanceof Error ? error.stack : String(error),
      );
      throw new VendixHttpException(
        ErrorCodes.DIAN_UNIT_CODE_002,
        'No se pudo consultar el catálogo de unidades de medida para determinar la unidad (unitCode) de las líneas del documento. ' +
          'Es un fallo temporal de lectura, no un dato mal capturado: vuelve a intentar el envío en unos segundos. ' +
          'Si persiste, repórtalo — el documento no se emite con unidades inventadas.',
        { product_count: productIds.length, item_count: items.length },
      );
    }
    return out;
  }

  /**
   * PUERTA: ninguna línea con producto puede llegar al XML con una unidad
   * inventada.
   *
   * Es la contraparte de `resolveLineUnitCodes`. Aquella devuelve un mapa donde
   * la AUSENCIA significa "no se pudo resolver"; ésta convierte esa ausencia en
   * un rechazo con nombre y apellido en vez de dejar que el `?? 'EA'` del
   * armador la tape.
   *
   * TRES fuentes se consideran resueltas, en este orden:
   *   1. `invoice_items.unit_code` — el SNAPSHOT persistido al crear el
   *      documento. Manda sobre todo lo demás y cubre el histórico reciente.
   *   2. la resolución en vivo contra el catálogo (el mapa).
   *   3. la línea SIN `product_id` — texto libre, flete, ajuste: `EA` es su
   *      unidad correcta, no un relleno.
   *
   * ═══ POR QUÉ ESTO NO ROMPE FACTURAS HISTÓRICAS LEGÍTIMAS ═══
   * Se pensó como alternativa a fallar siempre, y es deliberadamente estrecha.
   * Una factura anterior al snapshot sigue emitiéndose sin fricción: su producto
   * se lee, y tenga unidad de stock o no (la mayoría del histórico no la tiene)
   * el resolutor le escribe un valor. Sólo se rechaza lo que de verdad no se
   * puede declarar sin mentir:
   *   · el producto de la línea no es legible desde el documento;
   *   · su unidad de catálogo no tiene equivalencia UN/ECE.
   * Ambas son anomalías de datos que exigen intervención humana, y ninguna se
   * arregla emitiendo `EA`.
   *
   * El error nombra las líneas afectadas —no "una línea"— porque el operador
   * necesita saber cuál producto revisar.
   */
  private assertLineUnitCodesResolved(
    invoice: { id: number; invoice_items?: any[] | null },
    unitCodeByItem: Map<number, string>,
  ): void {
    const unresolved = (invoice.invoice_items || []).filter(
      (item: any) =>
        item?.product_id != null &&
        !item?.unit_code &&
        !unitCodeByItem.has(item.id),
    );
    if (unresolved.length === 0) return;

    const labels = unresolved
      .slice(0, 5)
      .map(
        (item: any) =>
          `"${item.description ?? `línea #${item.id}`}" (producto #${item.product_id})`,
      )
      .join(', ');
    const overflow =
      unresolved.length > 5 ? ` y ${unresolved.length - 5} más` : '';

    this.logger.error(
      `Invoice #${invoice.id}: ${unresolved.length} línea(s) sin unidad de medida resoluble ` +
        `(ids ${unresolved.map((i: any) => i.id).join(', ')}). Emisión bloqueada.`,
    );

    throw new VendixHttpException(
      ErrorCodes.DIAN_UNIT_CODE_001,
      `No se puede determinar la unidad de medida (unitCode) de ${unresolved.length} línea(s) del documento: ` +
        `${labels}${overflow}. La DIAN valida esa unidad contra su catálogo y contra la cantidad, así que el ` +
        `documento no se emite con una unidad de relleno. Revisa en Productos que cada uno de esos artículos ` +
        `exista en esta tienda y tenga una unidad de stock válida, y vuelve a enviar.`,
      {
        invoice_id: invoice.id,
        unresolved_item_ids: unresolved.map((item: any) => item.id),
        unresolved_product_ids: unresolved.map((item: any) => item.product_id),
      },
    );
  }

  /**
   * Contexto AIU del documento que se va a emitir, o `null` cuando no es un
   * contrato AIU — que es el 100 % del histórico y no cuesta ninguna lectura.
   *
   * LANZA si el objeto del contrato falta o no cabe en la cota de CAV03. No es
   * una omisión cosmética: la regla valida el `cbc:Note` de la línea de
   * Administración y un documento AIU sin esa nota se rechaza CON el consecutivo
   * ya gastado. `InvoicingService` valida lo mismo al crear; acá se vuelve a
   * comprobar porque una factura histórica puede no tener el snapshot completo;
   * la nota se reconstruye exclusivamente desde el objeto congelado.
   */
  private async resolveAiuEmissionContext(invoice: {
    id: number;
    operation_type?: string | null;
    aiu_contract_object?: string | null;
    aiu_regime?: string | null;
    aiu_minimum_percent?: Prisma.Decimal | null;
    aiu_taxable_matrix?: any;
  }): Promise<AiuEmissionContext | null> {
    const operation_type = (invoice.operation_type || '').trim();
    if (operation_type !== DIAN_INVOICE_OPERATION_TYPES.AIU) return null;

    // El snapshot de factura es la fuente fiscal para emisión. Nunca se
    // reconstruye un documento AIU histórico a partir de configuración viva.

    const contract_object = (invoice.aiu_contract_object || '').trim();
    // MISMA función que usó la creación: las dos cadenas no pueden divergir.
    const note = buildAiuNote(contract_object);

    if (
      note.length < DIAN_AIU_NOTE_MIN_LENGTH ||
      note.length > DIAN_AIU_NOTE_MAX_LENGTH
    ) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_AIU_002,
        `No se puede emitir el contrato AIU: el objeto del contrato falta o no tiene la longitud que ` +
          `exige la DIAN. La nota de la línea de Administración debe medir entre ` +
          `${DIAN_AIU_NOTE_MIN_LENGTH} y ${DIAN_AIU_NOTE_MAX_LENGTH} caracteres contando el prefijo ` +
          `obligatorio «${DIAN_AIU_NOTE_PREFIX}». Completa el objeto acordado en el snapshot ` +
          `de la factura antes de volver a emitirla.`,
        {
          invoice_id: invoice.id,
          note_length: note.length,
          has_contract_object: !!contract_object,
        },
      );
    }

    const regime = this.resolveAiuRegimeForEmission(invoice);

    // NULL is a valid frozen choice (minimum disabled), not a request to load a
    // tenant default. The matrix records whether that NULL was intentional;
    // old rows without this evidence fail closed rather than guessing.
    let minimum_percent: Prisma.Decimal | null = null;
    if (regime.regime === 'et_462_1') {
      if (invoice.aiu_minimum_percent != null) {
        minimum_percent = new Prisma.Decimal(invoice.aiu_minimum_percent);
      } else if (invoice.aiu_taxable_matrix?.minimum?.enforced === false) {
        minimum_percent = null;
      } else {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_AIU_006,
          `No se puede emitir la factura AIU ${invoice.id}: falta evidencia congelada sobre el piso mínimo. La matriz debe indicar si el piso estaba activo y su porcentaje; no se consultan valores actuales de la tienda.`,
          {
            invoice_id: invoice.id,
            missing_snapshot_field: 'aiu_taxable_matrix.minimum',
          },
        );
      }
    }

    return { ...regime, minimum_percent, note };
  }

  /**
   * Régimen con el que se va a construir el XML, y de dónde salió.
   *
   * EL SNAPSHOT DEL DOCUMENTO MANDA, por la misma razón que manda para el
   * objeto del contrato, y con más consecuencia. El régimen no describe el
   * documento: decide, línea por línea, cuál emite `cac:TaxTotal` y cuál no
   * (`attachAiuLineExtras` → `omit_tax_total`). Los IMPORTES, en cambio, salen
   * de los tributos ya persistidos. Las dos mitades tienen que venir del mismo
   * régimen o el XML declara una gravabilidad que no corresponde a los números
   * que lleva dentro: una línea con impuesto persistido a la que se le suprime
   * el `cac:TaxTotal` descuadra el total contra la suma de líneas (FAU04), y
   * una línea sin impuesto a la que se le permite emitirlo hereda el `Percent`
   * de la cabecera (FAX01). Los dos son rechazo, y el consecutivo ya se gastó.
   *
   * Orden de precedencia y por qué:
   *
   *   1. `invoices.aiu_regime` — el régimen con el que se calcularon estos
   *      importes. Es el único dato que no puede contradecirlos.
   * Sólo `invoices.aiu_regime` es una fuente permitida: contiene la base con la
   * que se calcularon los importes. Si falta en históricos se bloquea para no
   * inferir una base desde settings vivos ni inventar una fiscalidad.
   *
   * La columna se sigue llamando `aiu_regime` por compatibilidad, pero lo que
   * guarda es la BASE GRAVABLE declarada, y `'subtotal'` es un valor legal en
   * ella: es la base que declina el tratamiento AIU y no tiene régimen legal al
   * que colapsar. El nombre de la columna es exactamente la confusión que
   * produjo los defectos de esta ventana —código que preguntaba «¿qué régimen?»
   * donde la pregunta ya era «¿qué porción del contrato grava?»—, así que leer
   * `aiu_regime` como si sólo pudiera contener un régimen es el error a no
   * repetir. `KNOWN`, abajo, es la lista completa y son TRES.
   *
   * Un valor desconocido en la columna NO cae al default: se rechaza. Es el
   * único caso realmente irresoluble —el documento afirma una base y ninguna de
   * las tres conocidas es— y adivinar entre tres bases incompatibles cambia el
   * IVA declarado sin dejar rastro de que se adivinó. Entre `'aiu'` y
   * `'subtotal'` la diferencia es de un orden de magnitud: el 10 % del contrato
   * contra el 100 %.
   */
  private resolveAiuRegimeForEmission(
    invoice: { id: number; aiu_regime?: string | null },
  ): Pick<AiuEmissionContext, 'regime' | 'regime_source'> {
    const KNOWN: readonly AiuRegimeSnapshot[] = [
      'et_462_1',
      'decreto_1372_1992',
      'subtotal',
    ];
    const frozen = (invoice.aiu_regime || '').trim();

    if (frozen) {
      if (!KNOWN.includes(frozen as AiuRegimeSnapshot)) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_AIU_006,
          `La factura declara una base gravable AIU que el sistema no reconoce ` +
            `(«${frozen}»). No se emite: las tres bases válidas gravan partes distintas del ` +
            `contrato —E.T. art. 462-1 grava Administración + Imprevistos + Utilidad, Decreto ` +
            `1372/1992 grava sólo la Utilidad, Subtotal declina el AIU y grava el contrato ` +
            `completo— y elegir una por defecto cambiaría el IVA declarado. Revisa y guarda el ` +
            `snapshot contractual/fiscal de la factura antes de volver a emitir.`,
          { invoice_id: invoice.id, declared_regime: frozen, known: KNOWN },
        );
      }
      return { regime: frozen as AiuRegimeSnapshot, regime_source: 'snapshot' };
    }

    throw new VendixHttpException(
      ErrorCodes.INVOICING_AIU_006,
      `No se puede emitir la factura AIU ${invoice.id}: falta la base gravable congelada en el snapshot. No se reconstruye desde ajustes actuales porque podrían no corresponder a los importes guardados. Completa/revisa la factura contractual y vuelve a emitir.`,
      { invoice_id: invoice.id, missing_snapshot_field: 'aiu_regime' },
    );
  }

  /**
   * ¿La línea entra a la base gravable del IVA bajo el régimen declarado?
   *
   * D.9 — deja de tener lógica propia: convierte `regime` a
   * `AiuTaxableBasis` (`taxableBasisFromRegime`, o `'subtotal'` directo,
   * que no es un régimen) y delega en `isAiuLineTaxable`
   * (`invoice-profile-config.contract.ts`), la MISMA función que usa
   * `InvoiceCalculatorService.isAiuTaxable` —el que produjo los importes
   * persistidos que este método verifica al emitir.
   *
   * Este docblock decía «espeja» al calculador cuando en realidad era una
   * segunda implementación escrita a mano: D.4 corrigió el calculador para
   * `component === 'contrato'` bajo `'utilidad'` y esta función se quedó
   * atrás, devolviendo `false` para el mismo caso. La factura entraba
   * correctamente gravada (impuesto persistido) y este método, en la última
   * compuerta antes de firmar, la rechazaba con `INVOICING_AIU_005` — un
   * ciclo irrompible porque el defecto estaba en la LECTURA, no en el dato.
   * Con una sola función no hay una segunda lectura que pueda quedarse atrás.
   */
  private isAiuComponentTaxable(
    component: string | null,
    regime: AiuRegimeSnapshot,
  ): boolean {
    const basis: AiuTaxableBasis =
      regime === 'subtotal' ? 'subtotal' : taxableBasisFromRegime(regime);
    return isAiuLineTaxable(component as AiuLineComponent | null, basis);
  }

  /**
   * Marca las líneas del payload con lo que el AIU cambia en el XML.
   *
   * · `omit_tax_total` — la línea NO emite `cac:TaxTotal` (regla CAX01). Es
   *   distinto de «no tiene impuestos»: un bien EXENTO sí lo emite, con
   *   `cbc:Percent` en 0,00. Por eso viaja como bandera y no se deduce de que el
   *   importe sea cero.
   * · `note` — sólo la línea de ADMINISTRACIÓN, y con el literal exacto de
   *   CAV03.
   *
   * `aiu_component` NO viaja crudo: `UblDocumentLine` no lo declara y ningún
   * builder lo lee. Su única función en la emisión es decidir estas dos cosas,
   * que son las que el documento realmente declara.
   */
  private attachAiuLineExtras(
    lines: UblDocumentLine[],
    rows: any[],
    aiu: AiuEmissionContext,
  ): void {
    lines.forEach((line, index) => {
      const component = (rows[index]?.aiu_component ?? null) as string | null;
      line.omit_tax_total = !this.isAiuComponentTaxable(component, aiu.regime);
      if (component === 'administracion') {
        line.note = aiu.note;
      }
    });
  }
  /**
   * Base gravable de la línea que ES EL CONTRATO ENTERO (Modelo 1).
   *
   * ## El defecto que cierra
   *
   * En el Modelo 2 (`'sumada'`) el AIU son LÍNEAS del documento: administración,
   * imprevistos y utilidad van separadas, las que no gravan callan su grupo
   * (`omit_tax_total`, FAX01) y la que grava declara como base su propio
   * importe. Base = `cbc:LineExtensionAmount`, y todo el andamiaje histórico del
   * emisor sirve tal cual.
   *
   * En el Modelo 1 (`'no_sumada'`) la línea es el contrato entero con
   * `aiu_component: 'contrato'`. NO puede callar —sí grava— pero su base es
   * sólo una FRACCIÓN de su importe: bajo Decreto 1372/1992, la utilidad. Y ahí
   * el camino histórico del emisor miente: `buildLineTaxTotal`, cuando la línea
   * no trae desglose propio, hereda el tributo de la cabecera y escribe
   * `cbc:TaxableAmount = dianLineExtension(item)` — el importe COMPLETO.
   *
   * La factura 63 (`FVJL11`) lo hizo visible: dos líneas de 852.000 y 1.476.800
   * con utilidad del 3 %, cuotas de 4.856,40 y 8.417,76 correctas al centavo, y
   * un XML que habría declarado 852.000 de base gravable con 4.856,40 de IVA al
   * 19 % — 33 veces la base real. `lineTaxableContribution` deriva de la misma
   * función, así que `cbc:TaxExclusiveAmount` de cabecera habría publicado
   * 2.328.800 donde la base es 69.864.
   *
   * ## Por qué la línea llega sin desglose
   *
   * `needsPersistedLineTaxes` sólo parte los tributos por línea a partir de DOS
   * de cabecera, y `attachReconstructedLineTaxes` sale por `candidates.length <
   * 2`. Una factura AIU con un único IVA cae en el hueco de los dos. Desde este
   * cambio los documentos NUEVOS sí persisten su desglose —con la base que el
   * calculador ya sabía—, pero los ya creados no lo tienen y hay que derivarlo.
   *
   * ## Cómo se deriva SIN inventar
   *
   * De la cuota misma: `base = cuota × divisor ÷ tarifa`. No es una estimación
   * —es el despeje exacto de lo que el calculador computó como
   * `tarifa × base_gravable`—, y deja `Percent × TaxableAmount = TaxAmount`
   * cierta por construcción, que es lo que la DIAN contrasta.
   *
   * Tres guardas, y las tres prefieren NO tocar la línea antes que emitir una
   * base que nadie verificó:
   *
   * · **Un solo tributo no-retención.** Con dos o más la cuota de la línea es
   *   una suma y el despeje es ambiguo; ese documento además ya persiste su
   *   desglose, así que no llega hasta acá.
   * · **Tarifa distinta de cero.** Un contrato AIU exento no permite despejar
   *   nada de una cuota que es cero. Se deja como está.
   * · **La Σ tiene que cerrar contra la base de cabecera.** Se compara con
   *   `invoice_taxes.taxable_amount`, que es lo que el calculador escribió, y el
   *   residuo —a lo sumo un centavo por línea, por el truncado de cada cuota— se
   *   carga a la línea de mayor base. Si la diferencia excede eso, las dos
   *   mitades no describen el mismo documento y no se toca ninguna línea: que
   *   falle la compuerta con diagnóstico es mejor que emitir una base derivada
   *   de números que no concuerdan.
   */
  private attachAiuContratoLineTaxes(
    lines: UblDocumentLine[],
    rows: any[],
    header_taxes: any[],
  ): void {
    if (lines.length !== rows.length) return;

    // MISMA clasificación que el emisor: una retención infiltrada en
    // `invoice_taxes` no es un tributo del documento y no puede entrar al
    // despeje.
    const candidates = (header_taxes || []).filter(
      (tax: any) =>
        !UblCommonBuilder.isWithholdingTax({
          tax_name: tax.tax_name,
          tax_rate: dianRate(tax.tax_rate),
          taxable_amount: dianAmount(tax.taxable_amount),
          tax_amount: dianAmount(tax.tax_amount),
          tax_type: tax.tax_type ?? undefined,
        }),
    );
    if (candidates.length !== 1) return;

    const header_tax = candidates[0];
    const rate = toDecimal(dianRate(header_tax.tax_rate));
    if (!rate.greaterThan(0)) return;

    // Divisor POR TRIBUTO: el ICA se guarda por mil y el emisor lo divide por
    // 10 antes de escribir `cbc:Percent`. Con un `/100` fijo, toda base de un
    // contrato con ICA saldría diez veces menor.
    const divisor =
      UblCommonBuilder.resolveTaxCodeFromTax({
        tax_name: header_tax.tax_name,
        tax_rate: dianRate(header_tax.tax_rate),
        taxable_amount: dianAmount(header_tax.taxable_amount),
        tax_amount: dianAmount(header_tax.tax_amount),
        tax_type: header_tax.tax_type ?? undefined,
      }) === DIAN_TAX_CODES.ICA
        ? toDecimal(1000)
        : toDecimal(100);

    const targets: { line: UblDocumentLine; base: Prisma.Decimal }[] = [];

    lines.forEach((line, index) => {
      if (rows[index]?.aiu_component !== 'contrato') return;
      if (line.omit_tax_total) return;
      // Un desglose ya presente —persistido al crear, o reconstruido— trae su
      // propia base y manda: reescribirla acá crearía una segunda verdad sobre
      // la misma línea.
      if ((line.taxes ?? []).length > 0) return;

      const base = toDecimal(
        dianAmount(toDecimal(line.tax_amount).times(divisor).dividedBy(rate)),
      );
      if (!base.greaterThan(0)) return;
      targets.push({ line, base });
    });

    if (targets.length === 0) return;

    // Cierre contra lo que el calculador declaró. El truncado de cada cuota
    // pierde a lo sumo un centavo por línea al despejar hacia atrás.
    const header_base = toDecimal(dianAmount(header_tax.taxable_amount));
    const derived = targets.reduce(
      (acc, target) => acc.plus(target.base),
      toDecimal(0),
    );
    const residue = header_base.minus(derived);
    if (residue.abs().greaterThan(toDecimal(ONE_CENT).times(targets.length))) {
      this.logger.warn(
        `AIU Modelo 1: la base despejada de las líneas (${dianAmount(derived)}) ` +
          `no cierra contra la base de cabecera (${dianAmount(header_base)}). ` +
          `Se emite sin desglose de línea.`,
      );
      return;
    }

    // El residuo va a la línea de MAYOR base: es donde un centavo pesa menos en
    // términos relativos, y así el reparto es determinista y no depende del
    // orden de las líneas.
    const anchor = targets.reduce((biggest, target) =>
      target.base.greaterThan(biggest.base) ? target : biggest,
    );
    anchor.base = anchor.base.plus(residue);

    for (const target of targets) {
      target.line.taxes = [
        {
          tax_name: header_tax.tax_name,
          tax_rate: dianRate(header_tax.tax_rate),
          taxable_amount: dianAmount(target.base),
          tax_amount: dianAmount(target.line.tax_amount),
          tax_type: header_tax.tax_type ?? undefined,
        },
      ];
    }
  }

  /**
   * ¿Dice el XML lo mismo que los importes que lleva dentro?
   *
   * Es la última compuerta antes de firmar, y cubre el descuadre que ninguna de
   * las dos mitades puede ver sola. La gravabilidad por línea la acaba de
   * decidir el RÉGIMEN (`attachAiuLineExtras` → `omit_tax_total`); los IMPORTES
   * salen de los tributos PERSISTIDOS al crear el documento. Cada mitad es
   * internamente coherente, así que ni el calculador ni el builder detectan que
   * se contradicen entre sí:
   *
   * · Línea que CALLA su grupo pero trae impuesto persistido ⇒ el
   *   `cac:TaxTotal` de línea desaparece del XML mientras el importe sigue
   *   dentro del `cac:TaxTotal` de cabecera y del `cbc:PayableAmount`. FAU04
   *   contrasta el total contra la suma de las líneas: descuadre, rechazo.
   *
   * · Línea que EMITE su grupo —o sea que ENTRA a la base gravable, tenga
   *   componente AIU o sea el costo reembolsable bajo `subtotal`— y no trae
   *   impuesto ⇒ es la sub-declaración que `INVOICING_AIU_004` corta al
   *   capturar. Acá se
   *   vuelve a comprobar porque las facturas creadas ANTES de ese bloqueo
   *   siguen en la base —la 83 entre ellas— y emitirlas ahora produciría
   *   exactamente el documento que la DIAN acepta con menos IVA del debido.
   *
   * Se rechaza en vez de corregir por la misma razón que en el piso legal: los
   * importes ya están persistidos y son los que el cliente vio y firmó. Cambiar
   * uno en el camino a la firma emitiría un documento distinto del que existe en
   * la base, y el descuadre reaparecería entre la factura y su contabilidad.
   */
  private assertAiuLineTaxCoherence(
    invoice: { id: number; invoice_number?: string | null },
    lines: UblDocumentLine[],
    aiu: AiuEmissionContext,
  ): void {
    lines.forEach((line, index) => {
      const declared = (line.taxes ?? []).length > 0;
      const amount = new Prisma.Decimal(line.tax_amount ?? 0);

      if (line.omit_tax_total && (declared || !amount.isZero())) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_AIU_005,
          `No se puede emitir la factura ${invoice.invoice_number ?? invoice.id}: la línea ` +
            `${index + 1} («${line.description}») lleva un impuesto de ${amount.toFixed(2)} ` +
            `persistido, pero bajo ${describeAiuRegime(aiu.regime)}, con el que se emite ` +
            `(tomado ${
              aiu.regime_source === 'snapshot'
                ? 'de la propia factura'
                : `del ajuste de la tienda por procedencia «${aiu.regime_source}»`
            }) ese componente NO hace parte de la base gravable, así que la línea no puede ` +
            `declarar su impuesto en el XML. El importe quedaría en el total del documento sin ` +
            `respaldo en ninguna línea y la DIAN rechaza el descuadre. Los importes de la factura ` +
            `se calcularon con un régimen distinto del que se está usando ahora: recalcula la ` +
            `factura guardándola de nuevo, o corrige el régimen de AIU antes de emitir.`,
          {
            invoice_id: invoice.id,
            line_index: index,
            regime: aiu.regime,
            regime_source: aiu.regime_source,
            persisted_tax_amount: amount.toFixed(2),
          },
        );
      }

      // `!omit_tax_total` es el ÚNICO predicado, y significa «esta línea entra a
      // la base gravable» — no «esta línea es un componente A/I/U».
      //
      // La distinción dejó de ser académica con la base `'subtotal'`: ahí
      // `isAiuComponentTaxable(null, …)` devuelve **true**, así que la línea SIN
      // componente —el costo reembolsable, que suele ser el 90 % del contrato—
      // SÍ emite su grupo y SÍ tiene que declarar impuesto. Bajo `et_462_1` y
      // `decreto_1372_1992` esa misma línea calla, y entonces `omit_tax_total`
      // ya la excluye de esta comprobación sin necesidad de preguntar por el
      // componente. Un segundo predicado (`component !== null`) sería una
      // segunda derivación del mismo hecho, y es exactamente la que se separó de
      // la primera en el calculador: allí la divergencia de captura lo exigía y
      // por eso el documento de 100 M bajo `'subtotal'` se capturaba sin una
      // sola divergencia y moría acá, con el consecutivo ya gastado.
      //
      // `!declared` NO BASTA, y por eso pregunta también por el importe. El
      // desglose por línea (`line.taxes`) sólo existe cuando el documento trae
      // DOS O MÁS tributos de cabecera: `attachPersistedLineTaxes` se rinde en
      // cuanto una fila de `invoice_taxes` viene sin `invoice_item_id` —y hoy
      // ninguna lo trae, la columna nunca se escribe— y
      // `attachReconstructedLineTaxes` sale por `candidates.length < 2`, porque
      // con un solo tributo no hay nada que repartir: la línea hereda el
      // esquema de la cabecera y el emisor escribe su grupo igual.
      //
      // Así que una factura AIU con un único IVA del 19 % llegaba acá con
      // `taxes` vacío y `tax_amount` correcto —4.856,40 sobre la utilidad de su
      // línea— y se rechazaba por sub-declarar un impuesto que sí está
      // declarado. La comprobación hermana de `INVOICING_AIU_005`, tres líneas
      // más arriba, siempre miró las dos cosas (`declared || !amount.isZero()`);
      // ésta miraba sólo una.
      //
      // Un servicio exento sigue frenándose: su cuota es cero y el documento
      // lleva la tarifa 0 como segundo tributo, así que la reconstrucción sí
      // corre y la línea declara su grupo al 0 %.
      if (!line.omit_tax_total && !declared && amount.isZero()) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_AIU_004,
          `No se puede emitir la factura ${invoice.invoice_number ?? invoice.id}: la línea ` +
            `${index + 1} («${line.description}») es una porción del contrato que ` +
            `${describeAiuRegime(aiu.regime)} SÍ grava y no declara ningún impuesto. ` +
            `La DIAN aceptaría el ` +
            `documento declarando menos IVA del debido, y el faltante sólo se corregiría ` +
            `después con nota crédito. Corrige la factura declarando el impuesto de esa línea ` +
            `con su tarifa —o con tarifa 0 si el servicio es exento— antes de emitirla.`,
          {
            invoice_id: invoice.id,
            line_index: index,
            regime: aiu.regime,
            regime_source: aiu.regime_source,
          },
        );
      }
    });
  }

  /**
   * Re-verifica el piso legal del AIU ANTES de firmar.
   *
   * `InvoicingService.recalculateDocument` ya lo comprueba al crear y al editar,
   * y lanza `INVOICING_AIU_001`. Se vuelve a comprobar acá por la misma razón
   * por la que se re-comprueba la nota CAV03 unas líneas más arriba: entre la
   * captura y la transmisión pueden pasar días, y en el intervalo cambia lo que
   * la comprobación original no vio. Concretamente, el piso se mide contra el
   * VALOR DEL CONTRATO, que es la suma de TODAS las líneas —incluida la porción
   * de costo reembolsable, que no lleva componente AIU—; añadir o quitar una
   * línea de costo mueve el piso sin tocar ninguna línea de AIU. La creación no
   * puede anticipar eso.
   *
   * Se mide con `dianLineExtension`, la MISMA función con la que el builder
   * escribe cada `cbc:LineExtensionAmount`, y no con los importes persistidos:
   * lo que tiene que cumplir el piso es el documento que se va a firmar, no una
   * aproximación suya.
   *
   * Rechaza en vez de inflar la base. El AIU es un valor PACTADO en el contrato
   * y subirlo por cuenta propia cambiaría la cifra que el cliente firmó; dejarlo
   * pasar produce una factura que la DIAN ACEPTA declarando menos IVA del
   * debido, con el faltante apareciendo después con sanción e intereses.
   */
  private assertAiuMinimumBase(
    invoice: {
      id: number;
      invoice_number?: string | null;
      invoice_items?: Array<{ aiu_component?: string | null }> | null;
    },
    lines: UblDocumentLine[],
    aiu: AiuEmissionContext,
  ): void {
    if (aiu.minimum_percent === null) return;

    const rows = invoice.invoice_items || [];
    const contract_value = toDecimal(
      dianSum(lines.map((line) => dianLineExtension(line))),
    );
    const aiu_value = toDecimal(
      dianSum(
        lines
          .filter((_line, index) => !!rows[index]?.aiu_component)
          .map((line) => dianLineExtension(line)),
      ),
    );
    const minimum = toDecimal(
      dianAmount(contract_value.times(aiu.minimum_percent).dividedBy(100)),
    );

    if (aiu_value.greaterThanOrEqualTo(minimum)) return;

    throw new VendixHttpException(
      ErrorCodes.INVOICING_AIU_001,
      `No se puede emitir la factura ${invoice.invoice_number ?? invoice.id}: el AIU declarado ` +
        `(${aiu_value.toFixed(2)}) quedó por debajo del mínimo legal de ${minimum.toFixed(2)}, ` +
        `que es el ${aiu.minimum_percent.toFixed(2)}% del valor del contrato ` +
        `(${contract_value.toFixed(2)}) exigido por el artículo 462-1 del Estatuto Tributario. ` +
        `El valor del contrato incluye las líneas de costo reembolsable, así que agregar costo sin ` +
        `subir el AIU baja la proporción: sube el AIU, o si el contrato es de construcción de bien ` +
        `inmueble cambia el régimen —bajo el Decreto 1372/1992 la base es sólo la utilidad y este ` +
        `piso no aplica—.`,
      {
        invoice_id: invoice.id,
        aiu_value: aiu_value.toFixed(2),
        minimum_base: minimum.toFixed(2),
        contract_value: contract_value.toFixed(2),
        minimum_percent: aiu.minimum_percent.toFixed(2),
        regime_source: aiu.regime_source,
      },
    );
  }

  /**
   * Puebla los tributos DE CADA LÍNEA del payload que va al emisor UBL.
   *
   * Hay DOS fuentes posibles y se prefieren en este orden:
   *
   *   1. **El desglose PERSISTIDO** (`invoice_taxes.invoice_item_id`). Es el
   *      dato real: quién grava qué lo decidió el motor al crear el documento,
   *      no se deduce de nada. Ver `attachPersistedLineTaxes`.
   *   2. **La reconstrucción por subconjuntos**, para el histórico. Todos los
   *      documentos anteriores a la columna guardan sus tributos agregados por
   *      cabecera y no hay a quién preguntarle: se deduce enumerando
   *      combinaciones. Ver `attachReconstructedLineTaxes`.
   *
   * El segundo camino NO se borra ni se degrada: es lo único que sirve a las
   * facturas ya emitidas, que se reenvían tal cual años después.
   */
  private attachLineTaxes(
    lines: UblDocumentLine[],
    rows: any[],
    header_taxes: any[],
  ): void {
    if (this.attachPersistedLineTaxes(lines, rows, header_taxes)) return;
    this.attachReconstructedLineTaxes(lines, rows, header_taxes);
  }

  /**
   * La *price unit* que el emisor VA A DECLARAR para esta línea, o `undefined`.
   *
   * Existe como función y no como expresión repetida porque la condición tiene
   * dos consumidores que ya divergieron una vez —el mapeo del proveedor y el del
   * prevalidador— y un tercero nuevo (`resolveInclusiveLineOverrides`) que
   * DESPEJA el precio dividiendo por ella. Si los tres no usan exactamente el
   * mismo divisor, el precio despejado no reproduce el importe de la línea y el
   * documento se contradice a sí mismo, que es justo lo que FAV06 rechaza.
   *
   * La condición: `unit_price` es el precio de N unidades de stock sólo cuando
   * la cantidad está EN unidad de stock. Si la línea se vendió por presentación
   * (`stock_units_consumed` presente), `quantity` cuenta paquetes y `unit_price`
   * ya es el precio del paquete: volver a dividir declararía un importe N veces
   * menor.
   */
  private resolveEmittedPriceUnitQuantity(item: any): string | undefined {
    return item?.stock_units_consumed == null &&
      Number(item?.price_unit_quantity) > 1
      ? String(item.price_unit_quantity)
      : undefined;
  }

  /**
   * Precio y descuento DESPEJADOS de cada línea cuyo precio LLEVA EL IMPUESTO
   * DENTRO, indexados por `invoice_items.id`.
   *
   * ## El defecto que cierra
   *
   * Con `invoice_items.is_inclusive = true` el precio capturado es el que paga
   * el cliente: $1.000 con IVA 19 % son $840,34 de base y $159,66 de cuota. El
   * emisor escribía `cbc:LineExtensionAmount = cantidad × precio − descuento`,
   * o sea los $1.000 BRUTOS, así que `TaxExclusiveAmount` cargaba el IVA por
   * dentro y `PayableAmount` sobrestimaba la venta en el impuesto entero
   * ($1.159,66 por una venta de $1.000). El prevalidador local los frenaba con
   * `HEADER_LINE_EXTENSION_MISMATCH` —por eso ninguno alcanzó a quemar
   * consecutivo—, pero el efecto neto es que NINGUNA tienda que venda con
   * impuesto incluido podía facturar electrónicamente.
   *
   * ## Por qué no basta con corregir el importe de la línea
   *
   * La regla de rechazo **FAV06** (Anexo 1.9, pág. 443-444) valida
   * `cbc:LineExtensionAmount` contra el `cbc:PriceAmount` **de su propia
   * línea**, no contra el total de la cabecera. Bajar sólo el importe dejaría
   * el precio unitario bruto arriba y el neto abajo: un documento internamente
   * contradictorio, rechazado por la línea misma. Hay que despejar el PRECIO —
   * y por eso `cac:Price/cbc:PriceAmount` se emite con `dianPriceAmount`, que
   * deriva el precio del importe ya neto (`importe ÷ cantidad`) y usa los 0-6
   * decimales que ese campo admite y ningún otro importe monetario. La igualdad
   * que cierra es `PriceAmount × BaseQuantity − descuentos = LineExtensionAmount`,
   * donde `BaseQuantity` es la CANTIDAD facturada; la evidencia completa está en
   * `UblCommonBuilder.resolveBaseQuantity`.
   *
   * ## De dónde sale la base gravable
   *
   * Se RECIBE, no se recalcula. `invoice_taxes.taxable_amount` es lo que el
   * motor de cálculo escribió al crear la factura, y es la misma cifra que
   * sumada da `invoices.subtotal_amount`. Despejarla acá otra vez —dividiendo
   * por (1 + tarifa)— produciría una segunda verdad que puede diferir un
   * centavo de la persistida, y entonces la Σ de las líneas ya no sería la
   * cabecera que la DIAN contrasta (FAU14).
   *
   * Sin desglose por línea (histórico, sin `invoice_taxes.invoice_item_id`) la
   * base se deriva del propio ítem: `bruto − impuesto de la línea`. Es exacta
   * por construcción, porque el bruto inclusivo ES base + impuesto.
   *
   * Una línea con dos filas de tributo que declaran BASES DISTINTAS se deja
   * fuera: no hay un precio único que reproduzca dos bases, y elegir una sería
   * inventar. Cae al comportamiento anterior, que el prevalidador seguirá
   * frenando — visible, no silencioso.
   */
  private resolveInclusiveLineOverrides(
    invoice: any,
  ): Map<number, DianClearedLineAmounts> {
    const overrides = new Map<number, DianClearedLineAmounts>();
    const items: any[] = invoice?.invoice_items || [];
    // El 100 % del histórico y de las tiendas con precio sin impuesto entra
    // por acá: sin una sola línea inclusiva no se recorre nada.
    if (!items.some((item) => item?.is_inclusive === true)) return overrides;

    /** `invoice_items.id` → base persistida, o `null` si sus filas discrepan. */
    const base_by_item = new Map<number, string | null>();
    for (const tax of invoice?.invoice_taxes || []) {
      if (tax?.invoice_item_id == null) continue;
      const item_id = Number(tax.invoice_item_id);
      const base = dianAmount(tax.taxable_amount);
      if (!base_by_item.has(item_id)) {
        base_by_item.set(item_id, base);
        continue;
      }
      const seen = base_by_item.get(item_id);
      if (seen !== null && seen !== base) base_by_item.set(item_id, null);
    }

    for (const item of items) {
      if (item?.is_inclusive !== true) continue;

      const line = {
        quantity: item.quantity,
        unit_price: item.unit_price,
        discount_amount: item.discount_amount,
        price_unit_quantity: this.resolveEmittedPriceUnitQuantity(item),
      };

      const persisted = base_by_item.has(Number(item.id))
        ? base_by_item.get(Number(item.id))
        : undefined;
      if (persisted === null) {
        this.logger.warn(
          `Line ${item.id} prices tax-inclusive but its persisted taxes declare different taxable bases; ` +
            `the line keeps its gross amount rather than clearing it against a base that is not unique`,
        );
        continue;
      }

      const taxable_base =
        persisted ??
        toDecimal(dianLineExtension(line)).minus(toDecimal(item.tax_amount));

      const cleared = clearInclusiveLine({ ...line, taxable_base });
      if (!cleared) {
        this.logger.warn(
          `Line ${item.id} prices tax-inclusive but its taxable base ${dianAmount(taxable_base)} is not ` +
            `usable against its gross ${dianLineExtension(line)}; the line is emitted unchanged and the ` +
            `pre-validator will stop the document before it spends a consecutive`,
        );
        continue;
      }

      overrides.set(Number(item.id), cleared);
    }

    return overrides;
  }

  /**
   * Usa el desglose por línea PERSISTIDO, cuando el documento lo tiene.
   *
   * ## Qué cuenta como "lo tiene"
   *
   * TODAS las filas de tributo del documento apuntan a una línea. La condición
   * es deliberadamente todo-o-nada: un documento con unas filas vinculadas y
   * otras de cabecera tendría DOS verdades sobre el mismo impuesto —el agregado
   * y el desglose— y sumarlas duplicaría el `cac:TaxTotal`. Por eso
   * `InvoicingService` escribe una forma o la otra, nunca las dos, y acá se
   * verifica antes de creerle. Con la condición rota se devuelve `false` y el
   * documento cae a la reconstrucción, que es el comportamiento previo.
   *
   * ## Tres guardas por línea, y por qué ninguna sobra
   *
   * · **Línea sin filas** ⇒ se deja sin desglose. No es lo mismo que "no tiene
   *   impuestos": el emisor la resolverá por su camino histórico, exactamente
   *   como hasta hoy. Inventarle un tributo cero con el esquema de otra línea
   *   sería peor que no decir nada.
   * · **La base persistida tiene que coincidir con la que el emisor va a
   *   escribir** (`dianLineExtension`), y la suma de las cuotas con el impuesto
   *   de la línea. Las dos cifras se calcularon en momentos distintos y por
   *   caminos distintos —el motor al crear, `dianLineExtension` al emitir— y hay
   *   al menos un caso real donde divergen: una línea con `stock_units_consumed`
   *   hace que el emisor OMITA `price_unit_quantity`, así que su base no es la
   *   que el motor usó. Emitir el desglose igual dejaría un `cac:TaxSubtotal`
   *   en desacuerdo con el `cbc:LineExtensionAmount` de su propia línea, que es
   *   un XML internamente contradictorio: peor que un desglose ausente.
   *
   * ## `is_inclusive`: ya no hay exclusión que levantar
   *
   * Estas líneas estuvieron excluidas mientras el emisor escribía el bruto en
   * `cbc:LineExtensionAmount`: declarar ahí la base despejada dejaba la línea
   * diciendo una base y su importe diciendo otra. Desde
   * `resolveInclusiveLineOverrides` la línea llega YA DESPEJADA —precio y
   * descuento sin impuesto— así que `dianLineExtension` devuelve la base
   * gravable y la guarda de coincidencia de abajo la valida sola, sin caso
   * especial. Una línea inclusiva que no se pudiera despejar tampoco cuadra
   * ahí, y cae a la reconstrucción exactamente igual que antes.
   */
  private attachPersistedLineTaxes(
    lines: UblDocumentLine[],
    rows: any[],
    header_taxes: any[],
  ): boolean {
    // Se clasifican las retenciones con la MISMA función del emisor: una
    // retención infiltrada en `invoice_taxes` por el camino legacy de
    // `dto.taxes[]` no es un tributo del documento y nunca llevó línea.
    const document_rows = (header_taxes || []).filter(
      (tax: any) =>
        !UblCommonBuilder.isWithholdingTax({
          tax_name: tax.tax_name,
          tax_rate: dianRate(tax.tax_rate),
          taxable_amount: dianAmount(tax.taxable_amount),
          tax_amount: dianAmount(tax.tax_amount),
          tax_type: tax.tax_type ?? undefined,
        }),
    );

    if (document_rows.length === 0) return false;
    // Todo-o-nada: basta una fila sin vínculo para que el documento sea
    // "de cabecera" y haya que reconstruirlo entero.
    if (document_rows.some((tax: any) => tax.invoice_item_id == null)) {
      return false;
    }
    if (lines.length !== rows.length) return false;

    /** `invoice_items.id` → tributos que esa línea declara. */
    const taxes_by_item = new Map<number, ProviderInvoiceTax[]>();
    for (const tax of document_rows) {
      const item_id = Number(tax.invoice_item_id);
      const bucket = taxes_by_item.get(item_id) ?? [];
      bucket.push({
        tax_name: tax.tax_name,
        tax_rate: dianRate(tax.tax_rate),
        taxable_amount: dianAmount(tax.taxable_amount),
        tax_amount: dianAmount(tax.tax_amount),
        tax_type: tax.tax_type ?? undefined,
      });
      taxes_by_item.set(item_id, bucket);
    }

    const tolerance = toDecimal(ONE_CENT);

    lines.forEach((line, index) => {
      const row = rows[index];
      const persisted = taxes_by_item.get(Number(row?.id));
      if (!persisted || persisted.length === 0) {
        // Producto EXCLUIDO: no causa ningún tributo. Heredar el IVA 0 % de una
        // línea exenta lo declararía exento, que es otra figura; se calla su
        // grupo (FAX01) y la cabecera deja de sumar su base (FAU04 lee la misma
        // bandera).
        if (row?.iva_excluded && toDecimal(line.tax_amount).isZero()) {
          line.omit_tax_total = true;
        }
        return;
      }

      // La base que el emisor VA A ESCRIBIR, no la que la fila afirma: son dos
      // cálculos distintos y sólo la primera llega a la DIAN.
      const emitted_base = dianAmount(dianLineExtension(line));

      // LA LÍNEA DE CONTRATO AIU (Modelo 1) ES LA EXCEPCIÓN, y sin ella todo el
      // desglose persistido del modelo se tiraba a la basura acá.
      //
      // La igualdad `base == LineExtensionAmount` vale para cualquier línea
      // normal —y la guarda existe por la línea con precio impuesto-incluido,
      // donde la base despejada y el importe bruto se contradicen entre sí—.
      // Pero una línea con `aiu_component: 'contrato'` ES el contrato entero y
      // su base es por definición una FRACCIÓN de su importe: bajo Decreto
      // 1372/1992, la utilidad. Exigirle la igualdad es exigirle que declare
      // como gravable todo el contrato, que es exactamente lo que el régimen
      // niega.
      //
      // Se cambia la igualdad por la desigualdad que sí tiene que cumplirse: la
      // base de una porción NUNCA puede exceder el importe del que sale. La
      // segunda guarda —la Σ de cuotas contra el impuesto de la línea— sigue
      // corriendo igual para todas, así que una base inventada seguiría sin
      // cuadrar contra su propia cuota.
      const is_aiu_contrato = row?.aiu_component === 'contrato';
      const base_matches = persisted.every((tax) =>
        is_aiu_contrato
          ? !toDecimal(tax.taxable_amount).greaterThan(toDecimal(emitted_base))
          : toDecimal(tax.taxable_amount).equals(toDecimal(emitted_base)),
      );
      if (!base_matches) {
        this.logger.warn(
          `Line ${index + 1} persisted tax base does not match the ${emitted_base} the emitter writes in ` +
            `cbc:LineExtensionAmount; the line keeps the document's primary tax rather than emitting a ` +
            `TaxSubtotal that contradicts its own line`,
        );
        return;
      }

      // La suma de las cuotas tiene que ser el impuesto de la línea: es lo que
      // hace que la Σ de las líneas siga siendo la cabecera que la DIAN
      // contrasta (FAS01b).
      const total = toDecimal(dianSum(persisted.map((tax) => tax.tax_amount)));
      if (total.minus(toDecimal(line.tax_amount)).abs().greaterThan(tolerance)) {
        this.logger.warn(
          `Line ${index + 1} persisted taxes add up to ${total.toFixed(2)} but the line declares ` +
            `${line.tax_amount}; the breakdown is not emitted to avoid a header/line mismatch`,
        );
        return;
      }

      line.taxes = persisted;
    });

    return true;
  }

  /**
   * Reconstruye los tributos DE CADA LÍNEA a partir de los tributos de cabecera.
   *
   * ## Por qué hay que reconstruirlos
   *
   * Los documentos ANTERIORES a `invoice_taxes.invoice_item_id` —y los que se
   * siguen escribiendo con un solo tributo— persisten sus tributos agregados por
   * cabecera. El builder, en cambio, escribe un `cac:TaxSubtotal`
   * por cada tributo de la línea, y sin desglose cae al camino histórico —
   * heredar el PRIMER tributo del documento—. En una factura mixta IVA + INC eso
   * hace que TODAS las líneas declaren el esquema de la primera: una cuenta de
   * restaurante sale entera como IVA 19 % o entera como INC 8 %, y la DIAN
   * recompone los impuestos desde lo que recibe.
   *
   * Este camino NO se puede borrar aunque el vínculo persistido ya exista: las
   * facturas ya emitidas se reenvían tal cual, y las suyas nunca van a tener
   * `invoice_item_id`.
   *
   * ## Cómo se reconstruye SIN inventar
   *
   * Cada línea persistida conoce su base (`dianLineExtension`, exactamente el
   * importe que el builder escribe en `cbc:LineExtensionAmount`) y su impuesto
   * (`invoice_items.tax_amount`). Con eso se enumeran los subconjuntos de
   * tributos de cabecera y se busca el que reproduce el impuesto de la línea al
   * centavo. Se acepta ÚNICAMENTE cuando hay exactamente UN subconjunto que
   * cuadra; con cero o con varios la línea se deja sin desglose y el builder
   * vuelve a su camino histórico. No se elige "el más probable": una elección
   * ambigua emitiría un esquema fiscal que nadie verificó, que es peor que el
   * defecto conocido.
   *
   * Cada tributo emitido SALE de una fila de cabecera, así que el
   * `cbc:Percent`/`cbc:Name`/`cbc:ID` de la línea coincide por construcción con
   * el `cac:TaxTotal` de cabecera, que es lo que compara la regla FAS01b.
   *
   * ## Dos exclusiones deliberadas
   *
   * · **Documento con un solo tributo** — el camino histórico ya produce
   *   EXACTAMENTE el mismo XML (misma base, mismo importe, mismo esquema), así
   *   que no se toca: cero riesgo, cero beneficio.
   * · **Línea con precio impuesto-incluido** (`invoice_items.is_inclusive`) — su
   *   base gravable NO es `dianLineExtension` sino esa cifra despejada hacia
   *   atrás, mientras que el builder sigue emitiendo la primera en
   *   `cbc:LineExtensionAmount`. Declarar acá la base despejada dejaría el
   *   `TaxSubtotal` de la línea en desacuerdo con su propio
   *   `LineExtensionAmount`. Es un defecto anterior y ajeno a este paso; se
   *   documenta y no se agrava. Ver la nota extensa de
   *   `attachPersistedLineTaxes`: el vínculo persistido tampoco lo levanta,
   *   porque el problema no es identificar el tributo sino la base que el
   *   emisor escribe.
   */
  private attachReconstructedLineTaxes(
    lines: UblDocumentLine[],
    rows: any[],
    header_taxes: any[],
  ): void {
    const candidates: ProviderInvoiceTax[] = (header_taxes || [])
      .map((tax: any) => ({
        tax_name: tax.tax_name,
        tax_rate: dianRate(tax.tax_rate),
        taxable_amount: dianAmount(tax.taxable_amount),
        tax_amount: dianAmount(tax.tax_amount),
        tax_type: tax.tax_type ?? undefined,
      }))
      // Una RETENCIÓN infiltrada en `invoice_taxes` (el DTO legacy lo permite)
      // no es un tributo del documento: tiene su propio grupo y no puede sumar
      // al `TaxAmount` que la DIAN contrasta. Se clasifica con la MISMA función
      // que usa el builder para filtrarlas.
      .filter((tax) => !UblCommonBuilder.isWithholdingTax(tax));

    if (
      candidates.length < 2 ||
      candidates.length > LINE_TAX_MAX_CANDIDATES ||
      lines.length !== rows.length
    ) {
      return;
    }

    // Divisor POR TRIBUTO, no uno fijo: el ICA se guarda por mil (7 significa
    // 7 ‰ = 0,7 %) y el emisor lo divide por 10 antes de escribir `cbc:Percent`.
    // Con un `/100` para todos, la cuota de ICA sale diez veces mayor, ningún
    // subconjunto cuadra y TODA factura con ICA pierde el desglose de línea sin
    // más síntoma que un `warn`. Se clasifica con la misma función del emisor.
    const divisors = candidates.map((tax) =>
      UblCommonBuilder.resolveTaxCodeFromTax(tax) === DIAN_TAX_CODES.ICA
        ? toDecimal(1000)
        : toDecimal(100),
    );
    const tolerance = toDecimal(ONE_CENT);
    const last_mask = (1 << candidates.length) - 1;

    lines.forEach((line, index) => {
      const base = toDecimal(dianLineExtension(line));
      if (!base.greaterThan(0)) return;

      const declared = toDecimal(line.tax_amount);

      let match: ProviderInvoiceTax[] | null = null;
      let ambiguous = false;

      for (let mask = 1; mask <= last_mask; mask++) {
        // Se conservan los ÍNDICES, no sólo los tributos: el divisor de cada uno
        // vive en `divisors` en la misma posición, y un `filter` sobre
        // `candidates` la perdería.
        const chosen_indexes: number[] = [];
        for (let i = 0; i < candidates.length; i++) {
          if ((mask >> i) & 1) chosen_indexes.push(i);
        }
        const chosen = chosen_indexes.map((i) => candidates[i]);
        // Se trunca CADA cuota antes de sumar, igual que el XML: la DIAN
        // recompone el documento sobre los importes que recibe, no sobre la
        // precisión plena que los originó.
        const amounts = chosen_indexes.map((i) =>
          toDecimal(
            dianAmount(
              base
                .times(toDecimal(candidates[i].tax_rate))
                .dividedBy(divisors[i]),
            ),
          ),
        );
        const total = amounts.reduce(
          (acc, amount) => acc.plus(amount),
          toDecimal(0),
        );
        if (total.minus(declared).abs().greaterThan(tolerance)) continue;

        if (match) {
          ambiguous = true;
          break;
        }
        match = chosen.map((tax, i) => ({
          ...tax,
          taxable_amount: dianAmount(base),
          tax_amount: dianAmount(amounts[i]),
        }));
      }

      if (ambiguous || !match) {
        this.logger.warn(
          `Line ${index + 1} tax breakdown is not reconstructible from the ${candidates.length} header taxes ` +
            `(${ambiguous ? 'several combinations match' : 'none matches'} ${declared.toFixed(2)}); ` +
            `the line inherits the document's primary tax, which may declare the wrong DIAN scheme`,
        );
        return;
      }

      line.taxes = match;
    });
  }

  /**
   * `cac:PaymentExchangeRate` — la DECLARACIÓN de la conversión cuando la
   * operación se pactó en divisa.
   *
   * **NO cambia la moneda del documento.** La factura electrónica colombiana se
   * emite siempre en pesos (Res. DIAN 000042/2020 art. 73; Oficios 901544 y
   * 903436 de 2020; Concepto 1509 de 2024): `cbc:DocumentCurrencyCode` y todos
   * los `@currencyID` siguen en COP. Este grupo es el único sitio donde la
   * divisa aparece.
   *
   * LANZA cuando el documento declara divisa y no tiene tasa. Es el punto exacto
   * donde tiene que fallar: `InvoicingService` degrada a propósito si la TRM no
   * responde al crear («el error sólo lo lanza quien necesite la tasa para
   * emitir»), y emitir en silencio produciría una factura que dice haberse
   * pactado en dólares sin decir a cuánto — irreparable sin nota crédito. Una
   * tasa inventada sería peor: un valor en pesos que no corresponde a la
   * operación.
   */
  private buildExchangeRateDeclaration(
    invoice: any,
  ): DianExchangeRateDeclaration | undefined {
    const foreign_currency = (invoice.foreign_currency || '')
      .trim()
      .toUpperCase();
    if (!foreign_currency || foreign_currency === 'COP') return undefined;

    const rate = toDecimal(invoice.exchange_rate);
    // `equals(1)` también se rechaza, pero NO por FAR03 —esa regla gobierna
    // `cbc:SourceCurrencyBaseRate`, que este emisor omite deliberadamente (ver
    // `UblCommonBuilder.buildPaymentExchangeRate`)—. Se rechaza porque una tasa
    // de 1 peso por unidad de divisa no es una conversión: es un documento que
    // declara moneda extranjera y a la vez afirma que no hay diferencia con el
    // peso. Se contradice a sí mismo, y el error es casi siempre una tasa que
    // nunca se cargó.
    if (!rate.greaterThan(0) || rate.equals(1)) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_TRM_001,
        `No se puede emitir el documento: está pactado en ${foreign_currency} pero no tiene tasa de cambio. ` +
          `La DIAN exige declarar cuántos pesos vale una unidad de la divisa (cac:PaymentExchangeRate). ` +
          `Escribe la tasa en el documento o vuelve a intentarlo cuando la TRM oficial esté disponible.`,
        {
          invoice_id: invoice.id,
          foreign_currency,
          exchange_rate: invoice.exchange_rate ?? null,
          exchange_rate_date: invoice.exchange_rate_date ?? null,
        },
      );
    }

    // Los valores FIJOS del grupo —FAR02 `SourceCurrencyCode=COP`, FAR05
    // `TargetCurrencyBaseRate=1.00` y la ausencia deliberada de FAR03— NO se
    // declaran acá: los emite `UblCommonBuilder.buildPaymentExchangeRate`, que
    // es donde vive la regla. Un productor que los repita es un productor que
    // puede equivocarlos, y FAR03 en particular RECHAZA el valor `1.00`, que es
    // exactamente el que invita a escribir un campo llamado «base rate».
    return {
      // FAR04 — la divisa destino es la que el operador eligió al crear la
      // factura, ya normalizada a mayúsculas arriba.
      foreign_currency,
      // FAR06 — PESOS POR UNA UNIDAD de la divisa. El sentido es el opuesto al
      // que uno escribiría espontáneamente: invertirlo declara una operación
      // miles de veces menor sin que ninguna regla lo note.
      rate: dianAmount(rate),
      // FAR07 — `exchange_rate_date` es `@db.Date`: Prisma la devuelve a
      // medianoche UTC y es una fecha-sólo, no un instante. Convertirla a la
      // zona de la tienda la correría al día anterior —el off-by-one clásico—,
      // así que se lee por sus componentes UTC, que es donde el valor
      // realmente está. Ausente se deja `undefined`, no cadena vacía: el
      // builder omite el elemento, y un `<cbc:Date/>` vacío no es un
      // `xsd:date` válido —fallo de esquema, antes de cualquier regla.
      date: invoice.exchange_rate_date
        ? new Date(invoice.exchange_rate_date).toISOString().slice(0, 10)
        : undefined,
    };
  }

  /**
   * `options.duplicate_reissues` es interno (P7b): cuántas veces este envío ya
   * se renumeró porque la DIAN tenía el número. Los llamadores no lo pasan.
   */
  async send(id: number, options: { duplicate_reissues?: number } = {}) {
    let invoice = await this.getInvoice(id);
    const is_support_document = this.isSupportDocumentType(invoice.invoice_type);

    await assertNoteOriginalHasNoAcceptedRadianEvent(this.prisma, {
      note_type: invoice.invoice_type,
      related_invoice_id: invoice.related_invoice_id,
      organization_id: invoice.organization_id,
      store_id: invoice.store_id,
      accounting_entity_id: invoice.accounting_entity_id,
    });
    await this.assertInvoicingAreaActive(invoice);
    this.validateTransition(invoice.status, 'sent');
    // Pago y periodo se leen a la vez y se juzgan en el orden de siempre.
    const order_paid = startRead(() => this.assertOrderPaidForEmission(invoice));
    const period_open = startRead(() =>
      this.assertFiscalPeriodOpen(
        invoice.accounting_entity_id,
        invoice.issue_date,
        'send',
        Number(invoice.organization_id),
      ),
    );
    await order_paid;

    // REENVÍO DE UN RECHAZO — `rejected -> sent` es una transición LEGAL en
    // `VALID_TRANSITIONS`, pero legal no es lo mismo que revisada. Hasta acá
    // `assertFiscalDocumentEmittable` sólo corría dentro de `validate()`
    // (draft -> validated), así que un documento que la DIAN ya rechazó podía
    // reenviarse sin pasar por NINGUNA puerta de validación fiscal — y el
    // consecutivo ya está gastado una vez; un segundo rechazo lo deja como un
    // segundo hueco irrecuperable en la numeración autorizada.
    //
    // POR QUÉ YA NO SE PASA `signing_date`: antes se pasaba `new Date()` para
    // juzgar `FAD09e` (`cbc:IssueDate` == fecha de firma), porque el firmante
    // estampaba `xades:SigningTime` con el reloj de pared. Hoy el firmante toma
    // el instante del propio documento (`DianDirectProvider.resolveSigningInstant`),
    // así que las dos fechas coinciden POR CONSTRUCCIÓN y juzgarlas contra
    // «ahora» bloquearía un reenvío que la DIAN sí aceptaría —exactamente lo que
    // le pasó a FVJL11 y FVJL12: rechazadas el 5-sep por un documento del 4-sep
    // que, firmado con su propia fecha, es válido—.
    //
    // Lo que SÍ sigue siendo un riesgo real es transmitir un documento viejo:
    // por eso el plazo de la ventana reemplaza a la comparación de fechas.
    let supplier_snapshot: Record<string, unknown> | null = null;
    const is_support_resend =
      invoice.status === 'rejected' &&
      this.isSupportDocumentType(invoice.invoice_type);
    if (is_support_resend) {
      const settled = await this.settleUnconfirmedSupport(invoice);
      if (settled.status === 'accepted') return settled;
      supplier_snapshot = this.currentSupplierSnapshot(settled);
      invoice = { ...settled, ...supplier_snapshot };
    }
    const supplier_address = is_support_document
      ? await this.completedSupplierAddress(invoice)
      : null;
    if (supplier_address) {
      invoice = { ...invoice, customer_address: supplier_address };
    }
    if (invoice.status === 'rejected') {
      await this.assertResendWindowOpen(invoice);
      await this.assertFiscalDocumentEmittable(invoice, {
        action_label: 'reenviar',
        is_resend: true,
      });
    }

    await period_open;
    if (is_support_document) {
      this.assertSupportDocumentReady(invoice);
    }
    // Se repite aquí: dos notas creadas a la vez pasaban cada una por su lado.
    if (invoice.invoice_type === 'support_adjustment_note') {
      const original = await this.prisma.invoices.findFirst({
        where: { id: invoice.related_invoice_id },
        select: {
          id: true,
          invoice_number: true,
          total_amount: true,
          tax_amount: true,
        },
      });
      if (original) {
        await assertAdjustmentFitsOriginal(
          this.prisma,
          original,
          invoice,
          id,
        );
      }
    }

    // LECTURAS INDEPENDIENTES DEL ENVÍO. Con las compuertas ya pasadas arrancan
    // juntas y se esperan abajo, en el punto y el orden donde cada una se juzga:
    // el documento y el error que gana son los de siempre. Aquí no se escribe ni
    // se transmite nada; la reserva del envío (`claimSubmission`) sigue siendo
    // la que decide quién transmite.
    const pending = {
      timezone: startRead(() => this.resolveTimezone(invoice)),
      unit_codes: startRead(() =>
        this.resolveLineUnitCodes(invoice.invoice_items || []),
      ),
      withholding_batches: startRead(() =>
        this.resolveWithholdingBatches(invoice, is_support_document),
      ),
      technical_key: startRead(() => this.revealResolutionTechnicalKey(id)),
      provider: startRead(() =>
        this.resolver.resolve({
          configuration_type: this.configurationType(invoice.invoice_type),
        }),
      ),
      dian_configuration_id: startRead(() =>
        this.resolveTransmissionConfigId(invoice),
      ),
    };

    const timezone = await pending.timezone;

    // Unidad real de cada línea: la DIAN valida que la cantidad y su unidad
    // digan lo mismo, y desde que una ferretería factura metros el `EA` fijo
    // declararía "3 unidades" donde se vendieron 3 metros.
    const unitCodeByItem = await pending.unit_codes;

    // PUERTA: ninguna línea con producto viaja con una unidad inventada. Se
    // corre en el primer punto posible del envío —antes de resolver AIU,
    // retenciones o el consecutivo— porque rechazar acá es recuperable y
    // rectificar ante la DIAN un documento ya aceptado no lo es.
    this.assertLineUnitCodesResolved(invoice, unitCodeByItem);

    // Contrato AIU: régimen de base gravable + nota legal de la línea de
    // Administración. `null` en todo documento que no sea AIU, que es el 100 %
    // del histórico y no cuesta ninguna lectura.
    const aiu = await this.resolveAiuEmissionContext(invoice);

    // RETENCIONES — se resuelven ANTES de transmitir porque el
    // `cac:WithholdingTaxTotal` del documento se construye con ellas, y las
    // MISMAS líneas se persisten después de la aceptación. Resolverlas dos veces
    // (una para el XML y otra para el asiento) permitiría que el documento
    // emitido y la contabilidad declararan retenciones distintas.
    //
    // NO restan de `cbc:PayableAmount` (Anexo 1.9 §11.9.1) — vale para los tres
    // roles, autorretención incluida. Restarlas rompe `base + impuestos = total`
    // y el documento se rechaza por descuadre aritmético.
    const withholding_batches = await pending.withholding_batches;
    const withholding_lines = withholding_batches.flatMap(
      (batch) => batch.resolution.lines,
    );

    if (
      withholding_lines.length === 0 &&
      Number(invoice.withholding_amount || 0) > 0
    ) {
      // El agregado que la factura muestra no se pudo descomponer. No bloquea:
      // el importe no viaja al XML por ninguna vía (la DIAN valida los totales
      // sin mirar el grupo de retenciones), pero el documento saldrá sin
      // declararlas y el asiento no tendrá con qué postearlas.
      this.logger.warn(
        `Invoice #${id} declares withholding_amount=${invoice.withholding_amount} but no withholding line ` +
          `could be resolved; the document will be emitted without cac:WithholdingTaxTotal`,
      );
    }

    // Step 8 — customer-side wiring for the provider payload.
    //
    // MISMA función, MISMOS dos argumentos que `buildAcquirerIdentityInput`
    // (arriba, para `validate()`): `resolveAcquirerIdentity` es la fuente
    // ÚNICA de identidad del adquiriente, así que lo que este método juzga y
    // lo que ESTE método transmite a la DIAN son exactamente lo mismo. Antes
    // `customer_document_type`/`customer_verification_digit`/`customer_email`/
    // `customer_phone`/`customer_regime`/`customer_tax_responsibilities`/
    // `customer_person_type` sólo leían `customerFields.X` (vía
    // `toCustomerInvoiceData`, `{}` cuando `invoice.customer` es null) SIN caer
    // al snapshot de la factura — a diferencia de `customer_name`/
    // `customer_tax_id`/`customer_address`, que sí lo hacían. Una factura
    // manual (`customer_id` NULL) con NIT y DV persistidos en su propio
    // snapshot transmitía sin tipo de documento ni DV, y
    // `DianDirectProvider.buildCustomerData` completaba con Cédula + persona
    // natural en silencio (incidente Óptica Panorama SAS / Pollo Árabe).
    const acquirer_identity: ResolvedAcquirerIdentity = resolveAcquirerIdentity({
      snapshot: invoice,
      customer: invoice.customer ?? undefined,
    });
    // Documento soporte: NO tiene `customer` (la contraparte es el
    // `supplier`). El comportamiento histórico copiaba `supplier.document_type`
    // y `supplier.tax_regime` a los campos `customer_*` para que el builder UBL
    // recibiera datos. Se preserva AQUÍ, como capa ENCIMA de
    // `resolveAcquirerIdentity` (que no conoce `supplier`), para no romper el
    // spec del support document; ventas (donde sí hay `customer`) nunca tocan
    // `supplier` porque `acquirer_identity` ya resolvió desde ficha o snapshot.
    const support_doc_supplier_fallback_active =
      !invoice.customer && !!invoice.supplier;

    // Las líneas del payload se arman APARTE y antes que el resto porque los
    // tributos por línea se reconstruyen sobre la base que estas mismas líneas
    // declaran (`dianLineExtension`). Derivarla de la fila de la base de datos
    // en vez de la línea ya construida permitiría que la base con la que se
    // calcula el impuesto y la que viaja en `cbc:LineExtensionAmount` no fueran
    // la misma cifra.
    // Líneas con precio impuesto-incluido: se despejan ANTES de armarlas, para
    // que `dianLineExtension` —y con él el `cbc:LineExtensionAmount` que viaja,
    // el `ValFac` del CUFE y la base de los tributos por línea— hablen de la
    // base gravable y no del bruto. Ver `resolveInclusiveLineOverrides`.
    const inclusive_overrides = this.resolveInclusiveLineOverrides(invoice);

    const provider_items: UblDocumentLine[] = (invoice.invoice_items || []).map(
      (item: any) => ({
        description: item.description,
        // Quantity keeps its own scale: UBL InvoicedQuantity is not a monetary
        // value and fractional units (1.5 kg) must survive.
        quantity: item.quantity.toString(),
        // El precio despejado conserva SUS decimales (hasta 6): es el único
        // campo monetario del UBL que los admite, y truncarlo a 2 devolvería el
        // descuadre que FAV06 rechaza. Sin despeje, el precio de siempre.
        unit_price:
          inclusive_overrides.get(item.id)?.unit_price ??
          dianAmount(item.unit_price),
        discount_amount:
          inclusive_overrides.get(item.id)?.discount_amount ??
          dianAmount(item.discount_amount),
        tax_amount: dianAmount(item.tax_amount),
        total_amount: dianAmount(item.total_amount),
        // El SNAPSHOT manda sobre la resolución en vivo. `invoice_items.unit_code`
        // congela la unidad que se emitió, así que un reenvío años después
        // declara lo mismo aunque el producto haya cambiado de unidad de stock
        // entretanto — y la DIAN recomputa el documento sobre lo que recibe, no
        // sobre el catálogo de hoy.
        //
        // El `?? 'EA'` final ya NO es un relleno: `assertLineUnitCodesResolved`
        // acaba de garantizar que sólo llega hasta aquí la línea SIN producto —
        // texto libre, flete, ajuste— donde "cada" es la unidad correcta. Toda
        // línea con producto o llega resuelta, o el documento no se emite.
        unit_code: item.unit_code ?? unitCodeByItem.get(item.id) ?? 'EA',
        // Escala de precio de la línea. Misma función que usa el despeje
        // inclusivo y el prevalidador: tres divisores distintos sobre la misma
        // línea producen tres importes distintos.
        price_unit_quantity: this.resolveEmittedPriceUnitQuantity(item),
      }),
    );

    // Multi-impuesto por línea: sin esto, en una factura mixta IVA + INC todas
    // las líneas heredan el esquema del PRIMER tributo de la cabecera.
    this.attachLineTaxes(
      provider_items,
      invoice.invoice_items || [],
      invoice.invoice_taxes || [],
    );

    if (aiu) {
      this.attachAiuLineExtras(provider_items, invoice.invoice_items || [], aiu);
      // DESPUÉS de `attachAiuLineExtras`, que es quien decide `omit_tax_total`:
      // una línea que calla su grupo no declara base, así que no entra al
      // despeje. Y después de `attachLineTaxes`, para no pisar un desglose que
      // ya vino persistido con su propia base.
      this.attachAiuContratoLineTaxes(
        provider_items,
        invoice.invoice_items || [],
        invoice.invoice_taxes || [],
      );
      // PUERTA, justo después de decidir qué líneas callan su grupo de tributos
      // y ANTES de firmar. Ver `assertAiuLineTaxCoherence`.
      this.assertAiuLineTaxCoherence(invoice, provider_items, aiu);
      this.assertAiuMinimumBase(invoice, provider_items, aiu);
    }

    // ClTec: lectura APARTE y en el punto de uso. Ya no viaja en
    // `INVOICE_INCLUDE` —publicarla mandaba la 14.ª entrada del hash del CUFE al
    // navegador en cada respuesta—, así que se carga aquí, contra la MISMA
    // factura y por el mismo accessor con el que se cargó el documento.
    //
    // Se resuelve ANTES de armar `provider_data` y no dentro del literal porque
    // el literal es síncrono; y no se registra su valor en ningún log ni
    // `details`: quien la necesita diagnosticar mira su longitud, que es lo que
    // ya hace `dian-direct.provider.ts` al rechazar una clave mal formada.
    const resolution_technical_key = await pending.technical_key;

    // Build provider data from invoice
    const provider_data: DianProviderInvoiceData = {
      invoice_number: invoice.invoice_number,
      issuing_store_id: invoice.store_id ?? undefined,
      invoice_type: invoice.invoice_type,
      issue_date: this.formatIssueDate(invoice.issue_date, timezone),
      issue_time: this.formatIssueTime(
        invoice.issue_date,
        timezone,
        invoice.created_at,
      ),
      due_date: invoice.due_date
        ? this.formatIssueDate(invoice.due_date, timezone)
        : undefined,
      // Step 8 — `acquirer_identity` (ficha ⟶ snapshot, ver arriba) manda;
      // `supplier` sólo entra cuando es documento soporte sin `customer`.
      customer_name:
        acquirer_identity.name ?? invoice.supplier?.name ?? undefined,
      customer_tax_id:
        acquirer_identity.document_number ??
        invoice.supplier?.tax_id ??
        undefined,
      customer_address:
        invoice.customer?.addresses?.[0] ??
        invoice.customer_address ??
        invoice.supplier?.addresses ??
        undefined,
      customer_email: acquirer_identity.email ?? undefined,
      customer_phone: acquirer_identity.phone ?? undefined,
      // Antes: sólo `customerFields.customer_document_type` (ficha viva),
      // SIN caer al snapshot de la factura — el bug del incidente. Ahora
      // `acquirer_identity` ya resuelve ficha→snapshot; `supplier` sigue
      // siendo el único respaldo adicional, y sólo para documento soporte.
      customer_document_type:
        acquirer_identity.document_type_literal ??
        (support_doc_supplier_fallback_active
          ? invoice.supplier?.document_type
          : undefined) ??
        undefined,
      customer_verification_digit:
        acquirer_identity.verification_digit ??
        (support_doc_supplier_fallback_active
          ? invoice.supplier?.verification_digit
          : undefined) ??
        undefined,
      // SIEMPRE resuelto ('NATURAL'/'JURIDICA', nunca ambiguo): deriva del
      // CÓDIGO DIAN del documento cuando no vino declarado explícitamente.
      // `translatePersonTypeToStructural` ya no tiene que adivinar.
      customer_person_type: acquirer_identity.person_type,
      // Antes: sólo la ficha viva, SIN caer al snapshot — el mismo bug.
      customer_regime:
        acquirer_identity.tax_regime ??
        (support_doc_supplier_fallback_active
          ? invoice.supplier?.tax_regime
          : undefined) ??
        undefined,
      customer_tax_responsibilities: acquirer_identity.tax_responsibilities,
      customer_ciiu_code: acquirer_identity.ciiu_code,
      customer_is_withholding_agent: acquirer_identity.is_withholding_agent,
      // Anexo §12.2: a document re-sent after contingency must keep its prefix and
      // number and declare InvoiceTypeCode 04, not 01. Absent on a first send.
      // Solo mientras la contingencia declarada siga VIGENTE (48 h desde
      // `contingency_declared_at`). Vencida, o sin declaracion, se firma 01:
      // heredar '04' fuera de plazo hace que la DIAN rechace con CTG01.
      contingency_type:
        invoice.contingency_type &&
        invoice.contingency_declared_at &&
        invoice.contingency_deadline &&
        new Date(invoice.contingency_deadline).getTime() > Date.now()
          ? invoice.contingency_type
          : undefined,
      // dianAmount, not `.toString()`: Prisma.Decimal drops trailing zeros, so
      // a Decimal(12,2) holding 1000.00 serializes as '1000'. The CUFE hashed
      // that bare '1000' while the UBL XML emitted '1000.00', and the DIAN —
      // which recomputes the hash from the XML — rejected every invoice landing
      // on whole pesos. See utils/dian-money.util.ts for the full account.
      subtotal_amount: dianAmount(invoice.subtotal_amount),
      discount_amount: dianAmount(invoice.discount_amount),
      tax_amount: dianAmount(invoice.tax_amount),
      withholding_amount: dianAmount(invoice.withholding_amount),
      total_amount: dianAmount(invoice.total_amount),
      // El documento se emite SIEMPRE en COP; la divisa sólo se DECLARA en
      // `exchange_rate` (ver abajo). Esta moneda es la del documento.
      currency: invoice.currency || undefined,
      // `cbc:CustomizationID` — tipo de operación. Estaba CABLEADO a '10' en el
      // builder, así que un contrato AIU salía declarado como operación estándar
      // y la DIAN no aplicaba sus reglas CAV/CAX: el documento entraba con una
      // base gravable que nadie validaba. NULL ≡ '10', y el builder lo resuelve.
      //
      // Sólo lo lee `UblInvoiceBuilder`: las notas, el documento soporte y el
      // documento equivalente tienen su `CustomizationID` fijado por su propia
      // tabla (20/22, 30/32, 10…), así que este campo no puede contaminarlos.
      operation_type: invoice.operation_type ?? undefined,
      // Divisa pactada. NO cambia `DocumentCurrencyCode` ni ningún `@currencyID`:
      // es una declaración aparte, y sin ella el XML no dice en qué se pactó la
      // operación aunque la factura lo tenga persistido.
      exchange_rate: this.buildExchangeRateDeclaration(invoice),
      // Forma de pago ('1' contado / '2' crédito) → `cac:PaymentMeans/cbc:ID`.
      payment_form: invoice.payment_form ?? undefined,
      // Medio de pago ('10' efectivo, '42' consignación, '48' tarjeta…) →
      // `cbc:PaymentMeansCode`. El nombre difiere del de la columna
      // (`invoices.payment_means_code`) porque el contrato del proveedor es
      // anterior; el builder lee `payment_means` y sin él emitía '10' fijo, o
      // sea declaraba efectivo en toda venta con tarjeta.
      payment_means: invoice.payment_means_code ?? undefined,
      items: provider_items as unknown as any[],
      taxes: (invoice.invoice_taxes || []).map((tax: any) => ({
        tax_name: tax.tax_name,
        tax_rate: dianRate(tax.tax_rate),
        taxable_amount: dianAmount(tax.taxable_amount),
        tax_amount: dianAmount(tax.tax_amount),
        tax_type: tax.tax_type ?? undefined,
      })),
      // `cac:WithholdingTaxTotal`. NO resta de `cbc:PayableAmount` (§11.9.1) y
      // el builder lo escribe en su propio grupo. La tarifa cambia de unidad al
      // mapear — ver `toProviderWithholdings`, que es donde está el peligro.
      withholdings: this.toProviderWithholdings(withholding_lines),
      resolution_number: invoice.resolution?.resolution_number,
      // La REVELADA arriba, no `invoice.resolution?.technical_key`: esa
      // propiedad ya no viene en el objeto cargado y evaluaba a `undefined`,
      // con lo que el proveedor hasheaba el CUFE con ClTec vacía. Es la
      // reproducción exacta del rechazo de producción del §B.0 —hash correcto
      // en apariencia, "Valor del CUFE no está calculado correctamente" de
      // vuelta, y el consecutivo autorizado ya gastado.
      technical_key: resolution_technical_key || undefined,
      // QUI-1536 — la nota (texto libre, fuera del CUFE) lleva el código de la orden.
      notes: invoiceXmlNote(invoice),
      order_reference: invoice.related_invoice?.invoice_number,
      original_invoice_number: invoice.related_invoice?.invoice_number,
      original_invoice_cufe: invoice.related_invoice?.cufe || undefined,
      original_invoice_issue_date: invoice.related_invoice?.issue_date
        ? this.formatIssueDate(invoice.related_invoice.issue_date, timezone)
        : undefined,
      // Concepto DIAN de la nota (`cbc:ResponseCode`). Sólo las notas lo tienen;
      // en cualquier otro documento la columna es NULL y el builder ni lo mira.
      // `|| undefined` porque `ProviderInvoiceData` declara ausencia como
      // `undefined`, no como `null`.
      note_concept_code: invoice.note_concept_code || undefined,
      // CARRIL COMERCIAL — decide cuánto puede exigirle la emisión al
      // adquiriente antes de negarse a emitir. Una factura que nace de una
      // `order` o de una `sales_order` es una venta bajo demanda: punto de
      // venta, mesa o tienda en línea. Ahí al comprador se le piden tipo y
      // número de documento, nombres, apellidos y correo — sin dirección ni
      // municipio, a propósito—, y la venta SIEMPRE tiene que poder emitir.
      // Sin `order_id` ni `sales_order_id` el documento nació en el módulo de
      // facturación electrónica, con el cliente creado por completo, y ahí sí
      // se exige la identidad fiscal entera.
      sale_rail:
        invoice.order_id || invoice.sales_order_id ? 'on_demand' : 'advanced',
    };

    if (
      (invoice.invoice_type === 'credit_note' ||
        invoice.invoice_type === 'debit_note') &&
      (!invoice.related_invoice ||
        invoice.related_invoice.status !== 'accepted' ||
        invoice.related_invoice.accounting_entity_id !==
          invoice.accounting_entity_id ||
        !invoice.related_invoice.cufe)
    ) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_SCOPE_INVALID,
        'Credit and debit notes require an accepted original invoice with fiscal key in the same accounting entity.',
        {
          invoice_id: id,
          related_invoice_id: invoice.related_invoice?.id,
          accounting_entity_id: invoice.accounting_entity_id,
        },
      );
    }

    // Resolve the correct provider for this store at runtime
    const provider = await pending.provider;
    this.assertProviderSupports(provider, invoice.invoice_type);

    // sts:InvoiceControl — la autorización de numeración que respalda el
    // consecutivo. Sale del RESOLVEDOR ÚNICO, el mismo que consume la ruta de
    // habilitación, para que ambos caminos declaren lo mismo por construcción.
    //
    // SE RESUELVE AQUÍ Y NO AL ARMAR EL PAYLOAD, y el orden importa: las dos cosas
    // lanzan, así que quien va primero decide el error que ve quien opera. Si el
    // proveedor no puede emitir este tipo de documento, la causa es eso — no que su
    // resolución esté inactiva, que mandaría a revisar la resolución equivocada. Y
    // `assertProviderSupports` es la comprobación más barata de las dos, además de
    // la que su propio comentario declara como el rechazo temprano.
    //
    // El documento soporte SÍ lo lleva: su numeración la autoriza la DIAN
    // (Res. 000167/2021, DSAB04–DSAB12 1..1; `requires_authorized_range` en
    // FISCAL_DOCUMENT_REQUIREMENTS). Solo la nota de ajuste se excluye: su serie
    // NAS es interna y su anexo no define el grupo.
    if (this.requiresInvoiceControl(invoice.invoice_type)) {
      provider_data.control = resolveInvoiceControl(
        invoice.resolution,
        timezone,
        new Date(),
        {
          resolution_id: invoice.resolution?.id,
          document_type: invoice.invoice_type,
        },
      );
    }
    const dian_configuration_id = await pending.dian_configuration_id;
    if (is_support_document) {
      const settled = await this.precheckSupport(provider, provider_data, invoice);
      if (settled) return settled;
    }
    if (supplier_address) {
      await this.prisma.invoices.updateMany({
        where: { id, status: 'validated' },
        data: { customer_address: supplier_address as Prisma.InputJsonValue },
      });
    }
    if (invoice.invoice_type === 'credit_note' || invoice.invoice_type === 'debit_note') {
      // Keep the parent lock/transaction wholly before fiscal-ledger writes and
      // provider I/O; timeout/retry evidence must retain the durable reservation.
      await this.creditNoteBalance.ensureForSend(id);
    }
    const transmission = await this.fiscal_ledger.ensureInvoiceTransmission({
      invoice,
      provider_data,
      dian_configuration_id,
      user_id: this.getContext().user_id,
      ...(is_support_document && invoice.status === 'rejected'
        ? { allow_corrected_payload: true }
        : {}),
      ...(is_support_document && invoice.status === 'validated'
        ? { allow_corrected_unsent: true }
        : {}),
    });

    // Send to provider
    // RESERVA ATOMICA antes de tocar la DIAN. Punto unico por el que pasan todos
    // los llamadores: si otro ya transmite esta factura, lanza
    // FISCAL_SEND_IN_PROGRESS y se propaga tal cual — sin estado, sin
    // contingencia, sin markError (la transmision ajena sigue en vuelo).
    await this.fiscal_ledger.claimSubmission(transmission.id);
    if (is_support_resend) {
      await this.claimSupportResend(invoice, supplier_snapshot, transmission.id);
    }

    let provider_response: ProviderResponse;
    try {
      if (invoice.invoice_type === 'credit_note') {
        provider_response = await provider.sendCreditNote(provider_data);
      } else if (invoice.invoice_type === 'debit_note') {
        if (!provider.sendDebitNote) {
          throw new Error(
            'Debit note submission is not implemented for the resolved fiscal provider.',
          );
        }
        provider_response = await provider.sendDebitNote(provider_data);
      } else if (
        invoice.invoice_type === 'purchase_invoice' ||
        invoice.invoice_type === 'support_document'
      ) {
        provider_response = await provider.sendSupportDocument!(provider_data);
      } else if (invoice.invoice_type === 'support_adjustment_note') {
        provider_response =
          await provider.sendSupportAdjustmentNote!(provider_data);
      } else if (invoice.invoice_type === 'pos_equivalent_document') {
        provider_response =
          await provider.sendEquivalentDocument!(provider_data);
      } else if (invoice.invoice_type === 'equivalent_adjustment_note') {
        provider_response =
          await provider.sendEquivalentAdjustmentNote!(provider_data);
      } else {
        provider_response = await provider.sendInvoice(provider_data);
      }
    } catch (error) {
      const cause = error instanceof Error ? error : new Error(String(error));
      this.logger.error(
        `Failed to send invoice #${id} to provider: ${cause.message}`,
      );

      if (
        error instanceof VendixHttpException &&
        error.errorCode === ErrorCodes.FISCAL_IDEMPOTENCY_CONFLICT.code
      ) {
        throw error;
      }

      // Enqueue for retry if it's a transient error (network, timeout, SOAP fault)
      // Don't retry certificate expiry or validation errors
      const is_transient = this.isTransientError(cause);
      if (is_transient) {
        this.retry_queue
          .enqueue(id, invoice.organization_id, invoice.store_id, cause.message)
          .catch((e) =>
            this.logger.error(
              `Failed to enqueue invoice #${id} for retry: ${e.message}`,
            ),
          );
      }

      await this.fiscal_ledger.markError(transmission.id, cause);

      // UN ERROR YA TIPADO SE RESPETA. El proveedor lanza con nombre propio
      // —`INVOICING_PROVIDER_003` cuando la resolución no tiene ClTec, el gate
      // fiscal, el rechazo del contexto— y cada uno trae su código, su mensaje y
      // sus `details`. Reemplazarlos por _001 no solo pierde el detalle: afirma
      // que hubo un fallo de comunicación con la DIAN cuando lo que hubo fue un
      // dato ausente, y manda a revisar la red en vez de la resolución.
      if (error instanceof VendixHttpException) {
        throw error;
      }

      // Lo que queda SÍ es un fallo de transporte o de preparación del envío: la
      // DIAN no llegó a juzgar el documento. `_001` (502) es correcto — pero con
      // la causa real, no con la frase genérica del catálogo, que era todo lo que
      // el operador recibía.
      throw new VendixHttpException(
        ErrorCodes.INVOICING_PROVIDER_001,
        cause.message?.trim().slice(0, PROVIDER_MESSAGE_MAX_LENGTH) || undefined,
        {
          invoice_id: id,
          fiscal_transmission_id: transmission.id,
          retry_scheduled: is_transient,
        },
      );
    }

    const sent_fiscal_key =
      provider_response.cufe ||
      provider_response.cude ||
      provider_response.cuds ||
      provider_response.cune ||
      invoice.cufe ||
      undefined;

    // REGLA 90: la DIAN ya proceso este documento. No es un rechazo: se confirma
    // con GetStatus y, si esta aceptado, se aplica la aceptacion.
    if (
      !provider_response.success &&
      provider_response.provider_data?.already_processed === true
    ) {
      const status = await this.queryStatusSafely(provider, sent_fiscal_key, id);
      if (status?.status === 'accepted') {
        const resolved = this.buildResponseFromStatus(
          provider_response,
          status,
          sent_fiscal_key,
          'get_status_regla_90',
          'Documento procesado anteriormente por la DIAN y confirmado válido vía GetStatus',
        );
        return this.applyDianAcceptance({
          id,
          invoice,
          transmission_id: transmission.id,
          provider_response: resolved,
          provider_data,
          acquirer_identity,
          is_support_document,
          withholding_batches,
        });
      }

      // P7b · La DIAN dice «procesado anteriormente» pero NUESTRO documento
      // no está aceptado (respuesta legible de GetStatus): la DIAN ya tiene ese
      // prefijo+número con otro documento. Se quema y se reemite con el
      // siguiente libre, sin error para el cajero. No aplica al REENVÍO de un
      // rechazado (regla DIAN: se corrige y se reenvía con el MISMO número);
      // sí a sus reemisiones automáticas.
      const first_send =
        invoice.status !== 'rejected' || (options.duplicate_reissues ?? 0) > 0;
      if (first_send && this.isLegibleNonAcceptance(status)) {
        const reissued = await this.reissueAfterDuplicateNumber({
          id,
          invoice,
          transmission_id: transmission.id,
          provider_response,
          detail: `Regla 90 con GetStatus=${status?.status ?? 'unknown'}`,
          attempts: options.duplicate_reissues ?? 0,
        });
        if (reissued) return reissued;
      }
    }

    // TIMEOUT / DIAN NO DISPONIBLE. Ya NO se declara contingencia automatica
    // (el '04' heredado provocaba CTG01 en los reenvios). Se consulta GetStatus:
    // si la DIAN alcanzo a aceptar, se aplica; si no, error reintentable normal.
    if (
      !provider_response.success &&
      (provider_response.provider_data?.timed_out === true ||
        provider_response.contingency_eligible)
    ) {
      const status = await this.queryStatusSafely(provider, sent_fiscal_key, id);
      if (status?.status === 'accepted') {
        const resolved = this.buildResponseFromStatus(
          provider_response,
          status,
          sent_fiscal_key,
          'get_status_timeout',
          'Transmisión sin respuesta de la DIAN y confirmada válida vía GetStatus',
        );
        return this.applyDianAcceptance({
          id,
          invoice,
          transmission_id: transmission.id,
          provider_response: resolved,
          provider_data,
          acquirer_identity,
          is_support_document,
          withholding_batches,
        });
      }

      const reason =
        provider_response.message ||
        `La DIAN no respondió (${provider_response.failure_class ?? 'timeout'})`;
      if (is_support_document) {
        await this.fiscal_ledger.markUnanswered(
          transmission.id,
          new Error(reason),
          provider_response,
        );
      } else {
        await this.fiscal_ledger.markError(transmission.id, new Error(reason));
      }
      this.retry_queue
        .enqueue(id, invoice.organization_id, invoice.store_id, reason)
        .catch((e) =>
          this.logger.error(
            `Failed to enqueue invoice #${id} for retry: ${e.message}`,
          ),
        );
      throw new VendixHttpException(
        ErrorCodes.INVOICING_PROVIDER_001,
        reason.trim().slice(0, PROVIDER_MESSAGE_MAX_LENGTH) || undefined,
        {
          invoice_id: id,
          fiscal_transmission_id: transmission.id,
          retry_scheduled: true,
        },
      );
    }

    if (!provider_response.success) {
      // P7b · Rechazo por número ya usado ante la DIAN: quemar y reemitir.
      const duplicate_rule = this.extractRuleRejections(provider_response).find(
        (r) => DUPLICATE_NUMBER_RULE_TEXT.test(r.text),
      );
      if (duplicate_rule) {
        const reissued = await this.reissueAfterDuplicateNumber({
          id,
          invoice,
          transmission_id: transmission.id,
          provider_response,
          detail: `${duplicate_rule.code}: ${duplicate_rule.text}`,
          attempts: options.duplicate_reissues ?? 0,
        });
        if (reissued) return reissued;
      }
      if (
        is_support_document &&
        DIAN_IN_PROCESS_CODES.includes(
          dianStatusCode(provider_response.provider_data),
        )
      ) {
        return this.markSupportInProcess(id, transmission.id, provider_response);
      }
      const rejected_fiscal_key =
        provider_response.cufe ||
        provider_response.cude ||
        provider_response.cuds ||
        provider_response.cune;
      await this.fiscal_ledger.markRejected(transmission.id, provider_response);
      const rejectedData: Prisma.invoicesUpdateManyMutationInput = {
          status: 'rejected',
          send_status: 'sent_error',
          transmission_status: 'rejected',
          dian_status: 'rejected',
          accounting_status: 'blocked',
          sent_at: new Date(),
          cufe: rejected_fiscal_key,
          qr_code: provider_response.qr_code,
          xml_document: provider_response.xml_document,
          pdf_url: provider_response.pdf_url,
          provider_response: {
            ...this.toProviderEvidence(provider_response),
            ...(this.extractRuleRejections(provider_response).length
              ? { errors: this.extractRuleRejections(provider_response) }
              : {}),
          },
        };
      const rejected = invoice.invoice_type === 'credit_note' || invoice.invoice_type === 'debit_note'
        ? await this.creditNoteBalance.transition(
            id,
            rejectedData,
            INVOICE_INCLUDE,
            'definitive_rejection',
            invoice.status,
          )
        : await this.prisma.invoices.update({
            where: { id },
            data: rejectedData,
            include: INVOICE_INCLUDE,
          });

      this.announceDianRejection(
        { ...invoice, id, invoice_number: rejected.invoice_number },
        provider_response,
      );

      // EL MOTIVO REAL, NO SOLO EL HECHO. La DIAN nombra la regla que se violó
      // («Valor del CUFE no está calculado correctamente») y esa frase es la única
      // que le dice al comerciante qué corregir. Viaja en `details.dian_errors`
      // —la misma lista que queda persistida en `provider_response`— para que el
      // frontend pueda enumerarla en vez de mostrar «documento rechazado» a secas.
      const rejection = this.extractDianRejection(provider_response);
      const rule_rejections = this.extractRuleRejections(provider_response);

      this.logger.warn(
        `Invoice #${id} (${rejected.invoice_number}) rejected by provider: ${
          provider_response.message || 'no provider message'
        }${
          rejection.dian_errors.length
            ? ` | DIAN: ${rejection.dian_errors
                .map((reason) =>
                  reason.code ? `${reason.code} ${reason.message}` : reason.message,
                )
                .join(' ; ')}`
            : ''
        }`,
      );

      throw new VendixHttpException(
        ErrorCodes.INVOICING_PROVIDER_004,
        rule_rejections.length
          ? `La DIAN rechazó el documento — ${rule_rejections
              .map((r) => `${r.code}: ${r.text}`)
              .join(' | ')}`
          : this.dianRejectionMessage(provider_response, rejection),
        {
          invoice_id: id,
          tracking_id: provider_response.tracking_id,
          ...rejection,
          ...(rule_rejections.length ? { errors: rule_rejections } : {}),
        },
      );
    }

    const fiscal_key =
      provider_response.cufe ||
      provider_response.cude ||
      provider_response.cuds ||
      provider_response.cune;

    if (!provider_response.tracking_id || !fiscal_key) {
      await this.fiscal_ledger.markError(
        transmission.id,
        new Error('Provider response is missing fiscal acceptance evidence.'),
        'FISCAL_EVIDENCE_MISSING',
      );
      await this.prisma.invoices.update({
        where: { id },
        data: {
          send_status: 'sent_error',
          transmission_status: 'error',
          dian_status: 'error',
          accounting_status: 'blocked',
          provider_response: this.toProviderEvidence(provider_response),
        },
      });

      throw new VendixHttpException(
        ErrorCodes.INVOICING_PROVIDER_004,
        'Provider response is missing fiscal acceptance evidence.',
        {
          invoice_id: id,
          tracking_id: provider_response.tracking_id,
          // Una respuesta que se declara exitosa pero no trae CUFE ni tracking
          // suele traer el porqué en el estado de la DIAN. Es lo único que hay
          // para diagnosticarla, así que también viaja.
          ...this.extractDianRejection(provider_response),
        },
      );
    }

    return this.applyDianAcceptance({
      id,
      invoice,
      transmission_id: transmission.id,
      provider_response,
      provider_data,
      acquirer_identity,
      is_support_document,
      withholding_batches,
    });
  }

  /** Avisa a contabilidad y a los webhooks que la DIAN aceptó el documento. */
  private async emitAccepted(
    updated: any,
    is_support_document: boolean,
    extra: {
      withholding_breakdown: WithholdingLine[];
      /** Lo que el documento le bajó a una cuenta por pagar ya castigada. */
      written_off_amount?: number;
      /** Compra que ya registró inventario, IVA y proveedor al recibirse. */
      purchase_order_id?: number;
      tracking_id?: string;
    },
  ): Promise<void> {
    await (updated.financial_account_id
      ? this.event_emitter.emitAsync.bind(this.event_emitter)
      : this.event_emitter.emit.bind(this.event_emitter))(
      is_support_document ? 'support_document.accepted' : 'invoice.accepted',
      {
        invoice_id: updated.id,
        invoice_number: updated.invoice_number,
        financial_account_id: updated.financial_account_id ?? undefined,
        invoice_type: updated.invoice_type,
        tracking_id: extra.tracking_id,
        organization_id: updated.organization_id,
        store_id: updated.store_id,
        accounting_entity_id: updated.accounting_entity_id,
        subtotal_amount: Number(updated.subtotal_amount),
        discount_amount: Number(updated.discount_amount),
        tax_amount: Number(updated.tax_amount),
        // Plan Despacho Economía — FASE 4 paso 14. Propagar shipping_amount al
        // listener de auto-entry para que separe producto vs flete.
        shipping_amount: Number(updated.shipping_amount ?? 0),
        tax_breakdown: buildTaxBreakdown(updated.invoice_taxes || []),
        withholding_amount: Number(updated.withholding_amount),
        withholding_breakdown: extra.withholding_breakdown,
        total_amount: Number(updated.total_amount),
        supplier_id: updated.supplier_id,
        expense_account_code: updated.expense_account_code ?? undefined,
        written_off_amount: extra.written_off_amount || undefined,
        purchase_order_id: extra.purchase_order_id,
        customer: updated.customer
          ? {
              id: updated.customer.id,
              name: `${updated.customer.first_name} ${updated.customer.last_name}`.trim(),
              tax_id: updated.customer.document_number ?? undefined,
            }
          : undefined,
        user_id: this.getContext().user_id,
      },
    );
  }

  /**
   * Aplica una aceptacion de la DIAN: ledger, factura, CxP de documento soporte,
   * retenciones y evento contable. Extraido de `send()`; lo comparten el camino
   * directo y la resolucion por GetStatus (Regla 90 / timeout).
   */
  private async applyDianAcceptance(params: {
    id: number;
    invoice: any;
    transmission_id: number;
    provider_response: ProviderResponse;
    provider_data: any;
    acquirer_identity: ResolvedAcquirerIdentity;
    is_support_document: boolean;
    withholding_batches: WithholdingBatch[];
  }) {
    const {
      id,
      invoice,
      transmission_id,
      provider_response,
      provider_data,
      acquirer_identity,
      is_support_document,
      withholding_batches,
    } = params;
    const fiscal_key =
      provider_response.cufe ||
      provider_response.cude ||
      provider_response.cuds ||
      provider_response.cune;

    // A repeated fiscal confirmation repairs only the contract projection;
    // it must not re-run accounting, withholding, or event side effects.
    if (invoice.status === 'accepted') {
      if (invoice.invoice_type === 'credit_note' || invoice.invoice_type === 'debit_note') {
        return this.persistAcceptedInvoiceAndContract(invoice, { status: 'accepted' });
      }
      await markContractFiscalAcceptance(this.prisma, invoice);
      return invoice;
    }

    await this.fiscal_ledger.markAccepted(transmission_id, provider_response);

    const acceptance_at = new Date();
    const settlement_id = is_support_document
      ? await this.openSupportSettlement(invoice, withholding_batches)
      : null;

    // Persist the accepted invoice and contract projection atomically.
    const accepted = await this.persistAcceptedInvoiceAndContract(invoice, {
        status: 'accepted',
        send_status: 'sent_ok',
        transmission_status: 'accepted',
        dian_status: 'accepted',
        accounting_status: 'provisional',
        fiscal_document_type: this.fiscalDocumentType(invoice.invoice_type),
        sent_at: new Date(),
        accepted_at: acceptance_at,
        cufe: fiscal_key,
        qr_code: provider_response.qr_code,
        xml_document: provider_response.xml_document,
        pdf_url: provider_response.pdf_url,
        provider_response: this.toProviderEvidence(provider_response),
        // Snapshot del adquirente que VIAJÓ a la DIAN: lo que el documento
        // declaró es lo que queda en la fila (ficha viva → snapshot ya
        // resueltos en `provider_data`). `?? undefined` = no pisar con null
        // una columna que ya tenía valor cuando el resolvedor no aportó dato.
        customer_name: provider_data.customer_name ?? undefined,
        customer_tax_id: provider_data.customer_tax_id ?? undefined,
        customer_document_type: provider_data.customer_document_type ?? undefined,
        customer_verification_digit:
          provider_data.customer_verification_digit ?? undefined,
        customer_email: provider_data.customer_email ?? undefined,
        customer_phone: provider_data.customer_phone ?? undefined,
        customer_tax_regime: provider_data.customer_regime ?? undefined,
        customer_fiscal_responsibilities:
          provider_data.customer_tax_responsibilities ?? undefined,
        customer_person_type: acquirer_identity.person_type ?? undefined,
    });

    // LAS MISMAS líneas que se declararon en el XML, ahora persistidas. No se
    // vuelven a resolver: el documento ya salió con ellas y el asiento tiene que
    // hablar de esas y no de las que la configuración diga dentro de un segundo.
    let updated = accepted;
    if (settlement_id != null) {
      updated = await this.settleOrQueueSupport(
        accepted,
        settlement_id,
        provider_response.tracking_id,
      );
    } else {
      await this.emitAccepted(accepted, false, {
        withholding_breakdown: await this.persistWithholdingBatches(
          accepted,
          withholding_batches,
        ),
        tracking_id: provider_response.tracking_id,
      });
    }

    this.logger.log(
      `Invoice #${id} (${updated.invoice_number}) accepted by provider`,
    );
    return updated;
  }

  /**
   * QUI-683 — `GET store/invoicing/:id/dian-status`: qué contesta la DIAN HOY
   * sobre la llave fiscal guardada (CUDS en el documento soporte).
   *
   * Sólo lectura: no sincroniza la fila. Reutiliza el `checkStatus` del
   * proveedor (GetStatus) con la configuración DIAN del tipo de documento —el
   * soporte firma con la habilitación `support_document`, no con la de
   * facturación—. La búsqueda va por el cliente con alcance de tienda, así que
   * un id de otra tienda es un 404 y la DIAN ni se consulta.
   */
  async getDianStatus(id: number): Promise<InvoiceDianStatusReport> {
    const invoice = await this.prisma.invoices.findFirst({
      where: { id },
      select: {
        id: true,
        invoice_number: true,
        invoice_type: true,
        status: true,
        cufe: true,
      },
    });
    if (!invoice) {
      throw new VendixHttpException(ErrorCodes.INVOICING_FIND_001);
    }

    const invoice_type = String(invoice.invoice_type);
    const document_key_label: InvoiceDianStatusReport['document_key_label'] =
      SUPPORT_DOCUMENT_TYPES.has(invoice_type)
        ? 'CUDS'
        : invoice_type === 'sales_invoice' || invoice_type === 'export_invoice'
          ? 'CUFE'
          : 'CUDE';

    if (!invoice.cufe) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_STATUS_002,
        `Este documento todavía no tiene ${document_key_label}: no se ha transmitido a la DIAN, así que no hay estado que consultar.`,
        { invoice_id: id, invoice_status: invoice.status },
      );
    }

    const configuration_type = this.configurationType(invoice_type);
    const provider = await this.resolver.resolve({ configuration_type });

    let status: StatusResponse;
    try {
      status = await provider.checkStatus(invoice.cufe, { configuration_type });
    } catch (error) {
      if (error instanceof VendixHttpException) {
        throw error;
      }
      const cause = error instanceof Error ? error.message : String(error);
      throw new VendixHttpException(
        ErrorCodes.INVOICING_PROVIDER_001,
        `No fue posible consultar el estado en la DIAN: ${cause}`
          .trim()
          .slice(0, PROVIDER_MESSAGE_MAX_LENGTH),
        { invoice_id: id },
      );
    }

    const provider_data = (status.provider_data ?? {}) as {
      dian_status_code?: unknown;
      rule_messages?: unknown;
      timed_out?: unknown;
    };
    const dian_status_code =
      typeof provider_data.dian_status_code === 'string'
        ? provider_data.dian_status_code
        : null;
    // Sin respuesta legible no hay veredicto: `checkStatus` reporta `rejected`
    // cuando el parseo falla, y pintar eso como rechazo mentiría.
    const dian_status: InvoiceDianStatusReport['dian_status'] =
      status.status === 'error' ||
      provider_data.timed_out === true ||
      dian_status_code === 'PARSE_ERROR'
        ? 'unavailable'
        : status.status;
    const rules = Array.isArray(provider_data.rule_messages)
      ? provider_data.rule_messages
          .filter(
            (rule): rule is { code: unknown; text: unknown; severity: unknown } =>
              typeof rule === 'object' && rule !== null,
          )
          .map((rule) => ({
            code: String(rule.code ?? ''),
            text: String(rule.text ?? ''),
            severity: String(rule.severity ?? ''),
          }))
      : [];

    return {
      invoice_id: invoice.id,
      invoice_number: invoice.invoice_number,
      invoice_type,
      document_key: invoice.cufe,
      document_key_label,
      local_status: String(invoice.status),
      dian_status,
      dian_status_code,
      message: status.message?.trim() || null,
      rules,
      checked_at: new Date().toISOString(),
    };
  }

  /**
   * Señal del rechazo para los webhooks de /v1 y el aviso al equipo: no cambia
   * nada del documento y `emit` no espera a los listeners.
   */
  private announceDianRejection(invoice: any, response: ProviderResponse): void {
    const rejection = this.extractDianRejection(response);
    this.event_emitter.emit('invoice.dian_rejected', {
      invoice_id: invoice.id,
      store_id: invoice.store_id,
      organization_id: invoice.organization_id,
      invoice_type: invoice.invoice_type,
      invoice_number: invoice.invoice_number,
      reason:
        rejection.dian_errors
          .slice(0, 3)
          .map((r) => (r.code ? `${r.code}: ${r.message}` : r.message))
          .join(' | ') ||
        rejection.dian_status_description ||
        response.message ||
        null,
    });
  }

  /** La DIAN lo recibió y aún no decide: ni aceptado ni rechazado. */
  private async markSupportInProcess(
    id: number,
    transmission_id: number,
    response: ProviderResponse,
  ) {
    await this.fiscal_ledger.markInProcess(transmission_id, response);
    this.logger.log(`Support document #${id} is still being processed by the DIAN`);
    return this.prisma.invoices.update({
      where: { id },
      data: {
        status: 'sent',
        send_status: 'sending',
        transmission_status: 'submitted',
        dian_status: 'pending',
        accounting_status: 'blocked',
        sent_at: new Date(),
        cufe:
          response.cufe || response.cude || response.cuds || response.cune,
        qr_code: response.qr_code,
        xml_document: response.xml_document,
        provider_response: this.toProviderEvidence(response),
      },
      include: INVOICE_INCLUDE,
    });
  }

  /**
   * Pregunta a la DIAN por un documento soporte en proceso y aplica lo que
   * conteste. No lo vuelve a enviar.
   */
  async confirmSupportDocument(
    id: number,
  ): Promise<{ invoice: any; outcome: SupportDocumentOutcome }> {
    const invoice = await this.getInvoice(id);
    if (!this.isSupportDocumentType(invoice.invoice_type)) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_STATUS_002,
        'Solo los documentos soporte se confirman así.',
        { invoice_id: id },
      );
    }
    if (invoice.status === 'accepted') {
      await this.completeSupportSettlement(id);
      return { invoice: await this.getInvoice(id), outcome: 'accepted' };
    }
    const attempt = await this.unconfirmedSupportAttempt(invoice);
    if (!attempt) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_STATUS_002,
        'Este documento no está en proceso en la DIAN.',
        { invoice_id: id, invoice_status: invoice.status },
      );
    }

    const configuration_type = this.configurationType(invoice.invoice_type);
    const provider = await this.resolver.resolve({ configuration_type });
    let status: StatusResponse;
    try {
      status = await provider.checkStatus(attempt.cuds, { configuration_type });
    } catch (error) {
      if (error instanceof VendixHttpException) throw error;
      throw new VendixHttpException(
        ErrorCodes.INVOICING_PROVIDER_001,
        'No fue posible consultar el estado en la DIAN. Inténtalo de nuevo en unos minutos.',
        { invoice_id: id },
      );
    }

    const verdict = dianVerdictFromStatus(status);
    if (verdict === 'accepted') {
      return {
        invoice: await this.acceptConfirmedSupport(invoice, attempt, status),
        outcome: 'accepted',
      };
    }

    const not_received =
      dianStatusCode(status.provider_data) === DIAN_NOT_FOUND_CODE &&
      Date.now() - new Date(attempt.sent_at ?? 0).getTime() >
        DIAN_NOT_FOUND_GRACE_MS;
    if (verdict !== 'rejected' && !not_received) {
      return { invoice, outcome: 'in_process' };
    }

    // Sin recibir también queda como «rechazado»: es el estado desde el que se
    // corrige y se reenvía con el mismo número. `dian_status` los distingue.
    const response: ProviderResponse = {
      ...attempt.response,
      success: false,
      message: not_received
        ? 'La DIAN no tiene este documento. Vuelve a enviarlo: conserva el mismo número.'
        : (status.message ?? undefined),
      provider_data: status.provider_data,
    };
    const dian_status = not_received ? 'error' : 'rejected';
    const saved = await this.prisma.invoices.updateMany({
      where: { id, status: invoice.status },
      data: {
        status: 'rejected',
        send_status: 'sent_error',
        transmission_status: dian_status,
        dian_status,
        accounting_status: 'blocked',
        cufe: attempt.cuds,
        provider_response: {
          ...this.toProviderEvidence(response),
          ...(this.extractRuleRejections(response).length
            ? { errors: this.extractRuleRejections(response) }
            : {}),
        },
      },
    });
    if (saved.count === 1) {
      const transmission =
        await this.fiscal_ledger.findInvoiceTransmission(invoice);
      if (transmission && not_received) {
        await this.fiscal_ledger.markError(
          transmission.id,
          response.message,
          DIAN_DOCUMENT_NOT_FOUND,
        );
      } else if (transmission) {
        await this.fiscal_ledger.markRejected(transmission.id, response);
      }
      if (!not_received) this.announceDianRejection(invoice, response);
    }
    return {
      invoice: await this.getInvoice(id),
      outcome: not_received ? 'not_received' : 'rejected',
    };
  }

  private async acceptConfirmedSupport(
    invoice: any,
    attempt: UnconfirmedSupportAttempt,
    status: StatusResponse,
  ) {
    // Un envío sin respuesta seguía como «validado» o «rechazado»: pasa a «en
    // proceso» con los datos de ese envío. Así nadie lo corrige mientras se
    // contabiliza y, si el proceso se corta, se puede volver a confirmar.
    if (invoice.status === 'rejected' || invoice.status === 'validated') {
      const moved = await this.prisma.invoices.updateMany({
        where: { id: invoice.id, status: invoice.status },
        data: {
          status: 'sent',
          send_status: 'sending',
          transmission_status: 'submitted',
          dian_status: 'pending',
          sent_at: attempt.sent_at ?? new Date(),
          cufe: attempt.cuds,
          provider_response: this.toProviderEvidence(attempt.response),
        },
      });
      if (moved.count !== 1) {
        throw new VendixHttpException(ErrorCodes.FISCAL_SEND_IN_PROGRESS);
      }
      invoice = await this.getInvoice(invoice.id);
    }
    // Antes de reservar la aceptación: si la lectura falla, se puede reintentar.
    const withholding_batches = await this.resolveWithholdingBatches(
      invoice,
      true,
    );
    const transmission =
      await this.fiscal_ledger.findInvoiceTransmission(invoice);
    if (
      !transmission ||
      !(await this.fiscal_ledger.claimAcceptance(transmission.id, {
        cuds: attempt.cuds,
        tracking_id:
          status.tracking_id || attempt.response.tracking_id || attempt.cuds,
      }))
    ) {
      const current = await this.getInvoice(invoice.id);
      if (current.status === 'accepted') return current;
      // La confirmación anterior se cortó después de guardar la respuesta de
      // la DIAN: se termina con esa evidencia.
      if (
        transmission?.accepted_at &&
        current.status === 'sent' &&
        Date.now() - new Date(transmission.accepted_at).getTime() >
          DIAN_NOT_FOUND_GRACE_MS
      ) {
        return this.accept(invoice.id);
      }
      throw new VendixHttpException(ErrorCodes.FISCAL_SEND_IN_PROGRESS);
    }
    return this.applyDianAcceptance({
      id: invoice.id,
      invoice,
      transmission_id: transmission.id,
      provider_response: this.buildResponseFromStatus(
        attempt.response,
        status,
        attempt.cuds,
        'get_status_support_document',
        'Documento soporte confirmado válido por la DIAN',
      ),
      provider_data: {},
      acquirer_identity: resolveAcquirerIdentity({
        snapshot: invoice,
        customer: undefined,
      }),
      is_support_document: true,
      withholding_batches,
    });
  }

  /** ¿Queda un envío de este documento soporte sin respuesta de la DIAN? */
  async hasUnconfirmedSupport(id: number): Promise<boolean> {
    return (
      (await this.unconfirmedSupportAttempt(await this.getInvoice(id))) != null
    );
  }

  /**
   * El envío por el que falta preguntarle a la DIAN, o `null` si no hay ninguno.
   * Un reenvío que se quedó sin respuesta solo queda en el registro de
   * transmisiones: el documento conserva la respuesta del rechazo anterior.
   */
  private async unconfirmedSupportAttempt(
    invoice: any,
  ): Promise<UnconfirmedSupportAttempt | null> {
    if (!this.isSupportDocumentType(invoice.invoice_type)) return null;
    if (invoice.status === 'rejected' || invoice.status === 'validated') {
      const transmission =
        await this.fiscal_ledger.findInvoiceTransmission(invoice);
      const cuds = transmission?.cuds || invoice.cufe;
      if (
        cuds &&
        transmission &&
        ['error', 'retrying'].includes(transmission.transmission_status) &&
        transmission.error_code !== DIAN_DOCUMENT_NOT_FOUND
      ) {
        return {
          cuds,
          sent_at: transmission.sent_at ?? invoice.sent_at,
          response: (transmission.provider_response ??
            invoice.provider_response ??
            {}) as unknown as ProviderResponse,
        };
      }
    }
    if (
      !invoice.cufe ||
      (invoice.status !== 'sent' &&
        !(invoice.status === 'rejected' && this.awaitsDianVerdict(invoice)))
    ) {
      return null;
    }
    return {
      cuds: invoice.cufe,
      sent_at: invoice.sent_at,
      response: (invoice.provider_response ?? {}) as ProviderResponse,
    };
  }

  /** Quedó como rechazado, pero la DIAN no lo rechazó: aún puede aceptarlo. */
  private awaitsDianVerdict(invoice: any): boolean {
    return (
      this.isSupportDocumentType(invoice.invoice_type) &&
      Boolean(invoice.cufe) &&
      invoice.dian_status !== 'error' &&
      DIAN_IN_PROCESS_CODES.includes(
        dianStatusCode(invoice.provider_response?.provider_data),
      )
    );
  }

  /**
   * Antes de reenviar, corregir o anular un documento sin respuesta definitiva
   * se confirma con la DIAN: podría estar aceptado.
   */
  private async settleUnconfirmedSupport(invoice: any): Promise<any> {
    if (invoice.status !== 'rejected' && !this.awaitsDianVerdict(invoice)) {
      return invoice;
    }
    if (!(await this.unconfirmedSupportAttempt(invoice))) return invoice;
    const { invoice: current, outcome } = await this.confirmSupportDocument(
      invoice.id,
    );
    if (outcome === 'in_process') {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_SEND_IN_PROGRESS,
        'La DIAN todavía está procesando este documento. Consulta su estado en unos minutos.',
        { invoice_id: invoice.id },
      );
    }
    return current;
  }

  /** Deja listo para corregir un documento soporte rechazado. */
  async assertSupportCorrectable(id: number): Promise<void> {
    const invoice = await this.settleUnconfirmedSupport(
      await this.getInvoice(id),
    );
    if (
      invoice.status !== 'rejected' ||
      !this.isSupportDocumentType(invoice.invoice_type)
    ) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_REJECTED_CORRECTION_001,
        invoice.status === 'accepted'
          ? 'La DIAN aceptó este documento: ya no se corrige. Usa una nota de ajuste.'
          : 'Solo se corrige un documento soporte que la DIAN rechazó.',
        { invoice_id: id, status: invoice.status },
      );
    }
    const transmission =
      await this.fiscal_ledger.findInvoiceTransmission(invoice);
    if (transmission?.transmission_status === 'submitted') {
      throw new VendixHttpException(ErrorCodes.FISCAL_SEND_IN_PROGRESS);
    }
  }

  /**
   * El reenvío ya reservó la transmisión: toma el documento solo si es el mismo
   * que se preparó. Si alguien lo corrigió entretanto, no se transmite.
   */
  private async claimSupportResend(
    invoice: any,
    supplier_snapshot: Record<string, unknown> | null,
    transmission_id: number,
  ): Promise<void> {
    // La columna guarda microsegundos y Node lee milisegundos.
    const read_at = invoice.updated_at ? new Date(invoice.updated_at) : null;
    const claimed = await this.prisma.invoices.updateMany({
      where: {
        id: invoice.id,
        status: 'rejected',
        updated_at: read_at
          ? { gte: read_at, lt: new Date(read_at.getTime() + 1) }
          : null,
      },
      data: { ...supplier_snapshot, updated_at: new Date() },
    });
    if (claimed.count === 1) return;
    await this.fiscal_ledger.releaseSubmission(transmission_id);
    throw new VendixHttpException(
      ErrorCodes.INVOICING_REJECTED_CORRECTION_001,
      'El documento cambió mientras se enviaba. Recárgalo y vuelve a enviarlo.',
      { invoice_id: invoice.id },
    );
  }

  /**
   * Comprueba el documento antes de registrar el envío, para que corregir lo que
   * falle no choque con un intento anterior. Si ya hubo uno sin respuesta se
   * pregunta por él: aceptado, se devuelve; no recibido, queda para corregir.
   */
  private async precheckSupport(
    provider: InvoiceProviderAdapter,
    provider_data: DianProviderInvoiceData,
    invoice: any,
  ): Promise<any | null> {
    try {
      await provider.precheckSupportDocument?.(provider_data);
      return null;
    } catch (error) {
      if (!(error instanceof VendixHttpException)) {
        // Un fallo técnico lo repite y lo clasifica el envío.
        this.logger.warn(
          `Precheck of support document #${invoice.id} failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return null;
      }
      if (
        invoice.status === 'validated' &&
        (await this.unconfirmedSupportAttempt(invoice))
      ) {
        const confirmed = await this.confirmSupportDocument(invoice.id).catch(
          (cause: Error) => {
            this.logger.warn(
              `Support document #${invoice.id} not confirmed: ${cause?.message}`,
            );
            return null;
          },
        );
        if (confirmed?.outcome === 'accepted') return confirmed.invoice;
      }
      throw error;
    }
  }

  /**
   * La dirección de la ficha para un documento que no llegó a la DIAN y guardó una
   * copia sin código postal; `null` si no hace falta o la ficha tampoco lo tiene.
   */
  private async completedSupplierAddress(
    invoice: any,
  ): Promise<Record<string, unknown> | null> {
    const current = invoice.supplier?.addresses;
    if (
      invoice.status !== 'validated' ||
      !hasColombianPostalCode(current?.postal_code) ||
      hasColombianPostalCode(invoice.customer_address?.postal_code)
    ) {
      return null;
    }
    const attempt = await this.fiscal_ledger.findInvoiceTransmission(invoice);
    return !attempt || this.fiscal_ledger.failedWithoutKey(invoice, attempt)
      ? current
      : null;
  }

  /** El reenvío lleva los datos que el proveedor tiene hoy en su ficha. */
  private currentSupplierSnapshot(invoice: any): Record<string, unknown> | null {
    const { supplier } = invoice;
    if (!supplier?.tax_id) return null;
    // Un NIT puede venir con su dígito pegado; en el documento van aparte.
    const is_nit = ['31', 'NIT'].includes(
      String(supplier.document_type ?? '').trim().toUpperCase(),
    );
    const [number, digit] = is_nit
      ? String(supplier.tax_id).trim().split('-')
      : [String(supplier.tax_id).trim(), undefined];
    return {
      customer_name: supplier.name,
      customer_tax_id: number,
      customer_document_type: supplier.document_type,
      customer_verification_digit:
        supplier.verification_digit || digit || null,
      customer_address: supplier.addresses ?? undefined,
    };
  }

  private async queryStatusSafely(
    provider: any,
    fiscal_key: string | undefined,
    invoice_id: number,
  ): Promise<StatusResponse | null> {
    if (!fiscal_key || typeof provider?.checkStatus !== 'function') return null;
    try {
      return await provider.checkStatus(fiscal_key);
    } catch (error) {
      this.logger.warn(
        `GetStatus failed for invoice #${invoice_id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  private buildResponseFromStatus(
    sent: ProviderResponse,
    status: StatusResponse,
    sent_fiscal_key: string | undefined,
    resolved_via: string,
    message: string,
  ): ProviderResponse {
    const cufe = status.cufe || sent.cufe || sent_fiscal_key;
    return {
      ...sent,
      success: true,
      tracking_id: status.tracking_id || sent.tracking_id || cufe || '',
      cufe: sent.cude || sent.cuds || sent.cune ? sent.cufe : cufe,
      cude: status.cude || sent.cude,
      cuds: status.cuds || sent.cuds,
      cune: status.cune || sent.cune,
      message,
      contingency_eligible: false,
      provider_data: {
        ...(sent.provider_data ?? {}),
        ...(status.provider_data ?? {}),
        resolved_via,
      },
    };
  }

  /**
   * GetStatus dio un rechazo EXPLÍCITO (código 99 con errores de validación).
   * El 98 «en proceso», el 66 «no encontrado», cualquier otro código, un
   * cuerpo sin código, un timeout o un parseo ilegible NO cuentan: el original
   * todavía puede quedar aceptado, así que no se quema ni se reemite
   * (revisión r2, hallazgo 1). Ver `dianVerdictFromStatus`.
   */
  private isLegibleNonAcceptance(status: StatusResponse | null): boolean {
    return dianVerdictFromStatus(status) === 'rejected';
  }

  /**
   * P7b · Red de seguridad: la DIAN rechazó el documento porque ya tiene ese
   * prefijo+número (aceptado desde otra resolución, tienda o sistema). El
   * número queda QUEMADO con registro (`invoice_number_recycles`, estado
   * `burned`, quién: sistema) y el MISMO documento se renumera con el
   * siguiente libre por (emisor (NIT), prefijo) y se reenvía, sin mostrarle un
   * error al cajero. Acotado a {@link MAX_DUPLICATE_REISSUES}; agotado, sigue
   * el camino normal de rechazo. Devuelve `null` si no se reemitió.
   */
  private async reissueAfterDuplicateNumber(params: {
    id: number;
    invoice: any;
    transmission_id: number;
    provider_response: ProviderResponse;
    detail: string;
    attempts: number;
  }): Promise<any | null> {
    const { id, invoice, transmission_id, provider_response, detail, attempts } =
      params;
    if (attempts >= MAX_DUPLICATE_REISSUES) {
      this.logger.error(
        `Invoice #${id} (${invoice.invoice_number}): DIAN duplicate-number rejection again after ` +
          `${attempts} reissues; leaving it rejected for manual review`,
      );
      return null;
    }
    if (!invoice.invoice_number || invoice.resolution_id == null) return null;
    const document_type =
      invoice.invoice_type === 'purchase_invoice'
        ? 'support_document'
        : invoice.invoice_type === 'export_invoice'
          ? 'sales_invoice'
          : invoice.invoice_type;

    await this.fiscal_ledger.markRejected(transmission_id, provider_response);
    await this.prisma.withoutScope().$transaction((tx: any) =>
      burnInvoiceNumber(tx, {
        organization_id: invoice.organization_id,
        accounting_entity_id: invoice.accounting_entity_id,
        store_id: invoice.store_id ?? null,
        resolution_id: invoice.resolution_id,
        document_type,
        invoice_number: invoice.invoice_number,
        source_document_id: id,
        released_by_user_id: null,
        note: detail.slice(0, 500),
      }),
    );

    const assigned = await this.invoice_number_generator.generateNextNumber({
      document_type,
      accounting_entity_id: invoice.accounting_entity_id,
      organization_id: invoice.organization_id,
      store_id: invoice.store_id,
    });
    // P2-1 · El número nuevo ya se confirmó: si la fila no lo recibe, se
    // libera en vez de quedar quemado (reserva puesta, sin documento).
    try {
      await this.prisma.invoices.update({
        where: { id },
        data: {
          invoice_number: assigned.invoice_number,
          resolution_id: assigned.resolution_id,
          cufe: null,
        },
      });
    } catch (error) {
      await this.invoice_number_generator.releaseAfterFailedCreation?.(
        assigned,
        {
          organization_id: invoice.organization_id,
          accounting_entity_id: invoice.accounting_entity_id,
          store_id: invoice.store_id ?? null,
          document_type,
        },
      );
      throw error;
    }
    await this.invoice_number_generator.linkRecycled?.(assigned, id);
    this.logger.warn(
      `Invoice #${id}: the DIAN already holds ${invoice.invoice_number} (${detail}); burned it and reissuing ` +
        `as ${assigned.invoice_number} (attempt ${attempts + 1}/${MAX_DUPLICATE_REISSUES})`,
    );
    return this.send(id, { duplicate_reissues: attempts + 1 });
  }

  private extractRuleRejections(
    response: ProviderResponse,
  ): { code: string; text: string }[] {
    const raw = response.provider_data?.rule_messages;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (m: any) =>
          m && m.severity === 'rechazo' && typeof m.text === 'string' && m.text,
      )
      .map((m: any) => ({ code: String(m.code ?? ''), text: m.text }));
  }

  async accept(id: number) {
    const invoice = await this.getInvoice(id);
    if (invoice.status === 'accepted') {
      if (invoice.invoice_type === 'credit_note' || invoice.invoice_type === 'debit_note') {
        return this.persistAcceptedInvoiceAndContract(invoice, { status: 'accepted' });
      }
      await markContractFiscalAcceptance(this.prisma, invoice);
      return invoice;
    }
    // Q46 = B · DT-72: aceptar un documento ya emitido toca la DIAN y pide el
    // plan; el documento no cambia de estado si el plan no lo incluye.
    await this.assertInvoicingAreaActive(invoice, 'document_event');
    this.validateTransition(invoice.status, 'accepted');
    await this.assertFiscalPeriodOpen(
      invoice.accounting_entity_id,
      invoice.issue_date,
      'accept',
      Number(invoice.organization_id),
    );

    const accepted_transmission =
      await this.fiscal_ledger.findAcceptedInvoiceTransmission(invoice);
    if (!accepted_transmission) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_PROVIDER_004,
        'Invoice cannot be accepted without accepted DIAN ledger evidence.',
        { invoice_id: id },
      );
    }

    const fiscal_key =
      accepted_transmission.cufe ||
      accepted_transmission.cude ||
      accepted_transmission.cuds ||
      accepted_transmission.cune;
    if (!accepted_transmission.tracking_id || !fiscal_key) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_PROVIDER_004,
        'Accepted DIAN ledger evidence is missing tracking ID or fiscal key.',
        { invoice_id: id, fiscal_transmission_id: accepted_transmission.id },
      );
    }

    const acceptance_at = new Date();
    const settlement_id = this.isSupportDocumentType(invoice.invoice_type)
      ? await this.openSupportSettlement(
          invoice,
          await this.resolveWithholdingBatches(invoice, true),
        )
      : null;

    const accepted = await this.persistAcceptedInvoiceAndContract(invoice, {
        status: 'accepted',
        send_status: 'sent_ok',
        transmission_status: 'accepted',
        dian_status: 'accepted',
        accounting_status: 'provisional',
        accepted_at: acceptance_at,
        cufe: fiscal_key,
    });

    let updated = accepted;
    if (settlement_id != null) {
      updated = await this.settleOrQueueSupport(accepted, settlement_id);
    } else {
      await this.emitAccepted(accepted, false, {
        withholding_breakdown: await this.resolveWithholdingForInvoice(
          accepted,
          false,
        ),
      });
    }

    this.logger.log(`Invoice #${id} (${updated.invoice_number}) accepted`);
    return updated;
  }

  async reject(id: number) {
    const invoice = await this.getInvoice(id);
    // Q46 = B · DT-72: rechazar un documento ya emitido pide el plan, igual que
    // aceptarlo. Solo el plan: el área no se agrega aquí (F2-R14).
    await this.planEmissionGate?.assertIncludes(
      'invoicing',
      {
        organization_id: invoice.organization_id,
        store_id: invoice.store_id,
      },
      { document: 'document_event', document_number: invoice.invoice_number },
    );
    this.validateTransition(invoice.status, 'rejected');
    await this.assertFiscalPeriodOpen(
      invoice.accounting_entity_id,
      invoice.issue_date,
      'reject',
      Number(invoice.organization_id),
    );

    const rejectData: Prisma.invoicesUpdateManyMutationInput = {
        status: 'rejected',
        send_status: 'sent_error',
      };
    const updated = invoice.invoice_type === 'credit_note' || invoice.invoice_type === 'debit_note'
      ? await this.creditNoteBalance.transition(
          id,
          rejectData,
          INVOICE_INCLUDE,
          'none',
          invoice.status,
        )
      : await this.prisma.invoices.update({
          where: { id },
          data: rejectData,
          include: INVOICE_INCLUDE,
        });

    this.logger.log(`Invoice #${id} (${updated.invoice_number}) rejected`);
    return updated;
  }

  async cancel(id: number) {
    const invoice = await this.getInvoice(id);

    // Simétrico a `void()`: descartar sólo aplica mientras el documento no haya
    // salido hacia la DIAN. Pedirlo sobre uno transmitido no es un capricho del
    // usuario —es el mismo botón, sobre otra fila— y merece que la respuesta
    // nombre la salida correcta (anular si lo rechazaron, nota crédito si lo
    // aceptaron) en vez de un «transición inválida» que no dice a dónde ir.
    if (
      !VALID_TRANSITIONS[invoice.status as InvoiceStatus]?.includes('cancelled')
    ) {
      const route = resolveDiscardRoute(invoice);
      throw new VendixHttpException(
        ErrorCodes.INVOICING_STATUS_001,
        route?.action && route.action !== 'cancel'
          ? `Este documento ya salió hacia la DIAN, así que no se descarta: usa «${route.label}». ${route.reason}`
          : `Este documento no se puede descartar en su estado actual. ${route?.reason ?? ''}`.trim(),
        {
          invoice_id: id,
          invoice_status: invoice.status,
          discard_route: route ?? null,
        },
      );
    }

    this.validateTransition(invoice.status, 'cancelled');
    await this.assertFiscalPeriodOpen(
      invoice.accounting_entity_id,
      invoice.issue_date,
      'cancel',
      Number(invoice.organization_id),
    );

    const updated = invoice.invoice_type === 'credit_note' || invoice.invoice_type === 'debit_note'
      ? await this.creditNoteBalance.transition(
          id,
          { status: 'cancelled' },
          INVOICE_INCLUDE,
          'pretransmission_cancel',
          invoice.status,
        )
      : await this.prisma.invoices.update({
          where: { id },
          data: { status: 'cancelled' },
          include: INVOICE_INCLUDE,
        });

    this.logger.log(`Invoice #${id} (${updated.invoice_number}) cancelled`);
    // R5 · Nunca salió hacia la DIAN: su número vuelve a la bolsa.
    return this.releaseDiscardedNumber(invoice, updated, 'cancelled_before_send');
  }

  /**
   * R5b · Número de un documento descartado (cancelado o rechazo DEFINITIVO
   * anulado), en una transacción propia. Regla (Rafael, 10-dic):
   * - solo vuelve a la bolsa si el documento NUNCA salió hacia la DIAN, o si la
   *   DIAN lo rechazó de forma definitiva y se descarta del todo;
   * - si salió y no hay certeza (timeout, error de transmisión), primero se
   *   consulta GetStatus; sin certeza NO se libera: queda `pending_review` para
   *   revisión manual y el documento conserva su número;
   * - aceptado (en la fila, en el ledger o por GetStatus): nunca.
   * La regla vive en `classifyDiscardedNumber`. Nunca hace fallar el descarte:
   * si la liberación falla, el número queda en el documento y se registra.
   */
  private async releaseDiscardedNumber<T extends { invoice_number?: string | null }>(
    before: any,
    updated: T,
    reason: NumberRecycleReason,
  ): Promise<T> {
    try {
      if (!before?.invoice_number || before.resolution_id == null) return updated;
      const client = this.prisma.withoutScope();
      // Ledger ordenado de la fila más antigua a la más reciente: la ÚLTIMA
      // manda (un reenvío con timeout deja `error` en el ledger aunque la
      // factura siga `rejected`).
      const ledger: Array<{ transmission_status: string | null }> =
        (await client.fiscal_transmissions?.findMany?.({
          where: { source_type: 'invoice', source_id: before.id },
          select: { transmission_status: true },
          orderBy: [{ updated_at: 'asc' }, { id: 'asc' }],
        })) ?? [];
      let evidence: DiscardEvidence = {
        ledger_statuses: ledger.map((t) => t.transmission_status),
      };
      // Si salió hacia la DIAN, SIEMPRE se consulta GetStatus: la fila y el
      // ledger solos nunca bastan para liberar.
      if (
        classifyDiscardedNumber(before, reason, evidence) !== 'never' &&
        documentLeftForDian(before, evidence)
      ) {
        evidence = {
          ...evidence,
          dian_verdict: await this.dianVerdictForDiscard(before),
        };
      }
      const outcome = classifyDiscardedNumber(before, reason, evidence);
      if (outcome === 'never') return updated;
      const recycle_id = await client.$transaction((tx: any) =>
        releaseDiscardedDocumentNumber(tx, before, reason, {
          document_survives: true,
          evidence,
          // Sin contexto (job del sistema) lo liberó el sistema.
          released_by_user_id: RequestContextService.getContext()?.user_id ?? null,
        }),
      );
      if (recycle_id == null) return updated;
      if (outcome === 'pending_review') {
        this.logger.warn(
          `Invoice #${before.id}: number ${before.invoice_number} NOT released — the DIAN status is uncertain ` +
            `(${evidence.dian_verdict ?? 'not queried'}); marked pending_review (record #${recycle_id})`,
        );
        return updated;
      }
      this.logger.log(
        `Invoice #${before.id}: number ${before.invoice_number} released (${reason}, recycle #${recycle_id})`,
      );
      return { ...updated, invoice_number: null };
    } catch (error) {
      this.logger.error(
        `Invoice #${before.id}: could not release ${before.invoice_number} (${reason}): ${(error as Error)?.message ?? error}`,
      );
      return updated;
    }
  }

  /**
   * GetStatus para decidir el número de un documento descartado que salió hacia
   * la DIAN. Solo el código 99 con errores es rechazo definitivo; el 66, el 98,
   * otro código, un fallo, timeout o parseo ilegible es `unknown` (no se
   * libera: queda `pending_review`).
   */
  private async dianVerdictForDiscard(invoice: any): Promise<DianVerdict> {
    if (!invoice?.cufe) return 'unknown';
    try {
      const configuration_type = this.configurationType(String(invoice.invoice_type));
      const provider = await this.resolver.resolve({ configuration_type });
      if (typeof provider?.checkStatus !== 'function') return 'unknown';
      const status = await provider.checkStatus(invoice.cufe, { configuration_type });
      // Lista blanca por código: solo 99 con errores es rechazo definitivo.
      return dianVerdictFromStatus(status);
    } catch (error) {
      this.logger.warn(
        `GetStatus before discarding invoice #${invoice?.id} failed: ${(error as Error)?.message ?? error}`,
      );
      return 'unknown';
    }
  }

  async void(id: number) {
    const invoice = await this.settleUnconfirmedSupport(
      await this.getInvoice(id),
    );

    // El caso ACEPTADO se atiende ANTES de las dos compuertas genéricas, y el
    // orden es lo único que hace útil el mensaje. Con `accepted: []` en la
    // tabla, `validateTransition` contestaría «transición inválida» —cierto,
    // pero mudo sobre qué hacer—, y con el período cerrado ganaría el error de
    // período, que aquí es una respuesta a la pregunta equivocada: la factura
    // no se anula ni con el período abierto. Quien pregunta necesita saber que
    // el camino es una nota crédito (o, en un documento soporte, una nota de
    // ajuste), no que la transición no existe.
    if (invoice.status === 'accepted') {
      const route = resolveDiscardRoute(invoice);
      throw new VendixHttpException(
        ErrorCodes.INVOICING_STATUS_002,
        route.action === 'adjustment_note'
          ? 'Un documento soporte aceptado por la DIAN no se anula: emite una nota de ajuste al documento soporte que lo corrija. La anulación sólo aplica a documentos que la DIAN nunca aceptó.'
          : 'Un documento aceptado por la DIAN no se anula: emite una nota crédito que lo corrija o lo revierta. La anulación sólo aplica a documentos que la DIAN nunca aceptó.',
        {
          invoice_id: id,
          invoice_status: invoice.status,
          discard_route: route,
        },
      );
    }

    // ANULAR NO ES LA SALIDA DE TODOS LOS ESTADOS, Y DECIRLO IMPORTA.
    //
    // Un borrador se DESCARTA (`cancel`), no se anula: nunca se transmitió, así
    // que no hay nada ante la DIAN que dejar sin efecto. `validateTransition`
    // contestaría «no se puede pasar de draft a voided», que es cierto y es
    // inútil — nombra la transición que falta en vez de la acción que sí
    // funciona. Ése es literalmente el atasco reportado: «me dice que primero
    // debo cancelarla, pero no hay forma de cancelarla», sobre un documento
    // cuya salida existía y se llamaba distinto.
    //
    // Se resuelve ANTES de `validateTransition` para que el mensaje dirigido
    // gane sobre el genérico, igual que hace la guarda de `accepted` de arriba.
    if (!VALID_TRANSITIONS[invoice.status as InvoiceStatus]?.includes('voided')) {
      const route = resolveDiscardRoute(invoice);
      throw new VendixHttpException(
        ErrorCodes.INVOICING_STATUS_001,
        route?.action === 'cancel'
          ? `Este documento no se anula porque nunca se transmitió a la DIAN: usa «${route.label}». ${route.reason}`
          : `Este documento no se puede anular en su estado actual. ${route?.reason ?? ''}`.trim(),
        {
          invoice_id: id,
          invoice_status: invoice.status,
          discard_route: route ?? null,
        },
      );
    }

    this.validateTransition(invoice.status, 'voided');
    await this.assertFiscalPeriodOpen(
      invoice.accounting_entity_id,
      invoice.issue_date,
      'void',
      Number(invoice.organization_id),
    );

    // Flujos P1.3: a governed void waits for its approval request (after the
    // state and period checks, so a request is never opened for a void that
    // could not happen). Credit/debit notes are not governed here.
    const gate = await enforceInvoiceVoidApproval(this.prisma, id);

    const updated = invoice.invoice_type === 'credit_note' || invoice.invoice_type === 'debit_note'
      ? await this.creditNoteBalance.transition(
          id,
          { status: 'voided' },
          INVOICE_INCLUDE,
          'pretransmission_cancel',
          invoice.status,
        )
      : await this.prisma.$transaction(async (tx) => {
          await consumeApproval(tx, gate);
          const voided = await tx.invoices.update({
            where: { id },
            data: { status: 'voided' },
            include: INVOICE_INCLUDE,
          });
          // Flujos P1.1: invoice.voided in the same transaction
          await recordTriggerEvent(tx, 'invoice.voided', {
            store_id: voided.store_id,
            invoice_id: voided.id,
            invoice_number: voided.invoice_number,
            total_amount: voided.total_amount,
            reason: null,
          });
          return voided;
        });

    this.logger.log(`Invoice #${id} (${updated.invoice_number}) voided`);
    // R5 · Rechazo DEFINITIVO que se anula en vez de corregirse: el número
    // vuelve a la bolsa. Un rechazado que se corrige y reenvía (`send()`)
    // conserva su número y nunca pasa por aquí.
    return this.releaseDiscardedNumber(invoice, updated, 'dian_rejected_voided');
  }

  getValidTransitions(currentStatus: string): InvoiceStatus[] {
    return VALID_TRANSITIONS[currentStatus as InvoiceStatus] || [];
  }

  /**
   * Determines if an error is transient (network, timeout, SOAP fault)
   * and therefore eligible for retry.
   * Non-transient: certificate expiry, validation errors, missing config.
   */
  /**
   * Records a document expedited under DIAN contingency (Anexo §12.2, Type 04).
   *
   * State choice, and why each one: `transmission_status: 'contingency'` (not
   * `rejected`, not `error`) because the document is valid and deliverable;
   * `dian_status: 'pending'` because the DIAN has not judged it and still must;
   * `accounting_status` is left untouched because a contingency invoice is a real
   * sale that must post — blocking it would create an accounting hole for the
   * duration of a DIAN outage.
   *
   * The retry queue keeps ownership of the 48 h retransmission: this method
   * declares the state and enqueues, it never gives up on the document.
   */
  private async handleContingency(
    id: number,
    invoice: { organization_id: number; store_id: number },
    transmission_id: number,
    provider_response: ProviderResponse,
  ): Promise<void> {
    const reason =
      provider_response.message ||
      `La DIAN no respondió (${provider_response.failure_class ?? 'dian_error'})`;

    await this.fiscal_ledger.markError(transmission_id, new Error(reason));

    await this.prisma.invoices.update({
      where: { id },
      data: {
        transmission_status: 'contingency',
        dian_status: 'pending',
        send_status: 'sent_error',
        sent_at: new Date(),
        xml_document: provider_response.xml_document,
        provider_response: this.toProviderEvidence(provider_response),
      },
    });

    // Sets contingency_type/declared_at/deadline idempotently — the 48 h run from
    // the FIRST declaration, so a later retry must not push the deadline forward.
    await this.retry_queue.declareContingency(id, reason);

    await this.retry_queue
      .enqueue(id, invoice.organization_id, invoice.store_id, reason)
      .catch((e) =>
        this.logger.error(
          `Failed to enqueue contingency invoice #${id} for retry: ${e.message}`,
        ),
      );

    this.logger.warn(
      `Invoice #${id} expedited under DIAN contingency (Type 04): ${reason}`,
    );
  }

  private isTransientError(error: any): boolean {
    const message = (error.message || '').toLowerCase();

    // Non-retryable patterns
    const non_retryable = [
      'certificado',
      'certificate',
      'expiró',
      'expired',
      'no active dian configuration',
      'store context required',
      'invalid state transition',
      'must have at least one item',
    ];

    if (non_retryable.some((pattern) => message.includes(pattern))) {
      return false;
    }

    // Retryable patterns
    const retryable = [
      'econnrefused',
      'econnreset',
      'etimedout',
      'enotfound',
      'socket hang up',
      'timeout',
      'network',
      'soap',
      '503',
      '502',
      '500',
      'service unavailable',
      'bad gateway',
    ];

    return retryable.some((pattern) => message.includes(pattern));
  }
}

/** Reembolsos vigentes de un pago que no dicen qué unidades se devolvieron. */
export const UNITLESS_REFUNDS = {
  where: {
    state: { notIn: [...VOID_REFUND_STATES] },
    refund_items: { none: {} },
  },
  select: { amount: true },
} satisfies Prisma.payments$refundsArgs;

/**
 * Saldo de una orden: `grand_total` menos los pagos cobrados (`succeeded` /
 * `captured`). Una sola definición para la puerta de pago de `validate()`/
 * `send()` y para la decisión de facturar a crédito en el emit de un paso:
 * si divergieran, la orden pasaría una puerta y toparía con la otra.
 *
 * QUI-1261 — un pago `partially_refunded`/`refunded` también se cobró: lo
 * devuelto por unidades ya no se factura (`keepUnrefundedOrderUnits`). Lo
 * devuelto sin decir qué unidades (pasarela) sí es saldo, porque la orden sigue
 * completa. Solo cuenta si el llamador cargó `refunds: UNITLESS_REFUNDS`.
 *
 * QUI-1376 — lo que una ruta no entregó ni cobró tampoco se debe ni se factura.
 * Solo cuenta si el llamador cargó `dispatch_notes: ORDER_ROUTE_RETURNS`.
 */
export function computeOrderUnpaidBalance(order: {
  grand_total?: Prisma.Decimal | number | string | null;
  payments?: ReadonlyArray<{
    state: unknown;
    amount: Prisma.Decimal | number | string;
    refunds?: ReadonlyArray<{ amount: Prisma.Decimal | number | string }> | null;
  }> | null;
} & OrderRouteReturns): { settled: Prisma.Decimal; remaining: Prisma.Decimal } {
  const settled = (order.payments ?? []).reduce(
    (sum, payment) =>
      ['succeeded', 'captured'].includes(String(payment.state))
        ? sum.plus(payment.amount)
        : payment.refunds &&
            ['partially_refunded', 'refunded'].includes(String(payment.state))
          ? payment.refunds.reduce(
              (left, refund) => left.minus(refund.amount),
              sum.plus(payment.amount),
            )
          : sum,
    new Prisma.Decimal(0),
  );
  const remaining = new Prisma.Decimal(order.grand_total ?? 0)
    .minus(undeliveredValue(order))
    .minus(settled);
  return { settled, remaining };
}
