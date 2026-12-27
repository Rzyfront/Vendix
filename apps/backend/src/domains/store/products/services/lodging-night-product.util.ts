/**
 * Hotelería (H0.2): el producto «Noche – {tipo}» es de su tipo de habitación.
 * Su nombre, su tipo y su estado cambian solo desde Hotelería; el precio y los
 * impuestos sí se editan en el producto, porque el tipo de habitación los lee
 * de ahí. Una sola regla para la edición del producto y para el importador.
 */
export const lodgingNightProductMessage = (unitTypeName: string): string =>
  `Este servicio pertenece al tipo de habitación "${unitTypeName}"; edítalo desde Hotelería`;

type LodgingLookupPrisma = {
  // Cualquier cliente Prisma (scoped o global, tx incluida).
  lodging_unit_types: { findMany: (args: any) => PromiseLike<unknown> };
};

/** Tipo de habitación al que pertenece cada producto, en una sola consulta. */
export async function lodgingUnitTypesOf(
  prisma: LodgingLookupPrisma,
  storeId: number,
  productIds: readonly number[],
): Promise<Map<number, string>> {
  const ids = [...new Set(productIds)];
  if (ids.length === 0) return new Map();
  const found = (await prisma.lodging_unit_types.findMany({
    where: { store_id: storeId, product_id: { in: ids } },
    select: { product_id: true, name: true },
  })) as { product_id: number | null; name: string }[];
  return new Map(
    found.flatMap(({ product_id, name }) => (product_id === null ? [] : [[product_id, name] as const])),
  );
}
