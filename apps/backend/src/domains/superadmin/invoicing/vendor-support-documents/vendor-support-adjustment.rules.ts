import { Prisma } from '@prisma/client';

import { WithholdingLine } from '../../../../common/interfaces/withholding-breakdown.interface';
import { ProviderInvoiceData } from '../../../store/invoicing/providers/invoice-provider.interface';
import {
  VendorSupportItem,
  invalidDocument,
  vendorSupportLines,
} from './vendor-support-document.rules';

export type AdjustmentType = 'void' | 'partial';

/** Tabla 16.2.4 del anexo del documento soporte. */
export const ADJUSTMENT_CONCEPTS = {
  '1': 'Devolución de una parte',
  '2': 'Anulación del documento soporte',
  '3': 'Rebaja o descuento',
  '4': 'Ajuste de precio',
  '5': 'Otra corrección',
} as const;

export type AdjustmentConcept = keyof typeof ADJUSTMENT_CONCEPTS;

const VOID_CONCEPT: AdjustmentConcept = '2';

/** Los de una corrección parcial: la anulación es de todo el documento. */
export const PARTIAL_ADJUSTMENT_CONCEPTS = ['1', '3', '4', '5'] as const;

type StoredWithholding = WithholdingLine & { name?: string | null };

/** Valores en pesos con dos decimales, como texto para no perder centavos. */
export interface AdjustmentAmounts {
  subtotal: string;
  tax_amount: string;
  total: string;
  withholding_amount: string;
  net_amount: string;
}

export interface AdjustmentLine {
  /** Posición del ítem en el documento original. */
  index: number;
  description: string;
  quantity: string;
  unit_price: string;
  base: string;
  tax: string;
}

export interface AdjustmentDraft extends AdjustmentAmounts {
  type: AdjustmentType;
  concept_code: AdjustmentConcept;
  reason: string;
  lines: AdjustmentLine[];
  /** Una por cada retención del documento, en el mismo orden. */
  withholdings: StoredWithholding[];
}

/** Copia de lo que se envió: se guarda en la evidencia de la transmisión. */
export interface AdjustmentSnapshot extends AdjustmentDraft {
  kind: 'vendor_support_adjustment';
  issue_date: string;
  provider_data: ProviderInvoiceData;
  /** Ya afectó el documento. `paid`: el proveedor debe devolver el neto. */
  applied?: { at: string; paid: boolean };
}

export interface AdjustmentInput {
  type: AdjustmentType;
  concept_code?: string;
  reason: string;
  lines?: { index: number; amount: number }[];
}

export interface AdjustableDocument {
  items?: unknown;
  description?: string | null;
  vendor_name: string;
  subtotal: Prisma.Decimal | null;
  tax_amount: Prisma.Decimal | null;
  tax_rate?: Prisma.Decimal | null;
  total: Prisma.Decimal;
  withholdings?: unknown;
}

type AcceptedAdjustment = Pick<AdjustmentDraft, 'lines' | 'withholdings'>;

const ZERO = new Prisma.Decimal(0);
const cents = (value: Prisma.Decimal.Value) =>
  new Prisma.Decimal(value).toDecimalPlaces(2);
const money = (value: Prisma.Decimal.Value) => cents(value).toFixed(2);
const sum = (values: Prisma.Decimal.Value[]) =>
  values.reduce<Prisma.Decimal>((total, value) => total.plus(value), ZERO);

function documentLines(doc: AdjustableDocument) {
  if (Array.isArray(doc.items) && doc.items.length) {
    return vendorSupportLines(
      doc.items as VendorSupportItem[],
      doc.tax_rate ?? 0,
    );
  }
  // Los anteriores a QUI-1377 no guardaron ítems: van como uno solo.
  const base = cents(doc.subtotal ?? doc.total);
  return [
    {
      description: doc.description ?? `Compra a ${doc.vendor_name}`,
      quantity: '1',
      unit_price: money(base),
      base,
      tax: cents(doc.tax_amount ?? 0),
    },
  ];
}

