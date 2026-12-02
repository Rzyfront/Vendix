import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { ServiceAllocationCoordinator } from './service-allocation-coordinator.service';

/**
 * QUI-1089 — schedule of a service line, configured in the POS cart and sent
 * with the order (same shape as the editor's `booking` block, C.4).
 */
export interface OrderLineBookingBlock {
  station_id?: number | null;
  provider_id?: number | null;
  date?: string;
  start_time?: string;
  end_time?: string;
  notes?: string | null;
  service_location_type?: 'shop' | 'home';
}

export interface OrderLineBookingInput {
  orderItemId: number;
  productId: number;
  productVariantId: number | null;
  booking: OrderLineBookingBlock;
}

/** States that still hold the provider's time. */
const PROVIDER_BUSY_STATES = [
  'pending',
  'confirmed',
  'in_progress',
  'arriving',
  'attending',
] as const;

/**
 * QUI-1089 — creates the bookings of an order's service lines INSIDE the
 * transaction that persists those lines (POS checkout `POST /payments/pos`
 * and `PUT /orders/:id/items`; the editor uses the same rule). Any failure
 * (missing data, station or provider taken) throws, so the caller's
 * transaction rolls back the order, its lines and every booking together.
 */
@Injectable()
export class OrderLineBookingsService {
  constructor(private readonly allocationCoordinator: ServiceAllocationCoordinator) {}

  /** Checks the fields every line booking needs, before any write. */
  assertBlock(booking: OrderLineBookingBlock, productId: number | null | undefined): void {
    if (!booking.date || !booking.start_time || !booking.end_time) {
      throw new VendixHttpException(
        ErrorCodes.POS_BOOKING_INVALID,
        'El servicio requiere fecha, hora de inicio y hora de fin.',
        { stage: 'booking_validation', product_id: productId ?? null },
      );
    }
  }

  /** `bookings.customer_id` is NOT NULL: scheduling needs a customer. */
  assertCustomer(customerId: number | null | undefined, hasBookings: boolean): void {
    if (hasBookings && !customerId) {
      throw new VendixHttpException(
        ErrorCodes.POS_BOOKING_REQUIRES_CUSTOMER,
        'Para agendar un servicio la orden requiere un cliente asignado.',
        { stage: 'booking_validation' },
      );
    }
  }

  async createForOrder(
    tx: Prisma.TransactionClient,
    input: {
      storeId: number;
      orderId: number;
      customerId: number | null | undefined;
      lines: OrderLineBookingInput[];
    },
  ): Promise<number[]> {
    if (input.lines.length === 0) return [];
    this.assertCustomer(input.customerId, true);
    const ids: number[] = [];
    for (const line of input.lines) {
      ids.push(await this.createOne(tx, { ...input, customerId: input.customerId!, line }));
    }
    return ids;
  }

  async createOne(
    tx: Prisma.TransactionClient,
    input: { storeId: number; orderId: number; customerId: number; line: OrderLineBookingInput },
  ): Promise<number> {
    const { storeId, orderId, customerId, line } = input;
    const b = line.booking;
    this.assertBlock(b, line.productId);
    const product = await tx.products.findFirst({
      where: { id: line.productId, store_id: storeId },
      select: { requires_station: true },
    });
    if (!product) throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
    if (product.requires_station && !b.station_id) {
      throw new VendixHttpException(ErrorCodes.STATION_012);
    }
    if (!product.requires_station && b.provider_id) {
      await this.assertProviderFree(tx, storeId, b);
    }

    const created = await tx.bookings.create({
      data: {
        store_id: storeId,
        customer_id: customerId,
        product_id: line.productId,
        product_variant_id: line.productVariantId ?? null,
        order_id: orderId,
        cart_item_id: `oi-${line.orderItemId}`,
        provider_id: b.provider_id ?? null,
        date: new Date(b.date!),
        start_time: b.start_time!,
        end_time: b.end_time!,
        notes: b.notes ?? null,
        service_location_type: b.service_location_type ?? 'shop',
        channel: 'pos',
        status: 'confirmed',
        booking_number: await this.nextBookingNumber(tx, storeId, b.date!),
      },
      select: { id: true },
    });
    if (product.requires_station) {
      // Throws STATION_008 when the station was taken meanwhile.
      await this.allocationCoordinator.allocateBooking(tx, {
        storeId,
        bookingId: created.id,
        productId: line.productId,
        productVariantId: line.productVariantId ?? null,
        stationId: b.station_id!,
        providerId: b.provider_id ?? null,
        date: b.date!,
        startTime: b.start_time!,
        endTime: b.end_time!,
        excludeBookingId: created.id,
      });
    }
    return created.id;
  }

