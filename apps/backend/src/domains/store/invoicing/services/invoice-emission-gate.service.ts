import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { startRead } from '@common/utils/start-read.util';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { FiscalGateService } from '@common/services/fiscal-gate.service';
import { FiscalStatusResolverService } from '@common/services/fiscal-status-resolver.service';
import { FiscalEmissionPendingService } from '@common/services/fiscal-emission-pending.service';
import {
  EmissionEvaluation,
  EmissionPendingItem,
  FiscalProcessReadinessService,
} from '@common/services/fiscal-process-readiness.service';
import {
  PlanEmissionDocument,
  PlanEmissionFamily,
  PlanEmissionGateService,
} from '../../subscriptions/services/plan-emission-gate.service';

export interface EmissionGateContext {
  organization_id?: number | null;
  store_id?: number | null;
}

export interface EmissionGateOptions {
  /** Number the merchant sees, for `document_event` messages (never an id). */
  document_number?: string | null;
  /**
   * `false` skips the enablement step. `send`/`accept` on an already numbered
   * document never asked for it and F2 does not add it (F2-R14).
   */
  enablement?: boolean;
}

/** `error_code` of a Vendix error, or `null` for anything else. */
export function fiscalErrorCodeOf(error: unknown): string | null {
  return error instanceof VendixHttpException ? error.errorCode : null;
}

/** F2-R4: which document of the S3 table an `invoice_type` emits. */
export function emissionDocumentFor(
  invoice_type: string | null | undefined,
): PlanEmissionDocument {
  switch (invoice_type) {
    case 'credit_note':
      return 'credit_note';
    case 'debit_note':
      return 'debit_note';
    case 'support_document':
      return 'support_document';
    case 'support_adjustment_note':
      return 'support_adjustment';
    case 'pos_equivalent_document':
    case 'equivalent_adjustment_note':
      return 'pos_equivalent';
    default:
      return 'invoice';
  }
}

/** F2-R5: the assistant every data block points to. */
export const EMISSION_WIZARD_URL = '/admin/fiscal/wizard';

/**
 * F2-R5 · pending keys. They are the `PendingItem` keys of S7 so F5a reads the
 * same names. Routes are frontend routes, without ids (DT-68).
 */
export const EMISSION_PENDING = {
  area: {
    key: 'fiscal.invoicing_area',
    label: 'Activar la facturación electrónica',
    action_route: EMISSION_WIZARD_URL,
  },
  certificate: {
    key: 'dian.certificate',
    label: 'Certificado digital',
    action_route: '/admin/invoicing/activation',
  },
  enablement: {
    key: 'dian.enablement',
    label: 'Habilitación ante la DIAN en producción',
    action_route: '/admin/invoicing/activation',
  },
} as const satisfies Record<string, EmissionPendingItem>;

/** Cómo se nombra cada pendiente dentro de la frase «falta …». */
const PENDING_PHRASE: Record<string, string> = {
  [EMISSION_PENDING.area.key]: 'activar la facturación electrónica',
  [EMISSION_PENDING.certificate.key]: 'el certificado digital',
  [EMISSION_PENDING.enablement.key]: 'la habilitación ante la DIAN en producción',
};

/** «Así no va a funcionar la emisión: falta {lista}.» (F2-R5, R4). */
export function emissionDataMessage(pending: EmissionPendingItem[]): string {
  const labels = pending.map(
    (p) => PENDING_PHRASE[p.key] ?? p.label.charAt(0).toLowerCase() + p.label.slice(1),
  );
  const list =
    labels.length <= 1
      ? labels.join('')
      : `${labels.slice(0, -1).join(', ')} y ${labels[labels.length - 1]}`;
  return `Así no va a funcionar la emisión: falta ${list}.`;
}

/**
 * Las compuertas que hay que cruzar ANTES de gastar un consecutivo: área fiscal
 * activa, plan que incluye la emisión (QUI-680) y habilitación viva.
 *
 * Vivían como métodos privados de `InvoicingService` y por eso el carril de
 * notas de crédito —que está en otro servicio— no las cruzaba. Medido en vivo el
 * 2026-08-24 sobre la misma tienda, en el mismo minuto y con el mismo token:
 * `POST /store/invoicing` respondía **403 `INVOICING_ENABLEMENT_001`** y
 * `POST /store/invoicing/credit-notes` respondía **201**, gastando el
 * consecutivo de la resolución 40 (`current_number` 5 → 6). Un consecutivo
 * gastado no se devuelve.
 *
 * Se extrae y NO se copia a propósito: el criterio tiene que ser uno. Copiarlo
 * daría dos implementaciones del mismo predicado que divergen la primera vez que
 * alguien toque una — el patrón que este dominio ya midió más de una vez.
 *
 * `InvoicingService` delega aquí y conserva el nombre de su método privado, así
 * que sus tres sitios de llamada (`create`, `createFromOrder`,
 * `createFromSalesOrder`) no cambian.
 */
