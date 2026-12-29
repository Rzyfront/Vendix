import { isDeepStrictEqual } from 'node:util';
import type {
  PrintColumnDefinition,
  PrintFormatDefinition,
  PrintSectionDefinition,
  PrintStylesDefinition,
} from '../interfaces/print-format.interface';

/**
 * QUI-1443 · Qué comandas usan el diseño nuevo.
 *
 * La plantilla de fábrica marca su bloque de platos con `layout: 'sheet'`. Lo
 * que una tienda personalizó antes no trae la marca y se sigue armando sobre la
 * comanda anterior (la que está aquí): no cambia nada de lo que imprime. Elegir
 * solo el papel, las copias o la impresión automática no es personalizar.
 */
export const CLASSIC_KITCHEN_SECTIONS: PrintSectionDefinition[] = [
  { id: 'sec_header', type: 'header', title: 'Encabezado Comanda', enabled: true, order: 1 },
  { id: 'sec_table_info', type: 'table_info', title: 'Mesa, Mesero y Turno', enabled: true, order: 2 },
  { id: 'sec_items', type: 'kitchen_items', title: 'Platos y Modificadores', enabled: true, order: 3, show_sku: false },
  { id: 'sec_notes', type: 'custom_notes', title: 'Observaciones de Cocina', enabled: true, order: 4 },
];

const CLASSIC_COLUMNS: PrintColumnDefinition[] = [
  { id: 'col_qty', key: 'quantity', label: 'Cant.', enabled: true, width_percent: 25, align: 'center', format: 'number' },
  { id: 'col_desc', key: 'product_name', label: 'Plato / Preparación', enabled: true, width_percent: 75, align: 'left', format: 'text' },
];

const CLASSIC_STYLES: PrintStylesDefinition = {
  font_family: 'Arial, Helvetica, sans-serif',
  font_size_base_pt: 11,
  primary_color: '#000000',
  header_alignment: 'center',
  compact_mode: true,
};

/** Lo que cambia el diseño; `paper`, `v` y `show_item_values` no. */
const DESIGN_KEYS = ['sections', 'columns', 'styles', 'logo', 'company_block', 'tokens', 'custom_template'] as const;

type Sections = ReadonlyArray<{ layout?: string }> | undefined;

export const usesKitchenSheet = (definition: { sections?: Sections }): boolean =>
  (definition.sections ?? []).some((section) => section?.layout === 'sheet');

const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || value === '' || (typeof value === 'object' && Object.keys(value).length === 0);

/** Sin los vacíos ni el título (solo se ve en el editor): así se comparan dos diseños. */
const clean = (value: Record<string, any>): Record<string, any> =>
  Object.fromEntries(Object.entries(value).filter(([key, v]) => key !== 'title' && !isEmpty(v)));

const cleanById = (rows: unknown): Record<string, any>[] =>
  (Array.isArray(rows) ? rows : [])
    .map((row) => clean(row ?? {}))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));

const same = (saved: unknown, factory: object[]): boolean =>
  isDeepStrictEqual(cleanById(saved), cleanById(factory));

/** El editor guarda la comanda completa aunque solo se haya cambiado el papel. */
function isUntouchedClassic(overrides: Record<string, any>): boolean {
  return (
    same(overrides.sections, CLASSIC_KITCHEN_SECTIONS) &&
    (isEmpty(overrides.columns) || same(overrides.columns, CLASSIC_COLUMNS)) &&
    (isEmpty(overrides.styles) || isDeepStrictEqual(clean(overrides.styles), clean(CLASSIC_STYLES))) &&
    (['logo', 'company_block', 'tokens', 'custom_template'] as const).every((key) => isEmpty(overrides[key]))
  );
}

/**
 * Base y cambios con los que se arma la comanda de una tienda. Cualquier otro
 * formato, o una base sin la marca, vuelve tal cual.
 */
export function resolveKitchenSheetMerge(
  base: PrintFormatDefinition,
  overrides: Record<string, any>,
): { base: PrintFormatDefinition; overrides: Record<string, any> } {
  if (!usesKitchenSheet(base) || usesKitchenSheet(overrides)) return { base, overrides };
  if (DESIGN_KEYS.every((key) => isEmpty(overrides[key]))) return { base, overrides };
  if (isUntouchedClassic(overrides)) {
    return {
      base,
      overrides: {
        v: overrides.v,
        ...(overrides.paper ? { paper: overrides.paper } : {}),
        ...('show_item_values' in overrides ? { show_item_values: overrides.show_item_values } : {}),
      },
    };
  }
  return { base: { ...base, sections: CLASSIC_KITCHEN_SECTIONS }, overrides };
}
