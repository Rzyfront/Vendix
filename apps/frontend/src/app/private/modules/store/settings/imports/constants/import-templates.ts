import { importMovementEnabled } from '../../../../../../shared/constants/import-decisions';
import {
  type ImportTargetKey,
  type MovementKind,
  importTargetEnabled,
} from '../../../../../../shared/constants/imports-contract';
import { IMPORT_TEMPLATE_LABELS } from './copy/common';

/**
 * «Descargar plantilla» of the importer (ODD §2.4, §14.4): each entry points to
 * the template of the module's «Carga con plantilla» of today, so the person
 * can fill the same file both ways. A target without a template of its own
 * does not show the link.
 */
export interface ImportTemplateEntry {
  /** Module the template belongs to (also the `context` that downloads it directly). */
  target: ImportTargetKey;
  /** Movement the template is for, when the scope can turn it off on its own. */
  movement?: MovementKind;
  /** Key of `IMPORT_TEMPLATE_LABELS`. */
  label_key: ImportTemplateLabelKey;
  /** Relative to `environment.apiUrl`, without a leading slash. */
  path: string;
  params?: Readonly<Record<string, string>>;
  /** Name of the downloaded file. */
  file_name: string;
}

export { IMPORT_TEMPLATE_LABELS };

export type ImportTemplateLabelKey = keyof typeof IMPORT_TEMPLATE_LABELS;

export const IMPORT_TEMPLATES: readonly ImportTemplateEntry[] = [
  {
    target: 'products',
    label_key: 'products',
    path: 'store/products/bulk/template/download',
    params: { type: 'products' },
    file_name: 'plantilla-productos.xlsx',
  },
  {
    target: 'services',
    label_key: 'services',
    path: 'store/products/bulk/template/download',
    params: { type: 'services' },
    file_name: 'plantilla-servicios.xlsx',
  },
  {
    target: 'customers',
    label_key: 'customers',
    path: 'store/customers/bulk/template/download',
    file_name: 'plantilla-clientes.xlsx',
  },
  {
    target: 'employees',
    label_key: 'employees',
    path: 'store/payroll/employees/bulk/template/download',
    file_name: 'plantilla-empleados.xlsx',
  },
  {
    target: 'inventory_adjustments',
    // It changes the stock of products the store already has.
    movement: 'stock_adjustment',
    label_key: 'inventory_adjustments',
    path: 'store/inventory/adjustments/bulk/template/download',
    params: { mode: 'example' },
    file_name: 'plantilla-ajustes-inventario.xlsx',
  },
];

/** Templates whose data the importer loads today (`IMPORT_ENABLED_SCOPE`). */
export const importEnabledTemplates = (): readonly ImportTemplateEntry[] =>
  IMPORT_TEMPLATES.filter(
    (entry) => importTargetEnabled(entry.target) && (!entry.movement || importMovementEnabled(entry.movement)),
  );

/** Template of a module, or `null` when it has none or its load is still off. */
export const importTemplateFor = (target: ImportTargetKey | null | undefined): ImportTemplateEntry | null =>
  (target && importEnabledTemplates().find((entry) => entry.target === target)) || null;
