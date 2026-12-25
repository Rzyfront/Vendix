import { Injectable, NotFoundException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  Prisma,
  dispatch_note_direction_enum,
  dispatch_note_reason_enum,
  dispatch_note_status_enum,
  dispatch_note_subtype_enum,
} from '@prisma/client';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { DispatchNumberGenerator } from './utils/dispatch-number-generator';
import {
  RETURN_REPLACEMENT_MESSAGES,
  ReplacementDestination,
  ReturnReplacementBlockCode,
  ReturnReplacementOrderRef,
  ReturnReplacementRole,
  ReturnReplacementView,
  buildReplacementLines,
  evaluateReplacementDestinations,
  replacementOrderMarker,
} from './utils/return-replacement.util';
import { CreditNoteBalanceService } from '../invoicing/credit-notes/credit-note-balance.service';
import { loadUndeliveredReturns, takeUnits } from '../invoicing/credit-notes/undelivered-return.util';
import {
  loadReturnRefunds,
  unitsNotRefunded,
} from '../dispatch-routes/undelivered-returns/undelivered-return-money.util';
import { replacedReturnIds } from '../dispatch-routes/utils/route-returned-units.util';
import type { OrdersService } from '../orders/orders.service';
import type { CreateOrderDto } from '../orders/dto/create-order.dto';

type Client = Pick<
  Prisma.TransactionClient,
  | 'dispatch_notes'
  | 'dispatch_route_stops'
  | 'invoices'
  | 'orders'
  | 'refunds'
>;

/** Minimal shape of the remisión the detail screen asks about. */
export interface ReturnReplacementSubject {
  id: number;
  subtype: string | null;
  reason: string | null;
  related_dispatch_id: number | null;
}

const NOTE_REF = { id: true, dispatch_number: true, status: true } as const;
const ORDER_REF = { id: true, order_number: true, state: true } as const;
/** What a refund or a credit note already settled of a return. */
interface SettledUnits {
  credited: boolean;
  refunded: boolean;
  /** Units still owed per return line, in order; null = all of them. */
  left: number[] | null;
}
const NOTHING_SETTLED: SettledUnits = { credited: false, refunded: false, left: null };

/** Return lines with only the units still owed to the customer. */
function owedLines(chain: Chain): Chain['ret']['dispatch_note_items'] {
  const { left } = chain.settled;
  return chain.ret.dispatch_note_items.map((line, index) =>
    left ? { ...line, dispatched_quantity: Math.floor(left[index] ?? 0) } : line,
  );
}

/** Sales-order states that no longer hold a replacement. */
const CLOSED_ORDER_STATES = ['cancelled', 'refunded'] as const;

/**
 * QUI-1127 fase 2 — reuse the customer return of a partial route delivery to
 * ship the undelivered items again. The admin picks the destination
 * (Rafael, 7-dic; see `return-replacement.util.ts`):
 *
 *  - `original_order` (default) / `standalone`: an outbound `customer_delivery`
 *    remisión with reason `replacement_shipment`, all prices 0, linked to the
 *    return by `related_dispatch_id` and created as a DRAFT so it follows the
 *    normal flow (confirm → route → deliver). With `original_order` it also
 *    carries the original `order_id` so the order detail lists it; the order
 *    side treats it as standalone (`isAnnexedReplacementNote`):
 *      - confirm reserves stock, deliver deducts it (`stock_out`);
 *      - deliver posts COGS (`dispatch_note.accounting.cogs`): cost WITHOUT
 *        revenue — no invoice, no new sale; totals, payments, payment state
 *        and order state are not touched.
 *  - `new_order`: a new sales order of the same customer with the returned
 *    items, at $0 when the customer already paid them (full collection /
 *    prepaid) or at the original price when only the delivered part was
 *    collected (a regular sale). The order then follows the normal sale flow.
 */
