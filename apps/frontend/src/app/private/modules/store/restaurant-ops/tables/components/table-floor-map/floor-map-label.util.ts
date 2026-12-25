/** T98 — qué dice la franja de color de cada mesa. Funciones puras. */

export interface FloorLabel {
  /** Lo que va en grande: el número, el nombre corto o sus iniciales. */
  text: string;
  /** Ancho aproximado en «em», para que la letra quepa en la franja. */
  units: number;
  /** Nombre completo, si la franja no basta para saber qué mesa es. */
  name: string | null;
}

/** Hasta este ancho un nombre sin número se lee bien dentro de la franja. */
const MAX_UNITS = 3.4;
const MAX_INITIALS = 3;
/** «Mesa», «Mesa #», «Mesa N°»… no distinguen una mesa de otra. */
const TABLE_WORD = /^mesa(?!\p{L})[\s:._-]*(?:(?:#|n\s*[°º]|nro\.?|no?\.)\s*)?/iu;
const LINK_WORDS = new Set(['de', 'del', 'la', 'las', 'el', 'los', 'y']);

function unitsOf(text: string): number {
  return [...text].reduce((sum, char) => {
    if (/\p{Lu}/u.test(char)) return sum + (/[MWÑ]/u.test(char) ? 0.88 : 0.72);
    if (/[mw]/u.test(char)) return sum + 0.88;
    return sum + (/[\sfijlrt.,'-]/u.test(char) ? 0.4 : /\d/.test(char) ? 0.65 : 0.6);
  }, 0);
}

function initialsOf(name: string): string {
  const words = name.split(/[\s/·_-]+/u).filter((word) => /[\p{L}\p{N}]/u.test(word));
  const main = words.filter((word) => !LINK_WORDS.has(word.toLowerCase()));
  return (main.length > 0 ? main : words)
    .slice(0, MAX_INITIALS)
    .map((word) => [...word.replace(/^[^\p{L}\p{N}]+/u, '')][0].toUpperCase())
    .join('');
}

/** Nombre sin la palabra «Mesa»: dos mesas con el mismo se confunden. */
export function floorIdentityOf(name: string): string {
  const full = name.trim().replace(/\s+/g, ' ');
  return full.replace(TABLE_WORD, '') || full;
}

/**
 * «Mesa 12» → 12. Si el nombre dice algo más («Terraza 4»), va el número y el
 * nombre completo aparte. Sin número («Barra»), el nombre si cabe legible; si
 * no, sus iniciales y el nombre completo aparte.
 */
export function floorLabelOf(name: string): FloorLabel {
  const full = name.trim().replace(/\s+/g, ' ');
  const own = floorIdentityOf(name);
  const number = /\d+$/.exec(own)?.[0];
  if (number) {
    const units = unitsOf(number);
    return { text: number, units, name: own === number && units <= MAX_UNITS + 0.2 ? null : full };
  }
  const units = unitsOf(own);
  if (units <= MAX_UNITS) return { text: own, units: Math.max(units, 0.6), name: null };
  const initials = initialsOf(own) || [...own][0];
  return { text: initials, units: unitsOf(initials), name: full };
}
