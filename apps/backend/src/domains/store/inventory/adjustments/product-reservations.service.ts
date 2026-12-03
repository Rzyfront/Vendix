import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { AuditService } from '@common/audit/audit.service';
import { RequestContextService } from '@common/context/request-context.service';
import {
  PRODUCT_RELEASABLE_RESERVATION_TYPE,
  ReservationRefType,
  StockLevelManager,
} from '../shared/services/stock-level-manager.service';

/** One active reservation of a product, already resolved for display. */
export interface ProductReservationRow {
  id: number;
  product_id: number;
  product_variant_id: number | null;
  variant_name: string | null;
  location_id: number;
  location_name: string | null;
  quantity: number;
  created_at: Date | null;
  expires_at: Date | null;
  reserved_for_type: ReservationRefType;
  reserved_for_id: number;
  /** order_number / plan_number / transfer_number / dispatch_number. */
  reference_number: string | null;
  /** Only for `order` rows: customer full name or alias; null when anonymous. */
  customer_name: string | null;
}

export interface ProductReservationsResult {
  rows: ProductReservationRow[];
  summary: {
    total_quantity: number;
    reservation_count: number;
    /** Distinct `(reserved_for_type, reserved_for_id)` references. */
    reference_count: number;
    /** Distinct `order` references. */
    order_count: number;
  };
}

type RefInfo = { number: string | null; customer_name: string | null };

/**
 * QUI-575 — Read model of the active reservations of one product (and its
 * variants) plus the single-reservation release.
 *
 * `stock_reservations` is polymorphic (`reserved_for_type` + `reserved_for_id`,
 * no FK): references are resolved with ONE grouped query per type, never per
 * row. Every read goes through `StorePrismaService`, so reservations of another
 * store (its locations) or organization are invisible.
 */