export function documentWithholdings(doc: {
  withholdings?: unknown;
}): StoredWithholding[] {
  return Array.isArray(doc.withholdings)
    ? (doc.withholdings as StoredWithholding[])
    : [];
}

/** Lo que aún vale el documento después de las notas aceptadas. */
export function remainingOf(
  doc: AdjustableDocument,
  accepted: AcceptedAdjustment[],
) {
  const lines = documentLines(doc).map((line, index) => {
    const adjusted = accepted.flatMap((note) =>
      note.lines.filter((own) => own.index === index),
    );
    return {
      index,
      description: line.description,
      quantity: line.quantity,
      unit_price: line.unit_price,
      original_base: line.base,
      untouched: !adjusted.length,
      base: line.base.minus(sum(adjusted.map((own) => own.base))),
      tax: line.tax.minus(sum(adjusted.map((own) => own.tax))),
    };
  });
  const withholdings = documentWithholdings(doc).map((line, index) => ({
    line,
    base: cents(line.base).minus(
      sum(accepted.map((note) => note.withholdings[index]?.base ?? 0)),
    ),
    amount: cents(line.amount).minus(
      sum(accepted.map((note) => note.withholdings[index]?.amount ?? 0)),
    ),
  }));
  return {
    lines,
    withholdings,
    amounts: amountsOf(
      sum(lines.map((line) => line.base)),
      sum(lines.map((line) => line.tax)),
      sum(withholdings.map((line) => line.amount)),
    ),
    is_zero: lines.every((line) => line.base.lte(0) && line.tax.lte(0)),
  };
}

function amountsOf(
  subtotal: Prisma.Decimal,
  tax: Prisma.Decimal,
  withheld: Prisma.Decimal,
): AdjustmentAmounts {
  const total = subtotal.plus(tax);
  return {
    subtotal: money(subtotal),
    tax_amount: money(tax),
    total: money(total),
    withholding_amount: money(withheld),
    net_amount: money(total.minus(withheld)),
  };
}

/**
 * Arma la nota contra lo que queda del documento. Anular toma todo el resto, con
 * sus centavos exactos; corregir toma por ítem el valor pedido y su parte
 * proporcional de IVA y retenciones, sin pasar nunca de lo que queda.
 */
export function buildAdjustmentDraft(
  doc: AdjustableDocument,
  accepted: AcceptedAdjustment[],
  input: AdjustmentInput,
  tax_rate: Prisma.Decimal.Value,
): AdjustmentDraft {
  const reason = input.reason.trim();
  if (reason.length < 5) {
    invalidDocument('Escribe el motivo de la nota de ajuste.');
  }
  const remaining = remainingOf(doc, accepted);
  if (remaining.is_zero) {
    invalidDocument('A este documento soporte ya no le queda valor por ajustar.');
  }

  const is_void = input.type === 'void';
  const concept_code = (
    is_void ? VOID_CONCEPT : input.concept_code
  ) as AdjustmentConcept;
  if (
    !is_void &&
    !(PARTIAL_ADJUSTMENT_CONCEPTS as readonly string[]).includes(concept_code)
  ) {
    invalidDocument('Elige qué estás corrigiendo.');
  }

  const lines = is_void
    ? remaining.lines
        .filter((line) => line.base.gt(0) || line.tax.gt(0))
        .map((line) => ({ ...line, whole: true }))
    : partialLines(remaining.lines, input.lines ?? [], tax_rate);

  const subtotal = sum(lines.map((line) => line.base));
  const tax = sum(lines.map((line) => line.tax));
  if (
    !is_void &&
    money(subtotal) === remaining.amounts.subtotal &&
    money(tax) === remaining.amounts.tax_amount
  ) {
    invalidDocument(
      'Eso es todo lo que queda del documento soporte: elige anularlo completo.',
    );
  }

  const withholdings = remaining.withholdings.map(({ line, ...left }) => {
    if (is_void) {
      return {
        ...line,
        base: left.base.toNumber(),
        amount: left.amount.toNumber(),
      };
    }
    const base = Prisma.Decimal.min(
      line.withholding_type === 'reteiva' ? tax : subtotal,
      left.base,
    );
    return {
      ...line,
      base: base.toNumber(),
      amount: Prisma.Decimal.min(
        base.equals(left.base) ? left.amount : cents(base.times(line.rate)),
        left.amount,
      ).toNumber(),
    };
  });

  return {
    type: input.type,
    concept_code,
    reason,
    lines: lines.map((line) => ({
      index: line.index,
      description: line.description,
      // El ítem completo conserva su cantidad; una parte va como un solo valor.
      quantity: line.whole && line.untouched ? line.quantity : '1',
      unit_price:
        line.whole && line.untouched ? line.unit_price : money(line.base),
      base: money(line.base),
      tax: money(line.tax),
    })),
    withholdings,
    ...amountsOf(subtotal, tax, sum(withholdings.map((line) => line.amount))),
  };
}