/**
 * F2-R5/F2-R8: el 403 `INVOICING_AREA_001` con lo que falta. Lo comparten este
 * servicio y `InvoiceFlowService` (send/accept), para que el área inactiva se
 * diga igual en los dos caminos.
 */
export function invoicingAreaError(
  context: EmissionGateContext,
  family: PlanEmissionFamily = 'invoicing',
): VendixHttpException {
  const pending = [{ ...EMISSION_PENDING.area }];
  return new VendixHttpException(
    ErrorCodes.INVOICING_AREA_001,
    `${emissionDataMessage(pending)} Actívala en Configuración fiscal antes de emitir documentos.`,
    {
      family,
      ...(context.store_id != null && { store_id: Number(context.store_id) }),
      pending,
      wizard_url: EMISSION_WIZARD_URL,
    },
  );
}

@Injectable()
export class InvoiceEmissionGateService implements OnModuleInit {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly fiscalGate: FiscalGateService,
    // QUI-680: opcional para no romper los specs que construyen con `new` ni
    // contextos sin `SubscriptionsModule`; sin él no se consulta el plan.
    @Optional()
    private readonly planEmissionGate?: PlanEmissionGateService,
    // F2-R6: el proceso `emission` de `isProcessReady` delega aquí. Se registra
    // al iniciar el módulo para que haya un solo candado y no dos.
    @Optional()
    private readonly processReadiness?: FiscalProcessReadinessService,
    // F5-R8 (Q6 = A): an area activated with pending items holds emission
    // until they are completed. Optional for specs built with `new`.
    @Optional()
    private readonly statusResolver?: FiscalStatusResolverService,
    @Optional()
    private readonly emissionPending?: FiscalEmissionPendingService,
  ) {}

  onModuleInit(): void {
    this.processReadiness?.registerEmissionEvaluator((ctx) =>
      this.evaluate('invoicing', 'invoice', ctx),
    );
  }

  /**
   * F2 · el candado de emisión (DT-4): **(1) plan** de la tienda que emite
   * (DT-73: `context.store_id` es la tienda del documento, también desde la
   * organización) → 403 `PLAN_MODULE_NOT_INCLUDED`; **(2) datos**: área →
   * `INVOICING_AREA_001`, habilitación → `INVOICING_ENABLEMENT_001`. La
   * resolución la juzga después `InvoiceNumberGenerator` con sus códigos de F8,
   * justo antes de numerar. El primer candado que falla responde; los
   * siguientes no se evalúan.
   */
  async assertCanEmit(
    family: PlanEmissionFamily,
    document: PlanEmissionDocument,
    context: EmissionGateContext,
    opts: EmissionGateOptions = {},
  ): Promise<void> {
    // Las cuatro compuertas solo leen: arrancan juntas y se juzgan en el orden
    // de siempre, así que el motivo que ve la persona no cambia.
    const area = startRead(() =>
      this.assertInvoicingAreaEnabled(context, family),
    );
    const live =
      opts.enablement !== false
        ? startRead(() => this.assertElectronicEmissionLive(context, family))
        : undefined;
    const blocking =
      opts.enablement !== false
        ? startRead(() => this.assertNoBlockingPending(context, family))
        : undefined;
    await this.planEmissionGate?.assertIncludes(
      family,
      {
        organization_id: context.organization_id ?? null,
        store_id: context.store_id ?? null,
      },
      { document, document_number: opts.document_number },
    );
    await area;
    await live;
    await blocking;
  }

  /**
   * F5-R8 (Q6 = A · DT-39): the third data lock. When the assistant activated
   * the invoicing area with steps still missing (`activated_with_pending`),
   * nothing is sent to the DIAN while a pending item with `blocks_emission`
   * remains. Completing them releases emission on the next action, with no
   * listener or migration. Areas activated complete (or before F5) are never
   * flagged, so they behave exactly as before.
   */
  async assertNoBlockingPending(
    context: EmissionGateContext,
    family: PlanEmissionFamily = 'invoicing',
  ): Promise<void> {
    if (family !== 'invoicing' || !this.statusResolver || !this.emissionPending) {
      return;
    }
    const organization_id = Number(context.organization_id);
    if (!Number.isFinite(organization_id)) return;
    const store_id = context.store_id != null ? Number(context.store_id) : null;

    const { fiscal_status } = await this.statusResolver.getStatusBlock(
      organization_id,
      store_id,
    );
    if (fiscal_status.invoicing?.activated_with_pending !== true) return;

    const blocking = (
      await this.emissionPending.emissionPending(
        { organization_id, store_id },
        'invoicing',
      )
    ).filter((item) => item.blocks_emission);
    if (blocking.length === 0) return;

    const pending: EmissionPendingItem[] = blocking.map((item) => ({
      key: item.key,
      label: item.label,
      action_route: item.action_route,
    }));
    throw new VendixHttpException(
      ErrorCodes.INVOICING_PENDING_001,
      `${emissionDataMessage(pending)} La emisión electrónica empieza a funcionar cuando completes lo pendiente.`,
      {
        family,
        ...(store_id != null && { store_id }),
        pending,
        wizard_url: EMISSION_WIZARD_URL,
      },
    );
  }

  /**
   * F5-R8 (DT-39): «¿puede la automatización emitir en esta área?». Area
   * ACTIVE/LOCKED and no blocking pending item = the same `evaluate` of F2
   * plus the pending items. One lock, asked instead of thrown.
   */
  async isAreaAutomationReady(
    area: 'invoicing',
    context: EmissionGateContext,
  ): Promise<EmissionEvaluation> {
    return this.evaluate(area, 'invoice', context);
  }

  /**
   * El mismo candado preguntado en vez de impuesto (F2-R6, F2-R7). No
   * reimplementa nada: corre `assertCanEmit` y traduce el error.
   * `alert` (DT-44) es `true` solo con el área activa y un pendiente o fallo
   * real; plan sin emisión o área sin activar no marcan la venta.
   */
  async evaluate(
    family: PlanEmissionFamily,
    document: PlanEmissionDocument,
    context: EmissionGateContext,
  ): Promise<EmissionEvaluation> {
    try {
      await this.assertCanEmit(family, document, context);
      return { ready: true, code: null, reason: null, pending: [], alert: false };
    } catch (error) {
      const code =
        error instanceof VendixHttpException ? error.errorCode : null;
      const response =
        error instanceof VendixHttpException
          ? (error.getResponse() as { details?: unknown })
          : null;
      const details = (response?.details ?? {}) as {
        pending?: EmissionPendingItem[];
        upgrade_url?: string | null;
      };
      const pending = details.pending ?? [];
      return {
        ready: false,
        code,
        upgrade_url: details.upgrade_url ?? null,
        reason:
          error instanceof Error && error.message.trim()
            ? error.message
            : 'Esta tienda no puede emitir documentos electrónicos todavía.',
        pending,
        alert:
          code !== ErrorCodes.PLAN_MODULE_NOT_INCLUDED.code &&
          code !== ErrorCodes.INVOICING_AREA_001.code,
      };
    }
  }

  /**
   * Alias conservado (F2-T2.1): los creadores de factura lo siguen llamando.
   * Desde F2 es `assertCanEmit('invoicing', 'invoice', …)`: plan primero, luego
   * área y habilitación (DT-4). Antes el área iba primero.
   */
  async assertAreaActive(
    context: EmissionGateContext,
    document: PlanEmissionDocument = 'invoice',
  ): Promise<void> {
    await this.assertCanEmit('invoicing', document, context);
  }

  /**
   * El área fiscal `invoicing` tiene que estar activa. El `ModuleFlowGuard`
   * bloquea la entrada HTTP, pero los creadores también se invocan por rutas
   * internas que NO pasan por el controlador (invoice-data-requests, remisiones
   * de despacho, auto-emisión POS). Fail-closed ante área inactiva, con el
   * MISMO criterio (ACTIVE || LOCKED, vía `FiscalGateService.isAreaEnabled`)
   * que `InvoiceFlowService` usa en send/accept.
   */
  async assertInvoicingAreaEnabled(
    context: EmissionGateContext,
    family: PlanEmissionFamily = 'invoicing',
  ): Promise<void> {
    const enabled = await this.fiscalGate.isAreaEnabled(
      Number(context.organization_id),
      context.store_id != null ? Number(context.store_id) : null,
      'invoicing',
    );
    if (!enabled) throw invoicingAreaError(context, family);
  }

  /**
   * Segunda compuerta: si el tenant SÍ configuró facturación electrónica, gastar
   * numeración exige que la habilitación esté viva (producción + enabled).
   *
   * `fiscal_status.invoicing` sólo afirma que el área fiscal está activa, y se
   * pone ACTIVE al terminar el wizard fiscal. Una tienda en set de pruebas la
   * pasaba y creaba documentos que consumen numeración: `InvoiceNumberGenerator`
   * elige la resolución por `accounting_entity_id` + `document_type` con
   * `is_active`, **sin distinguir ambiente**, así que los números que gastara un
   * trámite salían del rango que la tienda usará en producción, y la DIAN
   * rechaza numeración duplicada o con huecos que no puede explicar.
   *
   * Ese razonamiento no depende de que el documento sea una factura: la nota de
   * crédito llama al mismo generador con el mismo `accounting_entity_id`, y la
   * resolución se elige igual por `document_type` sin mirar ambiente. Por eso la
   * compuerta es del acto de numerar, no del tipo de documento.
   *
   * NO se exige a quien no tiene configuración DIAN: la facturación de Vendix
   * también emite documentos para comercios sin habilitación, y bloquearlos
   * convertiría una compuerta en una pérdida de función. El criterio es «si
   * configuraste FE, no emites hasta estar habilitado». Medido el 2026-08-24:
   * de 21 tiendas, **1** tiene fila en `dian_configurations`, así que la
   * indulgencia cubre 20 de 21 y la compuerta muerde exactamente donde debe.
   *
   * El set de pruebas no pasa por aquí: `DianTestService` reserva su bloque
   * directamente sobre `invoice_resolutions`, sin crear facturas.
   */
  async assertElectronicEmissionLive(
    context: EmissionGateContext,
    family: PlanEmissionFamily = 'invoicing',
  ): Promise<void> {
    const organization_id = Number(context.organization_id);
    if (!Number.isFinite(organization_id)) return;

    const scope = await this.fiscalScope.requireFiscalScope(organization_id);

    // Misma resolución que `DianConfigService.getEmissionStatus`: la
    // habilitación pertenece al alcance dueño del NIT.
    const config = await this.prisma
      .withoutScope()
      .dian_configurations.findFirst({
        where: {
          ...(scope === 'ORGANIZATION'
            ? { organization_id, store_id: null }
            : { store_id: context.store_id }),
          configuration_type: 'invoicing',
        },
        orderBy: [{ is_default: 'desc' }, { id: 'asc' }],
        select: {
          environment: true,
          enablement_status: true,
          certificate_s3_key: true,
          certificate_kms_key_id: true,
        },
      });

    if (!config) return;

    const is_live =
      config.environment === 'production' &&
      config.enablement_status === 'enabled';

    if (!is_live) {
      // F2-R5: qué falta, en palabras del comerciante y con la pantalla que lo
      // resuelve. El certificado solo se nombra cuando de verdad no está.
      const has_certificate = Boolean(
        config.certificate_s3_key || config.certificate_kms_key_id,
      );
      const pending: EmissionPendingItem[] = [
        ...(has_certificate ? [] : [{ ...EMISSION_PENDING.certificate }]),
        { ...EMISSION_PENDING.enablement },
      ];
      throw new VendixHttpException(
        ErrorCodes.INVOICING_ENABLEMENT_001,
        `${emissionDataMessage(pending)} La facturación electrónica de esta tienda aún no está habilitada en producción ante la DIAN, así que no puede emitir documentos que consuman la numeración de la resolución. Completa el set de pruebas y activa producción.`,
        // El ambiente sí es público —el comerciante lo eligió— y saber si está
        // en habilitación o en producción es justo lo que le dice qué paso le
        // falta. `enablement_status` viaja por el mismo motivo. DT-3: los dos
        // campos de antes se conservan; `family`, `pending` y `wizard_url` se
        // agregan.
        {
          environment: config.environment,
          enablement_status: config.enablement_status,
          family,
          ...(context.store_id != null && { store_id: Number(context.store_id) }),
          pending,
          wizard_url: EMISSION_WIZARD_URL,
        },
      );
    }
  }
}
