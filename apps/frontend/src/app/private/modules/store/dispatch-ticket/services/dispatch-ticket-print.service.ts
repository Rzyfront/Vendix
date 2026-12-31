import { printFailureMessage } from '../../../../../shared/services/vendix-print/direct-print.service';
import { Injectable, Injector, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import Decimal from 'decimal.js';
import {
  DocumentPrintService,
  type PrintResult,
  type PrintTrigger,
} from '../../../../../shared/services/print/document-print.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { PrintGatewayClientService } from '../../../../../shared/services/print/print-gateway-client.service';
import {
  dispatchTicketSettings,
  isShippingOrder,
  printsTicketOnDispatch,
  printsTicketOnSale,
  shouldAutoPrintDispatchTicket,
  type DispatchTicketSettings,
} from '../../../../../shared/services/print/dispatch-ticket-autoprint';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import type { DispatchNote } from '../../dispatch-notes/interfaces/dispatch-note.interface';
import type { Order } from '../../orders/interfaces/order.interface';
import { StoreOrdersService } from '../../orders/services/store-orders.service';
import { orderDispatchTicketData } from '../utils/dispatch-ticket-data.util';
import { DispatchTicketData } from '../models/dispatch-ticket-data.model';
import type { StorePrintFormatDetail } from '../../../../../core/models/print-formats.model';

export interface PosDispatchPrintContext {
  origin: 'sale_completed' | 'confirmation';
  counterEnabled?: boolean;
  order: {
    id?: number | string | null;
    state?: unknown;
    status?: unknown;
    payment_status?: unknown;
    delivery_type?: string | null;
    isShippingSale?: boolean;
    grand_total?: unknown;
    tip_amount?: unknown;
    total_paid?: unknown;
    remaining_balance?: unknown;
  };
}

/** Un despacho ya hecho, para su tiquete. */
export interface DispatchedTicket {
  orderId: number | string;
  noteId: number;
  courierName?: string | null;
  order: Order | (() => Promise<Order>);
}

/** Remisión de una orden recién confirmada en el servidor. */
export interface ConfirmedDispatchNote {
  id: number;
  order_id: number;
}

interface HeldSaleTicket {
  data: DispatchTicketData;
  context: PosDispatchPrintContext;
  pickup: boolean;
  /** El ticket ya salió; el tiquete espera la factura pedida a mano. */
  awaitingInvoice?: boolean;
  timer: ReturnType<typeof setTimeout>;
  /** El tiquete de la venta ya salió o se descartó. */
  resolve: () => void;
}

/** Más que la espera de la DIAN (10 s) y la de la impresora (30 s) juntas. */
const HOLD_LIMIT_MS = 60_000;

/** Órdenes y remisiones cuyo tiquete de despacho ya salió en este equipo; sobrevive a recargar. */
const DISPATCH_PRINTED_KEY = 'vendix_dispatch_ticket_printed';
const DISPATCH_PRINTED_LIMIT = 400;
const printedNoteKey = (noteId: number): string => `note:${noteId}`;
const printedSaleKey = (orderId: number | string): string => `sale:${orderId}`;

/**
 * Identificador fijo (UUID) del tiquete «Al vender» de una orden: el servidor lo
 * recibe una sola vez, salga del POS o del detalle, en este equipo o en otro. Lleva
 * el total sin propina: si la orden cambió, es otro tiquete; sumar la propina al
 * cobrar, no. `undefined`: no se conoce el total.
 */
export function saleTicketOnceId(
  orderId: unknown,
  total: unknown,
  tip?: unknown,
): string | undefined {
  const id = Number(orderId);
  const cents = Math.round((Number(total ?? NaN) - (Number(tip ?? 0) || 0)) * 100);
  if (!Number.isInteger(id) || id <= 0 || !Number.isSafeInteger(cents) || cents < 0) {
    return undefined;
  }
  const hex = (value: number, size: number) => value.toString(16).padStart(size, '0');
  const [order, amount] = [hex(id, 8), hex(cents, 12)];
  return order.length > 8 || amount.length > 12 ? undefined : `${order}-0000-4000-8000-${amount}`;
}

/**
 * Servicio canónico para imprimir el tiquete de despacho (dispatch_ticket).
 *
 * Sigue el patrón de `DispatchNotePrintService`: delega en
 * `DocumentPrintService.printViaGateway` (que ya implementa el fallback
 * transparente al emisor local) y, si el gateway falla, renderiza un cuerpo
 * legacy a partir de `DispatchTicketData`.
 *
 * Los disparadores (venta del POS con `holdForSale`/`releaseSale`, despacho con
 * `printOnDispatch`, botón manual en `order-details-page`) consumen este mismo método para no
 * divergir — un cambio de formato o de copy applies uniform.
 *
 * QUI-731 (D.2): la cola FIFO (concurrencia 1) vive AQUÍ, no en
 * `DocumentPrintService`. Ese servicio es un singleton de toda la app con 16
 * consumidores; serializarlo encolaría una remisión detrás del recibo del
 * cajero y sumaría los timeouts (3 s + 15 s) en pantallas que este tiquete
 * nunca pidió tocar (§Non-Goals prohíbe rediseñar el motor). Esta cola serializa
 * SOLO los tiquetes de despacho.
 *
 * ADR-1: Gateway como única vía de impresión (Enlace Universal).
 * ADR-6: `direct_delivery` NO emite `dispatch_ticket`. La guard del disparador
 * la vive en el caller, no acá.
 * ADR-7: Este servicio respeta `receipts.print_dispatch_ticket_enabled` del
 * caller (Phase E).
 */
@Injectable({ providedIn: 'root' })
export class DispatchTicketPrintService {
  private readonly documentPrint = inject(DocumentPrintService);
  private readonly toast = inject(ToastService);
  private readonly printGateway = inject(PrintGatewayClientService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly injector = inject(Injector);

  /**
   * Cola FIFO (concurrencia 1) para los tiquetes de despacho.
   *
   * `printViaGateway`/`sendToPrinter` crean un `<iframe>` nuevo por llamada y
   * esperan hasta 18 s (3 s de documento + 15 s de imágenes) antes de abrir el
   * diálogo del navegador. Sin cola, 20 confirmaciones seguidas en hora pico
   * apilan diálogos de impresión o pierden tickets en silencio. Esta cola las
   * serializa: cada tiquete sale en orden, un diálogo a la vez.
   */
  private printChain: Promise<void> = Promise.resolve();

  /**
   * Deduplicación de impresiones automáticas (QUI-764): el mismo hecho (la venta de
   * una orden) no saca dos tiquetes en 30 s. El despacho lleva su propia clave, así
   * «Ambos» saca los dos. Reimprimir a mano siempre se puede.
   */
  private static readonly AUTO_DEDUP_WINDOW_MS = 30_000;
  private recentAutoPrints = new Map<string | number, number>();

  // ─── Venta del POS: un solo camino, siempre detrás del ticket o la factura ───

  private readonly heldSales = new Map<string, HeldSaleTicket>();
  /** Ventas con su tiquete en espera o imprimiéndose: el del despacho va después. */
  private readonly pendingSales = new Map<string, Promise<void>>();
  /** Remisiones que ya imprimieron su tiquete de despacho. */
  private readonly dispatchedNotes = new Set<number>();

  /**
   * Reserva el tiquete de una venta. Lo libera la confirmación cuando termina el
   * ticket o la factura (`releaseSale`); si nadie lo hace, sale solo.
   */
  holdForSale(
    data: DispatchTicketData,
    context: PosDispatchPrintContext,
    { pickup = false }: { pickup?: boolean } = {},
  ): void {
    const key = String(data.orderId);
    const previous = this.heldSales.get(key);
    if (previous) clearTimeout(previous.timer);
    let resolve = previous?.resolve ?? (() => undefined);
    if (!previous) this.pendingSales.set(key, new Promise<void>((r) => (resolve = r)));
    this.heldSales.set(key, {
      data,
      context,
      pickup,
      resolve,
      timer: setTimeout(() => void this.releaseSale(key), HOLD_LIMIT_MS),
    });
  }

  /** El tiquete de esta venta ya salió por otro lado: la reserva se suelta sin imprimir. */
  discardSale(orderId: number | string | null | undefined): void {
    const key = String(orderId);
    const held = this.heldSales.get(key);
    if (!held) return;
    this.heldSales.delete(key);
    clearTimeout(held.timer);
    this.pendingSales.delete(key);
    held.resolve();
  }

  hasHeldSale(orderId: number | string | null | undefined): boolean {
    return orderId != null && this.heldSales.has(String(orderId));
  }

  /** Salió el ticket, pero falta la factura: la reserva sigue, con su mismo tope. */
  deferUntilInvoice(orderId: number | string | null | undefined): void {
    const held = this.heldSales.get(String(orderId));
    if (held) held.awaitingInvoice = true;
  }

  awaitsInvoice(orderId: number | string | null | undefined): boolean {
    return !!this.heldSales.get(String(orderId))?.awaitingInvoice;
  }

  /**
   * Imprime el tiquete reservado, si lo hay. `afterReceipt`: salió el ticket de la
   * venta; una recogida solo lleva tiquete en ese caso, como siempre. Nunca lanza.
   */
  async releaseSale(
    orderId: number | string | null | undefined,
    { afterReceipt = false }: { afterReceipt?: boolean } = {},
  ): Promise<void> {
    const key = String(orderId);
    const held = this.heldSales.get(key);
    if (!held) return;
    this.heldSales.delete(key);
    clearTimeout(held.timer);
    const context =
      held.pickup && (afterReceipt || held.awaitingInvoice)
        ? { ...held.context, order: { ...held.context.order, isShippingSale: true } }
        : held.context;
    try {
      await this.printFromPos(held.data, context);
    } catch (err) {
      this.offerReprint(err, held.data, printedSaleKey(key));
    } finally {
      if (!this.heldSales.has(key)) this.pendingSales.delete(key);
      held.resolve();
    }
  }

  /**
   * El tiquete que acompaña a «Imprimir» en la confirmación. No sale si ya salió
   * solo ni en un envío cuya tienda eligió cuándo imprimirlo.
   */
  async printAfterManualReceipt(
    data: DispatchTicketData,
    { order, counterEnabled }: Pick<PosDispatchPrintContext, 'order' | 'counterEnabled'>,
  ): Promise<void> {
    if (this.printedKeys().includes(printedSaleKey(data.orderId))) return;
    if (isShippingOrder(order) && printsTicketOnSale(this.policy()) !== null) return;
    if (
      !shouldAutoPrintDispatchTicket('explicit', {
        printDispatchTicketEnabled: true,
        counterEnabled,
        deliveryType: order.delivery_type,
        isShippingSale: order.isShippingSale,
      })
    ) {
      return;
    }
    try {
      await this.printDispatchTicket(data, 'explicit');
    } catch (err) {
      this.offerReprint(err, data);
    }
  }

  // ─── Despacho: una vez por remisión, con el nombre del domiciliario ──────────

  private policy(): DispatchTicketSettings {
    return dispatchTicketSettings(this.settings.settings());
  }

  /** Esta orden imprime su tiquete al despachar. */
  printsOnDispatch(order: PosDispatchPrintContext['order'] | null | undefined): boolean {
    return isShippingOrder(order) && printsTicketOnDispatch(this.policy());
  }

  /** Apagado en Formatos de impresión, según la última consulta. */
  private readonly formatOff = signal(false);

  /** Al abrir una ventana que anuncia el tiquete: consulta si el formato está activo. */
  async checkFormat(): Promise<void> {
    this.formatOff.set((await this.formatIsActive()) === false);
  }

  /** Para avisarlo antes de despachar: con el formato apagado no saldrá. */
  announcesOnDispatch(order: PosDispatchPrintContext['order'] | null | undefined): boolean {
    return this.printsOnDispatch(order) && !this.formatOff();
  }

  /** El tiquete de esta venta ya salió solo en este equipo, o espera su turno. */
  saleTicketPrinted(orderId: number | string): boolean {
    return (
      this.pendingSales.has(String(orderId)) ||
      this.printedKeys().includes(printedSaleKey(orderId))
    );
  }

  /**
   * El tiquete del despacho ya salió en este equipo. Con `noteId`, el de esa
   * remisión (reintento); sin él, alguno de la orden: finalizar no lo repite.
   */
  dispatchTicketPrinted(orderId: number | string, noteId?: number): boolean {
    return this.printedKeys().includes(
      noteId == null ? String(orderId) : printedNoteKey(noteId),
    );
  }

  private printedKeys(): string[] {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(DISPATCH_PRINTED_KEY) ?? '[]');
      return Array.isArray(saved) ? saved.map(String) : [];
    } catch {
      return [];
    }
  }

  private rememberDispatchPrint(
    orderId: number | string,
    result: PrintResult | null,
    noteId?: number,
  ): void {
    this.rememberPrinted(
      result,
      String(orderId),
      ...(noteId == null ? [] : [printedNoteKey(noteId)]),
    );
  }

  private rememberPrinted(result: PrintResult | null, ...keys: string[]): void {
    if ((result?.copies ?? 0) === 0) return;
    const printed = [...this.printedKeys().filter((id) => !keys.includes(id)), ...keys];
    try {
      localStorage.setItem(
        DISPATCH_PRINTED_KEY,
        JSON.stringify(printed.slice(-DISPATCH_PRINTED_LIMIT)),
      );
    } catch {
      // Sin almacenamiento, finalizar puede repetir el tiquete: mejor que perderlo.
    }
  }

  /** Lo que la tienda decidió para la venta de esta orden; `null` = como siempre. */
  saleDecision(order: PosDispatchPrintContext['order']): boolean | null {
    return isShippingOrder(order) ? printsTicketOnSale(this.policy()) : null;
  }

  /**
   * El despacho ya quedó hecho: imprime su tiquete si la tienda lo pide. Un fallo
   * ofrece reimprimir y nunca lanza. `order` puede cargarse aquí, solo si hace falta.
   */
  async printOnDispatch({ orderId, noteId, courierName, order }: DispatchedTicket): Promise<void> {
    if (!printsTicketOnDispatch(this.policy()) || this.dispatchedNotes.has(noteId)) return;
    this.dispatchedNotes.add(noteId);
    // El de la venta va primero, si todavía espera al ticket o a la factura.
    await this.pendingSales.get(String(orderId));

    const print = async (trigger: PrintTrigger): Promise<void> => {
      try {
        const loaded = typeof order === 'function' ? await order() : order;
        if (!isShippingOrder(loaded)) return;
        // También al «Reimprimir»: el formato apagado es el único caso sin aviso.
        if ((await this.formatIsActive()) === false) return;
        const result = await this.printDispatchTicket(
          orderDispatchTicketData(loaded, { courierName: courierName?.trim() || undefined }),
          trigger,
          { decided: true, occasion: `dispatch:${noteId}`, noteId },
        );
        if (!result) throw new Error('El tiquete no salió');
        this.rememberDispatchPrint(orderId, result, noteId);
        this.announcePrinted(result);
      } catch (err) {
        this.offerReprint(err, () => print('explicit'));
      }
    };
    await print('automatic');
  }

  /**
   * Se confirmó una remisión: sale su tiquete, igual que al despachar. Las
   * entradas, los traslados y las reposiciones anexas no llevan.
   */
  async printOnConfirm(note: DispatchNote): Promise<void> {
    const annexed = note.reason === 'replacement_shipment' && note.related_dispatch_id != null;
    if (
      note.order_id == null ||
      note.status !== 'confirmed' ||
      annexed ||
      (note.direction ?? 'outbound') !== 'outbound' ||
      (note.subtype ?? 'customer_delivery') !== 'customer_delivery'
    ) {
      return;
    }
    await this.printConfirmed([{ id: note.id, order_id: note.order_id }], note.courier_name);
  }

  /**
   * Varias confirmadas de una vez (planilla o lote): un tiquete por remisión, en
   * orden. Repetir «Enviar a despacho» las devuelve otra vez: la que ya salió en
   * este equipo no se repite.
   */
  async printConfirmed(
    notes: ReadonlyArray<ConfirmedDispatchNote> | null | undefined,
    courierName?: string | null,
  ): Promise<void> {
    for (const { id, order_id } of notes ?? []) {
      if (this.dispatchTicketPrinted(order_id, id)) continue;
      await this.printOnDispatch({
        orderId: order_id,
        noteId: id,
        courierName,
        order: () =>
          firstValueFrom(this.injector.get(StoreOrdersService).getOrderById(String(order_id))),
      });
    }
  }

  /** `false`: apagado (o 403). `null`: no se pudo consultar; no es razón para dejar de imprimir. */
  private async formatIsActive(): Promise<boolean | null> {
    try {
      return !!(await firstValueFrom(this.printGateway.getFormatDetail('dispatch_ticket')))?.is_active;
    } catch (err) {
      return (err as { status?: unknown } | null)?.status === 403 ? false : null;
    }
  }

  private announcePrinted(result: PrintResult | null): void {
    // Con Vendix Print puede que ya se haya avisado (equipo desconectado).
    if (!result?.announced && (result?.copies ?? 0) > 0 && (result?.documents ?? 0) > 0) {
      this.toast.success('Tiquete de despacho enviado a imprimir');
    }
  }

  /** «Reimprimir» el tiquete de una venta: cuenta como el suyo, y cobrarla no saca otro. */
  async reprintSaleTicket(data: DispatchTicketData): Promise<PrintResult | null> {
    const result = await this.printDispatchTicket(data, 'explicit');
    this.rememberPrinted(result, printedSaleKey(data.orderId));
    return result;
  }

  /** Aviso que no se va solo, con «Reimprimir». `keys`: lo que ya no debe salir solo. */
  private offerReprint(
    err: unknown,
    reprint: DispatchTicketData | (() => Promise<void>),
    ...keys: string[]
  ): void {
    const again =
      typeof reprint === 'function'
        ? reprint
        : async () => {
            try {
              const result = await this.printDispatchTicket(reprint, 'explicit');
              if (!result && (await this.formatIsActive()) !== false) {
                throw new Error('El tiquete no salió');
              }
              this.rememberPrinted(result, ...keys);
              this.announcePrinted(result);
            } catch (error) {
              this.offerReprint(error, reprint, ...keys);
            }
          };
    const id = this.toast.show({
      title: 'Tiquete de despacho',
      description: printFailureMessage(err, 'No se pudo imprimir el tiquete de despacho.'),
      variant: 'error',
      duration: 0,
      action: {
        label: 'Reimprimir',
        onClick: () => {
          this.toast.dismiss(id);
          void again();
        },
      },
    });
  }

  /** Fresh, store-owned print policy and payment settlement gate for POS. */
  async printFromPos(
    data: DispatchTicketData,
    context: PosDispatchPrintContext,
  ): Promise<PrintResult | null> {
    // Envío con elección de la tienda: manda `dispatch.ticket_print`, no el formato.
    const decision = context?.order ? this.saleDecision(context.order) : null;
    if (decision !== null) {
      const { state, status } = context.order;
      if (
        !decision ||
        this.isVoided(state) ||
        this.isVoided(status) ||
        (await this.formatIsActive()) === false
      ) {
        return null;
      }
      const result = await this.printDispatchTicket(data, 'automatic', {
        decided: true,
        onceId: saleTicketOnceId(
          data.orderId,
          context.order.grand_total,
          context.order.tip_amount,
        ),
      });
      this.rememberPrinted(result, printedSaleKey(data.orderId));
      return result;
    }

    let detail: StorePrintFormatDetail;
    try {
      detail = await firstValueFrom(
        this.printGateway.getFormatDetail('dispatch_ticket'),
      );
    } catch {
      return null;
    }

    if (
      !detail?.is_active ||
      detail.definition?.paper?.auto_print === false
    ) {
      return null;
    }

    if (!context?.order) return null;
    const order = context.order;
    if (detail.definition?.paper?.auto_print_after_pos_sale === true) {
      if (context.origin !== 'sale_completed') return null;
      if (
        !this.hasCanonicalDocumentId(order.id) ||
        !this.hasCanonicalDocumentId(data.orderId) ||
        String(order.id) !== String(data.orderId)
      ) {
        return null;
      }
      if (this.hasRejectedOrderStatus(order.state) || this.hasRejectedOrderStatus(order.status)) {
        return null;
      }
      if (this.hasRejectedPaymentStatus(order.payment_status)) return null;

      const grandTotal = this.parseSettlementAmount(order.grand_total);
      const totalPaid = this.parseSettlementAmount(order.total_paid);
      const remainingBalance = this.parseSettlementAmount(order.remaining_balance);
      if (
        !grandTotal ||
        !totalPaid ||
        !remainingBalance ||
        !remainingBalance.isZero() ||
        !totalPaid.greaterThanOrEqualTo(grandTotal)
      ) {
        return null;
      }
    } else if (
      !shouldAutoPrintDispatchTicket('automatic', {
        printDispatchTicketEnabled: true,
        printDispatchTicketAuto: true,
        counterEnabled: context.counterEnabled,
        deliveryType: order.delivery_type,
        isShippingSale: order.isShippingSale,
      })
    ) {
      return null;
    }

    const result = await this.printDispatchTicket(data, 'automatic');
    this.rememberPrinted(result, printedSaleKey(data.orderId));
    return result;
  }

  private isVoided(value: unknown): boolean {
    return (
      typeof value === 'string' &&
      ['cancelled', 'canceled', 'refunded'].includes(value.toLowerCase())
    );
  }

  private hasCanonicalDocumentId(value: unknown): boolean {
    if (typeof value === 'number') {
      return Number.isSafeInteger(value) && value > 0;
    }
    return typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
  }

  private hasRejectedOrderStatus(value: unknown): boolean {
    if (typeof value !== 'string') return false;
    return [
      'draft',
      'created',
      'pending_payment',
      'cancelled',
      'canceled',
      'refunded',
    ].includes(value.toLowerCase());
  }

  private hasRejectedPaymentStatus(value: unknown): boolean {
    if (value == null) return false;
    if (typeof value !== 'string') return true;
    return ![
      'succeeded',
      'captured',
      'paid',
      'overpaid',
      'completed',
    ].includes(value.trim().toLowerCase());
  }

  private parseSettlementAmount(value: unknown): Decimal | null {
    if (
      (typeof value !== 'number' && typeof value !== 'string') ||
      (typeof value === 'number' && !Number.isFinite(value)) ||
      (typeof value === 'string' && !/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value))
    ) {
      return null;
    }
    try {
      const amount = new Decimal(value);
      return amount.isFinite() && !amount.isNegative() ? amount : null;
    } catch {
      return null;
    }
  }

  private enqueuePrint<T>(job: () => Promise<T>): Promise<T> {
    const result = this.printChain.then(() => job());
    // La cadena nunca se envenena: un job que falla no impide correr el
    // siguiente. El caller de ESE job recibe el rechazo; la cola sigue.
    this.printChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async printDispatchTicket(
    data: DispatchTicketData,
    trigger: PrintTrigger = 'explicit',
    {
      decided = false,
      occasion,
      onceId,
      noteId,
    }: {
      decided?: boolean;
      occasion?: string;
      onceId?: string;
      /** La remisión que se acaba de despachar: su domiciliario y sus cantidades, aun en borrador. */
      noteId?: number;
    } = {},
  ): Promise<PrintResult | null> {
    // QUI-764 — deduplicación automática. Solo aplica al trigger automático;
    // un reprint manual del cajero siempre debe poder ejecutarse.
    if (trigger === 'automatic' && this.isDuplicateAutoPrint(occasion ?? data.orderId)) {
      console.info(
        '[QUI-764] Tiquete de despacho duplicado suprimido',
        this.logContext(data, trigger),
      );
      return null;
    }
    return this.enqueuePrint(async () => {
      // El respaldo local solo conoce la orden completa: para una remisión parcial
      // mentiría en las cantidades. Ahí se avisa y se ofrece «Reimprimir».
      const fallbackRequest = noteId
        ? undefined
        : {
            document: 'dispatch_ticket' as const,
            body: this.buildLegacyBody(data),
            title: `Despacho #${data.orderNumber}`,
            trigger,
          };

      try {
        const result = await this.documentPrint.printViaGateway({
          formatType: 'dispatch_ticket',
          documentId: noteId ? `${data.orderId}:note:${noteId}` : data.orderId,
          title: `Despacho #${data.orderNumber}`,
          trigger,
          ...(fallbackRequest && { fallbackRequest }),
          throwIfUnanswered: true,
          ...(decided && { autoPrintDecided: true }),
          ...(occasion && { occasion }),
          ...(onceId && { onceId }),
        });

        this.logPrintOutcome(data, trigger, result);
        return result;
      } catch (err) {
        console.error(
          `[QUI-731] Falló la impresión del tiquete de despacho #${data.orderNumber}`,
          this.logContext(data, trigger, err),
        );
        throw err;
      }
    });
  }

  /**
   * Devuelve `true` si la misma clave (orden o despacho) ya pasó por la cola automática
   * dentro de la ventana de dedup. Registra el primer hit para que el
   * segundo sea rechazado. Limpia entradas oportunistamente si el mapa
   * crece demasiado para que no acumule memoria entre ventas.
   */
  private isDuplicateAutoPrint(key: string | number | undefined): boolean {
    if (key == null) return false;
    const now = Date.now();
    const last = this.recentAutoPrints.get(key);
    if (last !== undefined && now - last < DispatchTicketPrintService.AUTO_DEDUP_WINDOW_MS) {
      return true;
    }
    this.recentAutoPrints.set(key, now);

    // Limpieza oportunista: si la map supera 200 entradas, podar las viejas.
    if (this.recentAutoPrints.size > 200) {
      const cutoff = now - DispatchTicketPrintService.AUTO_DEDUP_WINDOW_MS;
      for (const [k, t] of this.recentAutoPrints) {
        if (t < cutoff) this.recentAutoPrints.delete(k);
      }
    }
    return false;
  }

  /**
   * Auto-impresión con feedback visible para el operador (QUI-731 / D.2).
   *
   * El POS NO usa este método (no anuncia el éxito). Añade el toast discreto de
   * éxito y el persistente de fallo con «Reimprimir», y re-lanza para que el
   * caller pueda dejar rastro si lo desea.
   */
  async autoPrintDispatchTicket(
    data: DispatchTicketData,
    {
      decided,
      onDispatch,
      saleTotal,
      saleTip,
    }: {
      decided?: boolean;
      onDispatch?: boolean;
      /** Es el de «Al vender» de una orden con este total. */
      saleTotal?: unknown;
      saleTip?: unknown;
    } = {},
  ): Promise<void> {
    try {
      // `copies === 0` con trigger 'automatic' significa que el comercio pidió no
      // imprimir este documento: no es un fallo y no se avisa.
      const result = await this.printDispatchTicket(data, 'automatic', {
        decided,
        // Con su propia clave, «Ambos» saca los dos aunque se despache enseguida.
        ...(onDispatch && { occasion: `dispatch-order:${data.orderId}` }),
        ...(saleTotal != null && { onceId: saleTicketOnceId(data.orderId, saleTotal, saleTip) }),
      });
      if (saleTotal != null) this.rememberPrinted(result, printedSaleKey(data.orderId));
      if (onDispatch) this.rememberDispatchPrint(data.orderId, result);
      this.announcePrinted(result);
    } catch (err) {
      this.offerReprint(
        err,
        data,
        ...(saleTotal != null ? [printedSaleKey(data.orderId)] : []),
        ...(onDispatch ? [String(data.orderId)] : []),
      );
      throw err;
    }
  }

  private logPrintOutcome(
    data: DispatchTicketData,
    trigger: PrintTrigger,
    result: PrintResult | null | undefined,
  ): void {
    const documents = result?.documents ?? 0;
    if (documents > 0) {
      console.info('[QUI-731] Tiquete de despacho enviado a impresión', {
        ...this.logContext(data, trigger),
        documents,
        copies: result?.copies ?? 0,
        format: result?.format ?? null,
      });
      return;
    }
    console.info(
      '[QUI-731] Tiquete de despacho omitido (el comercio no imprime esta copia)',
      { ...this.logContext(data, trigger), documents },
    );
  }

  private logContext(
    data: DispatchTicketData,
    trigger: PrintTrigger,
    error?: unknown,
  ): Record<string, unknown> {
    return {
      orderNumber: data.orderNumber,
      orderId: data.orderId,
      trigger,
      timestamp: new Date().toISOString(),
      ...(error !== undefined ? { error } : {}),
    };
  }

  /** Notas y adiciones las escribe una persona: siempre escapadas. */
  private detailLines(details: string[] = []): string {
    return details.map((line) => `<div>${this.escapeHtml(line)}</div>`).join('');
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  private buildLegacyBody(data: DispatchTicketData): string {
    const items = data.items
      .map(
        (it, i) =>
          `<tr><td style="width: 6%;">${i + 1}</td><td style="width: 20%;">${it.sku}</td><td style="width: 38%;">${it.productName}${this.detailLines(it.details)}</td>` +
          `<td style="width: 18%;">${this.escapeHtml(it.quantityText ?? String(it.orderedQty))}</td><td style="width: 18%;">${this.escapeHtml(it.quantityText ?? String(it.dispatchedQty))}</td></tr>`,
      )
      .join('');
    return `
      <style>
        .dt-items { width: 100%; table-layout: fixed; border-collapse: collapse; font-size: 9px; }
        .dt-items th, .dt-items td { overflow-wrap: anywhere; word-break: break-word; padding: 1px 2px; text-align: left; vertical-align: top; }
        .dt-header, .dt-customer, .dt-footer { font-size: 10px; overflow-wrap: anywhere; }
        .dt-header h1 { font-size: 13px; margin: 0 0 2px; }
        .dt-footer .signature { border-bottom: 1px solid #000; height: 28px; max-width: 100%; }
      </style>
      <header class="dt-header">
        <h1>${data.storeName}</h1>
        <p>Orden #${data.orderNumber} — ${data.dateFormatted}</p>
      </header>
      <section class="dt-customer">
        <strong>${data.customer.name}</strong>
        <p>${data.customer.addressLine1}</p>
        <p>${data.customer.addressLine2 || ''}</p>
        <p>${data.customer.city || ''}</p>
        ${data.courierName ? `<p>Domiciliario: ${this.escapeHtml(data.courierName)}</p>` : ''}
      </section>
      <table class="dt-items">
        <thead><tr><th style="width: 6%;">#</th><th style="width: 20%;">SKU</th><th style="width: 38%;">Producto</th><th style="width: 18%;">Pedida</th><th style="width: 18%;">Desp.</th></tr></thead>
        <tbody>${items}</tbody>
      </table>
      <footer class="dt-footer">
        <p>Despachado por:</p><div class="signature"></div>
      </footer>
    `;
  }
}
