import { DestroyRef, inject, Injectable, Injector } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { catchError, concatMap, EMPTY, firstValueFrom, type Observable, take, takeWhile, timeout, timer } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { DocumentPrintService, type PrintTrigger } from '../../../../../../shared/services/print';
import { PrintGatewayClientService } from '../../../../../../shared/services/print/print-gateway-client.service';
import { printFailureMessage } from '../../../../../../shared/services/vendix-print/direct-print.service';
import { chargeMayBeLost, happenedSince } from '../../../../../../core/utils/request-outcome.util';
import type { TicketData } from '../../../pos/models/ticket.model';
import { PosTicketService } from '../../../pos/services/pos-ticket.service';
import {
  PAID_BEFORE_MESSAGE,
  PRINTED_ELSEWHERE_MESSAGE,
  SaleTicketAutoPrintService,
} from '../../../pos/services/sale-ticket-auto-print.service';
import { accountStatus, money } from '../components/split-account-detail/split-account-view.util';
import type { SplitAccountPayment, SplitFinancialAccount } from '../interfaces';
import { TablesService } from './tables.service';

const collectedPayments = (account: SplitFinancialAccount): SplitAccountPayment[] =>
  account.payments.filter((p) => ['succeeded', 'captured'].includes(p.state));

/** El último pago recibido de la cuenta es de antes de `since`. Sin fecha no se sabe: `false`. */
function paidBefore(account: SplitFinancialAccount, since: number): boolean {
  const dates = collectedPayments(account).flatMap(({ paid_at }) => (paid_at ? [paid_at] : []));
  return dates.length > 0 && !dates.some((at) => happenedSince(at, since));
}

/** Sondeo de un pago en línea si el panel que lo inició se cierra: cada 10 s, 15 minutos. */
const PENDING_POLL_MS = 10_000;
const PENDING_POLL_TRIES = 90;

/** Se perdió la respuesta de un cobro: la cuenta se lee enseguida y tras cada pausa. */
const LOST_CHARGE_DELAYS_MS: readonly number[] = [0, 2000, 4000, 8000];

/**
 * El ticket de UNA cuenta de una división. Vive en la raíz para imprimir aunque
 * el panel que cobró ya se haya cerrado. Las dependencias se resuelven al usar
 * para no cargar el motor de impresión con el panel.
 */
@Injectable({ providedIn: 'root' })
export class SplitAccountTicketService {
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  /** Cuenta → pagos con los que ya se atendió. */
  private readonly handled = new Map<number, string>();

  /** Pago por confirmar iniciado por el personal en este equipo → su orden. */
  private readonly pending = new Map<number, number>();

  /**
   * «Imprimir ticket». El Print Gateway del backend sólo renderiza por id de
   * orden (imprimiría la orden completa), así que el ticket se arma en cliente
   * con las líneas, totales y pagos de ESTA cuenta y se imprime por el render
   * local + `DocumentPrintService`.
   */
  async print(
    orderId: number,
    account: SplitFinancialAccount,
    trigger: PrintTrigger = 'explicit',
  ): Promise<void> {
    const ticketService = this.injector.get(PosTicketService);
    const documentPrint = this.injector.get(DocumentPrintService);
    const rnt = await this.readTicketRnt();
    const body = await ticketService.generateTicketHTML({
      ...this.buildAccountTicketData(account),
      rnt,
    });
    await documentPrint.print({
      document: 'pos_ticket',
      body,
      title: `Ticket ${account.label}`,
      trigger,
      // Aplana la tarjeta del ticket para papel (mismo criterio que PosTicketService).
      styles: `body { margin: 0; padding: 0; background: white; }
        .ticket { border: none; border-radius: 0; box-shadow: none; }`,
      direct: {
        document: 'split_ticket',
        documentId: account.id ?? 'cuenta',
        orderId,
      },
    });
  }