function partialLines(
  remaining: ReturnType<typeof remainingOf>['lines'],
  requested: { index: number; amount: number }[],
  tax_rate: Prisma.Decimal.Value,
) {
  if (new Set(requested.map((line) => line.index)).size !== requested.length) {
    invalidDocument('Un ítem está repetido en la corrección.');
  }
  const lines = requested
    .filter((line) => line.amount > 0)
    .map(({ index, amount }) => {
      const line = remaining.find((own) => own.index === index);
      if (!line) invalidDocument('Ese ítem no es de este documento soporte.');
      const base = cents(amount);
      if (base.gt(line!.base)) {
        invalidDocument(
          `De «${line!.description}» solo quedan ${money(line!.base)} pesos por ajustar, sin IVA.`,
        );
      }
      return {
        ...line!,
        whole: false,
        base,
        tax: base.equals(line!.base)
          ? line!.tax
          : Prisma.Decimal.min(
              cents(base.times(tax_rate).dividedBy(100)),
              line!.tax,
            ),
      };
    });
  if (!lines.length) {
    invalidDocument('Escribe cuánto se corrige en al menos un ítem.');
  }
  return lines;
}

/** NSBF04: la DIAN pide entre 20 y 5.000 caracteres de explicación. */
export const adjustmentNotes = (
  draft: Pick<AdjustmentDraft, 'concept_code' | 'reason'>,
) => `${ADJUSTMENT_CONCEPTS[draft.concept_code]}: ${draft.reason}`;

/** Los datos del documento original, con los valores y la referencia de la nota. */
export function buildAdjustmentProviderData(
  original: ProviderInvoiceData,
  draft: AdjustmentDraft,
  note: {
    number: string;
    issue_date: string;
    issue_time: string;
    original_number: string;
    original_cuds: string;
  },
): ProviderInvoiceData {
  const notes = adjustmentNotes(draft);
  const { order_reference: _purchase, ...party } = original;
  return {
    ...party,
    invoice_number: note.number,
    invoice_type: 'support_adjustment_note',
    issue_date: note.issue_date,
    issue_time: note.issue_time,
    due_date:
      original.due_date && original.due_date > note.issue_date
        ? original.due_date
        : note.issue_date,
    subtotal_amount: draft.subtotal,
    discount_amount: '0.00',
    tax_amount: draft.tax_amount,
    withholding_amount: '0.00',
    total_amount: draft.total,
    items: draft.lines.map((line) => ({
      description: line.description,
      quantity: line.quantity,
      unit_price: line.unit_price,
      discount_amount: '0.00',
      tax_amount: line.tax,
      total_amount: money(new Prisma.Decimal(line.base).plus(line.tax)),
    })),
    taxes: new Prisma.Decimal(draft.tax_amount).gt(0)
      ? original.taxes.map((tax) => ({
          ...tax,
          taxable_amount: draft.subtotal,
          tax_amount: draft.tax_amount,
        }))
      : [],
    notes,
    note_concept_code: draft.concept_code,
    original_invoice_number: note.original_number,
    original_invoice_cufe: note.original_cuds,
    original_invoice_issue_date: original.issue_date,
  };
}
