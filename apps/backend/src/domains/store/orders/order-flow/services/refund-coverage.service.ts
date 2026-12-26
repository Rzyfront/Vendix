import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import {
  CreditNoteBalanceService,
  CreditedLine,
  LIVE_REFUND_CREDIT_NOTE_WHERE,
} from '../../../invoicing/credit-notes/credit-note-balance.service';
import {
  buildRefundCoverageLedger,
  REFUND_LEDGER_STATES,
} from './refund-calculation.service';
import { returnNoteOfRefund } from '../../../invoicing/credit-notes/undelivered-return.util';
import { awaitsGatewayConfirmation } from '../../../payments/utils/gateway-refund-claim.util';

/**
 * CP-REFUND-FLOW-REDESIGN paso 7 — cobertura refund↔NC por línea.
 *
 * La verdad de `refunded_*` es el ledger unificado de `refund_items`
 * (estados LEDGER — misma semántica que el caché `order_items.*` del
 * paso 3, nunca re-derivada acá). La verdad de `nc_covered_*` es el saldo
 * acreditado de la factura aceptada (`CreditNoteBalanceService.credited`):
 * cuenta TODA NC vigente de la factura (aceptada o en trámite), esté o no
 * ligada a un reembolso — el mismo cálculo que la guarda anti-exceso al
 * crear/emitir. El puente `credit_note_refund_items` queda como
 * trazabilidad (`notes`) y como degradación si el saldo no se puede leer.
 *
 * `pending_nc_refund_ids` es el ÚNICO cálculo de «reembolso pendiente de
 * NC»: lo consumen el banner FE→NC y la sugerencia por reembolso.
 *
 * Ningún UPDATE toca documentos emitidos: este servicio es lectura pura.
 * Lo consumen el aviso FE→NC del paso 8 y la sección Reembolsos del
 * ticket del paso 9.
 */

/** Estados cuyo dinero está comprometido: candidatos a sugerir NC. */
// M2 fix-forward: el conjunto vive exportado como `REFUND_LEDGER_STATES`
// (idéntico al techo del paso 1); se reutiliza en vez de replicarlo.
const NC_SUGGESTIBLE_STATES: readonly string[] = REFUND_LEDGER_STATES;

/** Tolerancia de cantidades decimales (`Decimal(12,4)`). */
const QTY_EPSILON = 1e-6;

/**
 * Tolerancia de montos (`Decimal(12,2)`): absorbe el redondeo a centavos de
 * las líneas efectivas de la factura y de las NC al pasar de monto a
 * cantidad equivalente.
 */
const AMOUNT_EPSILON = 0.05;

type AcceptedSalesInvoice = {
  id: number;
  invoice_number: string | null;
  created_at?: Date | null;
  invoice_items: Array<{
    id: number;
    product_id: number | null;
    product_variant_id: number | null;
    financial_source_line: {
      source_order_item_id: number | null;
      kind: string;
    } | null;
  }>;
};

/** Crédito aún libre de una línea: cantidad y monto, más lo facturado. */
type FreeCredit = {
  qty: number;
  amount: number;
  invoiced_qty: number;
  invoiced_amount: number;
};

/** Crédito libre del envío facturado (solo monto). */
type FreeShippingCredit = { invoiced_amount: number; amount: number };

/**
 * Crédito de una NC manual en la que la persona dijo qué reembolsos incluye
 * (QUI-1370): nunca cubre uno que es «otra devolución».
 */
type AnsweredCredit = {
  credit_note_id: number;
  answers: ReadonlyMap<number, boolean>;
  by_line: Map<number, FreeCredit>;
  shipping_amount: number;
};

type FiscalCredit = {
  fully_credited: boolean;
  /** Lo acreditado por línea de la orden (lo que muestra la cobertura). */
  by_line: Map<number, { qty: number; amount: number }>;
  /**
   * Lo acreditado que NO consume ninguna NC ligada a un reembolso de la
   * orden: el crédito que cubre a los reembolsos sin NC propia.
   */
  free_by_line: Map<number, FreeCredit>;
  /** `null` si la factura no tiene línea de envío identificable. */
  free_shipping: FreeShippingCredit | null;
  /**
   * Reembolsos de la orden con una NC ligada que YA acredita (mismo
   * `noteConsumesCredit` de la guarda), en cualquier estado de trámite.
   */
  linked_refund_ids: Set<number>;
  answered: AnsweredCredit[];
};

