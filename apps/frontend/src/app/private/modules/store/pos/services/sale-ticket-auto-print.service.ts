import { DestroyRef, Injectable, Injector, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  EMPTY,
  type MonoTypeOperatorFunction,
  type Observable,
  defer,
  expand,
  filter,
  firstValueFrom,
  map,
  race,
  switchMap,
  take,
  takeWhile,
  tap,
  timeout,
  timer,
} from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { AutoValidatedChargeService } from '../../../../../core/services/auto-validated-charge.service';
import { chargeMayBeLost, happenedSince } from '../../../../../core/utils/request-outcome.util';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { DocumentPrintService } from '../../../../../shared/services/print/document-print.service';
import { PrintGatewayClientService } from '../../../../../shared/services/print/print-gateway-client.service';
import { printFailureMessage } from '../../../../../shared/services/vendix-print/direct-print.service';
import type { DispatchTicketData } from '../../dispatch-ticket/models/dispatch-ticket-data.model';
import { DispatchTicketPrintService } from '../../dispatch-ticket/services/dispatch-ticket-print.service';
import { dispatchTicketLineTexts } from '../../dispatch-ticket/utils/dispatch-ticket-line.util';
import { LoyaltyCounterService } from '../../loyalty-counter/loyalty-counter.service';
import type { Order, Payment } from '../../orders/interfaces/order.interface';
import { StoreOrdersService } from '../../orders/services/store-orders.service';
import { SplitAccountTicketService } from '../../restaurant-ops/tables/services/split-account-ticket.service';
import { isOrderPaidInFull, settledPaymentsKey } from '../../orders/utils/order-settlement.util';
import {
  FISCAL_POLL_DELAYS_MS,
  FISCAL_PRINT_TIMEOUT_MESSAGE,
  FISCAL_PRINT_TIMEOUT_MS,
  chargeEmitsInvoice,
  emitsInvoiceAutomatically,
  invoiceFailedMessage,
  invoiceIssuedMessage,
} from '../utils/fiscal-print.util';
import { PosFiscalService, type PosFiscalStatus } from './pos-fiscal.service';

export interface AfterChargeOptions {
  /** `false`: la pantalla ya imprime su propio tiquete de despacho después. */
  dispatch?: boolean;
  /** El pago cobrado: en una orden dividida, el ticket es el de su cuenta. */
  paymentId?: number;
  /** El servidor registra el pago después de responder: se relee la orden hasta verlo. */
  awaitPayment?: boolean;
  /**
   * Cobro en ruta (parada liquidada o ruta cerrada): el pago y la entrega se registran
   * después de responder, y la factura se emite al quedar entregada la orden.
   */
  route?: RouteCharge;
  /** `false`: este cobro no emite la factura; el ticket no la espera. */
  invoice?: boolean;
  /**
   * El cobro entró como venta del POS (`/payments/pos`), que factura al cobrar aunque
   * la orden lleve domicilio: el ticket espera la factura.
   */
  invoicesNow?: boolean;
  /** La petición falló y no se sabe si alcanzó a cobrar: se imprime solo si la orden quedó pagada. */
  uncertain?: boolean;
  /**
   * Con `uncertain`: hora del equipo al pedir el cobro. Si la orden ya estaba pagada
   * antes, otro equipo la cobró con su ticket: se avisa en vez de repetirlo.
   */
  since?: number;
  /**
   * Con `since`: cuándo terminó el servidor lo que se pidió (cerrar la cuenta, liquidar).
   * Decide en lugar de la fecha del pago, que pudo recibirse antes.
   */
  doneAt?: string | null;
  /** Solo si el último pago es un anticipo que recibió el personal: uno en línea no imprime. */
  deskDeposit?: boolean;
  /**
   * Este mismo cobro despachó la orden: ya se lee como despachada, pero su tiquete
   * «Al vender» todavía no ha salido.
   */
  shippedNow?: boolean;
  /** Solo si `paymentId` fue el último en entrar: si otro completó la orden después, el ticket es suyo. */
  ifLast?: boolean;
  /** Sin nadie mirando (un pago en seguimiento): si otro equipo ya sacó el ticket, no se avisa. */
  quiet?: boolean;
  /** Quedó contra entrega: la venta está confirmada, aunque falte cobrarla. */
  cashOnDelivery?: boolean;
}

/** Lo que cobró un intento cuya respuesta se perdió. Sin órdenes, se vuelve a buscar. */
export interface LostCharge {
  orderIds: ReadonlyArray<number | null | undefined>;
  /** `false`: ese cobro no emite la factura. */
  invoice?: boolean;
  /** Cuándo se hizo, si la fecha del pago no lo dice. */
  doneAt?: string | null;
}