  /**
   * Un cobro dejó esta cuenta al día: su ticket sale solo, una vez. Las facturas
   * por cuenta son manuales, así que no se espera a la DIAN. `since`: cuándo se pidió un
   * cobro cuya respuesta se perdió; si ya estaba pagada antes, otro equipo sacó su ticket
   * y se avisa en vez de repetirlo. `quiet`: sin nadie mirando, si otro equipo ya lo sacó no
   * se avisa. Nunca lanza.
   */
  async afterCharge(
    orderId: number,
    account: SplitFinancialAccount | null | undefined,
    since?: number,
    quiet = false,
  ): Promise<void> {
    try {
      // Los pagos previos a la división (`paid_original`) no son un cobro de ahora.
      if (!account?.id || account.role !== 'payable' || accountStatus(account) !== 'paid') return;
      const payments = collectedPayments(account)
        .map((p) => p.id)
        .sort((a, b) => a - b)
        .join(',');
      if (this.handled.get(account.id) === payments) return;
      this.handled.set(account.id, payments);
      try {
        if (!(await this.injector.get(DocumentPrintService).readAutoPrint('pos_sale_ticket'))) return;
      } catch (error) {
        this.handled.delete(account.id);
        this.offerRetry(`Ticket ${account.label}`, error, () => this.afterCharge(orderId, account, since, quiet));
        return;
      }
      if (since !== undefined && paidBefore(account, since)) {
        this.injector
          .get(SaleTicketAutoPrintService)
          .offer(`Ticket ${account.label}`, PAID_BEFORE_MESSAGE, () => this.print(orderId, account));
        return;
      }
      const printer = this.injector.get(SaleTicketAutoPrintService);
      if (!(await printer.claim(orderId, payments, account.id))) {
        if (!quiet) {
          printer.offer(`Ticket ${account.label}`, PRINTED_ELSEWHERE_MESSAGE, () => this.print(orderId, account));
        }
        return;
      }

      try {
        await this.injector
          .get(SaleTicketAutoPrintService)
          .enqueue(() => this.print(orderId, account, 'automatic'));
      } catch (error) {
        console.error('[Ticket al cobrar] No se pudo imprimir la cuenta:', error);
        this.offerRetry(`Ticket ${account.label}`, error, () => this.print(orderId, account));
      }
    } catch (error) {
      console.error('[Ticket al cobrar] Falló el ticket de la cuenta:', error);
    }
  }

  /**
   * Falló el cobro de esta cuenta, pero pudo quedar hecho: la relee y, si quedó al
   * día, saca su ticket. `since`: cuándo se pidió. Nunca lanza.
   */
  async recoverCharge(
    error: unknown,
    accountId: number,
    read: () => Observable<{ source_order_id: number; accounts: SplitFinancialAccount[] } | null>,
    since = Date.now(),
  ): Promise<void> {
    if (!chargeMayBeLost(error)) return;
    let failed = false;
    let online: { orderId: number; paymentId: number } | null = null;
    for (const delay of LOST_CHARGE_DELAYS_MS) {
      if (delay) await firstValueFrom(timer(delay));
      try {
        const split = await firstValueFrom(read());
        failed = false;
        const account = split?.accounts.find((a) => a.id === accountId);
        if (split && account && accountStatus(account) === 'paid') {
          return await this.afterCharge(split.source_order_id, account, since);
        }
        // Quedó un pago en línea por aprobar (el manual lo confirma una persona).
        const waiting = account?.payments.find(
          (p) => p.state === 'pending' && !p.can_confirm && happenedSince(p.created_at, since),
        );
        online = split && waiting ? { orderId: split.source_order_id, paymentId: waiting.id } : null;
      } catch (reason) {
        console.warn('[Ticket al cobrar] No se pudo leer la división:', reason);
        failed = true;
      }
    }
    if (online) this.trackPending(online.orderId, online.paymentId);
    else if (failed) {
      await this.injector
        .get(SaleTicketAutoPrintService)
        .offerUncertain('Ticket de la cuenta', () => this.recoverCharge(error, accountId, read, since));
    }
  }

