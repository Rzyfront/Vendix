import type { TaxesService } from '../../taxes/taxes.service';

/**
 * QUI-1396 — lecturas y escrituras de las líneas de una venta del POS, juntas.
 *
 * Una venta de N productos hacía por cada línea la lectura del producto, la de
 * sus impuestos (tres consultas) y tres escrituras. Aquí se leen y se guardan
 * todas a la vez, dentro de la misma transacción y con los mismos filtros de
 * tienda. Una venta de una sola línea sigue por el camino de siempre.
 */

export const POS_LINE_PRODUCT_SELECT = {
  id: true,
  name: true,
  sku: true,
  base_price: true,
  is_on_sale: true,
  sale_price: true,
  product_type: true,
  allow_pos_price_override: true,
  // `cost_price` viaja con el producto que esta función ya carga: pedirlo
  // aquí evita el round-trip extra que hacía `resolveCostPrice` dentro de
  // la transacción del cobro (causa del P2028).
  cost_price: true,
  // QUI-648 — a cuántas unidades de stock corresponde `base_price`. Sale
  // de la misma lectura que ya valida que el producto es de esta tienda:
  // la escala NO puede venir del cliente, es del catálogo.
  price_unit_quantity: true,
  // Station rentals priced by time: the expected catalog price is the
  // quote stored on the booking, not the "from" base price.
  rental_pricing_mode: true,
  // QUI-1090 (S7): un servicio por hora cobra precio × horas, igual que
  // ecommerce y reservas (`resolveServicePriceFactor`).
  service_pricing_type: true,
  service_duration_minutes: true,
  // A package is a plan only when it is booked (and not a station_rate rental).
  requires_booking: true,
  requires_station: true,
} as const;

export const POS_LINE_VARIANT_SELECT = {
  id: true,
  sku: true,
  price_override: true,
  is_on_sale: true,
  sale_price: true,
  // Idem: el costo de la variante sale de la misma lectura que ya
  // valida su pertenencia al producto.
  cost_price: true,
  service_pricing_type: true,
  service_duration_minutes: true,
} as const;

type TaxAssignments = Awaited<
  ReturnType<TaxesService['loadProductTaxAssignments']>
>;

export interface PosLineCatalog {
  products: Map<number, any>;
  /** Llave `producto:variante`: la variante solo vale con su producto. */
  variants: Map<string, any>;
  taxes: TaxAssignments;
}

/** `null` cuando no hay nada que juntar (menos de dos productos distintos). */
export async function loadPosLineCatalog(
  tx: any,
  taxesService: Pick<TaxesService, 'loadProductTaxAssignments'>,
  storeId: number,
  items: Array<{
    product_id?: number | null;
    product_variant_id?: number | null;
    item_type?: string | null;
  }>,
): Promise<PosLineCatalog | null> {
  const lines = items.filter(
    (item) => item.item_type !== 'custom' && item.product_id,
  );
  const productIds = [...new Set(lines.map((item) => item.product_id as number))];
  if (productIds.length < 2) return null;
  const variantIds = [
    ...new Set(
      lines
        .map((item) => item.product_variant_id)
        .filter((id): id is number => !!id),
    ),
  ];

  const products: any[] = await tx.products.findMany({
    where: { id: { in: productIds }, store_id: storeId },
    select: POS_LINE_PRODUCT_SELECT,
  });
  const variants: any[] = variantIds.length
    ? await tx.product_variants.findMany({
        where: { id: { in: variantIds }, product_id: { in: productIds } },
        select: { ...POS_LINE_VARIANT_SELECT, product_id: true },
      })
    : [];
  const taxes = await taxesService.loadProductTaxAssignments(productIds, {
    client: tx,
    store_id: storeId,
  });
  return {
    products: new Map(products.map((row) => [row.id, row])),
    variants: new Map(
      variants.map((row) => [`${row.product_id}:${row.id}`, row]),
    ),
    taxes,
  };
}

/**
 * Crea la orden con sus líneas, impuestos y adiciones. `data` es el mismo
 * `create` anidado de siempre; con dos líneas o más se escribe por tablas.
 */
export async function createPosOrderWithLines(tx: any, data: any): Promise<any> {
  const sold: any[] = data.order_items?.create ?? [];
  if (sold.length < 2) {
    return tx.orders.create({
      data,
      include: { order_items: true, stores: true },
    });
  }

  // El `create` anidado guarda primero, en su orden, las líneas que no conectan
  // nada (productos personalizados) y después las demás, la última primero. Así
  // salen hoy en el recibo y en el detalle (van por id): se conserva ese orden.
  // Los impuestos y adiciones de cada línea sí van en su orden.
  const connects = (line: any): boolean =>
    !!(line.products || line.product_variants || line.applied_price_tier);
  const lines = [
    ...sold.filter((line) => !connects(line)),
    ...sold.filter(connects).reverse(),
  ];
  const { order_items: _lines, ...header } = data;
  const order = await tx.orders.create({
    data: header,
    include: { stores: true },
  });

  const rows = lines.map(
    ({
      order_item_taxes: _taxes,
      order_item_options: _options,
      products,
      product_variants,
      applied_price_tier,
      ...line
    }) => ({
      ...line,
      order_id: order.id,
      product_id: products?.connect.id ?? null,
      product_variant_id: product_variants?.connect.id ?? null,
      applied_price_tier_id: applied_price_tier?.connect.id ?? null,
    }),
  );
  // Los ids se asignan en el orden de inserción: ascendentes casan con `lines`.
  const created: Array<{ id: number }> = (
    await tx.order_items.createManyAndReturn({ data: rows })
  ).sort((a: { id: number }, b: { id: number }) => a.id - b.id);

  const taxes = lines.flatMap((line, index) =>
    (line.order_item_taxes?.create ?? []).map((tax: any) => ({
      ...tax,
      order_item_id: created[index].id,
    })),
  );
  if (taxes.length > 0) await tx.order_item_taxes.createMany({ data: taxes });

  const options = lines.flatMap((line, index) =>
    (line.order_item_options?.create ?? []).map((option: any) => ({
      ...option,
      order_item_id: created[index].id,
    })),
  );
  if (options.length > 0) await tx.order_item_options.createMany({ data: options });

  return { ...order, order_items: created };
}