/** Respuesta de un cobro que dejó una transferencia esperando al banco. */
export interface AwaitedTransferCharge {
  payment_id?: number;
  payment?: TransferLeg | null;
  /** Varios medios: un elemento por tramo. */
  payments?: ReadonlyArray<TransferLeg> | null;
}

interface TransferLeg {
  id?: number | string;
  status?: string;
  state?: string;
}

/** Cobro sin respuesta; `since`: cuándo se pidió el primer intento. */
interface LostAttempt {
  since?: number;
}

/** Orden ya atendida en este equipo. */
interface HandledCharge {
  payments: string;
  /** Termina con la impresión; `true` si le tocaba su tiquete de despacho. */
  dispatched: Promise<boolean>;
}

export type RouteCharge = 'settle' | 'close';

/** Pausas entre lecturas mientras el servidor termina de registrar el pago. */
const AWAIT_PAYMENT_DELAYS_MS: readonly number[] = [1000, 2000, 4000, 8000, 15000, 30000];

/** Se perdió la respuesta: el servidor puede seguir cobrando unos segundos más. */
const UNCERTAIN_DELAYS_MS: readonly number[] = [2000, 4000, 8000];

/** Pausas entre lecturas mientras la orden cobrada en ruta pasa a entregada (15 s). */
const AWAIT_DELIVERY_DELAYS_MS: readonly number[] = [1000, 2000, 4000, 8000];

/** Pago en línea por confirmar: se relee la orden cada 10 s durante 15 minutos. */
const PENDING_POLL_MS = 10_000;
const PENDING_POLL_TRIES = 90;

/** Sin respuesta del servidor en este tiempo, el ticket sale igual. */
const CLAIM_TIMEOUT_MS = 5_000;

/** Una impresión que no termina no detiene a las siguientes más de esto. */
const PRINT_QUEUE_TIMEOUT_MS = 30_000;

const UNCERTAIN_MESSAGE =
  'No se pudo revisar si la orden quedó cobrada. Revísala antes de cobrar otra vez.';
export const PAID_BEFORE_MESSAGE =
  'La orden ya estaba pagada antes de este cobro. Si falta su ticket, reimprímelo.';
export const PRINTED_ELSEWHERE_MESSAGE =
  'Otro equipo ya sacó el ticket de este cobro. Si falta, reimprímelo.';
const STILL_OPEN_MESSAGE =
  'El pago quedó recibido, pero la orden aún no se cierra y su ticket no salió solo.';
const LOST_APPROVAL_MESSAGE =
  'No se pudo confirmar el resultado. Si aprobaste un cobro, revisa la orden y, si quedó pagada, imprime su ticket.';
const NOT_PRINTED_MESSAGE = 'El cobro quedó registrado, pero el ticket no se imprimió.';

/** Una orden en estos estados ya salió (o se anuló): su tiquete de despacho no aplica. */
const SHIPPED_STATES = ['shipped', 'delivered', 'finished'];
const NO_DISPATCH_STATES = new Set([...SHIPPED_STATES, 'cancelled', 'refunded']);

/** La orden no había salido al pedir el cobro: si sale con él, le falta su tiquete de despacho. */
export function notShippedYet(state: string | null | undefined): boolean {
  return !!state && !NO_DISPATCH_STATES.has(state);
}

/** Lo que recuerda un pago por confirmar para cuando se apruebe. */
interface PendingCharge {
  orderId: number;
  /** `false`: ese cobro no emite la factura. */
  invoice?: boolean;
}

/**
 * El ticket de venta de una orden guardada sale solo cuando el personal la cobra.
 *
 * Toda pantalla que cobra una orden existente llama a `afterCharge` cuando el cobro
 * respondió bien. Vive en la raíz porque la pantalla puede cerrarse enseguida (la
 * mesa vuelve al plano) mientras se espera la factura. La venta directa del POS no
 * pasa por aquí: la imprime su confirmación.
 */
@Injectable({ providedIn: 'root' })
export class SaleTicketAutoPrintService {
  private readonly injector = inject(Injector);
  private readonly orders = inject(StoreOrdersService);
  private readonly documentPrint = inject(DocumentPrintService);
  private readonly printGateway = inject(PrintGatewayClientService);
  private readonly dispatchTicketPrint = inject(DispatchTicketPrintService);
  private readonly fiscal = inject(PosFiscalService);
  private readonly loyalty = inject(LoyaltyCounterService);
  private readonly auth = inject(AuthFacade);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  /** Orden → pagos con los que ya se atendió. Un cobro nuevo tras anular vuelve a imprimir. */
  private readonly handled = new Map<number, HandledCharge>();

  /** Pago en línea por confirmar iniciado por el personal en este equipo → su orden. */
  private readonly pending = new Map<number, PendingCharge>();