type PendingRefund = {
  refund_id: number;
  uncovered_order_item_ids: number[];
  /** QUI-1397 — dinero devuelto que quedó como descuento: no tiene productos. */
  as_discount?: true;
};

export interface RefundCoverageLineNote {
  credit_note_id: number;
  invoice_number: string | null;
  status: string;
  covered_qty: number;
  covered_amount: number;
}

export interface RefundCoverageLine {
  order_item_id: number;
  product_name: string | null;
  quantity: number;
  refunded_qty: number;
  refunded_amount: number;
  nc_covered_qty: number;
  nc_covered_amount: number;
  notes: RefundCoverageLineNote[];
}

export interface RefundCoverageFeNotice {
  related_invoice_id: number;
  invoice_number: string | null;
  message: string;
  suggested_refund_ids: number[];
  uncovered_order_item_ids: number[];
}

export interface RefundCoverageResult {
  order_id: number;
  lines: RefundCoverageLine[];
  totals: {
    refunded_qty: number;
    refunded_amount: number;
    nc_covered_qty: number;
    nc_covered_amount: number;
  };
  fe_notice: RefundCoverageFeNotice | null;
  /**
   * Reembolsos que aún necesitan NC (vacío sin FE aceptada o con la factura
   * ya cubierta). Fuente única del banner y de la sugerencia por reembolso.
   */
  pending_nc_refund_ids: number[];
}

@Injectable()
export class RefundCoverageService {
  private readonly logger = new Logger(RefundCoverageService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly creditNoteBalance: CreditNoteBalanceService,
  ) {}

  /**
   * Release-853 (paso 7) — re-agregación ABSOLUTA del caché de cobertura
   * por línea (`order_items.refunded_qty` / `refunded_amount`) contra el
   * ledger unificado en `REFUND_LEDGER_STATES`. Las líneas de la orden SIN
   * filas en el ledger vuelven a 0 explícitamente: un refund que cae a
   * `failed` deja de contar y su cobertura previa debe desaparecer del
   * caché, no quedar congelada (de lo contrario las guardas reportan que
   * no hay saldo mientras el backend sí lo permitiría).
   *
   * Idempotente y auto-reparable bajo el lock de la orden. La invocan la
   * creación (mismo tx que inserta los `refund_items`) y cada transición
   * a `failed` (dispatch de pasarela y resolución manual). Nunca un
   * incremento: el valor escrito es siempre la agregación completa.
   */
  async recomputeLineCache(
    client: Prisma.TransactionClient | StorePrismaService,
    orderId: number,
  ): Promise<void> {
    const [refunds, lines] = await Promise.all([
      client.refunds.findMany({
        where: { order_id: orderId, state: { in: [...REFUND_LEDGER_STATES] } },
        select: {
          state: true,
          refund_items: {
            select: { order_item_id: true, quantity: true, refund_amount: true },
          },
        },
      }),
      client.order_items.findMany({
        where: { order_id: orderId },
        select: { id: true },
      }),
    ]);
    const ledger = buildRefundCoverageLedger(refunds);
    for (const line of lines) {
      const cov = ledger.get(line.id);
      await client.order_items.updateMany({
        where: { id: line.id, order_id: orderId },
        data: {
          refunded_qty: cov?.refunded_qty ?? 0,
          refunded_amount: cov?.refunded_amount ?? 0,
        },
      });
    }
  }