@Injectable()
export class ProductReservationsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly stockLevelManager: StockLevelManager,
    private readonly auditService: AuditService,
  ) {}

  async getActiveReservationsByProduct(
    product_id: number,
    product_variant_id?: number,
  ): Promise<ProductReservationsResult> {
    // Store scope is implicit: StorePrismaService filters `products` by the
    // context store, so a product of another store is not found → 404.
    const product = await this.prisma.products.findFirst({
      where: { id: product_id },
      select: { id: true },
    });
    if (!product) {
      throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
    }

    const reservations = await this.prisma.stock_reservations.findMany({
      where: {
        product_id,
        status: 'active',
        ...(product_variant_id !== undefined ? { product_variant_id } : {}),
      },
      select: {
        id: true,
        product_id: true,
        product_variant_id: true,
        location_id: true,
        quantity: true,
        created_at: true,
        expires_at: true,
        reserved_for_type: true,
        reserved_for_id: true,
        inventory_locations: { select: { name: true } },
        product_variants: { select: { name: true, sku: true } },
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    });

    const idsByType = new Map<ReservationRefType, Set<number>>();
    for (const r of reservations) {
      const type = r.reserved_for_type as ReservationRefType;
      if (!idsByType.has(type)) idsByType.set(type, new Set());
      idsByType.get(type)!.add(r.reserved_for_id);
    }
    const refs = await this.resolveReferences(idsByType);

    const rows: ProductReservationRow[] = reservations.map((r) => {
      const type = r.reserved_for_type as ReservationRefType;
      const ref = refs.get(`${type}:${r.reserved_for_id}`);
      return {
        id: r.id,
        product_id: r.product_id,
        product_variant_id: r.product_variant_id ?? null,
        variant_name:
          r.product_variants?.name || r.product_variants?.sku || null,
        location_id: r.location_id,
        location_name: r.inventory_locations?.name ?? null,
        quantity: r.quantity,
        created_at: r.created_at ?? null,
        expires_at: r.expires_at ?? null,
        reserved_for_type: type,
        reserved_for_id: r.reserved_for_id,
        reference_number: ref?.number ?? null,
        customer_name: type === 'order' ? (ref?.customer_name ?? null) : null,
      };
    });

    const references = new Set(
      rows.map((r) => `${r.reserved_for_type}:${r.reserved_for_id}`),
    );
    return {
      rows,
      summary: {
        total_quantity: rows.reduce((sum, r) => sum + r.quantity, 0),
        reservation_count: rows.length,
        reference_count: references.size,
        order_count: [...references].filter((k) => k.startsWith('order:'))
          .length,
      },
    };
  }

  /**
   * Releases exactly ONE active reservation of the current store. The stock
   * goes back to available; a later culmination of the order still deducts
   * it (`OrderStockCommitService` does not depend on the reservation).
   */
  async releaseReservation(reservation_id: number) {
    const current = await this.prisma.stock_reservations.findFirst({
      where: { id: reservation_id, status: 'active' },
      select: { reserved_for_type: true, reserved_for_id: true },
    });
    if (!current) {
      throw new VendixHttpException(ErrorCodes.INV_RESERVATION_FIND_001);
    }
    // Only `order` rows: an order culmination deducts stock on its own
    // (`OrderStockCommitService`). Layaway / transfer / dispatch flows deduct
    // FROM their active reservations, so releasing one here would make that
    // delivery skip the deduction. Those stay on their own document
    // (decision 12C: never released from the product).
    if (current.reserved_for_type !== PRODUCT_RELEASABLE_RESERVATION_TYPE) {
      throw new VendixHttpException(ErrorCodes.INV_RESERVATION_RELEASE_001);
    }
    const released =
      await this.stockLevelManager.releaseReservationById(reservation_id);
    if (!released) {
      throw new VendixHttpException(ErrorCodes.INV_RESERVATION_FIND_001);
    }
    // Who released which order's protection, and when (audit_logs row;
    // AuditService.log never throws).
    const context = RequestContextService.getContext();
    await this.auditService.log({
      userId: context?.user_id,
      storeId: context?.store_id,
      action: 'inventory.reservation.released',
      resource: 'stock_reservations',
      resourceId: released.id,
      oldValues: { status: 'active' },
      newValues: { status: 'cancelled' },
      metadata: {
        reserved_for_type: current.reserved_for_type,
        reserved_for_id: current.reserved_for_id,
        product_id: released.product_id,
        product_variant_id: released.product_variant_id,
        location_id: released.location_id,
        quantity: released.quantity,
      },
    });
    return released;
  }

  /** One grouped query per reference type (no N+1). */
  private async resolveReferences(
    idsByType: Map<ReservationRefType, Set<number>>,
  ): Promise<Map<string, RefInfo>> {
    const out = new Map<string, RefInfo>();
    const ids = (type: ReservationRefType) => [...(idsByType.get(type) ?? [])];
    const tasks: Promise<void>[] = [];

    if (ids('order').length) {
      tasks.push(
        this.prisma.orders
          .findMany({
            where: { id: { in: ids('order') } },
            select: {
              id: true,
              order_number: true,
              customer_alias: true,
              users: { select: { first_name: true, last_name: true } },
            },
          })
          .then((orders) => {
            for (const o of orders) {
              const fullName = o.users
                ? `${o.users.first_name ?? ''} ${o.users.last_name ?? ''}`.trim()
                : '';
              out.set(`order:${o.id}`, {
                number: o.order_number,
                customer_name: fullName || o.customer_alias || null,
              });
            }
          }),
      );
    }
    if (ids('layaway').length) {
      tasks.push(
        this.prisma.layaway_plans
          .findMany({
            where: { id: { in: ids('layaway') } },
            select: { id: true, plan_number: true },
          })
          .then((plans) => {
            for (const p of plans) {
              out.set(`layaway:${p.id}`, {
                number: p.plan_number,
                customer_name: null,
              });
            }
          }),
      );
    }
    if (ids('transfer').length) {
      tasks.push(
        this.prisma.stock_transfers
          .findMany({
            where: { id: { in: ids('transfer') } },
            select: { id: true, transfer_number: true },
          })
          .then((transfers) => {
            for (const t of transfers) {
              out.set(`transfer:${t.id}`, {
                number: t.transfer_number,
                customer_name: null,
              });
            }
          }),
      );
    }
    if (ids('dispatch_note').length) {
      tasks.push(
        this.prisma.dispatch_notes
          .findMany({
            where: { id: { in: ids('dispatch_note') } },
            select: { id: true, dispatch_number: true },
          })
          .then((notes) => {
            for (const n of notes) {
              out.set(`dispatch_note:${n.id}`, {
                number: n.dispatch_number,
                customer_name: null,
              });
            }
          }),
      );
    }
    // `adjustment` rows keep `#<id>` as reference (no business number).

    await Promise.all(tasks);
    return out;
  }
}