  /** Pagos por transferencia cobrados en este equipo que esperan al banco. */
  private readonly transfers = new Set<number>();

  /** Orden con un cobro sin respuesta que se está releyendo; uno nuevo lo reemplaza. */
  private readonly watching = new Map<number, LostAttempt>();

  /** Orden con un aviso en pantalla de que no se pudo revisar su cobro. */
  private readonly notices = new Map<number, LostAttempt & { toastId: string }>();

  /** Verificar pagos en lote o cerrar una planilla pide varios tickets: salen de a uno. */
  private printing: Promise<unknown> = Promise.resolve();

  constructor() {
    // El asistente las valida sin nadie en pantalla. Si las verifica una persona, imprime ella.
    inject(AutoValidatedChargeService)
      .charges$.pipe(takeUntilDestroyed())
      .subscribe(({ order_id, payment_id, invoice }) => {
        if (!this.transfers.delete(Number(payment_id))) return;
        void this.afterCharge(order_id, {
          paymentId: payment_id,
          awaitPayment: true,
          ifLast: true,
          quiet: true,
          ...(invoice === false && { invoice }),
        });
      });
  }

  /**
   * Un cobro de esta orden respondió bien. Se relee la orden: solo imprime si quedó
   * pagada por completo (ni abono, ni transferencia por verificar, ni cobro sin
   * dinero). Nunca lanza: el cobro ya está hecho.
   */
  async afterCharge(
    orderId: number | string | null | undefined,
    options: AfterChargeOptions = {},
  ): Promise<void> {
    const { dispatch = true, paymentId, route, awaitPayment = !!route, cashOnDelivery = false } = options;
    const id = Number(orderId);
    if (!Number.isInteger(id) || id <= 0) return;

    const notice = this.closeNotice(id);
    const watch: LostAttempt | null = options.uncertain
      ? { since: (this.watching.get(id) ?? notice)?.since ?? options.since }
      : null;
    const watched = () => !watch || this.watching.get(id) === watch;
    if (watch) this.watching.set(id, watch);

    let order: Order;
    try {
      const delays = awaitPayment ? AWAIT_PAYMENT_DELAYS_MS : watch ? UNCERTAIN_DELAYS_MS : [];
      order = await this.readOrder(id, delays, watched, !!watch);
      if (!watched()) return;
    } catch (error) {
      if (!watched()) return;
      console.warn('[Ticket al cobrar] No se pudo leer la orden:', error);
      // Sin red tampoco se lee el ajuste: solo se calla si se sabe que no imprime sola.
      if (await this.documentPrint.readAutoPrint('pos_sale_ticket').catch(() => true)) {
        this.offerRetry(id, watch ? { ...options, since: watch.since } : options, error);
      }
      return;
    } finally {
      if (watch && watched()) this.watching.delete(id);
    }

    // Las cuentas divididas imprimen el ticket de cada cuenta, no el de la orden.
    if (order.active_financial_split_id) {
      return this.injector.get(SplitAccountTicketService).afterPayment(id, paymentId);
    }
    if (options.deskDeposit && !paidByDeskDeposit(order)) return;
    if (!isOrderPaidInFull(order)) {
      // Como en el POS: vendido contra entrega, «Al vender» saca solo el tiquete.
      if (cashOnDelivery && dispatch && this.dispatchTicketPrint.saleDecision(order) === true) {
        await this.printDispatchTicket(id, order);
      }
      if (paidButOpen(order) && (await this.documentPrint.readAutoPrint('pos_sale_ticket').catch(() => true))) {
        this.offerExplicit(id, STILL_OPEN_MESSAGE);
      }
      // El cobro sin respuesta dejó un pago en línea por aprobar: su ticket sale al aprobarse.
      if (watch?.since !== undefined) this.trackLostOnline(id, order, watch.since, options);
      // También pudo dejar una transferencia esperando al banco.
      if (watch) this.followOwnTransfers(order, watch.since);
      return;
    }
    if (options.ifLast && !enteredLast(order, paymentId)) return;
    const payments = settledPaymentsKey(order);
    const attended = this.handled.get(id);
    if (attended?.payments === payments) {
      // Quien espera para sacar lo que sigue (el despacho) no se adelanta al ticket.
      await attended.dispatched;
      return;
    }
    if (watch?.since !== undefined && doneBefore(order, watch.since, options.doneAt)) {
      if (await this.documentPrint.readAutoPrint('pos_sale_ticket').catch(() => true)) {
        this.offerExplicit(id, PAID_BEFORE_MESSAGE);
      }
      return;
    }
    const charge: HandledCharge = { payments, dispatched: Promise.resolve(false) };
    this.handled.set(id, charge);
    charge.dispatched = this.printCharge(id, order, options);
    await charge.dispatched;
  }