  async getCoverage(order_id: number): Promise<RefundCoverageResult> {
    // Mismo contrato que `getOrderRefunds`: orden ajena = 404, no 403.
    const order = await this.prisma.orders.findFirst({
      where: { id: order_id },
      select: { id: true },
    });
    if (!order) {
      throw new NotFoundException(`Order #${order_id} not found`);
    }

    const [order_items, refunds] = await Promise.all([
      this.prisma.order_items.findMany({
        where: { order_id },
        select: {
          id: true,
          product_name: true,
          quantity: true,
          product_id: true,
          product_variant_id: true,
        },
        orderBy: { id: 'asc' },
      }),
      this.prisma.refunds.findMany({
        // M2 fix-forward: solo estados LEDGER — un refund `failed` con
        // ítems persistidos no debe marcar cobertura (mismo filtro que
        // `calculate` con techo pendiente-aware).
        where: { order_id, state: { in: [...REFUND_LEDGER_STATES] } },
        select: {
          id: true,
          state: true,
          created_at: true,
          gateway_response: true,
          shipping_refund: true,
          order_discount_amount: true,
          order_effect_at: true,
          refund_items: {
            select: {
              id: true,
              order_item_id: true,
              quantity: true,
              refund_amount: true,
            },
          },
        },
      }),
    ]);

    // Ledger unificado (estados LEDGER, ya filtrados en el query; el
    // builder re-filtra por construcción): la única agregación, sin
    // re-derivar nada en este archivo.
    const ledger = buildRefundCoverageLedger(refunds);

    const refund_item_ids = refunds.flatMap((r) =>
      r.refund_items.map((ri) => ri.id),
    );
    // `withoutScope()` + ids ya verificados: el puente no está registrado
    // en `StorePrismaService` y no necesita estarlo — los ids salen de
    // lecturas scopeadas, así que la consulta va anclada al tenant por
    // construcción. El puente sólo da TRAZABILIDAD (qué NC nació de qué
    // reembolso); la cobertura fiscal sale del saldo de la factura.
    const bridge_rows =
      refund_item_ids.length > 0
        ? await this.prisma.withoutScope().credit_note_refund_items.findMany({
            where: { refund_item_id: { in: refund_item_ids } },
            include: {
              credit_note: {
                select: { id: true, invoice_number: true, status: true },
              },
            },
          })
        : [];

    const refund_item_order_item = new Map<number, number>();
    for (const r of refunds) {
      for (const ri of r.refund_items) {
        refund_item_order_item.set(ri.id, ri.order_item_id);
      }
    }

    const notes_by_line = new Map<number, RefundCoverageLineNote[]>();
    const bridge_covered_by_line = new Map<
      number,
      { qty: number; amount: number }
    >();
    for (const row of bridge_rows) {
      const order_item_id = refund_item_order_item.get(row.refund_item_id);
      if (order_item_id == null) continue;
      const list = notes_by_line.get(order_item_id) ?? [];
      list.push({
        credit_note_id: row.credit_note.id,
        invoice_number: row.credit_note.invoice_number,
        status: row.credit_note.status,
        covered_qty: row.covered_qty,
        covered_amount: Number(row.covered_amount ?? 0),
      });
      notes_by_line.set(order_item_id, list);
      if (row.credit_note.status === 'accepted') {
        const acc = bridge_covered_by_line.get(order_item_id) ?? {
          qty: 0,
          amount: 0,
        };
        acc.qty += row.covered_qty;
        acc.amount += Number(row.covered_amount ?? 0);
        bridge_covered_by_line.set(order_item_id, acc);
      }
    }

    // Sin reembolsos con dinero comprometido no hay nada que cruzar contra
    // la factura: se evita leerla junto con todas sus NC en cada detalle.
    const fe =
      refunds.length > 0 ? await this.findAcceptedSalesInvoice(order_id) : null;
    // Cobertura fiscal: TODA NC vigente de la factura (ligada o no a un
    // reembolso), con el mismo cálculo que la guarda anti-exceso. Si el
    // saldo no se puede leer, degrada al puente (sólo NC ligadas aceptadas).
    const fiscal = fe
      ? await this.readFiscalCredit(
          fe,
          order_items,
          new Set(refunds.map((r) => r.id)),
        )
      : null;
    const covered_by_line = fiscal?.by_line ?? bridge_covered_by_line;

    const lines: RefundCoverageLine[] = order_items.map((oi) => {
      const cov = ledger.get(oi.id);
      const nc = covered_by_line.get(oi.id) ?? { qty: 0, amount: 0 };
      return {
        order_item_id: oi.id,
        product_name: oi.product_name,
        quantity: oi.quantity,
        refunded_qty: cov?.refunded_qty ?? 0,
        refunded_amount: cov ? Number(cov.refunded_amount) : 0,
        nc_covered_qty: nc.qty,
        nc_covered_amount: nc.amount,
        notes: notes_by_line.get(oi.id) ?? [],
      };
    });

    const totals = lines.reduce(
      (acc, line) => ({
        refunded_qty: acc.refunded_qty + line.refunded_qty,
        refunded_amount: acc.refunded_amount + line.refunded_amount,
        nc_covered_qty: acc.nc_covered_qty + line.nc_covered_qty,
        nc_covered_amount: acc.nc_covered_amount + line.nc_covered_amount,
      }),
      { refunded_qty: 0, refunded_amount: 0, nc_covered_qty: 0, nc_covered_amount: 0 },
    );

    const uncovered = fe ? await this.resolvePendingRefunds(refunds, fiscal, fe.created_at) : [];
    // QUI-1383: the note of a partial delivery covers the refund of its units
    // also while it is a draft, when it does not discount from the invoice yet.
    const pending: PendingRefund[] = [];
    for (const row of uncovered) {
      const refund = refunds.find((item) => item.id === row.refund_id)!;
      const note = await returnNoteOfRefund(this.prisma as unknown as Prisma.TransactionClient, { ...refund, order_id });
      if (!note?.whole) pending.push(row);
    }
    const fe_notice = fe ? this.buildFeNotice(fe, pending) : null;

    return {
      order_id,
      lines,
      totals,
      fe_notice,
      pending_nc_refund_ids: pending.map((p) => p.refund_id),
    };
  }

