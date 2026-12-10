import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import {
  CreditNoteBalanceService,
  LIVE_REFUND_CREDIT_NOTE_WHERE,
} from '../../../invoicing/credit-notes/credit-note-balance.service';
import {
  buildRefundCoverageLedger,
  REFUND_LEDGER_STATES,
} from './refund-calculation.service';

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

/**
 * Estados de una NC ligada cuyo crédito ya está dentro del saldo acreditado
 * (validada, enviada o aceptada): se descuenta del crédito libre para que no
 * cubra dos veces a otro reembolso.
 */
const LINKED_CONSUMING_STATUSES: ReadonlySet<string> = new Set([
  'validated',
  'sent',
  'accepted',
]);

/** Tolerancia de cantidades decimales (`Decimal(12,4)`). */
const QTY_EPSILON = 1e-6;

type AcceptedSalesInvoice = {
  id: number;
  invoice_number: string | null;
  invoice_items: Array<{
    id: number;
    product_id: number | null;
    product_variant_id: number | null;
    financial_source_line: { source_order_item_id: number | null } | null;
  }>;
};

type FiscalCredit = {
  fully_credited: boolean;
  by_line: Map<number, { qty: number; amount: number }>;
};

type PendingRefund = {
  refund_id: number;
  uncovered_order_item_ids: number[];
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
          shipping_refund: true,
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

    const fe = await this.findAcceptedSalesInvoice(order_id);
    // Cobertura fiscal: TODA NC vigente de la factura (ligada o no a un
    // reembolso), con el mismo cálculo que la guarda anti-exceso. Si el
    // saldo no se puede leer, degrada al puente (sólo NC ligadas aceptadas).
    const fiscal = fe ? await this.readFiscalCredit(fe, order_items) : null;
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

    const pending = fe
      ? await this.resolvePendingRefunds(
          refunds,
          lines,
          bridge_rows,
          refund_item_order_item,
          fiscal?.fully_credited ?? false,
        )
      : [];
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
        invoice_items: {
          select: {
            id: true,
            product_id: true,
            product_variant_id: true,
            financial_source_line: { select: { source_order_item_id: true } },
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
  ): Promise<FiscalCredit | null> {
    try {
      const credited = await this.creditNoteBalance.credited(fe.id);
      const by_line = new Map<number, { qty: number; amount: number }>();
      for (const item of fe.invoice_items) {
        const line = credited.lines.get(item.id);
        if (!line) continue;
        const order_item_id = item.financial_source_line
          ? item.financial_source_line.source_order_item_id
          : this.matchLegacyOrderItem(item, order_items);
        if (order_item_id == null) continue;
        const acc = by_line.get(order_item_id) ?? { qty: 0, amount: 0 };
        acc.qty += line.credited_quantity.toNumber();
        acc.amount += line.credited_total.toNumber();
        by_line.set(order_item_id, acc);
      }
      return { fully_credited: credited.fully_credited, by_line };
    } catch (error) {
      this.logger.warn(
        `Refund coverage: could not read credited balance of invoice #${fe.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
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
   * - Factura totalmente acreditada por NC vigentes → nada pendiente.
   * - Reembolso con NC viva ligada (`invoices.refund_id`, mismo criterio
   *   que `resolveRefundLink` usa para impedir una segunda NC) → cubierto.
   * - El resto se cubre con lo acreditado por línea que NO está ligado a
   *   otro reembolso (NC emitida desde Facturación/Notas o a mano),
   *   repartido del reembolso más antiguo al más nuevo. Lo que quede sin
   *   cubrir es el remanente pendiente.
   */
  private async resolvePendingRefunds(
    refunds: Array<{
      id: number;
      state: string;
      shipping_refund: Prisma.Decimal | null;
      refund_items: Array<{ id: number; order_item_id: number; quantity: number }>;
    }>,
    lines: RefundCoverageLine[],
    bridge_rows: Array<{
      refund_item_id: number;
      covered_qty: number;
      credit_note: { status: string };
    }>,
    refund_item_order_item: Map<number, number>,
    fully_credited: boolean,
  ): Promise<PendingRefund[]> {
    if (fully_credited) return [];
    const suggestible = refunds.filter((r) =>
      (NC_SUGGESTIBLE_STATES as readonly string[]).includes(r.state),
    );
    if (suggestible.length === 0) return [];

    const linked = await this.prisma.invoices.findMany({
      where: {
        invoice_type: 'credit_note',
        refund_id: { in: suggestible.map((r) => r.id) },
        ...LIVE_REFUND_CREDIT_NOTE_WHERE,
      },
      select: { refund_id: true },
    });
    const linked_ids = new Set(
      linked.map((row) => row.refund_id).filter((id): id is number => id != null),
    );

    // Lo acreditado por línea menos lo que ya consumen las NC ligadas a su
    // propio reembolso: el resto es crédito libre para los no ligados.
    const pool = new Map<number, number>();
    for (const line of lines) pool.set(line.order_item_id, line.nc_covered_qty);
    for (const row of bridge_rows) {
      if (!LINKED_CONSUMING_STATUSES.has(row.credit_note.status)) continue;
      const order_item_id = refund_item_order_item.get(row.refund_item_id);
      if (order_item_id == null) continue;
      pool.set(
        order_item_id,
        Math.max((pool.get(order_item_id) ?? 0) - row.covered_qty, 0),
      );
    }

    const pending: PendingRefund[] = [];
    for (const refund of [...suggestible].sort((a, b) => a.id - b.id)) {
      if (linked_ids.has(refund.id)) continue;
      const items = refund.refund_items.filter((ri) => Number(ri.quantity) > 0);
      if (items.length === 0) {
        // Reembolso sólo de envío: sin líneas que cruzar, queda pendiente
        // mientras la factura tenga saldo acreditable.
        if (Number(refund.shipping_refund ?? 0) > 0) {
          pending.push({ refund_id: refund.id, uncovered_order_item_ids: [] });
        }
        continue;
      }
      const uncovered = new Set<number>();
      for (const ri of items) {
        const available = pool.get(ri.order_item_id) ?? 0;
        const qty = Number(ri.quantity);
        const take = Math.min(available, qty);
        pool.set(ri.order_item_id, available - take);
        if (qty - take > QTY_EPSILON) uncovered.add(ri.order_item_id);
      }
      if (uncovered.size > 0) {
        pending.push({
          refund_id: refund.id,
          uncovered_order_item_ids: [...uncovered],
        });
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
        `Emite la NC por lo reembolsado: el sistema deriva las líneas del reembolso, tú revisas y confirmas.`,
      suggested_refund_ids: pending.map((p) => p.refund_id),
      uncovered_order_item_ids: uncovered_ids,
    };
  }
}
