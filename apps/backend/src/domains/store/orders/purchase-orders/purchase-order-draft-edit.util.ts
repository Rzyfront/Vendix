/**
 * Edición puntual de un borrador de orden de compra (la usa Vex).
 *
 * `PurchaseOrdersService.update()` REEMPLAZA todas las líneas con las que
 * recibe: sirve a un formulario que siempre reenvía la orden completa. Quien
 * pide «súbele el arroz a 50 y agrégale 10 aceites» solo nombra dos líneas, y
 * reemplazar borraría las demás. Aquí las líneas pedidas se casan con las que
 * ya existen; las que no se nombran no se tocan, y lo dudoso se aparta con su
 * razón para que el resto sí pueda aprobarse.
 */

/** Tope de líneas por aprobación (decisión de Rafael, 23-dic-2026). */
export const DRAFT_EDIT_MAX_LINES = 100;

export interface DraftLineInput {
  line_id?: number;
  product_id?: number;
  product_variant_id?: number;
  /** `0` quita la línea de la orden. */
  quantity?: number;
  /** Costo unitario sin impuestos. */
  unit_price?: number;
  discount_percentage?: number;
  tax_rate?: number;
  notes?: string;
}

export interface DraftEditInput {
  supplier_id?: number;
  location_id?: number;
  expected_date?: string;
  payment_terms?: string;
  notes?: string;
  items?: DraftLineInput[];
}

export interface DraftExistingLine {
  id: number;
  product_id: number;
  product_variant_id: number | null;
}

export interface DraftSkippedLine {
  /** Lo que se nombró: producto, variante o línea. */
  item: string;
  reason: string;
}

export interface DraftHeaderChange {
  field: string;
  label: string;
  from: string | null;
  to: string;
}

export interface DraftLineSnapshot {
  quantity: number;
  unit_cost: number;
}

export interface DraftLineChange {
  kind: 'add' | 'update' | 'remove';
  line_id: number | null;
  product_id: number;
  name: string;
  before: DraftLineSnapshot | null;
  after: DraftLineSnapshot | null;
}

export interface DraftEditPlan {
  order_number: string;
  status: string;
  supplier: string | null;
  header: DraftHeaderChange[];
  lines: DraftLineChange[];
  /** Lo que se apartó y por qué. No impide aplicar el resto. */
  skipped: DraftSkippedLine[];
  total_before: number;
  total_after: number;
  warnings: string[];
  /** Impide aplicar cualquier cosa. */
  problem: string | null;
}

export type MatchedDraftLine<L extends DraftExistingLine> =
  | { kind: 'existing'; input: DraftLineInput; line: L }
  | { kind: 'new'; input: DraftLineInput & { product_id: number; quantity: number; unit_price: number } };

function describeInput(input: DraftLineInput): string {
  if (input.line_id !== undefined) return `línea #${input.line_id}`;
  return input.product_variant_id !== undefined
    ? `producto #${input.product_id ?? '?'}, variante #${input.product_variant_id}`
    : `producto #${input.product_id ?? '?'}`;
}

/** Razón por la que los números pedidos no sirven, o `null`. */
function invalidNumbers(input: DraftLineInput): string | null {
  const { quantity, unit_price, discount_percentage, tax_rate } = input;
  if (quantity !== undefined && (!Number.isInteger(quantity) || quantity < 0)) {
    return 'la cantidad debe ser un número entero (0 para quitarla de la orden)';
  }
  if (unit_price !== undefined && (!Number.isFinite(unit_price) || unit_price < 0)) {
    return 'el costo unitario debe ser cero o mayor';
  }
  for (const [label, value] of [
    ['el descuento', discount_percentage],
    ['el impuesto', tax_rate],
  ] as const) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 100)) {
      return `${label} debe ser un porcentaje entre 0 y 100`;
    }
  }
  if (discount_percentage !== undefined && unit_price === undefined) {
    return 'para cambiar el descuento hay que indicar también el costo unitario';
  }
  return null;
}

/**
 * Casa cada línea pedida con la de la orden. Nunca adivina: si un producto
 * está en varias líneas, se aparta y pide el `line_id`.
 */
export function matchDraftLines<L extends DraftExistingLine>(
  inputs: DraftLineInput[],
  existing: L[],
): { matched: MatchedDraftLine<L>[]; skipped: DraftSkippedLine[] } {
  const matched: MatchedDraftLine<L>[] = [];
  const skipped: DraftSkippedLine[] = [];
  const taken = new Set<string>();

  for (const input of inputs) {
    const item = describeInput(input);
    const skip = (reason: string) => skipped.push({ item, reason });

    const invalid = invalidNumbers(input);
    if (invalid) {
      skip(invalid);
      continue;
    }

    let line: L | undefined;
    if (input.line_id !== undefined) {
      line = existing.find((l) => l.id === input.line_id);
      if (!line) {
        skip('esa línea no está en esta orden');
        continue;
      }
    } else {
      if (!Number.isInteger(input.product_id) || Number(input.product_id) <= 0) {
        skip('falta decir qué producto es');
        continue;
      }
      const candidates = existing.filter(
        (l) =>
          l.product_id === input.product_id &&
          (input.product_variant_id === undefined ||
            l.product_variant_id === input.product_variant_id),
      );
      if (candidates.length > 1) {
        skip(
          `está en ${candidates.length} líneas de la orden (${candidates.map((l) => `#${l.id}`).join(', ')}): indica cuál con line_id`,
        );
        continue;
      }
      line = candidates[0];
    }

    const key = line
      ? `line:${line.id}`
      : `new:${input.product_id}:${input.product_variant_id ?? ''}`;
    if (taken.has(key)) {
      skip('viene repetido en la lista; se tomó el primero');
      continue;
    }

    if (line) {
      taken.add(key);
      matched.push({ kind: 'existing', input, line });
      continue;
    }
    if (input.quantity === undefined) {
      skip('no está en la orden y falta la cantidad para agregarlo');
      continue;
    }
    if (input.quantity === 0) {
      skip('no está en la orden, así que no hay nada que quitar');
      continue;
    }
    if (input.unit_price === undefined) {
      skip('no está en la orden y falta el costo unitario para agregarlo');
      continue;
    }
    taken.add(key);
    matched.push({
      kind: 'new',
      input: {
        ...input,
        product_id: Number(input.product_id),
        quantity: input.quantity,
        unit_price: input.unit_price,
      },
    });
  }

  return { matched, skipped };
}