  /**
   * FE = factura de venta o de exportación aceptada por la DIAN. La de
   * compra no la emite el comercio (no hay FE propia que corregir). Sin FE
   * aceptada no hay nada fiscal que sugerir.
   */
  private async findAcceptedSalesInvoice(
    order_id: number,
  ): Promise<AcceptedSalesInvoice | null> {
    return this.prisma.invoices.findFirst({
      where: {
        order_id,
        invoice_type: { in: ['sales_invoice', 'export_invoice'] },
        status: 'accepted',
      },
      select: {
        id: true,
        invoice_number: true,
        created_at: true,
        invoice_items: {
          select: {
            id: true,
            product_id: true,
            product_variant_id: true,
            financial_source_line: {
              select: { source_order_item_id: true, kind: true },
            },
          },
        },
      },
      orderBy: { id: 'desc' },
    });
  }

  /**
   * Lo acreditado por línea de la orden, tomado de
   * `CreditNoteBalanceService.credited` (mismas NC vigentes que la guarda
   * anti-exceso) y proyectado de línea de factura a línea de orden por su
   * linaje financiero (o, en facturas heredadas sin linaje, por
   * producto/variante cuando el match es único).
   *
   * Falla a `null` (degradación explícita al puente) en vez de romper el
   * detalle de la orden: una factura heredada ambigua no debe tumbar la
   * pantalla.
   */
  private async readFiscalCredit(
    fe: AcceptedSalesInvoice,
    order_items: Array<{
      id: number;
      product_id: number | null;
      product_variant_id: number | null;
    }>,
    order_refund_ids: ReadonlySet<number>,
  ): Promise<FiscalCredit | null> {
    try {
      const credited = await this.creditNoteBalance.credited(fe.id);

      // Línea de factura → línea de la orden (o envío).
      const target = new Map<number, number | 'shipping'>();
      for (const item of fe.invoice_items) {
        if (item.financial_source_line?.kind === 'shipping') {
          target.set(item.id, 'shipping');
          continue;
        }
        const order_item_id = item.financial_source_line
          ? item.financial_source_line.source_order_item_id
          : this.matchLegacyOrderItem(item, order_items);
        if (order_item_id != null) target.set(item.id, order_item_id);
      }

      const by_line = new Map<number, { qty: number; amount: number }>();
      const free_by_line = new Map<number, FreeCredit>();
      const shipping_acc: FreeShippingCredit & { found: boolean } = {
        found: false,
        invoiced_amount: 0,
        amount: 0,
      };
      for (const [invoice_item_id, line] of credited.lines) {
        const to = target.get(invoice_item_id);
        if (to == null) continue;
        if (to === 'shipping') {
          shipping_acc.found = true;
          shipping_acc.invoiced_amount += line.invoiced_total.toNumber();
          shipping_acc.amount += line.credited_total.toNumber();
          continue;
        }
        const shown = by_line.get(to) ?? { qty: 0, amount: 0 };
        shown.qty += line.credited_quantity.toNumber();
        shown.amount += line.credited_total.toNumber();
        by_line.set(to, shown);
        const free = free_by_line.get(to) ?? this.emptyFree();
        this.addFree(free, line);
        free_by_line.set(to, free);
      }

      // Lo que acredita cada NC ligada a un reembolso de esta orden sale del
      // crédito libre: ya cubre a SU reembolso, no puede cubrir a otro.
      const linked_refund_ids = new Set<number>();
      const answered: AnsweredCredit[] = [];
      for (const note of credited.notes) {
        const own: AnsweredCredit | null = note.refund_answers?.size
          ? {
              credit_note_id: note.credit_note_id,
              answers: note.refund_answers,
              by_line: new Map(),
              shipping_amount: 0,
            }
          : null;
        if (own) {
          answered.push(own);
        } else if (note.refund_id == null || !order_refund_ids.has(note.refund_id)) {
          continue;
        } else {
          linked_refund_ids.add(note.refund_id);
        }
        for (const [invoice_item_id, consumed] of note.lines) {
          const to = target.get(invoice_item_id);
          if (to == null) continue;
          if (to === 'shipping') {
            shipping_acc.amount -= consumed.total.toNumber();
            if (own) own.shipping_amount += consumed.total.toNumber();
            continue;
          }
          const free = free_by_line.get(to);
          if (!free) continue;
          free.qty -= consumed.quantity.toNumber();
          free.amount -= consumed.total.toNumber();
          if (own) {
            const line = own.by_line.get(to) ?? { ...free, qty: 0, amount: 0 };
            line.qty += consumed.quantity.toNumber();
            line.amount += consumed.total.toNumber();
            own.by_line.set(to, line);
          }
        }
      }

      return {
        fully_credited: credited.fully_credited,
        by_line,
        free_by_line,
        free_shipping: shipping_acc.found
          ? {
              invoiced_amount: shipping_acc.invoiced_amount,
              amount: shipping_acc.amount,
            }
          : null,
        linked_refund_ids,
        answered,
      };
    } catch (error) {
      this.logger.warn(
        `Refund coverage: could not read credited balance of invoice #${fe.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  private emptyFree(): FreeCredit {
    return { qty: 0, amount: 0, invoiced_qty: 0, invoiced_amount: 0 };
  }

  private addFree(free: FreeCredit, line: CreditedLine): void {
    free.qty += line.credited_quantity.toNumber();
    free.amount += line.credited_total.toNumber();
    free.invoiced_qty += line.invoiced_quantity.toNumber();
    free.invoiced_amount += line.invoiced_total.toNumber();
  }

  /**
   * Cantidad que el crédito libre cubre de verdad: la menor entre la
   * cantidad acreditada y la cantidad EQUIVALENTE a lo acreditado por valor
   * (una NC «por valor» de $500 sobre 1 unidad de $1.000 cubre media
   * unidad, no una entera).
   */
  private coverableQty(free: FreeCredit): number {
    const qty = Math.max(free.qty, 0);
    if (free.invoiced_amount <= AMOUNT_EPSILON || free.invoiced_qty <= 0) {
      return qty;
    }
    const by_value =
      (Math.max(free.amount, 0) + AMOUNT_EPSILON) / free.invoiced_amount *
      free.invoiced_qty;
    return Math.min(qty, by_value);
  }

  private matchLegacyOrderItem(
    item: { product_id: number | null; product_variant_id: number | null },
    order_items: Array<{
      id: number;
      product_id: number | null;
      product_variant_id: number | null;
    }>,
  ): number | null {
    if (item.product_id == null) return null;
    const matches = order_items.filter(
      (oi) =>
        oi.product_id === item.product_id &&
        (oi.product_variant_id ?? null) === (item.product_variant_id ?? null),
    );
    return matches.length === 1 ? matches[0].id : null;
  }

  /**
   * ÚNICO cálculo de «reembolso pendiente de NC» (lo consumen el banner y
   * la sugerencia por reembolso del detalle de la orden).
   *
   * - Reembolso que la pasarela todavía no confirma → aún no se pide su NC.
   * - Factura totalmente acreditada por NC vigentes → nada pendiente.
   * - Reembolso con NC ligada (`invoices.refund_id`) viva — mismo criterio
   *   que `resolveRefundLink` usa para impedir una segunda NC — o que ya
   *   acredita según el saldo → cubierto.
   * - El resto se cubre con el crédito libre (lo acreditado que no consume
   *   ninguna NC ligada: NC emitida desde Facturación/Notas o a mano), por
   *   cantidad Y por valor, repartido del reembolso más antiguo al más
   *   nuevo; el envío reembolsado se cruza contra la línea de envío de la
   *   factura. Lo que quede sin cubrir es el remanente pendiente.
   * - Una NC manual que dice qué reembolsos incluye (QUI-1370) cubre primero a
   *   esos y nunca a los que son otra devolución. Mientras no acredite
   *   (borrador), los que incluye no se vuelven a pedir.
   * - Dinero devuelto como descuento (QUI-1397): no dice productos, así que lo cubre
   *   el crédito libre por valor. Si la factura salió después, ya lo trae descontado.
   * - Sin saldo legible (`fiscal` nulo) no hay crédito libre conocido: solo
   *   cuentan las NC ligadas vivas.
   */
  private async resolvePendingRefunds(
    refunds: Array<{
      id: number;
      state: string;
      gateway_response?: unknown;
      shipping_refund: Prisma.Decimal | null;
      order_discount_amount?: Prisma.Decimal | null;
      order_effect_at?: Date | null;
      refund_items: Array<{
        id: number;
        order_item_id: number;
        quantity: number;
      }>;
    }>,
    fiscal: FiscalCredit | null,
    invoiced_at?: Date | null,
  ): Promise<PendingRefund[]> {
    if (fiscal?.fully_credited) return [];
    const suggestible = refunds.filter(
      (r) =>
        (NC_SUGGESTIBLE_STATES as readonly string[]).includes(r.state) &&
        !awaitsGatewayConfirmation(r),
    );
    if (suggestible.length === 0) return [];

    const suggestible_ids = suggestible.map((r) => r.id);
    const linked = await this.prisma.invoices.findMany({
      where: {
        invoice_type: 'credit_note',
        AND: [
          LIVE_REFUND_CREDIT_NOTE_WHERE,
          {
            OR: [
              { refund_id: { in: suggestible_ids } },
              {
                refund_answers: {
                  some: { refund_id: { in: suggestible_ids }, is_included: true },
                },
              },
            ],
          },
        ],
      },
      select: {
        id: true,
        refund_id: true,
        refund_answers: { where: { is_included: true }, select: { refund_id: true } },
      },
    });
    const credited_ids = new Set(fiscal?.answered.map((note) => note.credit_note_id));
    const linked_ids = new Set<number>(fiscal?.linked_refund_ids ?? []);
    for (const row of linked) {
      if (row.refund_id != null) linked_ids.add(row.refund_id);
      if (credited_ids.has(row.id)) continue;
      for (const answer of row.refund_answers ?? []) linked_ids.add(answer.refund_id);
    }

    const pool = new Map<number, FreeCredit>();
    for (const [order_item_id, free] of fiscal?.free_by_line ?? []) {
      pool.set(order_item_id, { ...free });
    }
    const shipping = fiscal?.free_shipping
      ? { ...fiscal.free_shipping }
      : null;
    /** Crédito que puede cubrir a un reembolso: el que lo incluye va primero. */
    const poolsOf = (refund_id: number) => {
      const answered = fiscal?.answered ?? [];
      return {
        included: answered.filter((note) => note.answers.get(refund_id) === true),
        unasked: answered.filter((note) => !note.answers.has(refund_id)),
      };
    };

    const pending: PendingRefund[] = [];
    for (const refund of [...suggestible].sort((a, b) => a.id - b.id)) {
      if (linked_ids.has(refund.id)) continue;
      const items = refund.refund_items.filter((ri) => Number(ri.quantity) > 0);
      const { included, unasked } = poolsOf(refund.id);
      const uncovered = new Set<number>();
      for (const ri of items) {
        const qty = Number(ri.quantity);
        let left = qty;
        for (const lines of [
          ...included.map((note) => note.by_line),
          pool,
          ...unasked.map((note) => note.by_line),
        ]) {
          const free = lines.get(ri.order_item_id);
          const take = free ? Math.min(this.coverableQty(free), left) : 0;
          if (!free || take <= 0) continue;
          // Consume en las dos dimensiones, en proporción a lo cubierto.
          const ratio = free.invoiced_qty > 0 ? take / free.invoiced_qty : 0;
          free.qty -= take;
          free.amount -= ratio * free.invoiced_amount;
          left -= take;
        }
        if (left > QTY_EPSILON) uncovered.add(ri.order_item_id);
      }
      const shipping_refund = Number(refund.shipping_refund ?? 0);
      let shipping_uncovered = false;
      if (shipping_refund > 0) {
        if (shipping) {
          // Lo reembolsado de envío nunca supera lo facturado de envío.
          const need = Math.min(shipping_refund, shipping.invoiced_amount);
          let left = need;
          for (const note of included) {
            const take = Math.min(Math.max(note.shipping_amount, 0), left);
            note.shipping_amount -= take;
            left -= take;
          }
          const take = Math.min(Math.max(shipping.amount, 0), left);
          shipping.amount -= take;
          left -= take;
          for (const note of unasked) {
            const rest = Math.min(Math.max(note.shipping_amount, 0), left);
            note.shipping_amount -= rest;
            left -= rest;
          }
          shipping_uncovered = left > AMOUNT_EPSILON;
        } else {
          // Factura sin línea de envío identificable: un reembolso SOLO de
          // envío queda pendiente mientras la factura tenga saldo; en uno
          // mixto mandan sus líneas.
          shipping_uncovered = items.length === 0;
        }
      }
      if (uncovered.size > 0 || shipping_uncovered) {
        pending.push({
          refund_id: refund.id,
          uncovered_order_item_ids: [...uncovered],
        });
      }
    }
    // Al final: cada producto devuelto toma primero su crédito.
    for (const refund of suggestible) {
      let left = Number(refund.order_discount_amount ?? 0);
      if (left <= 0 || linked_ids.has(refund.id)) continue;
      if (invoiced_at && refund.order_effect_at && refund.order_effect_at < invoiced_at) continue;
      const { included, unasked } = poolsOf(refund.id);
      for (const lines of [
        ...included.map((note) => note.by_line),
        pool,
        ...unasked.map((note) => note.by_line),
      ]) {
        for (const free of lines.values()) {
          const take = Math.min(Math.max(free.amount, 0), left);
          free.amount -= take;
          left -= take;
        }
      }
      if (left > AMOUNT_EPSILON) {
        pending.push({ refund_id: refund.id, uncovered_order_item_ids: [], as_discount: true });
      }
    }
    return pending;
  }

  /**
   * Aviso obligatorio con FE: la orden tiene factura electrónica aceptada
   * y hay reembolsos pendientes de NC. El aviso INVITA (1 clic, con el
   * `related_invoice_id` y los refunds sugeridos ya resueltos) — nunca
   * emite nada solo.
   */
  private buildFeNotice(
    fe: { id: number; invoice_number: string | null },
    pending: PendingRefund[],
  ): RefundCoverageFeNotice | null {
    if (pending.length === 0) return null;
    const uncovered_ids = [
      ...new Set(pending.flatMap((p) => p.uncovered_order_item_ids)),
    ];
    const invoice_label = fe.invoice_number ?? `#${fe.id}`;
    const detail =
      uncovered_ids.length > 0
        ? `con ${uncovered_ids.length} línea(s) reembolsada(s) sin nota crédito que las cubra`
        : `con ${pending.length} reembolso(s) sin nota crédito que los cubra`;
    return {
      related_invoice_id: fe.id,
      invoice_number: fe.invoice_number,
      message:
        `La orden tiene factura electrónica aceptada (${invoice_label}) ${detail}. ` +
        (pending.every((p) => p.as_discount)
          ? 'Emite la nota crédito por el valor que quedó como descuento.'
          : `Emite la NC por lo reembolsado: el sistema deriva las líneas del reembolso, tú revisas y confirmas.`),
      suggested_refund_ids: pending.map((p) => p.refund_id),
      uncovered_order_item_ids: uncovered_ids,
    };
  }
}
