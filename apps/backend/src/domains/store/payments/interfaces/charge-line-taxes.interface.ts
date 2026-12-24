import type { Prisma } from '@prisma/client';

/** Impuesto ya calculado de una línea cobrada con `processPaymentWithOrder`. */
export interface ChargeLineTaxes {
  /** Precio unitario con impuesto. */
  final_unit_price: number;
  order_item_taxes: Prisma.order_item_taxesUncheckedCreateWithoutOrder_itemsInput[];
}
