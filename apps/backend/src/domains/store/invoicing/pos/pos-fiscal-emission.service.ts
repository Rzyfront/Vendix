import { Injectable, Logger } from '@nestjs/common';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { startRead } from '@common/utils/start-read.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { InvoicingService, CreateFromOrderOptions } from '../invoicing.service';
import { InvoiceFlowService } from '../invoice-flow/invoice-flow.service';
import { InvoiceRetryQueueService } from '../services/invoice-retry-queue.service';
import { FiscalDocumentFinding } from '../validators/fiscal-document.validator';
import type { EmitReadinessFinding } from '../invoice-flow/emit-readiness.contract';
import { PosFiscalState, PosFiscalStatus } from './pos-fiscal-status.interface';
import { INVOICE_AUTO_SEND_FAILED_ALERT, isPresentialPosSale } from './presential-pos-sale';
// Plan order-truth-and-invoice-tz (Step 6) — writer único de order_events.
import { COMPLETED_REFUNDS_NET_SELECT } from '../../orders/shared/refund-cancelled-lines.util';
import { isOrderFullyPaid } from '../../payments/services/payment-validator.service';
import { OrderHistoryService } from '../../orders/order-history/order-history.service';
import { CreditNoteBalanceService } from '../credit-notes/credit-note-balance.service';

/**
 * El tipo de evento con el que queda anotada una venta cobrada que se quedó
 * SIN fila de factura. Se escribe y se lee por esta misma constante: dos
 * cadenas escritas a mano en los dos extremos es exactamente cómo una
 * constancia deja de encontrarse sin que nada falle.
 */
const UNCOVERED_SALE_EVENT_TYPE = 'pos_sale_without_fiscal_document';

/**
 * `resource_id` de la constancia apunta al PEDIDO, no a una factura: cuando
 * esto se escribe la factura no existe. `resource_type` lo declara para que el
 * índice `[resource_type, resource_id]` no mezcle dos numeraciones distintas.
 */
const UNCOVERED_SALE_RESOURCE_TYPE = 'order';

/**
 * Estados de factura sobre los que el banner «Factura sin emitir / Emitir
 * manualmente» mentiría: el documento fue anulado a propósito.
 */
const DELIBERATELY_VOIDED_INVOICE_STATUSES = ['voided', 'cancelled'];

/**
 * Cuánto se le cree a una emisión «en vuelo» sin señal de vida.
 *
 * `pending` le dice al cajero «esto sale solo, espera». Sólo es honesto si algo
 * de verdad lo está moviendo: el oyente post-commit (segundos después del
 * cobro), una transmisión `submitted` (la DIAN tarda hasta 60 s por intento y
 * el libro considera abandonada una reserva de más de 3 min) o un reintento
 * vivo en la cola. Pasada esta ventana sin ninguna de esas señales, el
 * documento no va a llegar solo y decir «Emitiendo…» deja el POS cargando para
 * siempre (R4, pos-venta-completada). Mismo umbral que
 * `SUBMISSION_CLAIM_STALE_MS` del libro de transmisiones.
 */
const IN_FLIGHT_WINDOW_MS = 3 * 60_000;

/**
 * Margen para el `enqueue` fire-and-forget de `send()`: la transmisión queda en
 * `error` un instante ANTES de que exista su fila en la cola. Dentro de este
 * margen todavía se lee `pending`.
 */
const ENQUEUE_GRACE_MS = 30_000;

/** Cobro recibido, con lo que hace falta para saber cuándo y por dónde entró. */
interface ReceivedPayment {
  gateway_response: unknown;
  paid_at: Date | null;
  created_at: Date | null;
}

/** Mensaje de un documento que quedó a medio camino y nadie lo va a mover. */
const STALLED_EMISSION_MESSAGE =
  'El envío a la DIAN no se completó y no quedó ningún reintento programado. Pulsa «Reintentar» para enviarlo de nuevo.';

/** La DIAN aceptó, pero la factura no llegó a guardarse como aceptada. */
const UNSAVED_ACCEPTANCE_MESSAGE =
  'La DIAN ya aceptó este documento, pero la factura no quedó actualizada. No la emitas de nuevo: pide que la revisen.';

/**
 * EL CARRIL DE EMISIÓN DEL POS.
 *
 * ## La única regla que lo define
 *
 * **La venta ya está hecha.** Cuando este servicio corre, el cobro está
 * confirmado, el inventario descontado y la caja cuadrada. Por eso NADA de lo
 * que pase aquí puede propagarse hacia arriba: un timeout de la DIAN, un
 * certificado vencido o una caída de red no pueden dejar al cajero sin poder
 * cobrar al siguiente cliente. Todos los métodos públicos devuelven un ESTADO,
 * nunca lanzan por un fallo de emisión.
 *
 * ## Lo que NO cambia respecto del carril fiscal
 *
 * El motor es el mismo (`InvoicingService.createFromOrder` →
 * `InvoiceFlowService.validate` → `.send`) y la puerta de validación es la misma
 * (`validators/fiscal-document.validator.ts`, aplicada dentro de `validate()`).
 * Lo único que cambia entre superficies es QUÉ SE CAPTURA y QUÉ SE HACE ANTE EL
 * FALLO. Duplicar reglas por superficie fue exactamente cómo se llegó a que el
 * CUFE y el XML clasificaran impuestos distinto, y eso ya se pagó una vez en
 * este dominio.
 *
 * ## Por qué el consecutivo no se quema
 *
 * `createFromOrder` asigna el número ANTES de prevalidar (el generador lo
 * consume bajo un lock de resolución, ver `invoice-number-generator.ts`), así
 * que la secuencia importa:
 *
 * 1. **Elegibilidad primero.** Si la tienda no puede emitir —área fiscal
 *    inactiva o habilitación DIAN sin terminar— se sale ANTES de crear nada.
 *    Ésta es la compuerta de `invoicing.service.ts` y se consulta, no se copia.
 * 2. **Un documento por pedido.** Si ya hay una factura para el pedido se
 *    reutiliza; no se crea una segunda que gastaría un número nuevo.
 * 3. **Prevalidación bloqueante ⇒ NO se transmite.** El documento se queda en
 *    `draft` CON SU NÚMERO RESERVADO. Reemitir después de corregir reusa ese
 *    mismo borrador, así que el consecutivo no se pierde: sólo se pierde si el
 *    borrador se abandona. Un rechazo de la DIAN, en cambio, gasta el
 *    consecutivo de forma irrecuperable y deja un hueco que hay que justificar
 *    — por eso relajar la validación aquí sería el peor negocio posible.
 */
@Injectable()
export class PosFiscalEmissionService {
  private readonly logger = new Logger(PosFiscalEmissionService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly invoicing: InvoicingService,
    private readonly invoice_flow: InvoiceFlowService,
    private readonly retry_queue: InvoiceRetryQueueService,
    private readonly fiscal_scope: FiscalScopeService,
    // Sin ciclo: OrderHistoryModule solo importa PrismaModule.
    private readonly orderHistory: OrderHistoryService,
    // S4: detecta la factura aceptada revertida por completo con NC aceptadas.
    // Mismo módulo (InvoicingModule); opcional para specs existentes.
    private readonly creditNoteBalance?: CreditNoteBalanceService,
  ) {}

