import { ErrorCodes, VendixHttpException } from 'src/common/errors';

/**
 * QUI-1209 — registro único de los cambios de impuesto de un producto. El
 * formulario, el Excel y Vex terminan en `ProductsService.update`; la orden de
 * compra que cambia el impuesto de un producto existente lo escribe en su propia
 * transacción. Ambos comparan antes y después y dejan UNA fila en `audit_logs`
 * con el mismo formato: quién, cuándo, antes, después y por qué vía.
 */
export const PRODUCT_TAX_CHANGE_ACTION = 'PRODUCT_TAX_CHANGED';

export type ProductTaxChangeVia = 
  | 'manual'
  | 'excel'
  | 'vex'
  | 'compra'
  | 'revert';

/** Impuesto asignado a un producto, con el nombre que tenía al cambiarlo. */
export interface ProductTaxAssignmentState {
  tax_category_id: number;
  name: string | null;
  is_inclusive: boolean;
}

/** Todo lo que decide el impuesto de un producto. */
export interface ProductTaxState {
  assignments: ProductTaxAssignmentState[];
  iva_excluded: boolean;
  fiscal_category_code: string | null;
}

export interface ProductTaxChangeOptions {
  via: ProductTaxChangeVia;
  /** Agrupa los productos de una misma aprobación: se revierten juntos. */
  batch_id?: string | null;
  reason?: string | null;
  /** Con `via: 'revert'`: el lote que se está deshaciendo. */
  reverts_batch_id?: string | null;
  /** Lo que la persona vio al aprobar: si ya no es así, no se escribe nada. */
  expected?: ProductTaxState;
}

/** Igualdad por impuestos, no por nombres (renombrar un impuesto no es cambiarlo). */
export function sameProductTaxState(
  a: ProductTaxState,
  b: ProductTaxState,
): boolean {
  if (a.iva_excluded !== b.iva_excluded) return false;
  if ((a.fiscal_category_code ?? null) !== (b.fiscal_category_code ?? null)) {
    return false;
  }
  if (a.assignments.length !== b.assignments.length) return false;
  const flags = new Map(
    a.assignments.map((row) => [row.tax_category_id, row.is_inclusive]),
  );
  return b.assignments.every(
    (row) => flags.get(row.tax_category_id) === row.is_inclusive,
  );
}

export function productTaxConflict(): VendixHttpException {
  return new VendixHttpException(
    ErrorCodes.SYS_CONFLICT_001,
    'El impuesto de este producto cambió después de revisarlo. Vuelve a revisarlo antes de aplicar.',
  );
}

/** Texto corto del impuesto actual: «IVA 19 % (incluido en el precio)». */
export function describeProductTaxState(state: ProductTaxState): string {
  const parts = state.assignments.map(
    (row) =>
      `${row.name ?? `Impuesto ${row.tax_category_id}`} (${
        row.is_inclusive ? 'incluido en el precio' : 'se suma al precio'
      })`,
  );
  if (state.iva_excluded) parts.unshift('Excluido de IVA');
  return parts.length ? parts.join(' + ') : 'Sin impuesto';
}

/** `Json` de Prisma: copia plana, sin prototipos ni `undefined`. */
export function productTaxStateJson(state: ProductTaxState) {
  return {
    assignments: state.assignments.map((row) => ({
      tax_category_id: row.tax_category_id,
      name: row.name ?? null,
      is_inclusive: row.is_inclusive,
    })),
    iva_excluded: state.iva_excluded,
    fiscal_category_code: state.fiscal_category_code ?? null,
  };
}

/** Lee el estado guardado en una fila de `audit_logs`; `null` si no es legible. */
export function parseProductTaxState(value: unknown): ProductTaxState | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.assignments)) return null;
  const assignments: ProductTaxAssignmentState[] = [];
  for (const row of raw.assignments as Array<Record<string, unknown>>) {
    const id = Number(row?.tax_category_id);
    if (!Number.isInteger(id)) return null;
    assignments.push({
      tax_category_id: id,
      name: typeof row.name === 'string' ? row.name : null,
      is_inclusive: row.is_inclusive === true,
    });
  }
  return {
    assignments,
    iva_excluded: raw.iva_excluded === true,
    fiscal_category_code:
      typeof raw.fiscal_category_code === 'string'
        ? raw.fiscal_category_code
        : null,
  };
}
