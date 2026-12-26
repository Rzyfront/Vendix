/**
 * Texto impreso de `order_items.variant_attributes`. La columna guarda formas
 * distintas según el canal: texto normal, ese texto como cadena JSON
 * (`"Talla: M"`, con comillas) o el objeto/lista de atributos en JSON. Se
 * corrige al imprimir para que también salgan bien las ventas ya guardadas.
 */
export function printedVariantAttributes(raw: unknown): string | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  if (typeof raw === 'string') {
    if (!/^\s*["{[]/.test(raw)) return raw;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return raw;
    }
    return printedVariantAttributes(parsed);
  }
  if (typeof raw !== 'object') return String(raw);

  const pairs: Array<[unknown, unknown]> = Array.isArray(raw)
    ? raw.map((a) =>
        a !== null && typeof a === 'object'
          ? [a.attribute_name ?? a.name, a.attribute_value ?? a.value]
          : ['', a],
      )
    : Object.entries(raw);
  const text = pairs
    .map(([name, value]) => [String(name ?? '').trim(), String(value ?? '').trim()])
    .filter(([name, value]) => name || value)
    .map(([name, value]) => (name ? `${name}: ${value}` : value))
    .join(', ');
  return text || undefined;
}
