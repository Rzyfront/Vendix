/**
 * QUI-1274 — ÚNICO lugar que interpreta la columna «Tipo» de los archivos de
 * productos. Análisis, carga, exportación e importador usan estas funciones; el
 * frontend solo recibe el código ya resuelto y le pone etiqueta.
 */
export const BULK_PRODUCT_TYPES = ['physical', 'prepared', 'service'] as const;

export type BulkProductType = (typeof BULK_PRODUCT_TYPES)[number];

/** Texto que la plantilla y la exportación escriben en «Tipo». */
export const PRODUCT_TYPE_CELL_LABELS: Record<BulkProductType, string> = {
  physical: 'físico',
  prepared: 'preparado',
  service: 'servicio',
};

/**
 * Escrituras aceptadas, ya sin tildes ni mayúsculas: los valores de la
 * plantilla, los códigos internos y las etiquetas que muestra la pantalla.
 */
const PRODUCT_TYPE_ALIASES: Record<string, BulkProductType> = {
  fisico: 'physical',
  physical: 'physical',
  producto: 'physical',
  'producto fisico': 'physical',
  servicio: 'service',
  service: 'service',
  preparado: 'prepared',
  prepared: 'prepared',
  plato: 'prepared',
  'plato preparado': 'prepared',
};

/** Texto comparable: sin tildes, sin mayúsculas y con espacios simples. */
export function normalizeCellText(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ');
}

/** Valor interno de una celda que pide quitar el dato. */
export const CELL_NULL_MARKER = '__NULL__';

/** «NULL», «-» y «--»: la celda pide quitar el dato. */
export function isNullCellText(text: string): boolean {
  return text.toUpperCase() === 'NULL' || text === '-' || text === '--';
}

/** Sí/no escrito en una celda; `null` = texto que no es ninguno de los dos. */
export function parseBooleanCell(value: unknown): boolean | null {
  const text = normalizeCellText(value);
  if (
    ['si', 'yes', 'true', 'verdadero', '1', 'activo', 'active', 'x'].includes(
      text,
    )
  ) {
    return true;
  }
  if (
    [
      'no',
      'false',
      'falso',
      '0',
      'inactivo',
      'inactive',
      'deshabilitado',
      'disabled',
    ].includes(text)
  ) {
    return false;
  }
  return null;
}

/** `undefined` = celda vacía; `null` = texto que no es un tipo conocido. */
export function parseProductTypeCell(
  value: unknown,
): BulkProductType | null | undefined {
  const text = normalizeCellText(value);
  if (!text) return undefined;
  return Object.prototype.hasOwnProperty.call(PRODUCT_TYPE_ALIASES, text)
    ? PRODUCT_TYPE_ALIASES[text]
    : null;
}

export function unknownProductTypeMessage(value: unknown): string {
  return `El tipo «${String(value).trim()}» no existe. Usa físico, servicio o preparado (los platos preparados son solo para tiendas de restaurante).`;
}
