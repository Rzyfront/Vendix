/**
 * Adiciones de una línea de pedido para mostrarlas debajo de su producto:
 * nombre y, si la hay, su nota. Sin precio: ya va incluido en el de la línea.
 */
export function orderItemAddonLabels(
  options: ReadonlyArray<{ option_name: string; note?: string | null }> | null | undefined,
): string[] {
  return (options ?? []).map((o) => {
    const note = o.note?.trim();
    return note ? `${o.option_name} (${note})` : o.option_name;
  });
}