  /** El ticket y, detrás, el tiquete de despacho. Responde si a este le tocaba salir. Nunca lanza. */
  private async printCharge(id: number, order: Order, options: AfterChargeOptions): Promise<boolean> {
    const { dispatch = true, route, invoice = true, invoicesNow, shippedNow } = options;
    let enabled: boolean;
    try {
      enabled =
        (await this.documentPrint.readAutoPrint('pos_sale_ticket')) ||
        (await this.documentPrint.readAutoPrint('pos_electronic_invoice'));
    } catch (error) {
      console.warn('[Ticket al cobrar] No se pudo leer el ajuste de impresión:', error);
      this.handled.delete(id);
      this.offerRetry(id, options, error);
      return false;
    }

    // Dos equipos pueden ver aprobado el mismo pago: el servidor le da el ticket a uno solo.
    if (enabled && !(await this.claim(id, settledPaymentsKey(order)))) {
      if (!options.quiet) this.offerExplicit(id, PRINTED_ELSEWHERE_MESSAGE);
      // El otro equipo no sabe que este cobro despachó la orden.
      return dispatch && !!shippedNow && (await this.printDispatchTicket(id, order, shippedNow));
    }

    try {
      // Sin ningún formato que salga solo, no se espera, no se consulta ni se avisa nada.
      if (enabled) {
        if (route && invoice) order = await this.awaitDelivery(id, order, route);
        await this.printTicket(id, order, invoice, invoicesNow);
      }
    } catch (error) {
      console.error('[Ticket al cobrar] No se pudo imprimir:', error);
      this.offerReprint(id, error);
    }
    return dispatch && (await this.printDispatchTicket(id, order, shippedNow));
  }

  /** Este equipo imprime el ticket del cobro; `false` si ya lo sacó otro. Ante una falla, imprime. */
  async claim(orderId: number, payments: string, accountId?: number | null): Promise<boolean> {
    try {
      return await firstValueFrom(
        this.orders.claimSaleTicket(orderId, payments, accountId).pipe(timeout(CLAIM_TIMEOUT_MS)),
      );
    } catch (error) {
      console.warn('[Ticket al cobrar] No se pudo apartar el ticket:', error);
      return true;
    }
  }

  /** Este equipo ya atendió un cobro de la orden. */
  attended(orderId: number | string): boolean {
    return this.handled.has(Number(orderId));
  }

  /**
   * El ticket de estos mismos pagos ya salió de aquí: la confirmación del POS no lo
   * repite al reintentar. Espera a que termine y dice si salió el tiquete de despacho.
   * `null`: hay un pago nuevo, o no se supo si debía salir; le toca a la confirmación.
   */
  async alreadyPrinted(orderId: number | string): Promise<{ dispatched: boolean } | null> {
    const id = Number(orderId);
    const charge = this.handled.get(id);
    if (!charge) return null;
    const order = await firstValueFrom(this.orders.getOrderById(String(id))).catch(() => null);
    if (order && settledPaymentsKey(order) !== charge.payments) return null;
    const dispatched = await charge.dispatched;
    return this.handled.get(id) === charge ? { dispatched } : null;
  }

  /**
   * Falló un cobro que pudo quedar hecho: busca la orden y, si quedó pagada, saca su
   * ticket. `source` es la orden, o cómo encontrarla cuando la pantalla no la conoce.
   * Con un rechazo, o si la petición no salió del equipo, no hace nada. Nunca lanza.
   */
  async recoverCharge(
    error: unknown,
    source: number | null | undefined | (() => Observable<LostCharge | null>),
    options: AfterChargeOptions = {},
  ): Promise<void> {
    if (!chargeMayBeLost(error)) return;
    if (typeof source !== 'function') return this.afterCharge(source, { ...options, uncertain: true });
    let failure: unknown = null;
    const last = UNCERTAIN_DELAYS_MS[UNCERTAIN_DELAYS_MS.length - 1];
    for (const delay of [0, ...UNCERTAIN_DELAYS_MS]) {
      if (delay) await firstValueFrom(timer(delay));
      try {
        const found = await firstValueFrom(source());
        failure = null;
        const orderIds = (found?.orderIds ?? []).filter((id) => !!id);
        if (!orderIds.length) continue;
        // Esa fecha es de un cobro anterior: el de ahora puede estar terminando de guardarse.
        const earlier = !!found?.doneAt && options.since !== undefined && !happenedSince(found.doneAt, options.since);
        if (earlier && delay !== last) continue;
        const known = {
          ...(found?.invoice === false && { invoice: false }),
          ...(found?.doneAt && { doneAt: found.doneAt }),
        };
        await Promise.all(
          orderIds.map((id) => this.afterCharge(id, { ...options, ...known, uncertain: true })),
        );
        return;
      } catch (reason) {
        failure = reason;
      }
    }
    if (failure) {
      console.warn('[Ticket al cobrar] No se pudo buscar la orden cobrada:', failure);
      await this.offerUncertain('Ticket de venta', () => this.recoverCharge(error, source, options));
    }
  }