@Injectable()
export class ReturnReplacementService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly dispatchNumberGenerator: DispatchNumberGenerator,
    private readonly moduleRef: ModuleRef,
    private readonly creditNoteBalance: CreditNoteBalanceService,
  ) {}

  /**
   * What the detail of `note` shows about the replacement, or null when the
   * remisión is not part of a partial-delivery return chain.
   */
  async describe(
    note: ReturnReplacementSubject,
  ): Promise<ReturnReplacementView | null> {
    const resolved = await this.resolveReturnId(note);
    if (!resolved) return null;
    const chain = await this.loadChain(
      this.prisma as unknown as Prisma.TransactionClient,
      resolved.return_id,
    );
    if (!chain) return null;
    // A manual return (not born from a partial stop) is not part of this flow.
    if (!chain.origin_stop && resolved.role !== 'replacement') return null;
    return this.toView(resolved.role, chain);
  }

  /**
   * Create the replacement from the return (or from the original remisión,
   * which resolves its return) at the chosen destination. The eligibility is
   * evaluated again inside the transaction with the return row locked, so two
   * clicks never create two replacements.
   */
  async create(id: number, destination: ReplacementDestination = 'original_order') {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    const note = await this.prisma.dispatch_notes.findFirst({
      where: { id },
      select: {
        id: true,
        subtype: true,
        reason: true,
        related_dispatch_id: true,
      },
    });
    if (!note) throw new NotFoundException('Remisión no encontrada');

    const resolved = await this.resolveReturnId(note);
    if (!resolved || resolved.role === 'replacement') {
      this.throwBlocked('not_from_partial_delivery');
    }
    const return_id = resolved!.return_id;

    return this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`
          SELECT id FROM dispatch_notes
          WHERE id = ${return_id} AND store_id = ${store_id}
          FOR UPDATE
        `;
        // QUI-1383: then the order, the row every refund and credit note locks,
        // so none of them slips in while the replacement is created.
        await tx.$queryRaw`
          SELECT o.id FROM orders o
          JOIN dispatch_notes original ON original.order_id = o.id
          JOIN dispatch_notes ret ON ret.related_dispatch_id = original.id
          WHERE ret.id = ${return_id} AND o.store_id = ${store_id}
          FOR UPDATE OF o
        `;
        const chain = await this.loadChain(tx, return_id, tx);
        if (!chain) this.throwBlocked('not_from_partial_delivery');
        const option = this.destinationsOf(chain!)[destination];
        if (!option.available) this.throwBlocked(option.blocked_reason!);

        if (destination === 'new_order') {
          return this.createReplacementOrder(tx, chain!, option.free_of_charge);
        }
        return this.createReplacementNote(
          tx,
          store_id,
          context?.user_id,
          chain!,
          destination,
        );
      },
      // Creating a sales order runs the full order pipeline (pricing, taxes,
      // reservations) while the return row stays locked.
      { timeout: 30_000 },
    );
  }

  private async createReplacementNote(
    tx: Prisma.TransactionClient,
    store_id: number,
    user_id: number | undefined,
    chain: Chain,
    destination: Exclude<ReplacementDestination, 'new_order'>,
  ) {
    const { ret, original, original_order } = chain;
    const dispatch_location_id =
      original?.dispatch_location_id ?? ret.to_location_id ?? null;
    const lines = buildReplacementLines(
      owedLines(chain),
      dispatch_location_id,
    );
    if (lines.length === 0) this.throwNoLines();

    const annexed_order =
      destination === 'original_order' ? original_order : null;
    const dispatch_number =
      await this.dispatchNumberGenerator.generateNextNumber(store_id, tx);
    const origin = original
      ? ` (remisión original ${original.dispatch_number})`
      : '';
    const annex = annexed_order
      ? ` Anexada a la orden ${annexed_order.order_number}: no cambia sus totales, pagos ni estado.`
      : '';

    const created = await tx.dispatch_notes.create({
      data: {
        store_id,
        dispatch_number,
        status: dispatch_note_status_enum.draft,
        direction: dispatch_note_direction_enum.outbound,
        subtype: dispatch_note_subtype_enum.customer_delivery,
        reason: dispatch_note_reason_enum.replacement_shipment,
        customer_id: original?.customer_id ?? ret.customer_id,
        customer_name: original?.customer_name ?? ret.customer_name,
        customer_tax_id: original?.customer_tax_id ?? ret.customer_tax_id,
        ...(original?.customer_address != null
          ? {
              customer_address:
                original.customer_address as Prisma.InputJsonValue,
            }
          : {}),
        related_dispatch_id: ret.id,
        order_id: annexed_order?.id ?? null,
        dispatch_location_id,
        emission_date: new Date(),
        subtotal_amount: 0,
        discount_amount: 0,
        tax_amount: 0,
        shipping_cost: 0,
        grand_total: 0,
        currency: original?.currency ?? ret.currency ?? 'COP',
        notes: `Envío de reposición sin cobro de la devolución ${ret.dispatch_number}${origin}. El cliente ya pagó estos productos.${annex}`,
        created_by_user_id: user_id,
        updated_at: new Date(),
        dispatch_note_items: { create: lines },
      },
      select: NOTE_REF,
    });

    return {
      destination,
      replacement: created,
      order: annexed_order ? this.orderRef(annexed_order) : null,
      return_note: { id: ret.id, dispatch_number: ret.dispatch_number },
      original: original
        ? { id: original.id, dispatch_number: original.dispatch_number }
        : null,
    };
  }

  /**
   * New sales order of the same customer with the returned items. The server
   * order pipeline (`OrdersService.create`) owns taxes and totals; this only
   * declares the unit price: 0 when the customer already paid, otherwise the
   * price of the original sale.
   */
  private async createReplacementOrder(
    tx: Prisma.TransactionClient,
    chain: Chain,
    free_of_charge: boolean,
  ) {
    const { ret, original, original_order } = chain;
    const customer_id = original?.customer_id ?? ret.customer_id;
    if (!customer_id) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_NOTE_REPLACEMENT_NOT_ALLOWED,
        'La devolución no tiene cliente: no se puede crear la orden de venta de la reposición.',
      );
    }

    // Charged at its price it is a new sale: what was refunded is not in the way.
    const returned = (free_of_charge ? owedLines(chain) : ret.dispatch_note_items).filter(
      (l) => l.dispatched_quantity > 0,
    );
    if (returned.length === 0) this.throwNoLines();

    const product_ids = [...new Set(returned.map((l) => l.product_id))];
    const [products, order_lines] = await Promise.all([
      tx.products.findMany({
        where: { id: { in: product_ids } },
        select: { id: true, name: true, base_price: true },
      }),
      original_order
        ? tx.order_items.findMany({
            where: { order_id: original_order.id },
            select: {
              product_id: true,
              product_variant_id: true,
              product_name: true,
              variant_sku: true,
              unit_price: true,
            },
            orderBy: { id: 'asc' },
          })
        : Promise.resolve([]),
    ]);
    const original_lines = original
      ? await tx.dispatch_note_items.findMany({
          where: { dispatch_note_id: original.id },
          select: { product_id: true, product_variant_id: true, unit_price: true },
        })
      : [];

    const same = (
      a: { product_id: number | null; product_variant_id: number | null },
      b: { product_id: number; product_variant_id: number | null },
    ) =>
      a.product_id === b.product_id &&
      (a.product_variant_id ?? null) === (b.product_variant_id ?? null);

    const reference = `devolución ${ret.dispatch_number}`;
    const items: CreateOrderDto['items'] = returned.map((l) => {
      const order_line = order_lines.find((o) => same(o, l));
      const note_line = original_lines.find((o) => same(o, l));
      const product = products.find((p) => p.id === l.product_id);
      const price = free_of_charge
        ? 0
        : Number(
            order_line?.unit_price ??
              note_line?.unit_price ??
              product?.base_price ??
              0,
          );
      return {
        product_id: l.product_id,
        ...(l.product_variant_id
          ? { product_variant_id: l.product_variant_id }
          : {}),
        product_name: order_line?.product_name ?? product?.name ?? 'Producto',
        ...(order_line?.variant_sku ? { variant_sku: order_line.variant_sku } : {}),
        quantity: l.dispatched_quantity,
        unit_price: price,
        total_price: Math.round(price * l.dispatched_quantity * 100) / 100,
        ...(free_of_charge
          ? {
              is_price_overridden: true,
              price_override_reason: `Reposición sin cobro de la ${reference}`,
            }
          : {}),
        notes: `Reposición de la ${reference}`,
      };
    });
    const subtotal = items.reduce((sum, i) => sum + Number(i.total_price), 0);

    const marker = replacementOrderMarker(ret.id);
    const dto: CreateOrderDto = {
      customer_id,
      delivery_type: 'home_delivery',
      subtotal,
      total_amount: subtotal,
      ...(original_order?.currency ? { currency: original_order.currency } : {}),
      ...(original_order?.shipping_address_id
        ? { shipping_address_id: original_order.shipping_address_id }
        : {}),
      notes: free_of_charge
        ? `Reposición sin cobro de la ${reference}: el cliente ya pagó estos productos.`
        : `Reposición de la ${reference}: el cliente pagó solo lo entregado, esta orden se cobra como una venta normal.`,
      internal_notes: `${marker} Reposición de la ${reference}${
        original ? `, remisión original ${original.dispatch_number}` : ''
      }${original_order ? `, orden original ${original_order.order_number}` : ''}.`,
      items,
    } as CreateOrderDto;

    const orders = await this.ordersService();
    const created = (await orders.create(dto, RequestContextService.getUserId())) as {
      id: number;
      order_number: string;
      state?: string | null;
    };

    return {
      destination: 'new_order' as const,
      replacement: null,
      order: this.orderRef(created),
      free_of_charge,
      return_note: { id: ret.id, dispatch_number: ret.dispatch_number },
      original: original
        ? { id: original.id, dispatch_number: original.dispatch_number }
        : null,
    };
  }

  /**
   * OrdersModule imports DispatchNotesModule, so importing it here would close
   * a module cycle: the service is resolved lazily from the app container, and
   * its (large) module graph is only loaded when a new order is requested.
   */
  protected async ordersService(): Promise<OrdersService> {
    const { OrdersService: token } = await import('../orders/orders.service');
    return this.moduleRef.get(token, { strict: false });
  }

  private throwNoLines(): never {
    throw new VendixHttpException(
      ErrorCodes.DISPATCH_NOTE_REPLACEMENT_NOT_ALLOWED,
      'La devolución no tiene productos para reponer.',
    );
  }

  private throwBlocked(code: ReturnReplacementBlockCode): never {
    throw new VendixHttpException(
      ErrorCodes.DISPATCH_NOTE_REPLACEMENT_NOT_ALLOWED,
      RETURN_REPLACEMENT_MESSAGES[code],
      { blocked_reason: code },
    );
  }

  /** Which return the remisión belongs to, and its role in the chain. */
  private async resolveReturnId(
    note: ReturnReplacementSubject,
  ): Promise<{ return_id: number; role: ReturnReplacementRole } | null> {
    if (note.subtype === dispatch_note_subtype_enum.customer_return) {
      return { return_id: note.id, role: 'return' };
    }
    if (note.subtype !== dispatch_note_subtype_enum.customer_delivery) {
      return null;
    }
    if (
      note.reason === dispatch_note_reason_enum.replacement_shipment &&
      note.related_dispatch_id
    ) {
      const ret = await this.prisma.dispatch_notes.findFirst({
        where: {
          id: note.related_dispatch_id,
          subtype: dispatch_note_subtype_enum.customer_return,
        },
        select: { id: true },
      });
      return ret ? { return_id: ret.id, role: 'replacement' } : null;
    }
    const stop = await this.prisma.dispatch_route_stops.findFirst({
      where: { dispatch_note_id: note.id, return_dispatch_note_id: { not: null } },
      orderBy: { id: 'desc' },
      select: { return_dispatch_note_id: true },
    });
    return stop?.return_dispatch_note_id
      ? { return_id: stop.return_dispatch_note_id, role: 'original' }
      : null;
  }

  private async loadChain(client: Client, return_id: number, tx?: Prisma.TransactionClient) {
    const ret = await client.dispatch_notes.findFirst({
      where: {
        id: return_id,
        subtype: dispatch_note_subtype_enum.customer_return,
      },
      select: {
        ...NOTE_REF,
        customer_id: true,
        customer_name: true,
        customer_tax_id: true,
        related_dispatch_id: true,
        to_location_id: true,
        currency: true,
        return_resolution: { select: { credit_note: { select: { status: true } } } },
        dispatch_note_items: {
          select: {
            product_id: true,
            product_variant_id: true,
            location_id: true,
            dispatched_quantity: true,
          },
          orderBy: { id: 'asc' },
        },
      },
    });
    if (!ret) return null;

    const original = ret.related_dispatch_id
      ? await client.dispatch_notes.findFirst({
          where: { id: ret.related_dispatch_id },
          select: {
            ...NOTE_REF,
            customer_id: true,
            customer_name: true,
            customer_tax_id: true,
            customer_address: true,
            dispatch_location_id: true,
            currency: true,
            order_id: true,
          },
        })
      : null;
    const original_order = original?.order_id
      ? await client.orders.findFirst({
          where: { id: original.order_id },
          select: { ...ORDER_REF, currency: true, shipping_address_id: true },
        })
      : null;
    const origin_stop = await client.dispatch_route_stops.findFirst({
      where: { return_dispatch_note_id: ret.id },
      orderBy: { id: 'desc' },
      select: { status: true, partial_collection_mode: true },
    });
    const active_replacement = await client.dispatch_notes.findFirst({
      where: {
        related_dispatch_id: ret.id,
        subtype: dispatch_note_subtype_enum.customer_delivery,
        reason: dispatch_note_reason_enum.replacement_shipment,
        status: { not: dispatch_note_status_enum.voided },
      },
      orderBy: { id: 'desc' },
      select: { ...NOTE_REF, order_id: true },
    });
    const active_replacement_order = await client.orders.findFirst({
      where: {
        internal_notes: { contains: replacementOrderMarker(ret.id) },
        state: { notIn: [...CLOSED_ORDER_STATES] },
      },
      orderBy: { id: 'desc' },
      select: ORDER_REF,
    });
    return {
      ret,
      original,
      original_order,
      origin_stop,
      active_replacement,
      active_replacement_order,
      settled: original?.order_id
        ? await this.settledWithoutReplacement(client, original.order_id, ret.id, tx)
        : NOTHING_SETTLED,
    };
  }

  /**
   * QUI-1383: units whose money already went back (a refund) or that another
   * credit note already took off the invoice are not sent again for free.
   * `left` = units of each return line still owed to the customer, in order.
   */
  private async settledWithoutReplacement(
    client: Client,
    order_id: number,
    return_id: number,
    tx?: Prisma.TransactionClient,
  ): Promise<SettledUnits> {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) return NOTHING_SETTLED;
    const { returns, refunds } = await loadReturnRefunds(client, { store_id, order_id });
    if (!returns.some((row) => row.id === return_id)) return NOTHING_SETTLED;
    const replaced = await replacedReturnIds(
      client,
      store_id,
      // Las partes con nota a mano (id negativo) no se reponen: ya están descontadas.
      returns.map((row) => row.id).filter((id) => id > 0 && id !== return_id),
    );
    const open = unitsNotRefunded(
      refunds,
      returns.filter((row) => !row.is_unpaid && !replaced.has(row.id)),
    );
    const row = (
      await loadUndeliveredReturns(
        client,
        { credited: (id) => this.creditNoteBalance.credited(id, tx) },
        { store_id, order_ids: [order_id] },
      )
    ).find((item) => item.id === return_id);
    const items = returns.find((item) => item.id === return_id)!.items;
    const not_refunded = open.get(return_id) ?? items.map((item) => item.quantity);
    // Una nota vieja sin registrar: sus unidades tampoco se deben.
    const noted = new Map<number | null, number>(row?.untracked_units ?? []);
    const left = items.map((item, index) =>
      takeUnits(noted, item.order_item_id, not_refunded[index]),
    );
    return {
      credited: !!row && (!!row.other_note || row.is_credited),
      refunded: left.length > 0 && left.every((quantity) => quantity <= 0),
      left,
    };
  }

  private destinationsOf(chain: Chain) {
    const note_status = chain.ret.return_resolution?.credit_note?.status;
    return evaluateReplacementDestinations({
      return_status: chain.ret.status,
      origin_stop: chain.origin_stop,
      active_replacement: chain.active_replacement,
      active_replacement_order: chain.active_replacement_order,
      // QUI-1383: una nota sin anular ya sacó estas unidades de la factura.
      credited:
        chain.settled.credited ||
        (!!note_status && !['cancelled', 'voided'].includes(note_status)),
      refunded: chain.settled.refunded,
      has_original_order: !!chain.original_order,
    });
  }

  private orderRef(o: {
    id: number;
    order_number: string;
    state?: string | null;
  }): ReturnReplacementOrderRef {
    return { id: o.id, order_number: o.order_number, state: o.state ?? null };
  }

  private toView(role: ReturnReplacementRole, chain: Chain): ReturnReplacementView {
    const { ret, original, original_order, active_replacement } = chain;
    const destinations = this.destinationsOf(chain);
    const ref = (n: { id: number; dispatch_number: string; status: string }) => ({
      id: n.id,
      dispatch_number: n.dispatch_number,
      status: n.status,
    });
    // The order the active replacement went to: the annexed original order,
    // or the new sales order created for it.
    const replacement_order =
      active_replacement?.order_id && original_order?.id === active_replacement.order_id
        ? this.orderRef(original_order)
        : chain.active_replacement_order
          ? this.orderRef(chain.active_replacement_order)
          : null;
    const can_create =
      role !== 'replacement' &&
      Object.values(destinations).some((d) => d.available);
    // Explain why nothing (or only a paid order) can be created.
    const blocked_reason =
      destinations.original_order.blocked_reason === 'no_original_order'
        ? destinations.standalone.blocked_reason
        : destinations.original_order.blocked_reason;
    return {
      role,
      original: original ? ref(original) : null,
      return_note: ref(ret),
      replacement: active_replacement ? ref(active_replacement) : null,
      replacement_order,
      original_order: original_order ? this.orderRef(original_order) : null,
      can_create,
      ...(chain.settled.left
        ? { owed_units: owedLines(chain).map((line) => line.dispatched_quantity) }
        : {}),
      destinations,
      blocked_reason,
      message: blocked_reason ? RETURN_REPLACEMENT_MESSAGES[blocked_reason] : null,
    };
  }
}

type Chain = NonNullable<
  Awaited<ReturnType<ReturnReplacementService['loadChain']>>
>;