  /**
   * The professional may have been booked between scheduling and charging.
   * Same-day slots only; an overnight slot is left to the scheduler.
   */
  private async assertProviderFree(
    tx: Prisma.TransactionClient,
    storeId: number,
    b: OrderLineBookingBlock,
  ): Promise<void> {
    if (!(b.start_time! < b.end_time!)) return;
    const taken = await tx.bookings.findFirst({
      where: {
        store_id: storeId,
        provider_id: b.provider_id!,
        date: new Date(b.date!),
        status: { in: [...PROVIDER_BUSY_STATES] },
        start_time: { lt: b.end_time! },
        end_time: { gt: b.start_time! },
      },
      select: { id: true },
    });
    if (taken) {
      throw new VendixHttpException(
        ErrorCodes.POS_BOOKING_SLOT_TAKEN,
        'El profesional ya tiene una cita en ese horario. Elige otro horario.',
        { stage: 'booking_create', date: b.date, start_time: b.start_time },
      );
    }
  }

  /** Per-day `BKG-YYYYMMDD-NNNN`, same format as the reservations module. */
  private async nextBookingNumber(
    tx: Prisma.TransactionClient,
    storeId: number,
    date: string,
  ): Promise<string> {
    const target = new Date(date);
    const prefix = `BKG-${target.getUTCFullYear()}${String(target.getUTCMonth() + 1).padStart(2, '0')}${String(target.getUTCDate()).padStart(2, '0')}-`;
    const last = await tx.bookings.findFirst({
      where: { store_id: storeId, booking_number: { startsWith: prefix } },
      orderBy: { booking_number: 'desc' },
      select: { booking_number: true },
    });
    const sequence = last ? parseInt(last.booking_number.slice(-4), 10) + 1 : 1;
    return `${prefix}${String(sequence).padStart(4, '0')}`;
  }
}

/**
 * Pairs every submitted line that carries a `booking` with the order row
 * created for it. Rows of the same product/variant are paired in creation
 * order (ascending id), so two identical services keep one booking each.
 */
export function matchLineBookingsToOrderItems(
  lines: ReadonlyArray<{
    product_id?: number | null;
    product_variant_id?: number | null;
    booking?: OrderLineBookingBlock | null;
  }>,
  orderItems: ReadonlyArray<{
    id: number;
    product_id: number | null;
    product_variant_id: number | null;
  }>,
): OrderLineBookingInput[] {
  const keyOf = (productId: number | null | undefined, variantId: number | null | undefined) =>
    `${productId ?? 'null'}:${variantId ?? 'null'}`;
  const rowsByKey = new Map<string, number[]>();
  for (const row of [...orderItems].sort((a, b) => a.id - b.id)) {
    const key = keyOf(row.product_id, row.product_variant_id);
    rowsByKey.set(key, [...(rowsByKey.get(key) ?? []), row.id]);
  }
  const seenByKey = new Map<string, number>();
  const result: OrderLineBookingInput[] = [];
  for (const line of lines) {
    const key = keyOf(line.product_id, line.product_variant_id);
    const seen = seenByKey.get(key) ?? 0;
    seenByKey.set(key, seen + 1);
    if (!line.booking) continue;
    const orderItemId = rowsByKey.get(key)?.[seen];
    if (orderItemId == null || !line.product_id) {
      throw new VendixHttpException(
        ErrorCodes.POS_BOOKING_INVALID,
        'No se encontró la línea del servicio agendado en la orden.',
        { stage: 'booking_create', product_id: line.product_id ?? null },
      );
    }
    result.push({
      orderItemId,
      productId: line.product_id,
      productVariantId: line.product_variant_id ?? null,
      booking: line.booking,
    });
  }
  return result;
}