  /** No se pudo revisar si se cobró: se avisa solo si la tienda imprime el ticket al cobrar. */
  async offerUncertain(title: string, retry: () => Promise<unknown>): Promise<void> {
    if (await this.documentPrint.readAutoPrint('pos_sale_ticket').catch(() => true)) {
      this.offer(title, UNCERTAIN_MESSAGE, retry);
    }
  }

  /** Se perdió la respuesta de una acción aprobada a la IA y no se sabe si era un cobro. */
  async warnLostApproval(): Promise<void> {
    if (await this.documentPrint.readAutoPrint('pos_sale_ticket').catch(() => true)) {
      this.toast.warning(LOST_APPROVAL_MESSAGE);
    }
  }

  /**
   * Para los cobros cuyo ticket imprime la confirmación del POS. Si se pierde la
   * respuesta, la confirmación no abre: el ticket sale desde aquí cuando la orden
   * aparece pagada. Un reintento detiene esa espera, para que no salgan dos.
   */
  recoverLostCharge<T>(orderId: number, options: AfterChargeOptions = {}): MonoTypeOperatorFunction<T> {
    return (charge$) =>
      defer(() => {
        // Un aviso del intento anterior tampoco se queda: tocarlo sacaría otro ticket.
        const notice = this.closeNotice(orderId);
        const earlier = this.watching.get(orderId) ?? notice;
        this.watching.delete(orderId);
        const since = earlier?.since ?? Date.now();
        return charge$.pipe(
          tap({
            error: (error: unknown) => {
              if (earlier || chargeMayBeLost(error)) {
                void this.afterCharge(orderId, { ...options, uncertain: true, since });
              }
            },
          }),
        );
      });
  }