  /**
   * Emite (o reintenta) el documento fiscal de una venta de mostrador.
   *
   * Devuelve SIEMPRE un estado. Los únicos lanzamientos posibles son de
   * contrato —pedido inexistente o de otra tienda—, no de emisión.
   */
  async emitForOrder(
    order_id: number,
    opts?: CreateFromOrderOptions,
  ): Promise<PosFiscalStatus> {
    // Un solo punto de salida para que TODA rama que termine en `failed` —la
    // creación, la prevalidación, la transmisión— deje su constancia por el
    // mismo sitio. Registrarlo en cada `return this.failed(...)` era invitar a
    // que la próxima rama nueva se olvidara, y la rama olvidada sería
    // precisamente una venta sin documento de la que nadie se entera.
    const attempt: { created_invoice_id?: number } = {};
    const status = await this.registerFailure(
      await this.runEmission(order_id, null, opts, attempt),
      order_id,
    );
    if (status.state === 'failed' && attempt.created_invoice_id) {
      status.created_invoice_id = attempt.created_invoice_id;
    }
    // Emitido: si una emisión AUTOMÁTICA anterior había dejado el banner de
    // fallo, ya no aplica. Vale para cualquier llamador (listener o el
    // «Reintentar» manual del POS), igual que `autoSendOrderInvoice` limpia al
    // encontrar la factura aceptada.
    if (status.state === 'issued') {
      // Filas distintas (`orders` y `order_events`) y ninguna de las dos lanza.
      await Promise.all([
        this.clearAutoSendFailedAlert(order_id),
        this.recordInvoiceIssued(order_id, status),
      ]);
    }
    return status;
  }

