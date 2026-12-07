import { BadRequestException } from '@nestjs/common';

/** Minimal client: a Prisma transaction or a scoped service. */
interface ComboRestockClient {
  inventory_transactions: {
    count(args: {
      where: {
        order_item_id: number;
        product_id: { not: number };
        quantity_change: { lt: number };
      };
    }): Promise<number>;
  };
}

/**
 * QUI-432 — a combo sold outside a restaurant deducts the products it includes
 * (stock movements of OTHER products tagged with the combo's order item), not
 * its own stock. Returning those components to stock is not supported yet
 * (phase F4): restocking the combo line would only touch the combo, whose own
 * stock never moved, so the operator would see «reingresado» while nothing
 * returned. Until then, a restock of such a line is rejected with a clear
 * message; write-off / no return keep working.
 */
export async function assertComboRestockSupported(
  client: ComboRestockClient,
  orderItem: {
    id: number;
    product_id: number | null;
    product_name?: string | null;
    products?: { is_combo?: boolean | null } | null;
  },
): Promise<void> {
  if (orderItem.products?.is_combo !== true || orderItem.product_id == null) {
    return;
  }
  const componentMoves = await client.inventory_transactions.count({
    where: {
      order_item_id: orderItem.id,
      product_id: { not: orderItem.product_id },
      quantity_change: { lt: 0 },
    },
  });
  if (componentMoves > 0) {
    throw new BadRequestException(
      `El combo «${orderItem.product_name ?? orderItem.product_id}» descontó sus productos incluidos: ` +
        'todavía no se pueden reingresar al stock desde aquí. Elige darlo de baja o no devolverlo al inventario ' +
        'y ajusta el inventario de sus productos si vuelven a la tienda.',
    );
  }
}