  /**
   * El personal inició un pago en línea que quedó por confirmar: cuando se apruebe
   * sale el ticket, aunque la pantalla ya no esté.
   */
  trackPending(
    orderId: number | string,
    paymentId: number,
    { invoice }: Pick<AfterChargeOptions, 'invoice'> = {},
  ): void {
    const id = Number(orderId);
    this.pending.set(paymentId, { orderId: id, invoice });
    timer(PENDING_POLL_MS, PENDING_POLL_MS)
      .pipe(
        take(PENDING_POLL_TRIES),
        takeWhile(() => this.pending.has(paymentId)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(() => void this.checkPending(id));
  }

  /**
   * Se cobró aquí por transferencia y falta el banco: si el asistente la valida, sale el
   * ticket. Se sigue ese pago y no la orden: otro equipo puede cobrar el resto. Si la
   * respuesta no dice cuál es, se busca entre los que cobró esta persona.
   */
  trackTransfer(orderId: number | string | null | undefined, charge?: AwaitedTransferCharge | null): void {
    const leg = [...(charge?.payments ?? []), charge?.payment].find(
      (payment) => !!payment?.id && (payment.status ?? payment.state ?? 'pending') === 'pending',
    );
    const paymentId = Number(charge?.payment_id ?? leg?.id);
    if (paymentId > 0) {
      this.transfers.add(paymentId);
      return;
    }
    if (!orderId) return;
    const since = Date.now();
    firstValueFrom(this.orders.getOrderById(String(orderId))).then(
      (order) => this.followOwnTransfers(order, since),
      (error: unknown) => console.warn('[Ticket al cobrar] No se pudo buscar la transferencia:', error),
    );
  }

  private followOwnTransfers(order: Order, since = Date.now()): void {
    const userId = this.auth.userId();
    for (const payment of order.payments ?? []) {
      if (userId && payment.collected_by_user_id === userId && awaitsBank(payment, since)) {
        this.transfers.add(Number(payment.id));
      }
    }
  }

  /** Solo el que cobró esta persona: el cliente pudo iniciar el suyo por su cuenta. */
  private trackLostOnline(id: number, order: Order, since: number, { invoice }: AfterChargeOptions): void {
    const userId = this.auth.userId();
    for (const payment of order.payments ?? []) {
      if (
        payment.state === 'pending' &&
        !!userId &&
        payment.collected_by_user_id === userId &&
        payment.store_payment_method?.system_payment_method?.type === 'wompi' &&
        happenedSince(payment.created_at, since) &&
        !this.pending.has(Number(payment.id))
      ) {
        this.trackPending(id, Number(payment.id), { invoice });
      }
    }
  }

  /** La orden cambió: si un pago propio ya se aprobó, sale su ticket. Nunca lanza. */
  async checkPending(orderId: number | string): Promise<void> {
    const id = Number(orderId);
    if (![...this.pending.values()].some((charge) => charge.orderId === id)) return;
    let order: Order;
    try {
      order = await firstValueFrom(this.orders.getOrderById(String(id)));
    } catch {
      return; // Se vuelve a mirar en la siguiente vuelta.
    }
    for (const [paymentId, { orderId: pendingOrderId, invoice }] of this.pending) {
      if (pendingOrderId !== id) continue;
      const state = order.payments?.find((payment) => Number(payment.id) === paymentId)?.state;
      if (!state || state === 'pending' || state === 'authorized') continue;
      this.pending.delete(paymentId);
      // El saldo puede bajar un instante después de que el pago quede aprobado.
      if (state === 'succeeded' || state === 'captured') {
        // Si otro equipo cobra el resto mientras se relee, el ticket es suyo.
        void this.afterCharge(id, {
          paymentId,
          awaitPayment: true,
          ifLast: true,
          quiet: true,
          ...(invoice === false && { invoice }),
        });
      }
    }
  }

  /**
   * Lee la orden y la relee tras cada pausa hasta verla pagada o dejar de hacer falta.
   * `patient`: la red que cortó el cobro puede seguir caída; una lectura fallida gasta
   * su pausa y solo la última lanza. Si ya está pagada pero el servidor aún no la cierra
   * (una mesa cuyo cierre falló y se reintenta), se espera más.
   */
  private async readOrder(
    id: number,
    delays: readonly number[],
    needed: () => boolean,
    patient: boolean,
  ): Promise<Order> {
    const read = () => firstValueFrom(this.orders.getOrderById(String(id)));
    let left = [...delays];
    let closing = false;
    for (;;) {
      try {
        const order = await read();
        if (order.active_financial_split_id || isOrderPaidInFull(order)) return order;
        if (!closing && paidButOpen(order)) {
          closing = true;
          left = [...AWAIT_PAYMENT_DELAYS_MS];
        }
        if (!left.length) return order;
      } catch (error) {
        if (!(patient || closing) || !left.length) throw error;
      }
      await firstValueFrom(timer(left.shift() as number));
      if (!needed()) throw new Error('Otro intento de cobro reemplazó esta espera');
    }
  }

  /**
   * La factura de un pedido con entrega se emite al quedar entregado, y en ruta eso
   * pasa después del cobro. Se relee la orden hasta verla entregada, solo si esa
   * entrega va a facturar. Con la tienda en «al cerrar la ruta», liquidar una parada
   * no entrega nada todavía: no se espera.
   */
  private async awaitDelivery(id: number, order: Order, route: RouteCharge): Promise<Order> {
    const areas = this.auth.activeFiscalAreas();
    const settings = this.settings.settings();
    if (route === 'settle' && settings?.dispatch?.order_state_update_mode !== 'live') return order;
    const invoicesOnDelivery = (current: Order) =>
      !chargeEmitsInvoice(current, areas, settings) &&
      chargeEmitsInvoice({ ...current, state: 'delivered' }, areas, settings);
    for (const delay of AWAIT_DELIVERY_DELAYS_MS) {
      if (!invoicesOnDelivery(order)) break;
      await firstValueFrom(timer(delay));
      // La orden ya se leyó pagada: si esta lectura falla, se imprime con lo que hay.
      order = await firstValueFrom(this.orders.getOrderById(String(id))).catch(() => order);
    }
    return order;
  }

  private async printTicket(id: number, order: Order, invoice: boolean, invoicesNow = false): Promise<void> {
    if (this.loyalty.open() && order.customer_id) await this.loyalty.saleReady(id);

    const areas = this.auth.activeFiscalAreas();
    const settings = this.settings.settings();
    const waits = invoicesNow
      ? emitsInvoiceAutomatically(areas, settings)
      : invoice && chargeEmitsInvoice(order, areas, settings);
    if (waits) this.announce(await this.fiscalOutcome(id));

    // El servicio de impresión comprueba el ajuste de la tienda para el formato final.
    // Sin emisión en el mostrador, la factura no tiene ajuste propio: manda el del ticket.
    const job = this.enqueue(() =>
      this.documentPrint.resolveAndPrint({
        documentType: 'pos_order',
        documentId: id,
        trigger: 'automatic',
        failOnUnknownAutoPrint: true,
        autoPrintFormat: emitsInvoiceAutomatically(areas, settings) ? undefined : 'pos_sale_ticket',
      }),
    );
    // Si no termina, lo que sigue (el tiquete de despacho) sale cuando se libera la fila.
    let released = false;
    job.catch((error: unknown) => {
      if (released) this.offerReprint(id, error);
    });
    await Promise.race([job, this.printing]);
    released = true;
  }

  /** Pone una impresión automática en la fila: salen de a una. */
  enqueue<T>(job: () => Promise<T>): Promise<T> {
    const previous = this.printing;
    const run = previous.then(job);
    // El tope cuenta desde que le toca el turno, no desde que entra a la fila.
    this.printing = previous.then(() =>
      Promise.race([
        run.catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, PRINT_QUEUE_TIMEOUT_MS)),
      ]),
    );
    return run;
  }