  /**
   * Emisión de un solo paso de la factura de UNA cuenta de reparto financiero:
   * crear (con guarda de pago) + prevalidar + transmitir. Idempotente: con un
   * documento existente lo reintenta sin crear otro ni consumir otro número.
   * Devuelve siempre un estado, salvo cuenta inexistente o SIN COBRAR
   * (`SPLIT_ACCOUNT_UNPAID_INVOICE`), que se lanzan con su código.
   */
  async emitForFinancialAccount(account_id: number): Promise<PosFiscalStatus> {
    const account = await this.prisma.order_financial_accounts.findFirst({
      where: { id: account_id },
      select: { id: true, split: { select: { source_order_id: true } } },
    });
    if (!account) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_FIND_003,
        `No se encontró la cuenta #${account_id} en esta tienda.`,
        { account_id },
      );
    }
    const order_id = account.split.source_order_id;
    const status = await this.runEmission(order_id, account_id);
    if (status.state === 'failed' && status.invoice_id !== null) {
      return this.registerFailure(status, order_id);
    }
    return status;
  }

  private errorCodeOf(error: unknown): string | null {
    if (!(error instanceof VendixHttpException)) return null;
    const body = error.getResponse();
    const code =
      body && typeof body === 'object'
        ? (body as { error_code?: unknown }).error_code
        : null;
    return typeof code === 'string' ? code : null;
  }

  /** El documento lo movió, o lo está transmitiendo, otro emisor a la vez. */
  private movedByAnotherEmitter(error: unknown): boolean {
    const code = this.errorCodeOf(error);
    return (
      code === ErrorCodes.INVOICING_STATUS_001.code ||
      code === ErrorCodes.FISCAL_SEND_IN_PROGRESS.code ||
      this.alreadyAcceptedByDian(error)
    );
  }

  /**
   * La DIAN ya aceptó el envío y la factura no lo refleja. El mismo código sin
   * ese estado significa «el contenido cambió» o «transmisión cancelada», y eso
   * sí es un fallo. Si la aceptación es vieja lo decide `stalledEmissionMessage`.
   */
  private alreadyAcceptedByDian(error: unknown): boolean {
    if (
      !(error instanceof VendixHttpException) ||
      error.errorCode !== ErrorCodes.FISCAL_IDEMPOTENCY_CONFLICT.code
    ) {
      return false;
    }
    const { details } = error.getResponse() as {
      details?: { transmission_status?: unknown };
    };
    return details?.transmission_status === 'accepted';
  }

  /**
   * Registra `invoice_issued` en `order_events` la PRIMERA vez que este
   * pedido queda `issued`. `emitForOrder` es idempotente y se reinvoca
   * (cron de reintento, botón manual, listener), así que sin este guard cada
   * reinvocación sobre una factura ya aceptada escribiría una fila duplicada.
   * Nunca lanza: la venta ya está cobrada (misma regla que el resto del
   * archivo).
   */
  private async recordInvoiceIssued(
    order_id: number,
    status: PosFiscalStatus,
  ): Promise<void> {
    try {
      const already = await this.prisma.order_events.findFirst({
        where: { order_id, event_type: 'invoice_issued' },
        select: { id: true },
      });
      if (already) return;

      const order = await this.prisma.orders.findFirst({
        where: { id: order_id },
        select: { store_id: true, stores: { select: { organization_id: true } } },
      });
      if (!order) return;

      await this.orderHistory.record(this.prisma, {
        orderId: order_id,
        storeId: order.store_id,
        organizationId: order.stores?.organization_id ?? undefined,
        type: 'invoice_issued',
        payload: {
          invoice_id: status.invoice_id,
          invoice_number: status.invoice_number,
        },
      });
    } catch (error) {
      this.logger.warn(
        `POS: no se pudo registrar invoice_issued en order_events para el pedido #${order_id}: ${this.describe(error)}`,
      );
    }
  }

  /**
   * Marca `orders.fiscal_alert_code = INVOICE_AUTO_SEND_FAILED` cuando la
   * emisión AUTOMÁTICA (listener de `POS_SALE_COMPLETED_EVENT`) terminó en
   * `failed`. Es la contraparte del carril POS de lo que
   * `WebhookHandlerService.autoSendOrderInvoice` hace para tienda en línea;
   * desde que el listener es el único dueño de la emisión de una venta
   * presencial confirmada por webhook, sin esto el fallo sólo llegaba a la
   * cola / `fiscal_operation_events` y el detalle de la orden no mostraba nada.
   *
   * Misma semántica que `autoSendOrderInvoice`:
   *  - sólo `failed` marca. `pending` (reintento vivo), `contingency` y
   *    `not_applicable` (tienda no habilitada) NO son un fallo que pida
   *    intervención — el webhook tampoco marca por inelegibilidad.
   *  - antes de marcar se relee la factura: si ya quedó `accepted` (un envío
   *    manual concurrente ganó) se LIMPIA en vez de levantar una falsa alarma.
   *
   * Dos guardas que el webhook no tiene, a propósito:
   *  - una factura `voided`/`cancelled` no se marca: «Emitir manualmente»
   *    sobre una anulación deliberada sería una instrucción falsa.
   *  - nunca pisa un código AJENO (p. ej. `POS_EXCLUSIVE_TAX_DOUBLE`, que
   *    ordena NO emitir): sólo escribe sobre `null` o sobre su propio código.
   *
   * Nunca lanza: el cobro ya está confirmado.
   */
  async markAutoSendFailedAlert(
    order_id: number,
    status?: PosFiscalStatus,
  ): Promise<void> {
    try {
      if (status && status.state !== 'failed') return;
      const current = await this.findLatestSalesInvoice(order_id);
      if (
        current?.status === 'accepted' &&
        !(await this.isFullyReversedAccepted(current))
      ) {
        await this.clearAutoSendFailedAlert(order_id);
        return;
      }
      if (
        current &&
        DELIBERATELY_VOIDED_INVOICE_STATUSES.includes(current.status)
      ) {
        return;
      }
      await this.prisma.orders.updateMany({
        where: {
          id: order_id,
          OR: [
            { fiscal_alert_code: null },
            { fiscal_alert_code: INVOICE_AUTO_SEND_FAILED_ALERT },
          ],
        },
        data: { fiscal_alert_code: INVOICE_AUTO_SEND_FAILED_ALERT },
      });
    } catch (error) {
      this.logger.warn(
        `POS: no se pudo marcar la alerta fiscal del pedido #${order_id}: ${this.describe(error)}`,
      );
    }
  }

  /**
   * Limpia el banner de auto-envío fallido. Sólo borra SU código: un
   * `fiscal_alert_code` ajeno sigue en pie aunque el documento haya salido.
   */
  private async clearAutoSendFailedAlert(order_id: number): Promise<void> {
    try {
      await this.prisma.orders.updateMany({
        where: {
          id: order_id,
          fiscal_alert_code: INVOICE_AUTO_SEND_FAILED_ALERT,
        },
        data: { fiscal_alert_code: null },
      });
    } catch (error) {
      this.logger.warn(
        `POS: no se pudo limpiar la alerta fiscal del pedido #${order_id}: ${this.describe(error)}`,
      );
    }
  }

  private async runEmission(
    order_id: number,
    account_id: number | null = null,
    opts?: CreateFromOrderOptions,
    attempt: { created_invoice_id?: number } = {},
  ): Promise<PosFiscalStatus> {
    // Con `account_id` el documento es la factura de ESA cuenta del reparto;
    // sin él, la factura de la orden. Mismo flujo, distinto «cuál es la fila».
    const find = () => this.findLatestSalesInvoice(order_id, account_id);
    const order = await this.prisma.orders.findFirst({
      where: { id: order_id },
      select: { id: true, active_financial_split_id: true },
    });

    // El cliente scoped ya filtra por tienda: un pedido de otro tenant no
    // aparece, así que "no existe" y "no es tuyo" colapsan en el mismo 404 sin
    // filtrar la existencia del ajeno.
    if (!order) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_FIND_003,
        `No se encontró el pedido #${order_id} en esta tienda, así que no hay venta que facturar.`,
        { order_id },
      );
    }

    // Orden con reparto financiero activo: se factura por cuenta, no por orden.
    // Nada de crear/validar/transmitir aquí.
    if (account_id === null && order.active_financial_split_id) {
      return this.notApplicable(
        order_id,
        'La orden tiene un reparto de cuentas activo: cada cuenta se factura por separado, una vez cobrada.',
      );
    }

    let existing = await find();
    // Borrador descartado por un intento fallido anterior de la emisión en un
    // paso: no es una anulación deliberada, se vuelve a crear.
    if (opts?.recreate_after_discard && existing?.status === 'cancelled') {
      existing = null;
    }

    // S4: una factura aceptada revertida por completo con notas crédito
    // ACEPTADAS ya no es «la factura de la orden»: se emite una nueva (la fila
    // original conserva su estado). Solo en la factura de la orden, no de cuenta.
    if (account_id === null && (await this.isFullyReversedAccepted(existing))) {
      existing = null;
    }

    // Ya aceptado: no hay nada que hacer y volver a transmitir sería emitir dos
    // veces el mismo hecho económico.
    if (existing?.status === 'accepted') {
      return this.buildStatus(order_id, existing, []);
    }

    let invoice = existing;
    let created_now = false;

    // Cuenta de reparto con borrador/validado sin emitir: `createFromFinancialAccount`
    // vuelve a evaluar el pago y refresca forma/medio de pago (idempotente, no
    // crea otra fila ni consume número).
    const refresh_account_draft =
      account_id !== null &&
      !!invoice &&
      ['draft', 'validated'].includes(invoice.status);

    if (!invoice || refresh_account_draft) {
      if (!invoice) {
        // F2-R4: el texto es el del documento POS (DT-4: el plan primero).
        const eligibility =
          await this.invoicing.getElectronicEmissionEligibility('pos_equivalent');
        if (!eligibility.eligible) {
          return this.notApplicable(order_id, eligibility.reason);
        }
      }

      try {
        // El borrador de una orden nace sin número: el consecutivo se toma en
        // `validate()`, después de sus compuertas.
        const created =
          account_id === null
            ? await (opts
                ? this.invoicing.createFromOrder(order_id, opts)
                : this.invoicing.createFromOrder(order_id))
            : await this.invoicing.createFromFinancialAccount(account_id);
        created_now = true;
        if (account_id === null) attempt.created_invoice_id = created?.id;
        invoice = await find();
        if (!invoice) {
          // Defensivo: `createFromOrder` acaba de escribir la fila, así que no
          // encontrarla sólo puede ser un problema de alcance. Se reporta como
          // fallo en vez de seguir con un `null`.
          return this.failed(
            order_id,
            null,
            `La factura del pedido #${order_id} se creó pero no se pudo releer en el alcance de la tienda.`,
          );
        }
      } catch (error) {
        // Cuenta sin cobrar: no es un fallo de emisión sino una precondición
        // de negocio; se propaga con su código para que el cliente la pinte.
        if (account_id !== null && this.errorCodeOf(error) === 'SPLIT_ACCOUNT_UNPAID_INVOICE') {
          throw error;
        }
        // QUI-1161: todas las líneas en $0 sin impuesto. No hay documento que
        // emitir ni consecutivo gastado: no es un fallo, y por eso no deja la
        // constancia de «venta sin documento» que deja `failed`.
        if (
          account_id === null &&
          this.errorCodeOf(error) === ErrorCodes.INVOICING_CREATE_004.code
        ) {
          return this.nothingToInvoice(order_id);
        }
        // Otro emisor (otra caja, la emisión automática) creó la factura
        // mientras tanto: no es un fallo. Se responde el estado de ESA factura
        // y la sigue moviendo quien la creó.
        if (
          account_id === null &&
          this.errorCodeOf(error) === ErrorCodes.INVOICING_CREATE_002.code
        ) {
          const current = await find();
          if (
            current &&
            !DELIBERATELY_VOIDED_INVOICE_STATUSES.includes(current.status) &&
            !(await this.isFullyReversedAccepted(current))
          ) {
            return this.buildStatus(order_id, current, []);
          }
        }
        return this.failed(
          order_id,
          refresh_account_draft ? invoice : null,
          this.describe(error),
          this.blockersOf(error),
        );
      }
    }

    // cod-auto-invoicing S2 — el borrador de una orden pudo nacer antes del
    // cobro (checkout de tienda en línea, contra entrega) con forma de pago
    // «crédito» sin vencimiento. Antes de prevalidar se recalcula con el
    // estado real de la orden. Nunca frena la emisión. El borrador creado en
    // esta misma llamada ya nació con ese estado: recalcularlo no cambia nada.
    if (
      account_id === null &&
      !created_now &&
      (invoice.status === 'draft' || invoice.status === 'validated')
    ) {
      try {
        await this.invoicing.refreshOrderDraftPaymentMeans(invoice.id, order_id);
        invoice = (await find()) ?? invoice;
      } catch (error) {
        this.logger.warn(
          `POS: no se pudo refrescar la forma de pago del borrador #${invoice.id} del pedido #${order_id}: ${this.describe(error)}`,
        );
      }
    }

    // PUERTA ÚNICA DE VALIDACIÓN. `validate()` corre identidad del adquiriente
    // + prevalidación fiscal DIAN. Que falle NO tumba la venta, pero tampoco se
    // transmite: un documento que el prevalidador rechaza sería un rechazo de
    // la DIAN con consecutivo gastado.
    let just_validated: Awaited<ReturnType<InvoiceFlowService['validate']>> | undefined;
    if (invoice.status === 'draft') {
      const draft = invoice;
      try {
        just_validated = await this.invoice_flow.validate(draft.id);
        const revalidated = await find();
        if (!revalidated) {
          return this.failed(
            order_id,
            draft,
            'No se pudo releer el documento fiscal después de validarlo.',
          );
        }
        invoice = revalidated;
      } catch (error) {
        // Otro emisor ya la sacó de borrador: se responde cómo va, sin fallo.
        if (this.movedByAnotherEmitter(error)) {
          const current = await find();
          if (current && current.status !== 'draft') {
            return this.buildStatus(order_id, current, []);
          }
        }
        this.logger.warn(
          `POS: la factura #${draft.id} del pedido #${order_id} no pasó la prevalidación: ${this.describe(error)}`,
        );
        return this.failed(
          order_id,
          draft,
          this.describe(error),
          this.blockersOf(error),
          this.blockersOf(error),
        );
      }
    }

    // `validated` es el estado normal tras prevalidar; `rejected` vuelve a ser
    // transmisible porque la máquina de estados lo permite (rejected → sent)
    // una vez corregida la causa.
    if (invoice.status === 'validated' || invoice.status === 'rejected') {
      // MISMO veredicto que la factura manual (`emit-readiness`): incluye los
      // hallazgos del emisor (config DIAN, certificado, resolución). Si hay
      // bloqueantes NO se transmite: sería un rechazo con consecutivo gastado.
      // Si la consulta misma falla, se sigue con el flujo de siempre
      // (`validate()` ya corrió): es red de seguridad, no un nuevo punto de falla.
      const readiness_blockers = await this.readinessBlockers(
        invoice.id,
        just_validated,
      );
      if (readiness_blockers && readiness_blockers.length > 0) {
        this.logger.warn(
          `POS: la factura #${invoice.id} del pedido #${order_id} no es emitible: ${readiness_blockers[0].problem}`,
        );
        return this.failed(
          order_id,
          invoice,
          readiness_blockers[0].problem,
          [],
          readiness_blockers,
        );
      }
      try {
        await this.invoice_flow.send(invoice.id);
      } catch (error) {
        // El motor ya decidió qué hacer con el fallo ANTES de que llegara acá:
        // si era transitorio lo encoló, y si la DIAN no estaba disponible
        // declaró contingencia. Releer la fila es lo que distingue «se
        // reintentará solo» de «hay que corregirlo», sin volver a juzgarlo.
        this.logger.warn(
          `POS: la transmisión de la factura #${invoice.id} (pedido #${order_id}) falló: ${this.describe(error)}`,
        );
        const after = await find();
        // Si la está enviando otro emisor, el envío va en camino: no falló.
        return this.buildStatus(
          order_id,
          after,
          [],
          this.movedByAnotherEmitter(error) ? undefined : this.describe(error),
        );
      }
    }

    return this.buildStatus(order_id, await find(), []);
  }

  /**
   * El estado fiscal del pedido SIN emitir nada. Es lo que consulta el
   * indicador del POS mientras el documento va en camino.
   */
  async getStatusForOrder(order_id: number): Promise<PosFiscalStatus> {
    const invoice = await this.findLatestSalesInvoice(order_id);

    if (!invoice) {
      // La tienda que no emite se responde sin leer nada más.
      const eligibility =
        await this.invoicing.getElectronicEmissionEligibility('pos_equivalent');
      if (!eligibility.eligible) {
        return this.notApplicable(order_id, eligibility.reason);
      }
      // Tres lecturas independientes: arrancan juntas y se juzgan en orden.
      const billable = startRead(() =>
        this.invoicing.orderHasBillableLines(order_id),
      );
      const uncovered_error = startRead(() =>
        this.findUncoveredSaleError(order_id),
      );
      const in_flight = startRead(() =>
        this.automaticEmissionInFlight(order_id),
      );
      // QUI-1161: una venta 100 % en $0 nunca tendrá documento. Sin esta
      // lectura el sondeo decía «Emitiendo el documento electrónico…» para
      // siempre sobre una venta que no tiene nada que facturar.
      if (!(await billable)) {
        return this.nothingToInvoice(order_id);
      }
      // Antes de declarar «en camino»: si ya quedó constancia de que la
      // creación del documento falló, la emisión NO va en camino y no va a
      // llegar sola. Sin esta lectura el sondeo decía «Emitiendo el documento
      // electrónico…» indefinidamente sobre una venta cobrada que nunca tuvo
      // fila de factura — la única señal era un `logger.warn` que nadie mira.
      const uncovered = await uncovered_error;
      if (uncovered) {
        // Se reusa la MISMA rama `blocked_error ⇒ failed` de `deriveState` que
        // ya gobierna al documento bloqueado en la cola. La fila sintética sólo
        // existe para entrar por esa puerta: no hay factura que describir, y un
        // segundo criterio de «esto está fallido» escrito aquí se
        // desincronizaría del de abajo el primer día.
        const { state, message } = this.deriveState(
          { status: 'draft', transmission_status: null, cufe: null },
          false,
          undefined,
          uncovered,
        );
        return {
          ...this.emptyStatus(order_id),
          state,
          message,
          invoice_data_token: await this.findInvoiceDataToken(order_id),
        };
      }

      // Elegible y todavía sin documento. Sólo va «en camino» si la emisión
      // automática existe y la venta es reciente: con `auto_emit` apagado (el
      // default) el oyente post-commit no hace nada y nadie va a crear el
      // documento. Decir «Emitiendo…» ahí dejaba el indicador girando y el
      // botón «Factura» del POS apagado para siempre (R4).
      if (!(await in_flight)) {
        return this.notEmitted(order_id);
      }

      // Emisión automática recién disparada: el documento aparece unos
      // segundos después del cobro.
      return {
        ...this.emptyStatus(order_id),
        state: 'pending',
        message: 'Emitiendo el documento electrónico…',
        invoice_data_token: await this.findInvoiceDataToken(order_id),
      };
    }

    let status = await this.buildStatus(order_id, invoice, []);
    // La factura puede ser anterior al cobro (la nota con envío la crea en
    // borrador): recién cobrada, la emisión automática apenas la va a mover.
    if (status.state === 'failed') {
      const charged_at = await this.recentChargeToEmit(order_id, invoice);
      if (charged_at !== null) {
        status = await this.buildStatus(order_id, invoice, [], undefined, charged_at);
      }
    }
    // Sólo en `failed` por prevalidación (documento aún sin transmitir): en
    // `pending`/`issued` no se hace ninguna llamada extra.
    if (
      status.state === 'failed' &&
      (invoice.status === 'draft' || invoice.status === 'validated')
    ) {
      const requirements = await this.readinessBlockers(invoice.id);
      if (requirements) status.requirements = requirements;
    }
    return status;
  }

  /**
   * Bloqueantes del veredicto de emisión, o `null` si no se pudo consultar.
   * Nunca lanza: corre en la ruta de una venta ya cobrada.
   */
  private async readinessBlockers(
    invoice_id: number,
    just_validated?: Awaited<ReturnType<InvoiceFlowService['validate']>>,
  ): Promise<EmitReadinessFinding[] | null> {
    try {
      const readiness = await (just_validated
        ? this.invoice_flow.getEmitReadiness(invoice_id, just_validated)
        : this.invoice_flow.getEmitReadiness(invoice_id));
      return readiness.blockers ?? [];
    } catch (error) {
      this.logger.warn(
        `POS: no se pudo consultar emit-readiness de la factura #${invoice_id}: ${this.describe(error)}`,
      );
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Lectura
  // ---------------------------------------------------------------------------

  private async isFullyReversedAccepted(
    invoice: { id: number; status: string } | null,
  ): Promise<boolean> {
    if (invoice?.status !== 'accepted' || !this.creditNoteBalance) return false;
    return this.creditNoteBalance.isFullyReversedByAcceptedNotes(invoice.id);
  }

  /**
   * La factura de venta más reciente del pedido.
   *
   * `orders.id` no es único en `invoices.order_id`: una conversión a factura
   * nominativa deja la original más la nueva. La reciente es la vigente.
   */
  private async findLatestSalesInvoice(
    order_id: number,
    account_id: number | null = null,
  ) {
    return this.prisma.invoices.findFirst({
      where:
        account_id === null
          ? { order_id, financial_account_id: null, invoice_type: 'sales_invoice' }
          : {
              financial_account_id: account_id,
              invoice_type: 'sales_invoice',
              status: { notIn: DELIBERATELY_VOIDED_INVOICE_STATUSES },
            },
      orderBy: { created_at: 'desc' },
      select: {
        id: true,
        invoice_number: true,
        status: true,
        transmission_status: true,
        cufe: true,
        pdf_url: true,
        contingency_deadline: true,
        created_at: true,
        updated_at: true,
        sent_at: true,
      },
    });
  }

  /** Token de la solicitud de datos vigente (carril nominativo diferido). */
  private async findInvoiceDataToken(order_id: number): Promise<string | null> {
    const request = await this.prisma.invoice_data_requests.findFirst({
      where: { order_id, status: { in: ['pending', 'submitted'] } },
      orderBy: { created_at: 'desc' },
      select: { token: true },
    });
    return request?.token ?? null;
  }

  /**
   * El error de la última constancia de venta cobrada SIN documento fiscal, o
   * `null` si no hay ninguna.
   *
   * El cliente scoped filtra solo por organización, tienda y entidad fiscal
   * (`fiscal_operation_events` es fiscal-entity scoped), así que aquí sólo hace
   * falta acotar el evento y el pedido. El mensaje viaja en `metadata` porque
   * `new_status` es `VarChar(60)` y un motivo de rechazo redactado en español
   * no cabe: truncarlo dejaría una constancia que no dice qué pasó.
   */
  private async findUncoveredSaleError(order_id: number): Promise<string | null> {
    const event = await this.prisma.fiscal_operation_events.findFirst({
      where: {
        event_type: UNCOVERED_SALE_EVENT_TYPE,
        resource_type: UNCOVERED_SALE_RESOURCE_TYPE,
        resource_id: order_id,
      },
      orderBy: { created_at: 'desc' },
      select: { metadata: true },
    });

    if (!event) return null;

    // `metadata` es una bolsa Json libre: se lee a la defensiva. Que exista la
    // fila ya significa «esta venta quedó sin documento», así que un metadata
    // ilegible degrada al mensaje genérico en vez de perder la constancia.
    const metadata = event.metadata as Record<string, unknown> | null;
    const error = metadata?.error;
    if (typeof error === 'string' && error.trim()) return error;

    return 'La venta se cobró pero no se pudo crear su documento electrónico.';
  }

  // ---------------------------------------------------------------------------
  // Composición del estado
  // ---------------------------------------------------------------------------

  private async buildStatus(
    order_id: number,
    invoice: Awaited<ReturnType<PosFiscalEmissionService['findLatestSalesInvoice']>>,
    blockers: FiscalDocumentFinding[],
    failure_message?: string,
    /** Cobro reciente que va a mover esta factura: solo cuenta lo fallado después. */
    charged_at: number | null = null,
  ): Promise<PosFiscalStatus> {
    if (!invoice) {
      return this.failed(
        order_id,
        null,
        failure_message ?? 'El pedido no tiene documento fiscal.',
        blockers,
      );
    }

    const pending_data_token = startRead(() =>
      this.findInvoiceDataToken(order_id),
    );
    const retry_by_invoice = await this.retry_queue.getRetryStatusByInvoiceIds([
      invoice.id,
    ]);
    const retry_row = retry_by_invoice.get(invoice.id) ?? null;
    const retry_alive =
      retry_row && ['pending', 'processing'].includes(retry_row.status)
        ? {
            attempts: retry_row.attempts,
            max_attempts: retry_row.max_attempts,
            next_retry_at: retry_row.next_retry_at,
            last_error: retry_row.last_error,
          }
        : null;

    // Constancia terminal: la fila existe pero ya no reintenta. Cubre los dos
    // desenlaces que dejan a un documento esperando una mano humana —el
    // bloqueado por prevalidación (`recordBlocked`, attempts 0) y el que agotó
    // su cadencia— y es lo que impide que el sondeo del POS siga diciendo
    // «emitiendo…» sobre un `draft` que nadie va a mover.
    const before_charge = (...dates: Array<Date | null | undefined>) => {
      const time = this.latestTime(...dates);
      return charged_at !== null && time !== null && time < charged_at;
    };
    const retry_blocked =
      retry_row && retry_row.status === 'failed' && !before_charge(retry_row.updated_at)
        ? retry_row
        : null;
    const rejected_before_charge =
      invoice.status === 'rejected' && before_charge(invoice.updated_at, invoice.sent_at);

    // R4: un `draft`/`validated` sin reintento vivo, sin constancia y sin fallo
    // de este mismo intento caía al «sigue en curso» de `deriveState` aunque
    // nada lo estuviera moviendo. Se mira el libro de transmisiones para
    // distinguir «en vuelo» de «a medio camino».
    const stalled_message =
      !retry_alive && !retry_blocked && !failure_message
        ? await this.stalledEmissionMessage(invoice, charged_at)
        : null;

    const { state, message } = this.deriveState(
      // Lo rechazado antes del cobro se vuelve a enviar: cuenta como en curso.
      rejected_before_charge ? { ...invoice, status: 'validated' } : invoice,
      Boolean(retry_alive),
      failure_message ?? stalled_message ?? undefined,
      retry_blocked?.last_error ?? null,
    );

    return {
      order_id,
      state,
      message,
      invoice_id: invoice.id,
      invoice_number: invoice.invoice_number,
      invoice_status: invoice.status,
      cufe: invoice.cufe,
      pdf_url: invoice.pdf_url,
      blockers,
      retry: retry_alive,
      contingency_deadline: invoice.contingency_deadline,
      invoice_data_token: await pending_data_token,
    };
  }

  /**
   * De la fila al semáforo del POS.
   *
   * El orden de las ramas ES la regla: la contingencia se lee ANTES que
   * cualquier fallo porque un documento bajo contingencia NO está fallido —
   * está expedido legítimamente y con una obligación de 48 h. Tratarlo como
   * error mandaría al cajero a corregir algo que no está roto.
   */
  private deriveState(
    invoice: {
      status: string;
      transmission_status: string | null;
      cufe: string | null;
    },
    has_live_retry: boolean,
    failure_message?: string,
    blocked_error?: string | null,
  ): { state: PosFiscalState; message: string } {
    if (invoice.status === 'accepted') {
      return { state: 'issued', message: 'Documento aceptado por la DIAN.' };
    }

    if (invoice.transmission_status === 'contingency') {
      return {
        state: 'contingency',
        message:
          'La DIAN no estaba disponible: el documento se expidió bajo contingencia y se transmitirá automáticamente.',
      };
    }

    if (has_live_retry) {
      return {
        state: 'pending',
        message: 'La DIAN no respondió; el documento se reintentará solo.',
      };
    }

    // Antes de la rama de abajo: un documento con constancia terminal en la
    // cola sigue siendo `draft` o `validated`, y esos estados caían en el
    // «sigue en curso» del final. El indicador del POS sondea mientras lea
    // `pending`, así que un documento bloqueado se leía como uno en camino
    // hasta que el cajero cerraba la pantalla — que es exactamente el olvido
    // que `recordBlocked` existe para impedir. Va DESPUÉS de `has_live_retry`
    // porque un reintento vivo describe mejor la situación que la última
    // constancia terminal, y DESPUÉS de contingencia porque un documento en
    // contingencia no está fallido.
    if (blocked_error) {
      return { state: 'failed', message: failure_message ?? blocked_error };
    }

    if (invoice.status === 'rejected') {
      return {
        state: 'failed',
        message:
          failure_message ?? 'La DIAN rechazó el documento. Revisa la factura para corregirlo.',
      };
    }

    if (invoice.status === 'cancelled' || invoice.status === 'voided') {
      return {
        state: 'failed',
        message: 'El documento fiscal de esta venta fue anulado.',
      };
    }

    // `failure_message` SÓLO llega poblado desde el catch de `send()` en
    // `runEmission` — es la única vía que lo puebla en todo el archivo (ver
    // los demás llamados a `buildStatus`, que nunca lo pasan). Que llegue acá
    // significa que YA HUBO un intento de transmisión que lanzó, y que no lo
    // rescató ninguna rama anterior: ni contingencia, ni reintento vivo, ni un
    // `rejected` con respuesta de la DIAN. Eso es un fallo permanente — el
    // motor decidió no reintentarlo solo (`isTransientError` dio `false`, o el
    // error traía su propio código tipado) — y no «sigue en curso» aunque el
    // `status` de la fila no se haya movido de `validated`. Devolver
    // `pending` aquí era el defecto original: el cajero veía «Enviando a la
    // DIAN…» sobre un documento que no iba a salir nunca, y `registerFailure`
    // —que sólo actúa sobre `state === 'failed'`— nunca dejaba constancia.
    if (failure_message) {
      return { state: 'failed', message: failure_message };
    }

    // draft / validated / sent sin ningún intento fallido ni reintento vivo:
    // sigue en curso de verdad.
    return {
      state: 'pending',
      message: 'Emitiendo el documento electrónico…',
    };
  }

  /**
   * ¿Hay una emisión automática que vaya a crear el documento de esta venta?
   * Sólo con el `auto_emit` de su carril encendido (mostrador o tienda en línea,
   * igual que quien la dispara) y la venta tocada hace menos de
   * `IN_FLIGHT_WINDOW_MS`. Sin fecha legible se asume en vuelo (conservador:
   * es lo que se respondía antes).
   */
  private async automaticEmissionInFlight(order_id: number): Promise<boolean> {
    const order = await this.findSaleLane(order_id);
    // Lo cobrado en planilla sin factura previa no se emite solo
    // (`emitDeliveredOrderInvoiceIfReady`): no hay nada que esperar.
    if (order && this.isDeliveryLane(order) && this.routePayments(order).length > 0) {
      return false;
    }
    if (!(await this.laneAutoEmits(order))) return false;

    const last_touch = this.latestTime(order?.created_at, order?.updated_at);
    if (last_touch === null) return true;
    return Date.now() - last_touch < IN_FLIGHT_WINDOW_MS;
  }

  /**
   * Instante (ms) del último cobro si hace menos de `IN_FLIGHT_WINDOW_MS` y ese
   * cobro emite solo la factura que ya existía; `null` si nadie la va a mover.
   * Repite las condiciones de `emitDeliveredOrderInvoiceIfReady` para el pedido
   * con entrega. No mira `orders.updated_at`: el fallo de la emisión también la
   * mueve. Nunca lanza: sin la lectura se conserva el `failed`.
   */
  private async recentChargeToEmit(
    order_id: number,
    invoice: { created_at?: Date | null },
  ): Promise<number | null> {
    try {
      const order = await this.findSaleLane(order_id);
      // Un abono no emite, y una orden dividida se factura por cuenta y a mano.
      if (!order || order.active_financial_split_id || !isOrderFullyPaid(order)) return null;
      const charged_at = this.latestTime(
        ...(order.payments ?? []).map((payment: ReceivedPayment) => payment.paid_at ?? payment.created_at),
      );
      if (charged_at === null || Date.now() - charged_at >= IN_FLIGHT_WINDOW_MS) return null;

      if (this.isDeliveryLane(order)) {
        if (order.state !== 'delivered' && order.state !== 'finished') return null;
        if (order.payment_form === '2') return null;
        const created = this.latestTime(invoice.created_at);
        const invoiced_before = this.routePayments(order).every((payment) => {
          const collected = this.latestTime(payment.created_at);
          return created !== null && collected !== null && created <= collected;
        });
        if (!invoiced_before) return null;
      }
      return (await this.laneAutoEmits(order)) ? charged_at : null;
    } catch (error) {
      this.logger.warn(
        `POS: no se pudo leer el cobro del pedido #${order_id}: ${this.describe(error)}`,
      );
      return null;
    }
  }

  /** La orden y sus cobros recibidos, para saber qué carril la factura. */
  private findSaleLane(order_id: number) {
    return this.prisma.orders.findFirst({
      where: { id: order_id },
      select: {
        created_at: true,
        updated_at: true,
        state: true,
        payment_form: true,
        channel: true,
        created_by_user_id: true,
        delivery_type: true,
        grand_total: true,
        tip_amount: true,
        active_financial_split_id: true,
        payments: {
          where: { state: { in: ['succeeded', 'captured', 'partially_refunded'] } },
          select: {
            id: true,
            state: true,
            amount: true,
            withheld_amount: true,
            gateway_response: true,
            paid_at: true,
            created_at: true,
          },
        },
        refunds: COMPLETED_REFUNDS_NET_SELECT,
      },
    });
  }

  /** Mismo corte que `emitDeliveredOrderInvoiceIfReady`: se factura al entregar. */
  private isDeliveryLane(order: Parameters<typeof isPresentialPosSale>[0]): boolean {
    return order.delivery_type === 'home_delivery' || !isPresentialPosSale(order);
  }

  private routePayments(order: { payments?: ReceivedPayment[] }): ReceivedPayment[] {
    return (order.payments ?? []).filter(
      (payment) =>
        (payment.gateway_response as { payment_type?: string } | null)?.payment_type ===
        'dispatch_route',
    );
  }

  /** `auto_emit` del carril: mostrador o tienda en línea. */
  private async laneAutoEmits(
    order: Parameters<typeof isPresentialPosSale>[0] | null,
  ): Promise<boolean> {
    const settings =
      !order || isPresentialPosSale(order)
        ? await this.invoicing.getPosInvoicingSettings()
        : await this.invoicing.getEcommerceInvoicingSettings();
    return settings?.auto_emit === true;
  }

  /**
   * Mensaje `failed` para un `draft`/`validated` que nadie está moviendo, o
   * `null` si sigue en vuelo de verdad. Reintentar es seguro: `POST /emit`
   * vuelve a pasar por la reserva atómica del libro (`claimSubmission`) y por
   * la misma llave de idempotencia; si la DIAN ya lo había recibido responde
   * «procesado anteriormente» (Regla 90) y se confirma con GetStatus.
   */
  private async stalledEmissionMessage(
    invoice: {
      id: number;
      status: string;
      transmission_status: string | null;
      created_at?: Date | null;
    },
    charged_at: number | null = null,
  ): Promise<string | null> {
    if (invoice.status !== 'draft' && invoice.status !== 'validated') return null;
    if (invoice.transmission_status === 'contingency') return null;

    let transmission: {
      transmission_status: string;
      error_message: string | null;
      sent_at: Date | null;
      accepted_at: Date | null;
      updated_at: Date | null;
    } | null = null;
    try {
      transmission = await this.prisma
        .withoutScope()
        .fiscal_transmissions.findFirst({
          where: { source_type: 'invoice', source_id: invoice.id },
          orderBy: { id: 'desc' },
          select: {
            transmission_status: true,
            error_message: true,
            sent_at: true,
            accepted_at: true,
            updated_at: true,
          },
        });
    } catch (error) {
      // Leer el libro es una red de seguridad del sondeo, no un punto de falla
      // nuevo: sin él se conserva la lectura de siempre.
      this.logger.warn(
        `POS: no se pudo leer la transmisión de la factura #${invoice.id}: ${this.describe(error)}`,
      );
      return null;
    }

    const now = Date.now();
    const older_than = (time: number | null, ms: number) =>
      time !== null &&
      now - time >= ms &&
      // Señal anterior a un cobro que acaba de disparar la emisión: no la juzga.
      !(charged_at !== null && time < charged_at);

    if (!transmission) {
      // Sin transmisión: el documento se creó (y quizá se validó) pero nunca se
      // envió. Recién creado puede ser el oyente entre `validate` y `send`.
      const created = this.latestTime(invoice.created_at);
      return older_than(created, IN_FLIGHT_WINDOW_MS) ? STALLED_EMISSION_MESSAGE : null;
    }

    const status = transmission.transmission_status;
    if (status === 'cancelled' || status === 'rejected') return null;

    // Aceptada y la factura sin guardar: reciente es otro emisor terminando;
    // vieja, un guardado que se cortó y que nadie va a completar.
    if (status === 'accepted') {
      const accepted = this.latestTime(
        transmission.accepted_at ?? transmission.updated_at,
      );
      return older_than(accepted, IN_FLIGHT_WINDOW_MS)
        ? UNSAVED_ACCEPTANCE_MESSAGE
        : null;
    }

    if (status === 'submitted') {
      const sent = this.latestTime(transmission.sent_at, transmission.updated_at);
      return older_than(sent, IN_FLIGHT_WINDOW_MS) ? STALLED_EMISSION_MESSAGE : null;
    }

    const touched = this.latestTime(transmission.updated_at, transmission.sent_at);
    const window = status === 'error' ? ENQUEUE_GRACE_MS : IN_FLIGHT_WINDOW_MS;
    if (!older_than(touched, window)) return null;

    const detail = transmission.error_message?.trim();
    return detail
      ? `${STALLED_EMISSION_MESSAGE} Último error: ${detail.slice(0, 300)}`
      : STALLED_EMISSION_MESSAGE;
  }

  /** La fecha más reciente de las dadas, en ms; `null` si ninguna es legible. */
  private latestTime(...dates: Array<Date | string | null | undefined>): number | null {
    const times = dates
      .map((date) => (date ? new Date(date).getTime() : NaN))
      .filter((time) => Number.isFinite(time));
    return times.length > 0 ? Math.max(...times) : null;
  }

  /**
   * Venta elegible sin documento y sin emisión automática que lo vaya a crear.
   * No es un fallo: el cajero la emite con «Factura» cuando la necesite.
   */
  private notEmitted(order_id: number): PosFiscalStatus {
    return {
      ...this.notApplicable(
        order_id,
        'Esta venta todavía no tiene factura electrónica. Pulsa «Factura» para emitirla.',
      ),
      reason: 'not_emitted',
    };
  }

  private notApplicable(order_id: number, reason: string | null): PosFiscalStatus {
    return {
      ...this.emptyStatus(order_id),
      state: 'not_applicable',
      message:
        reason ??
        'Esta tienda no emite facturación electrónica, así que la venta no genera documento DIAN.',
    };
  }

  /** QUI-1161: venta sin valor a facturar. Ver `PosFiscalStatus.reason`. */
  private nothingToInvoice(order_id: number): PosFiscalStatus {
    return {
      ...this.notApplicable(
        order_id,
        'Esta venta no tiene valor a facturar: todas sus líneas están en $0. No se emitió factura electrónica ni se usó ningún número.',
      ),
      reason: 'nothing_to_invoice',
    };
  }

  private failed(
    order_id: number,
    invoice: { id: number; invoice_number: string; status: string } | null,
    message: string,
    blockers: FiscalDocumentFinding[] = [],
    requirements?: EmitReadinessFinding[],
  ): PosFiscalStatus {
    return {
      ...this.emptyStatus(order_id),
      state: 'failed',
      message,
      invoice_id: invoice?.id ?? null,
      invoice_number: invoice?.invoice_number ?? null,
      invoice_status: invoice?.status ?? null,
      blockers,
      ...(requirements && requirements.length > 0 ? { requirements } : {}),
    };
  }

  /**
   * Deja constancia consultable de un documento que quedó sin emitir.
   *
   * ## Por qué esto no es opcional aunque no bloquee nada
   *
   * Que la venta no se bloquee es el punto del carril; que el fallo se olvide,
   * no. Antes de esto, un documento rechazado por la prevalidación existía
   * únicamente como una advertencia en el log y como un `draft` con su
   * consecutivo reservado: no aparecía en `getQueueStats()`, ni en el
   * `retry_status` del listado de facturas, ni —en cuanto el cajero pasaba a la
   * siguiente venta— en ninguna pantalla. El indicador del POS es efímero por
   * diseño; hacía falta algo que sobreviviera a él.
   *
   * Se registra como bloqueado y NO como reintento pendiente porque a este
   * documento le falta un dato, y eso no lo cura repetir el envío: cinco
   * intentos contra la DIAN fallarían igual y el indicador le diría al cajero
   * que espere algo que no va a ocurrir. Ver `recordBlocked`.
   *
   * La política de la tienda (`store_settings.invoicing.pos.on_failure`) puede
   * apagarlo con `'ignore'`. Nunca puede hacer que el fallo bloquee la venta:
   * ese valor no existe, y cuando este método corre el cobro ya está confirmado
   * en base de datos.
   */
  private async registerFailure(
    status: PosFiscalStatus,
    order_id: number,
  ): Promise<PosFiscalStatus> {
    if (status.state !== 'failed') return status;

    try {
      const policy = await this.invoicing.getPosInvoicingSettings();
      if (policy.on_failure === 'ignore') return status;

      // SIN FILA DE FACTURA. `createFromOrder` puede lanzar antes de escribir
      // nada —sin resolución vigente, período cerrado, identidad del emisor
      // incompleta—, y entonces no hay `invoice_id` que anotar. La cola de
      // reintentos no sirve aquí: `invoice_retry_queue.invoice_id` es NOT NULL,
      // y hacerlo nullable arrastraría a sus consumidores (el cron
      // desreferencia `item.invoice.invoice_number` sin guarda). La constancia
      // va entonces al registro de operaciones fiscales, que sí admite
      // referenciar algo que no es una factura.
      if (status.invoice_id === null) {
        await this.recordUncoveredSale(order_id, status.message);
        return status;
      }

      const invoice = await this.prisma.invoices.findFirst({
        where: { id: status.invoice_id },
        select: { id: true, organization_id: true, store_id: true },
      });
      if (!invoice) return status;

      await this.retry_queue.recordBlocked(
        invoice.id,
        invoice.organization_id,
        invoice.store_id,
        status.message,
      );
    } catch (error) {
      // Anotar el fallo no puede convertirse en un segundo fallo que tape al
      // primero: el estado que ya se compuso es lo que el cajero necesita ver.
      this.logger.error(
        `POS: no se pudo registrar el fallo fiscal del pedido #${order_id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    return status;
  }

  /**
   * Anota que una venta YA COBRADA se quedó sin documento fiscal.
   *
   * Es la mitad del fallo que ninguna cola podía guardar: aquí no hay factura,
   * y todo el aparato de reintentos está llaveado por `invoice_id`. La
   * constancia se escribe en `fiscal_operation_events` con el PEDIDO como
   * recurso y el código `INVOICING_FISCAL_COVERAGE_001`, que es exactamente el
   * hecho que nombra: el cobro existe y el documento no.
   *
   * ## Lo que este método NO hace, a propósito
   *
   * No reencola ni reintenta la creación. Automatizar el reintento exige que
   * la cola pueda existir sin factura, y eso es una migración con tres
   * consumidores detrás. Queda declarado como pendiente: hoy la venta
   * descubierta es CONSULTABLE —que era el agujero— y se corrige emitiendo el
   * documento a mano.
   *
   * Nunca lanza hacia arriba: corre dentro del `try` de `registerFailure`, que
   * ya garantiza que anotar un fallo no se convierta en un segundo fallo.
   */
  private async recordUncoveredSale(
    order_id: number,
    message: string,
  ): Promise<void> {
    const context = RequestContextService.getContext();
    const organization_id = context?.organization_id;
    const store_id = context?.store_id ?? null;

    if (typeof organization_id !== 'number') {
      this.logger.error(
        `POS: venta #${order_id} cobrada sin documento fiscal y sin contexto de organización para dejar constancia: ${message}`,
      );
      return;
    }

    // Lectura pura: `findFiscalAccountingEntityId` no crea entidades ni lanza
    // cuando no existe. Crear una entidad contable desde la ruta de error de
    // una venta ya cobrada sería el peor momento posible para hacerlo.
    const accounting_entity_id =
      await this.fiscal_scope.findFiscalAccountingEntityId({
        organization_id,
        store_id,
      });

    if (accounting_entity_id === null) {
      // `accounting_entity_id` es NOT NULL en el modelo: sin entidad fiscal no
      // hay fila que escribir. Que no exista significa que esta tienda todavía
      // no activó su área fiscal, así que la venta no debía generar documento
      // — pero se deja el rastro en el log por si el orden fue el inverso.
      this.logger.warn(
        `POS: venta #${order_id} cobrada sin documento fiscal y sin entidad fiscal donde anotarlo: ${message}`,
      );
      return;
    }

    // La lectura y la escritura deben compartir transacción Y lock: dos
    // listeners pueden fallar a la vez antes de que exista la primera fila.
    // Sin índice único, este lock serializa sólo a los productores que usan
    // esta ruta; una escritura ajena aún podría duplicar la constancia.
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        `pos_uncovered_sale:${organization_id}:${store_id ?? 'none'}:${order_id}`,
      );

      const where = {
        organization_id,
        store_id,
        accounting_entity_id,
        event_type: UNCOVERED_SALE_EVENT_TYPE,
        resource_type: UNCOVERED_SALE_RESOURCE_TYPE,
        resource_id: order_id,
      };
      const existing = await tx.fiscal_operation_events.findFirst({
        where,
        select: { id: true },
      });
      if (existing) return;

      await tx.fiscal_operation_events.create({
        data: {
          ...where,
          new_status: 'failed',
          actor_user_id: RequestContextService.getUserId() ?? null,
          metadata: {
            error_code: ErrorCodes.INVOICING_FISCAL_COVERAGE_001.code,
            error: message,
          },
        },
      });
    });
  }

  private emptyStatus(order_id: number): PosFiscalStatus {
    return {
      order_id,
      state: 'pending',
      message: '',
      invoice_id: null,
      invoice_number: null,
      invoice_status: null,
      cufe: null,
      pdf_url: null,
      blockers: [],
      retry: null,
      contingency_deadline: null,
      invoice_data_token: null,
    };
  }

  // ---------------------------------------------------------------------------
  // Traducción de errores
  // ---------------------------------------------------------------------------

  /**
   * El mensaje que ve el cajero. Un `VendixHttpException` ya trae uno redactado
   * en español que dice qué falta y dónde arreglarlo; lo demás se degrada al
   * `message` crudo antes que a una frase genérica.
   */
  private describe(error: unknown): string {
    if (error instanceof VendixHttpException) {
      const body = error.getResponse();
      if (body && typeof body === 'object' && 'message' in body) {
        const message = (body as { message?: unknown }).message;
        if (typeof message === 'string' && message.trim()) return message;
      }
    }
    if (error instanceof Error && error.message.trim()) return error.message;
    return 'No se pudo emitir el documento electrónico de esta venta.';
  }

  /**
   * Los bloqueantes del validador único, si el error los traía.
   *
   * `validate()` los adjunta en `details.blockers` con `problem` y `fix`. Se
   * leen a la defensiva: `details` es una bolsa libre y este es el peor sitio
   * donde puede romperse algo — la ruta de error de una venta ya cobrada.
   */
  private blockersOf(error: unknown): FiscalDocumentFinding[] {
    if (!(error instanceof VendixHttpException)) return [];
    const body = error.getResponse();
    if (!body || typeof body !== 'object') return [];
    const details = (body as { details?: unknown }).details;
    if (!details || typeof details !== 'object') return [];
    const blockers = (details as { blockers?: unknown }).blockers;
    return Array.isArray(blockers) ? (blockers as FiscalDocumentFinding[]) : [];
  }
}
