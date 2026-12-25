/**
 * QUI-1386 — el único criterio de orden de las mesas.
 *
 * Primero la zona; dentro de ella, el orden guardado con «Reordenar mesas» y,
 * sin él, el número (Mesa 2 antes que Mesa 10). PostgreSQL ordena `name` como
 * texto, así que ninguna consulta debe ordenar mesas con `orderBy`: toda lista
 * pasa por `sortTables`.
 */
export interface OrderableTable {
  id: number;
  name: string;
  zone?: string | null;
  sort_order?: number | null;
}

const collator = new Intl.Collator('es', { numeric: true, sensitivity: 'base' });

/** «Mesa-2», «Mesa  2» y «Mesa2» se comparan igual; «A10» va después de «A2». */
function nameKey(name: string): string {
  return name
    .replace(/[\s\-_./]+/g, ' ')
    .replace(/(\p{L})(?=\d)/gu, '$1 ')
    .trim();
}

/** El texto antes del primer número: «Mesa 12» y «Mesa 3B» son de la familia «Mesa». */
function family(name: string): string {
  return nameKey(name).split(/\d/, 1)[0].trim();
}

/** Zona sin espacios sobrantes; vacía = sin zona. */
export function tableZoneKey(zone: string | null | undefined): string | null {
  return zone?.trim() || null;
}

/** Por número: Mesa 2 < Mesa 10, A2 < A10, Mesa 05 = 5. */
export function compareTableNames(
  a: OrderableTable,
  b: OrderableTable,
): number {
  return collator.compare(nameKey(a.name), nameKey(b.name)) || a.id - b.id;
}

/**
 * Lugar de una mesa sin orden guardado dentro de una lista ya ordenada: donde
 * menos se cruza con las de su mismo nombre base (o con todas, si no hay). Así
 * Mesa 4 cae después de Mesa 3 aunque el equipo haya puesto «VIP» de primera.
 */
function insertionIndex<T extends OrderableTable>(ordered: T[], table: T): number {
  const own = family(table.name);
  const sameFamily = ordered.map(
    (other) => collator.compare(family(other.name), own) === 0,
  );
  const all = !sameFamily.includes(true);
  // +1: va antes que la nueva; -1: va después; 0: no cuenta.
  const side = ordered.map((other, i) =>
    all || sameFamily[i] ? (compareTableNames(other, table) < 0 ? 1 : -1) : 0,
  );
  let cost = side.filter((value) => value === 1).length;
  let best = cost;
  let first = 0;
  let last = 0;
  side.forEach((value, i) => {
    cost -= value;
    if (cost < best) {
      best = cost;
      first = last = i + 1;
    } else if (cost === best) {
      last = i + 1;
    }
  });
  // Junto a su familia: pegada a la anterior o, si es la primera, a la siguiente.
  return first === 0 ? last : first;
}

function sortZone<T extends OrderableTable>(tables: T[]): T[] {
  const byNumber = [...tables].sort(compareTableNames);
  const ordered = byNumber
    .filter((table) => table.sort_order != null)
    .sort((a, b) => Number(a.sort_order) - Number(b.sort_order));
  if (ordered.length === 0) return byNumber;
  for (const table of byNumber) {
    if (table.sort_order == null) {
      ordered.splice(insertionIndex(ordered, table), 0, table);
    }
  }
  return ordered;
}

/** Agrupa por zona (en orden; «sin zona» al final), con sus mesas ordenadas. */
export function groupTablesByZone<T extends OrderableTable>(
  tables: readonly T[],
): Array<{ zone: string | null; tables: T[] }> {
  const zones = new Map<string | null, T[]>();
  for (const table of tables) {
    const zone = tableZoneKey(table.zone);
    const group = zones.get(zone);
    if (group) group.push(table);
    else zones.set(zone, [table]);
  }
  return [...zones]
    .sort(([a], [b]) => {
      if (a === null || b === null) return Number(a === null) - Number(b === null);
      return collator.compare(a, b) || (a < b ? -1 : 1);
    })
    .map(([zone, group]) => ({ zone, tables: sortZone(group) }));
}

/** Todas las mesas de la tienda, en el orden en que se muestran. */
export function sortTables<T extends OrderableTable>(tables: readonly T[]): T[] {
  return groupTablesByZone(tables).flatMap((group) => group.tables);
}