  /** Desenlace de la factura, o `null` si la DIAN no respondió a tiempo. */
  private fiscalOutcome(id: number): Promise<PosFiscalStatus | null> {
    const settled$ = this.fiscal.getFiscalStatus(id).pipe(
      expand((status, attempt) =>
        status.state === 'pending'
          ? timer(FISCAL_POLL_DELAYS_MS[Math.min(attempt, FISCAL_POLL_DELAYS_MS.length - 1)]).pipe(
              switchMap(() => this.fiscal.getFiscalStatus(id)),
            )
          : EMPTY,
      ),
      filter((status) => status.state !== 'pending'),
    );
    return firstValueFrom(
      race<[PosFiscalStatus, null]>(settled$, timer(FISCAL_PRINT_TIMEOUT_MS).pipe(map(() => null))),
    );
  }

  private announce(status: PosFiscalStatus | null): void {
    if (!status) this.toast.warning(FISCAL_PRINT_TIMEOUT_MESSAGE);
    else if (status.state === 'issued') this.toast.success(invoiceIssuedMessage(status.invoice_number));
    else if (status.state === 'contingency') this.toast.warning(status.message);
    else if (status.state === 'failed') this.toast.warning(invoiceFailedMessage(status));
  }

  /**
   * El tiquete de despacho de un envío, siempre detrás del ticket, solo si la tienda
   * lo imprime al quedar pagada la venta. En las demás tiendas ya salió al guardar.
   * Responde si le tocaba salir desde aquí.
   */
  private async printDispatchTicket(id: number, order: Order, shippedNow = false): Promise<boolean> {
    if (order.delivery_type !== 'home_delivery') return false;
    if (NO_DISPATCH_STATES.has(order.state) && !(shippedNow && SHIPPED_STATES.includes(order.state))) return false;
    // Con «Al vender», el envío vendido con saldo ya sacó su tiquete en el POS.
    if (this.dispatchTicketPrint.saleTicketPrinted(id)) return false;
    // Si la tienda eligió cuándo sale en los envíos, manda esa elección y no el formato.
    // Si ya salió en otro equipo, el servidor no lo repite.
    const decision = this.dispatchTicketPrint.saleDecision(order);
    if (decision === false) return false;
    const data = dispatchData(order);
    try {
      if (decision === null) {
        const format = await firstValueFrom(this.printGateway.getFormatDetail('dispatch_ticket'));
        if (format?.definition?.paper?.auto_print_after_pos_sale !== true) return false;
      }
      await this.enqueue(() =>
        this.dispatchTicketPrint.printFromPos(data, {
          origin: 'sale_completed',
          order,
          counterEnabled: this.settings.receipts()?.print_dispatch_ticket_on_counter ?? false,
        }),
      );
    } catch (error) {
      console.error('[Ticket al cobrar] No se pudo imprimir el tiquete de despacho:', error);
      this.offer(
        'Tiquete de despacho',
        printFailureMessage(error, 'No se pudo imprimir el tiquete de despacho.'),
        () => this.dispatchTicketPrint.reprintSaleTicket(data),
      );
    }
    return true;
  }

  /** No se supo si el ticket debía salir: reintentar vuelve a aplicar toda la regla. */
  private offerRetry(id: number, options: AfterChargeOptions, error: unknown): void {
    const message = options.uncertain ? UNCERTAIN_MESSAGE : printFailureMessage(error, NOT_PRINTED_MESSAGE);
    const toastId = this.offer('Ticket de venta', message, () => this.afterCharge(id, options));
    if (options.uncertain) this.notices.set(id, { toastId, since: options.since });
  }

  /** Quita el aviso de un cobro sin revisar de esta orden y lo devuelve. */
  private closeNotice(id: number): LostAttempt | undefined {
    const notice = this.notices.get(id);
    if (!notice) return undefined;
    this.notices.delete(id);
    this.toast.dismiss(notice.toastId);
    return notice;
  }

  private offerReprint(id: number, error: unknown): void {
    this.offerExplicit(id, printFailureMessage(error, NOT_PRINTED_MESSAGE));
  }

