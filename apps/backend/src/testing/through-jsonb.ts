/**
 * Lo que devuelve una columna JSONB de Postgres: las claves vuelven ordenadas
 * por largo y luego por bytes, no como se guardaron.
 */
export function throughJsonb<T>(value: T): T {
  const order = (entry: any): any => {
    if (Array.isArray(entry)) return entry.map(order);
    if (!entry || typeof entry !== 'object') return entry;
    return Object.fromEntries(
      Object.keys(entry)
        .sort((a, b) => a.length - b.length || (a < b ? -1 : 1))
        .map((key) => [key, order(entry[key])]),
    );
  };
  return order(JSON.parse(JSON.stringify(value)));
}
