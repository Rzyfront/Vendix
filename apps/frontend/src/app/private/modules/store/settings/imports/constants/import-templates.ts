import type { ImportTargetKey } from '../../../../../../shared/constants/imports-contract';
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
    label_key: 'inventory_adjustments',
    path: 'store/inventory/adjustments/bulk/template/download',
    params: { mode: 'example' },
    file_name: 'plantilla-ajustes-inventario.xlsx',
  },
];

/** Template of a module, or `null` when it has none. */
export const importTemplateFor = (target: ImportTargetKey | null | undefined): ImportTemplateEntry | null =>
  (target && IMPORT_TEMPLATES.find((entry) => entry.target === target)) || null;