  private offerExplicit(id: number, message: string): void {
    this.offer('Ticket de venta', message, () =>
      this.documentPrint.resolveAndPrint({
        documentType: 'pos_order',
        documentId: id,
        trigger: 'explicit',
        markPreBill: true,
      }),
    );
  }

  /** Aviso que no se cierra solo, con «Reimprimir»; si vuelve a fallar, se ofrece otra vez. */
  offer(title: string, description: string, reprint: () => Promise<unknown>): string {
    const toastId = this.toast.show({
      title,
      description,
      variant: 'error',
      duration: 0,
      action: {
        label: 'Reimprimir',
        onClick: () => {
          this.toast.dismiss(toastId);
          reprint().catch((error: unknown) =>
            this.offer(title, printFailureMessage(error, description), reprint),
          );
        },
      },
    });
    return toastId;
  }
}

/** Pagada por completo, pero el servidor todavía la tiene en borrador. */
function paidButOpen(order: Order): boolean {
  return order.state === 'draft' && isOrderPaidInFull({ ...order, state: 'processing' });
}

/** Transferencia cobrada desde `since` que el banco aún no confirma. */
function awaitsBank(payment: Payment, since: number): boolean {
  return (
    payment.state === 'pending' &&
    (payment.gateway_response?.metadata?.awaiting_bank === true ||
      payment.store_payment_method?.system_payment_method?.type === 'bank_transfer') &&
    happenedSince(payment.updated_at ?? payment.created_at, since)
  );
}

/** Ningún otro pago recibido entró después de este. Sin fechas no se sabe: `true`. */
function enteredLast(order: Order, paymentId: number | undefined): boolean {
  const received = (order.payments ?? []).filter(({ state }) => state === 'succeeded' || state === 'captured');
  const at = received.find(({ id }) => Number(id) === Number(paymentId))?.paid_at;
  return !at || !received.some(({ paid_at }) => !!paid_at && new Date(paid_at).getTime() > new Date(at).getTime());
}

/** Cuándo contó el pago. El de «Addi me la pagó», al responderlo: Addi lo aprobó antes. */
function countedAt(payment: Payment): string | null | undefined {
  const late = payment.gateway_response?.late_return;
  return late?.status === 'kept' && late.at ? late.at : (payment.paid_at ?? payment.created_at);
}

/** El último pago recibido es de antes de `since`. Sin fecha no se sabe: `false`. */
function paidBefore(order: Order, since: number): boolean {
  const dates = (order.payments ?? [])
    .filter((payment) => payment.state === 'succeeded' || payment.state === 'captured')
    .map(countedAt)
    .filter((at) => !!at);
  return dates.length > 0 && !dates.some((at) => happenedSince(at, since));
}

/** Lo cobró o cerró otro equipo antes de pedirlo aquí. */
function doneBefore(order: Order, since: number, doneAt?: string | null): boolean {
  return doneAt ? !happenedSince(doneAt, since) : paidBefore(order, since);
}

/** Espejo de `lastPaidByDeskDeposit` del servidor. */
function paidByDeskDeposit(order: Order): boolean {
  const last = (order.payments ?? [])
    .filter((payment) => payment.state === 'succeeded' || payment.state === 'captured')
    .reduce<Payment | null>((top, payment) => (top && Number(top.id) > Number(payment.id) ? top : payment), null);
  const deposit = (last?.gateway_response as { service_deposit?: { collected_online?: boolean } } | null | undefined)
    ?.service_deposit;
  return !!deposit && deposit.collected_online !== true;
}

/** Respaldo local del tiquete de despacho, por si la plantilla de la tienda no responde. */
function dispatchData(order: Order): DispatchTicketData {
  const address =
    order.addresses_orders_shipping_address_idToaddresses ??
    (order.shipping_address_snapshot as { address_line1?: string; address_line2?: string; city?: string } | null);
  const user = order.users;
  return {
    orderId: order.id,
    orderNumber: order.order_number,
    dateFormatted: new Date().toLocaleString(),
    storeName: order.stores?.name || 'Vendix',
    customer: {
      name:
        order.customer_alias?.trim() ||
        user?.legal_name?.trim() ||
        `${user?.first_name || ''} ${user?.last_name || ''}`.trim() ||
        'Consumidor Final',
      addressLine1: address?.address_line1 || '',
      addressLine2: address?.address_line2,
      city: address?.city,
    },
    items: (order.order_items || [])
      .filter((item) => item.cancelled_at == null)
      .map((item) => ({
        sku: item.products?.sku || item.product_variants?.sku || item.variant_sku || '',
        productName: item.product_name,
        orderedQty: Number(item.quantity || 0),
        dispatchedQty: Number(item.quantity || 0),
        ...dispatchTicketLineTexts(item),
      })),
  };
}