  /**
   * Un cobro de este equipo quedó por confirmar (Wompi): cuando pase a recibido
   * sale el ticket de su cuenta, aunque el panel ya no esté.
   */
  trackPending(orderId: number, paymentId: number): void {
    this.pending.set(paymentId, orderId);
    timer(PENDING_POLL_MS, PENDING_POLL_MS)
      .pipe(
        take(PENDING_POLL_TRIES),
        takeWhile(() => this.pending.has(paymentId)),
        concatMap(() =>
          this.injector
            .get(TablesService)
            .getFinancialSplit(orderId)
            .pipe(catchError(() => EMPTY)),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((split) => this.settlePending(orderId, split?.accounts ?? []));
  }

  /** Cuentas recién leídas: imprime las de pagos propios ya recibidos y olvida los rechazados. */
  settlePending(orderId: number, accounts: SplitFinancialAccount[]): void {
    for (const [paymentId, pendingOrderId] of this.pending) {
      if (pendingOrderId !== orderId) continue;
      const account = accounts.find((a) => a.payments.some((p) => p.id === paymentId));
      const state = account?.payments.find((p) => p.id === paymentId)?.state;
      if (!state || state === 'pending' || state === 'authorized') continue;
      this.pending.delete(paymentId);
      if (['succeeded', 'captured'].includes(state)) void this.afterCharge(orderId, account, undefined, true);
    }
  }

  /** Un pago confirmado fuera del panel (Centro de pagos). Nunca lanza. */
  async afterPayment(orderId: number, paymentId?: number): Promise<void> {
    if (!paymentId) return;
    try {
      const split = await firstValueFrom(this.injector.get(TablesService).getFinancialSplit(orderId));
      const account = split?.accounts.find((a) => a.payments.some((p) => p.id === paymentId));
      await this.afterCharge(orderId, account);
    } catch (error) {
      console.warn('[Ticket al cobrar] No se pudo leer la división:', error);
      this.offerRetry('Ticket de la cuenta', error, () => this.afterPayment(orderId, paymentId));
    }
  }

  private offerRetry(title: string, error: unknown, retry: () => Promise<unknown>): void {
    this.injector
      .get(SaleTicketAutoPrintService)
      .offer(
        title,
        printFailureMessage(error, 'El cobro quedó registrado, pero el ticket no se imprimió.'),
        retry,
      );
  }

  /** QUI-1441 — RNT según la plantilla del ticket. Si no se puede leer, el ticket sale igual, sin él. */
  private async readTicketRnt(): Promise<string | null> {
    try {
      const format = await firstValueFrom(
        this.injector
          .get(PrintGatewayClientService)
          .getFormatDetail('pos_sale_ticket')
          .pipe(timeout(4000)),
      );
      return format.printed_rnt ?? null;
    } catch (error) {
      console.warn('No se pudo leer el RNT del ticket:', error);
      return null;
    }
  }

  private buildAccountTicketData(account: SplitFinancialAccount): TicketData {
    const user = this.injector.get(AuthFacade).getCurrentUser();
    const breakdown = collectedPayments(account).map((p) => ({
      label: p.payment_method_name || 'N/A',
      amount: money(p.amount),
    }));
    return {
      id: `${account.id ?? 'cuenta'}`,
      date: new Date(),
      items: account.lines.map((line) => {
        const whole =
          Number(line.share_ratio) === 1 && (line.original_quantity ?? 0) > 0;
        const quantity = whole ? Number(line.original_quantity) : 1;
        const name = [line.product_name, line.variant_name]
          .filter(Boolean)
          .join(' - ');
        return {
          id: String(line.id),
          name: whole ? name : `${name} (parte)`,
          sku: 'N/A',
          quantity,
          unitPrice: money(line.subtotal) / quantity,
          totalPrice: money(line.subtotal),
          discount: money(line.discount),
          tax: money(line.tax),
        };
      }),
      subtotal: money(account.subtotal_amount),
      tax: money(account.tax_amount),
      discount: money(account.discount_amount),
      shipping: money(account.shipping_cost),
      total: money(account.grand_total),
      paymentMethod: breakdown.map((b) => b.label).join(' / ') || 'N/A',
      paymentBreakdown: breakdown.length > 1 ? breakdown : undefined,
      customer: {
        name: account.customer_name || account.customer_alias || 'Consumidor final',
        customerAlias: account.customer_alias,
      },
      cashier: user ? `${user.first_name} ${user.last_name}` : undefined,
    };
  }
}
