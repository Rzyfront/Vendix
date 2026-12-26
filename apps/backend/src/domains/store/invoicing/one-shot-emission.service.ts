import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  localDateString,
  resolveStoreTimezone,
} from 'src/common/utils/store-timezone.util';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { PosFiscalEmissionService } from './pos/pos-fiscal-emission.service';
import { PosFiscalStatus } from './pos/pos-fiscal-status.interface';
import { assertNoActiveFinancialSplit } from '../orders/shared/financial-split-policy';
import { PaymentsService } from '../payments/payments.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { OrderFlowService } from '../orders/order-flow/order-flow.service';
import { AccountsReceivableService } from '../accounts-receivable/accounts-receivable.service';
import {
  UNITLESS_REFUNDS,
  computeOrderUnpaidBalance,
} from './invoice-flow/invoice-flow.service';
import { InvoiceFlowService } from './invoice-flow/invoice-flow.service';
import {
  ORDER_ROUTE_RETURNS,
  type OrderRouteReturns,
} from '../dispatch-routes/utils/route-returned-units.util';
import { InvoicingService, type CreateFromOrderOptions } from './invoicing.service';
import { EmitOrderCreditDto } from './dto/emit-order.dto';
import {
  describeHolderSource,
  evaluateOrderHolder,
  holderCurrentData,
  isCfOverridable,
  isCreditDebtorUnidentified,
  isFinalConsumerCustomer,
  isGuestCheckoutOrder,
  isUnidentifiedHolder,
  OrderHolderSourceRows,
} from './utils/order-acquirer-holder.util';
import { OrderLeaseService } from '../../../common/locks/order-lease.service';
import { CreditNoteBalanceService } from './credit-notes/credit-note-balance.service';

/** Options the holder gate can force on the emission. */
type HolderForce = Pick<
  CreateFromOrderOptions,
  'force_final_consumer' | 'cash_by_mutual_agreement'
>;

/** A credit sale needs an identified holder: it is never issued as Consumidor final. */
export const CREDIT_FINAL_CONSUMER_MESSAGE =
  'Una venta a crédito no puede facturarse a Consumidor Final: completa los datos del cliente.';

/** Por qué una orden con saldo no puede facturarse a crédito (`null` = sí puede). */
export type CreditBlocker =
  | 'customer_required'
  | 'partial_payment'
  | 'order_state'
  | null;

/** Campos de un pago que delatan la promesa contra entrega. */
type CodPromiseProbe = {
  store_payment_method?: {
    system_payment_method?: { processing_mode?: string | null } | null;
  } | null;
};

/** Pago `pending` de contra entrega: promesa de cobro, no abono. */
function isCodPromise(payment: { state: string | null } & CodPromiseProbe): boolean {
  return (
    payment.state === 'pending' &&
    payment.store_payment_method?.system_payment_method?.processing_mode === 'ON_DELIVERY'
  );
}

/**
 * La orden tiene un titular con datos completos para una factura nominativa:
 * misma evaluación que `createFromOrder` (`evaluateOrderHolder`).
 */
function isIdentifiedHolder(order: OrderHolderSourceRows): boolean {
  const holder = evaluateOrderHolder(order);
  return holder.source !== 'none' && holder.rail === 'nominative' && !holder.issue;
}

export type OneShotEmissionState = 'issued' | 'pending' | 'failed';

/** Respuesta de los endpoints de facturación en un solo paso. */
export interface OneShotEmissionResult {
  state: OneShotEmissionState;
  invoice_id: number | null;
  invoice_number: string | null;
  /** Estado del documento (`accepted`, `rejected`, `validated`, `draft`…). */
  dian_status: string | null;
  message: string | null;
}

/**
 * Facturación en UN solo paso desde el detalle de la orden: crear + prevalidar
 * + transmitir. Reusa el motor idempotente del carril POS
 * (`PosFiscalEmissionService`), que NO depende del canal de la orden.
 *
 * Reintento: volver a llamar reusa el documento existente (rejected/failed →
 * se revalida/retransmite) sin crear otra fila ni consumir otro consecutivo.
 */
@Injectable()
export class OneShotEmissionService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly emission: PosFiscalEmissionService,
    private readonly receivables: AccountsReceivableService,
    // `OrderFlowModule` ↔ `PaymentsModule` ↔ `InvoicingModule` ya forman un
    // ciclo de módulos: se resuelve perezosamente en vez de importarlo.
    private readonly moduleRef: ModuleRef,
    private readonly invoicing: InvoicingService,
    private readonly lease: OrderLeaseService,
    private readonly invoice_flow: InvoiceFlowService,
    // S4: una factura aceptada revertida por completo con NC aceptadas no
    // cuenta como documento vivo/numerado. Mismo módulo; opcional para specs.
    private readonly creditNoteBalance?: CreditNoteBalanceService,
  ) {}

  /**
   * Emite la factura de una orden bajo la lease por orden (S6b): si otra
   * operación —facturación masiva, transición, asignación a ruta— la está
   * procesando, lanza `ORDERS_BULK_LOCKED_001` sin tocar nada. La lease es
   * re-entrante, así que la facturación masiva (que ya la tiene) no se bloquea
   * a sí misma.
   *
   * `emit_options.force_final_consumer` sólo lo pasa la facturación masiva con
   * opt-in explícito: la factura sale a Consumidor final aunque la orden tenga
   * cliente, sin modificar la ficha.
   */
  async emitOrder(
    order_id: number,
    credit?: EmitOrderCreditDto,
    emit_options?: Pick<CreateFromOrderOptions, 'force_final_consumer'>,
  ): Promise<OneShotEmissionResult> {
    return this.lease.withLease(order_id, async () => {
      // S10: sólo se descarta el borrador que NACIÓ en este intento. Si la orden
      // ya traía un documento vivo (borrador colgado, validado…) se conserva.
      const latest = await this.prisma.invoices.findFirst({
        where: { order_id, financial_account_id: null, invoice_type: 'sales_invoice' },
        orderBy: { created_at: 'desc' },
        select: { id: true, status: true },
      });
      // S4: la factura aceptada revertida por completo ya no es documento vivo.
      const prior = (await this.isFullyReversedAccepted(latest)) ? null : latest;
      const had_live_document =
        !!prior && !['cancelled', 'voided'].includes(prior.status);
      const recreate = prior?.status === 'cancelled';
      const status = await this.emitOrderUnlocked(
        order_id,
        credit,
        emit_options,
        recreate,
      );
      const result = this.toResult(status);
      if (
        result.state === 'failed' &&
        !had_live_document &&
        status.created_invoice_id
      ) {
        await this.discardAttemptDraft(order_id, status.created_invoice_id);
      }
      return result;
    });
  }

  private async isFullyReversedAccepted(
    invoice: { id: number; status: string } | null,
  ): Promise<boolean> {
    if (invoice?.status !== 'accepted' || !this.creditNoteBalance) return false;
    return this.creditNoteBalance.isFullyReversedByAcceptedNotes(invoice.id);
  }

  /**
   * Documento de venta ya numerado de la orden (validated/sent/accepted/
   * rejected). Solo facturas de venta: las notas crédito/débito de la orden
   * también llevan `order_id` y NO son «la factura». Una factura aceptada
   * revertida por completo con NC aceptadas se descarta (S4).
   */
  private async findNumberedSalesDocument(
    order_id: number,
  ): Promise<{ id: number } | null> {
    const reversed: number[] = [];
    for (;;) {
      const found: { id: number; status?: string } | null =
        await this.prisma.invoices.findFirst({
          where: {
            order_id,
            financial_account_id: null,
            invoice_type: {
              in: ['sales_invoice', 'export_invoice', 'pos_equivalent_document'],
            },
            status: { in: ['validated', 'sent', 'accepted', 'rejected'] },
            ...(reversed.length > 0 ? { id: { notIn: reversed } } : {}),
          },
          select: { id: true, status: true },
        });
      if (
        found &&
        (await this.isFullyReversedAccepted({
          id: found.id,
          status: found.status ?? '',
        }))
      ) {
        reversed.push(found.id);
        continue;
      }
      return found;
    }
  }

  /**
   * Si el intento falló DESPUÉS de crear el borrador, no se deja colgado: se
   * descarta por la vía existente de la UI de facturación
   * (`InvoiceFlowService.cancel`, `draft → cancelled`, sin hard delete). Sólo
   * `draft`: un documento ya numerado/validado sigue vivo para reintentarse.
   * Se busca por id: el borrador de otro emisor (POS, emisión automática, que
   * no toman la lease) nunca se cancela.
   */
  private async discardAttemptDraft(
    order_id: number,
    invoice_id: number,
  ): Promise<void> {
    try {
      const draft = await this.prisma.invoices.findFirst({
        where: {
          id: invoice_id,
          order_id,
          financial_account_id: null,
          invoice_type: 'sales_invoice',
          status: 'draft',
        },
        select: { id: true },
      });
      if (draft) await this.invoice_flow.cancel(draft.id);
    } catch {
      // Descartar es limpieza: su fallo nunca tapa el motivo real del intento.
    }
  }

  /** `emitForOrder` con la bandera `recreate_after_discard` cuando aplica. */
  private emitFor(
    order_id: number,
    recreate: boolean,
    ...args: [CreateFromOrderOptions?]
  ) {
    if (!recreate) return this.emission.emitForOrder(order_id, ...args);
    return this.emission.emitForOrder(order_id, {
      ...(args[0] ?? {}),
      recreate_after_discard: true,
    });
  }

  private async emitOrderUnlocked(
    order_id: number,
    credit?: EmitOrderCreditDto,
    emit_options?: Pick<CreateFromOrderOptions, 'force_final_consumer'>,
    recreate = false,
  ): Promise<PosFiscalStatus> {
    const order = await this.prisma.orders.findFirst({
      where: { id: order_id },
      select: {
        id: true,
        store_id: true,
        state: true,
        customer_id: true,
        payment_form: true,
        grand_total: true,
        active_financial_split_id: true,
        dispatch_notes: ORDER_ROUTE_RETURNS,
        payments: {
          select: {
            id: true,
            state: true,
            amount: true,
            refunds: UNITLESS_REFUNDS,
            store_payment_method: {
              select: { system_payment_method: { select: { processing_mode: true } } },
            },
          },
        },
        users: {
          select: {
            document_type: true,
            document_number: true,
            legal_name: true,
            first_name: true,
            last_name: true,
            verification_digit: true,
          },
        },
        is_guest_checkout: true,
        invoice_data_requests: {
          orderBy: { created_at: 'desc' },
          take: 1,
          select: {
            status: true,
            new_invoice_id: true,
            legal_name: true,
            document_type: true,
            document_number: true,
            first_name: true,
            last_name: true,
          },
        },
      },
    });
    if (!order) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_FIND_003,
        `No se encontró el pedido #${order_id} en esta tienda.`,
        { order_id },
      );
    }
    // Orden dividida: se factura por cuenta, nunca la orden completa.
    assertNoActiveFinancialSplit(order);

    // Titular: misma regla que `createFromOrder` y la vista previa masiva. Se
    // evalúa ANTES del saldo/crédito para no convertir una orden a crédito y
    // luego descubrir que la factura saldría a Consumidor final.
    const force = this.resolveFinalConsumerCash(
      order,
      await this.resolveHolderGate(order, emit_options, !!credit),
      emit_options,
      !!credit,
    );
    // Borrador colgado de un intento anterior: su titular se re-sincroniza con
    // la evaluación actual (misma construcción que la creación) antes de numerar.
    await this.refreshHangingDraftHolder(order_id, force);

    // Plazo declarado: se valida antes de tocar la orden o la factura.
    const credit_options = credit
      ? await this.resolveCreditOptions(credit, order.store_id)
      : undefined;

    if (order.payment_form === '2') {
      // Ya es venta a crédito (conversión previa, hotel, POS): directo a emitir.
      // Si sigue en `created` (convertida antes de S8) pasa a `pending_payment`
      // con el mismo claim idempotente, para que sea despachable.
      if (order.state === 'created') await this.moveToPendingPayment(order);
      return this.emitFor(
        order_id,
        recreate,
        force ? { ...(credit_options ?? {}), ...force } : credit_options,
      );
    }

    const { settled, remaining } = computeOrderUnpaidBalance(order);
    if (remaining.lessThan(0.01)) {
      return this.emitFor(order_id, recreate, ...this.optsArg(undefined, force));
    }

    // Una factura ya numerada pasó esta puerta cuando se creó: reintentar su
    // transmisión no es «facturar sin cobrar» y no debe responder 409.
    const numbered = await this.findNumberedSalesDocument(order_id);
    if (numbered) {
      return this.emitFor(order_id, recreate, ...this.optsArg(undefined, force));
    }

    // Consumidor final pedido sobre una orden sin cobrar (decisión del 28-oct):
    // sale de contado con «Acuerdo mutuo» (ZZZ) sin exigir el pago. La orden
    // no se convierte a crédito ni se le inventa un pago: su saldo sigue
    // pendiente y se cobra después como cualquier orden.
    if (force?.cash_by_mutual_agreement) {
      return this.emitFor(order_id, recreate, ...this.optsArg(undefined, force));
    }

    const blocker = this.resolveCreditBlocker(order, settled);
    if (!credit_options) {
      // El cliente Consumidor final (centinela) no es un deudor identificable:
      // el modal de crédito pide asignar un cliente (o contado a CF).
      const offered =
        blocker ?? (isFinalConsumerCustomer(order) ? 'customer_required' : null);
      throw new VendixHttpException(
        ErrorCodes.INVOICING_ORDER_UNPAID_001,
        undefined,
        {
          order_id,
          remaining_balance: remaining.toFixed(2),
          credit_eligible: offered === null,
          credit_blocker: offered,
          // La UI nombra la salida de contado: a nombre del titular o a
          // Consumidor final (la completitud la decide sólo el backend).
          holder_identified: isIdentifiedHolder(order),
        },
      );
    }
    if (blocker) throw this.creditBlockerError(blocker, order_id);

    // Tienda que no emite: no se convierte nada. Pasar la orden a crédito y
    // abrir cartera para una factura que no va a salir dejaría una cuenta por
    // cobrar sin documento ni asiento; `emitForOrder` responde el motivo.
    const { eligible } = await this.invoicing.getElectronicEmissionEligibility();
    if (!eligible) return this.emission.emitForOrder(order_id);

    await this.convertToCredit(order, remaining, credit_options);
    return this.emitFor(
      order_id,
      recreate,
      ...this.optsArg(credit_options, force),
    );
  }

  /**
   * Bloquea (409 `INVOICING_HOLDER_INCOMPLETE_001`) una orden cuyo cliente o
   * datos de invitado caerían a Consumidor final sin que nadie lo pida.
   * Devuelve la opción `force_final_consumer` sólo cuando HAY un problema
   * sobrescribible Y el llamador lo aceptó explícitamente; con un titular
   * completo la bandera se ignora (nunca fuerza CF sobre un cliente bueno).
   *
   * También aplica a órdenes que ya son crédito (`payment_form '2'`): el
   * crédito nunca sale a Consumidor final (`cf_overridable: false`). No aplica
   * con factura ya numerada: su titular está congelado y el reintento no lo
   * cambia.
   */
  private async resolveHolderGate(
    order: {
      id: number;
      customer_id: number | null;
      payment_form: string | null;
      grand_total?: unknown;
      payments?: Array<{ state: string; amount: unknown }>;
      users?: Parameters<typeof evaluateOrderHolder>[0]['users'];
      is_guest_checkout?: boolean | null;
      invoice_data_requests?: Parameters<typeof evaluateOrderHolder>[0]['invoice_data_requests'];
    },
    emit_options?: Pick<CreateFromOrderOptions, 'force_final_consumer'>,
    credit_requested = false,
  ): Promise<HolderForce | undefined> {
    // Compra sin sesión: Consumidor final siempre, sin pedir datos. Sólo una
    // venta a crédito se rechaza: el crédito nunca sale a Consumidor final y
    // el cliente vinculado por correo o teléfono no es el deudor.
    if (isGuestCheckoutOrder(order)) {
      if (await this.findNumberedSalesDocument(order.id)) return undefined;
      if (order.payment_form === '2' || credit_requested) {
        // Mismo error que una venta a crédito sin cliente: no abre el modal de
        // completar titular (al invitado nunca se le piden datos).
        throw this.creditBlockerError('customer_required', order.id);
      }
      // Pagada → Consumidor final directo. Sin cobrar → flujo de saldo (sin
      // crédito: contado a Consumidor final con «Acuerdo mutuo»).
      const { remaining } = computeOrderUnpaidBalance(order as any);
      return remaining.lessThan(0.01) ? { force_final_consumer: true } : undefined;
    }
    // El titular se evalúa mientras no exista un documento numerado, también
    // en órdenes que ya son crédito (`payment_form '2'`).
    const holder = evaluateOrderHolder(order);
    if (!holder.issue) return undefined;

    const numbered = await this.findNumberedSalesDocument(order.id);
    if (numbered) return undefined;

    // Comprador no identificado (Consumidor final, invitado o cliente sólo con
    // nombre): nadie pidió factura a su nombre. Pagada → Consumidor final con el
    // medio real, sin preguntar. Sin pagar → sigue al flujo de saldo (crédito u
    // opción Consumidor final de contado). Pedida a crédito o ya crédito, el
    // bloqueo de abajo pide sus datos (el crédito nunca sale a Consumidor final).
    const is_credit = order.payment_form === '2' || credit_requested;
    if (
      isUnidentifiedHolder(holder.issue) &&
      !is_credit &&
      !emit_options?.force_final_consumer
    ) {
      const { remaining } = computeOrderUnpaidBalance(order as any);
      return remaining.lessThan(0.01) ? { force_final_consumer: true } : undefined;
    }

    const overridable = isCfOverridable(holder.issue);
    const details = {
      order_id: order.id,
      customer_id: order.customer_id,
      customer_name: describeHolderSource(order),
      issue_code: holder.issue.code,
      missing_fields: holder.issue.missing_fields,
      // What the holder already has: the UI prefills it and asks only the rest.
      current: holderCurrentData(order),
    };
    if (overridable && emit_options?.force_final_consumer) {
      // Venta a crédito (ya crédito o pedida a crédito): nunca sale a Consumidor final.
      if (is_credit) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_HOLDER_INCOMPLETE_001,
          CREDIT_FINAL_CONSUMER_MESSAGE,
          {
            ...details,
            message: CREDIT_FINAL_CONSUMER_MESSAGE,
            cf_overridable: false,
            cf_blocker: 'credit_sale',
          },
        );
      }
      // Saldo sin cobrar: sale de contado a Consumidor final con medio de pago
      // «Acuerdo mutuo» (ZZZ), sin pago registrado. Si el cajero quiere crédito,
      // completa los datos del cliente (flujo de crédito con titular).
      const { remaining } = computeOrderUnpaidBalance(order as any);
      if (remaining.lessThan(0.01)) return { force_final_consumer: true };
      return { force_final_consumer: true, cash_by_mutual_agreement: true };
    }
    throw new VendixHttpException(
      ErrorCodes.INVOICING_HOLDER_INCOMPLETE_001,
      undefined,
      {
        ...details,
        message: holder.issue.message,
        cf_overridable: overridable,
      },
    );
  }

  /**
   * Contado pedido explícitamente (`allow_final_consumer`) sobre una orden SIN
   * cobrar cuyo titular no necesita el bloqueo: el cajero rechazó el crédito,
   * así que sale de contado «Acuerdo mutuo» (ZZZ). Con un titular completo la
   * factura sale A SU NOMBRE (sólo `cash_by_mutual_agreement`); Consumidor
   * final sólo cuando la orden no tiene a nadie identificable. En una orden
   * pagada con cliente completo la bandera sigue ignorándose (la factura
   * nominativa es mejor), y una venta ya a crédito, una orden cancelada o una
   * emisión pedida a crédito nunca salen así.
   */
  private resolveFinalConsumerCash(
    order: Parameters<typeof computeOrderUnpaidBalance>[0] &
      OrderHolderSourceRows & {
        state: string;
        payment_form: string | null;
      },
    gate: HolderForce | undefined,
    emit_options: Pick<CreateFromOrderOptions, 'force_final_consumer'> | undefined,
    credit_requested: boolean,
  ): HolderForce | undefined {
    if (gate || !emit_options?.force_final_consumer || credit_requested) return gate;
    if (order.payment_form === '2' || ['cancelled', 'refunded'].includes(order.state)) {
      return undefined;
    }
    const { remaining } = computeOrderUnpaidBalance(order);
    if (remaining.lessThan(0.01)) return undefined;
    if (isIdentifiedHolder(order)) return { cash_by_mutual_agreement: true };
    return { force_final_consumer: true, cash_by_mutual_agreement: true };
  }

  /** Extra `emitForOrder` argument only when there is something to pass. */
  private optsArg(
    base: CreateFromOrderOptions | undefined,
    force: HolderForce | undefined,
  ): [CreateFromOrderOptions] | [] {
    if (!base && !force) return [];
    return [{ ...(base ?? {}), ...(force ?? {}) }];
  }

  /**
   * Cómo se tratará el pago de una orden al facturarla, con las MISMAS reglas
   * que `emitOrder` (sin duplicarlas): `paid`, `credit_existing` (ya es venta
   * a crédito), `to_credit` (sin cobrar y convertible) o `blocked` con el
   * motivo. Sólo lee; la facturación masiva la usa para su vista previa.
   */
  classifyOrderPayment(
    order: {
      state: string;
      customer_id: number | null;
      is_guest_checkout?: boolean | null;
      users?: OrderHolderSourceRows['users'];
      invoice_data_requests?: OrderHolderSourceRows['invoice_data_requests'];
      payment_form: string | null;
      grand_total: Prisma.Decimal | number | string | null;
      active_financial_split_id: number | null;
      payments?: ReadonlyArray<
        {
          state: string | null;
          amount: Prisma.Decimal | number | string;
          refunds?: ReadonlyArray<{ amount: Prisma.Decimal | number | string }> | null;
        } & CodPromiseProbe
      > | null;
    } & OrderRouteReturns,
    has_rejected_document = false,
  ): {
    payment: 'paid' | 'credit_existing' | 'to_credit' | 'blocked';
    blocked_code: 'partial_payment' | 'customer_required' | 'order_state' | 'split_active' | null;
  } {
    if (['cancelled', 'refunded'].includes(order.state)) {
      return { payment: 'blocked', blocked_code: 'order_state' };
    }
    if (order.active_financial_split_id) {
      return { payment: 'blocked', blocked_code: 'split_active' };
    }
    if (order.payment_form === '2') {
      return { payment: 'credit_existing', blocked_code: null };
    }
    const { settled, remaining } = computeOrderUnpaidBalance({
      grand_total: order.grand_total,
      dispatch_notes: order.dispatch_notes,
      payments: (order.payments ?? []).map((p) => ({
        state: p.state,
        amount: p.amount,
        refunds: p.refunds,
      })),
    });
    // Un documento numerado rechazado se reintenta tal cual (ver `emitOrder`).
    if (remaining.lessThan(0.01) || has_rejected_document) {
      return { payment: 'paid', blocked_code: null };
    }
    const blocker = this.resolveCreditBlocker(order, settled);
    if (blocker) return { payment: 'blocked', blocked_code: blocker };
    return { payment: 'to_credit', blocked_code: null };
  }

  private resolveCreditBlocker(
    order: {
      state: string;
      customer_id: number | null;
      is_guest_checkout?: boolean | null;
      users?: OrderHolderSourceRows['users'];
      invoice_data_requests?: OrderHolderSourceRows['invoice_data_requests'];
      payments?: ReadonlyArray<{ state: string | null } & CodPromiseProbe> | null;
    },
    settled: Prisma.Decimal,
  ): CreditBlocker {
    if (['cancelled', 'refunded'].includes(order.state)) return 'order_state';
    // Compra sin sesión: se factura a Consumidor final, que no es un deudor
    // identificable; el cliente vinculado por correo o teléfono no cuenta.
    // Si el comprador envió sus datos de factura, el deudor solo puede ser
    // la ficha dueña de ese documento, no otra emparejada por contacto.
    if (order.customer_id == null || isCreditDebtorUnidentified(order)) {
      return 'customer_required';
    }
    // Un cobro en vuelo (Wompi pendiente, tarjeta autorizada) cuenta como
    // abono: si se confirma después quedarían caja Y cartera por la misma venta.
    // La promesa contra entrega (`ON_DELIVERY` pendiente) no es un cobro: la
    // conversión la anula y el recaudo en ruta salda la cartera.
    const in_flight = (order.payments ?? []).some(
      (payment) =>
        ['pending', 'authorized'].includes(String(payment.state)) &&
        !isCodPromise(payment),
    );
    if (settled.greaterThan(0) || in_flight) return 'partial_payment';
    return null;
  }

  private creditBlockerError(blocker: Exclude<CreditBlocker, null>, order_id: number) {
    const entry = {
      customer_required: ErrorCodes.INVOICING_CREDIT_CUSTOMER_REQUIRED_001,
      partial_payment: ErrorCodes.INVOICING_CREDIT_PARTIAL_PAYMENT_001,
      order_state: ErrorCodes.INVOICING_CREDIT_ORDER_STATE_001,
    }[blocker];
    return new VendixHttpException(entry, undefined, {
      order_id,
      credit_blocker: blocker,
    });
  }

  /**
   * Valida el plazo contra el «hoy» DE LA TIENDA (no el del servidor: pasadas
   * las 19:00 en Colombia el día UTC ya es el siguiente) y lo deja listo para
   * la factura. El código de medio de pago debe ser un `MediosPago` de la DIAN.
   */
  private async resolveCreditOptions(
    credit: EmitOrderCreditDto,
    store_id: number,
  ): Promise<CreateFromOrderOptions> {
    const due = new Date(`${credit.due_date}T00:00:00.000Z`);
    if (
      Number.isNaN(due.getTime()) ||
      due.toISOString().slice(0, 10) !== credit.due_date
    ) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CREDIT_DUE_DATE_001,
        `La fecha de vencimiento (${credit.due_date}) no es válida.`,
      );
    }
    const today = localDateString(
      new Date(),
      await resolveStoreTimezone(this.prisma, store_id),
    );
    if (credit.due_date < today) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CREDIT_DUE_DATE_001,
        undefined,
        { due_date: credit.due_date, today },
      );
    }
    return {
      due_date: due,
      ...(credit.payment_means_code
        ? { payment_means_code: credit.payment_means_code }
        : {}),
    };
  }

  /**
   * Orden sin cobrar → venta a crédito. Mismo modelo que el check-out del hotel:
   * `payment_form = '2'` + `remaining_balance`, y la cuenta por cobrar después
   * del commit. NO se emite `credit_sale.created`: con factura electrónica el
   * asiento (DR clientes / CR ingresos) lo genera la aceptación de la factura.
   */
  private async convertToCredit(
    order: {
      id: number;
      store_id: number;
      state: string;
      payments?: ReadonlyArray<{ id?: number; state: string | null } & CodPromiseProbe> | null;
    },
    remaining: Prisma.Decimal,
    options: CreateFromOrderOptions,
  ): Promise<void> {
    if (order.state === 'draft') {
      // Mismo apartado de stock que el cobro: una orden facturada no puede
      // quedar sin existencias reservadas.
      await this.moduleRef
        .get(OrderFlowService, { strict: false })
        .promoteDraftForCreditInvoicing(order.id, order.store_id);
    }
    // Condicional: el doble clic no pisa una conversión que ya ocurrió.
    await this.prisma.orders.updateMany({
      where: {
        id: order.id,
        OR: [{ payment_form: null }, { payment_form: { not: '2' } }],
      },
      data: {
        payment_form: '2',
        remaining_balance: remaining.toNumber(),
        updated_at: new Date(),
      },
    });
    // Promesa contra entrega → anulada (mismo trato que `payOrder` al cobrarla):
    // el cobro posterior abona la cartera y nunca entra además como contado. La
    // fila anulada conserva el origen contra entrega para el recaudo sin planilla.
    const cod_promise_ids = (order.payments ?? [])
      .filter((payment) => isCodPromise(payment) && payment.id != null)
      .map((payment) => payment.id as number);
    if (cod_promise_ids.length > 0) {
      await this.prisma.payments.updateMany({
        where: { id: { in: cod_promise_ids }, order_id: order.id, state: 'pending' },
        data: { state: 'cancelled', updated_at: new Date() },
      });
    }
    await this.moveToPendingPayment(order);
    // Idempotente por `source_id`: reintentos no duplican la cuenta por cobrar.
    await this.receivables.createCreditSaleFromEvent({
      order_id: order.id,
      total_amount: remaining.toNumber(),
      store_id: order.store_id,
      due_date: options.due_date,
    });
  }

  /**
   * `created` -> `pending_payment` con el mismo efecto que una venta a crédito
   * del POS: se reutiliza `PaymentsService.updateOrderPaymentStatus` (estado +
   * historial). La reclamación es condicional (`state = 'created'`) dentro de la
   * misma transacción: un reintento o doble clic no repite transición ni
   * historial, y una orden en otro estado no se toca. La facturación no crea
   * cuotas, por eso `credit_type` queda en `free` si estaba vacío.
   */
  private async moveToPendingPayment(order: {
    id: number;
    store_id: number;
    state: string;
  }): Promise<void> {
    await this.prisma.orders.updateMany({
      where: { id: order.id, credit_type: null },
      data: { credit_type: 'free', updated_at: new Date() },
    });
    // Un borrador ya fue promovido a `created` arriba.
    if (order.state !== 'draft' && order.state !== 'created') return;
    const payments = this.moduleRef.get(PaymentsService, { strict: false });
    const organization_id = RequestContextService.getOrganizationId() ?? null;
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const claim = await tx.orders.updateMany({
        where: { id: order.id, state: 'created' },
        data: { state: 'pending_payment', updated_at: new Date() },
      });
      if (claim.count !== 1) return;
      await payments.updateOrderPaymentStatus(
        tx,
        order.id,
        'pending_payment',
        false,
        false,
        { fromState: 'created', storeId: order.store_id, organizationId: organization_id },
      );
    });
  }

  private async refreshHangingDraftHolder(
    order_id: number,
    force: HolderForce | undefined,
  ): Promise<void> {
    const draft = await this.prisma.invoices.findFirst({
      where: {
        order_id,
        financial_account_id: null,
        invoice_type: 'sales_invoice',
        status: 'draft',
      },
      select: { id: true },
    });
    if (draft) await this.invoicing.refreshDraftAcquirer(draft.id, order_id, force);
  }

  async emitFinancialAccount(account_id: number): Promise<OneShotEmissionResult> {
    return this.toResult(await this.emission.emitForFinancialAccount(account_id));
  }

  toResult(status: PosFiscalStatus): OneShotEmissionResult {
    const state: OneShotEmissionState =
      status.state === 'issued' || status.state === 'contingency'
        ? 'issued'
        : status.state === 'pending'
          ? 'pending'
          : 'failed'; // failed | not_applicable
    return {
      state,
      invoice_id: status.invoice_id,
      invoice_number: status.invoice_number,
      dian_status: status.invoice_status,
      message: status.message || null,
    };
  }
}
