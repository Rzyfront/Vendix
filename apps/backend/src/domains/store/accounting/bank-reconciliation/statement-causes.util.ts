/**
 * QUI-1330 — reglas puras de causas y ajustes de la conciliación. Sin Nest ni
 * Prisma. Ante la duda no hay causa: la pantalla dice «No sé» y decide una
 * persona.
 */
import {
  MATCH_DAYS,
  NEIGHBOR_DAYS,
  ProposedMatch,
  ReconciliationSupport,
  StatementLine,
  suggestMatches,
  suggestRecorded,
  supportKey,
  toCents,
  wholeGroups,
} from './statement-matching.util';

/** Origen de los asientos que registra la conciliación al aprobar un ajuste. */
export const ADJUSTMENT_SOURCE = 'bank_reconciliation';
/** Redondeo del periodo completo: no corresponde a ningún movimiento. */
export const ROUNDING_SOURCE = 'bank_reconciliation.rounding';

/** Costos e ingresos del banco: se reconocen por la descripción. */
export const BANK_CONCEPTS = [
  'bank_fee',
  'bank_fee_vat',
  'gmf',
  'interest_income',
  'interest_expense',
  'withholding_source',
  'withholding_vat',
  'withholding_ica',
] as const;
export type BankConcept = (typeof BANK_CONCEPTS)[number];
export type AdjustmentConcept =
  | BankConcept
  | 'card_fee'
  | 'transfer'
  | 'rounding'
  | 'other';

export const CONCEPT_LABELS: Record<AdjustmentConcept, string> = {
  bank_fee: 'Comisión del banco',
  bank_fee_vat: 'IVA de la comisión',
  gmf: '4×1000',
  interest_income: 'Intereses a favor',
  interest_expense: 'Intereses pagados',
  withholding_source: 'Retención en la fuente',
  withholding_vat: 'Retención de IVA',
  withholding_ica: 'Retención de ICA',
  card_fee: 'Descuentos de tarjetas o pasarela',
  transfer: 'Traslado entre cuentas propias',
  rounding: 'Redondeo',
  other: 'Otro ajuste',
};

/**
 * Lo que un datáfono o una pasarela descuenta de un abono. Vendix solo sabe el
 * total: cuánto es comisión y cuánto son impuestos lo dice el soporte.
 */
export const CARD_FEE_PARTS = [
  'card_fee',
  'bank_fee_vat',
  'withholding_source',
  'withholding_vat',
  'withholding_ica',
] as const;
export type CardFeePart = (typeof CARD_FEE_PARTS)[number];
export const cardFeePartLabel = (part: CardFeePart): string =>
  part === 'card_fee' ? 'Comisión' : CONCEPT_LABELS[part];

/** P9: hasta $49, inclusive. */
export const ROUNDING_LIMIT_CENTS = 4_900;
/** Un redondeo solo tiene sentido en valores de verdad. */
const ROUNDING_MIN_VALUE_CENTS = 100_000;
/** Comisión máxima que se reconoce sola en un abono de tarjetas. */
const MAX_CARD_FEE = 0.1;
/** Desde aquí lo que falta en un abono de tarjetas es comisión, no redondeo. */
const MIN_CARD_FEE = 0.005;
const TRANSFER_DAYS = 2;

const signed = (item: { type: string; amount: unknown }): number =>
  (item.type === 'credit' ? 1 : -1) * toCents(item.amount);

const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

const normalize = (text: string): string =>
  text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/×/g, 'x')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

// ─── Causa por la descripción ────────────────────────────────────────

/** Palabras con las que el banco nombra un cobro, no un pago a alguien. */
const CHARGE =
  '(?:(?:cobro|cargo|cgo|descuento|dcto|debito|db|nd|nota debito|reversion|reverso|devolucion|dev|ajuste) )*(?:de |del |por )?';
const starts = (words: string) => new RegExp(`^${CHARGE}(?:${words})`);
/**
 * Con lo que un banco completa «comisión» o «intereses». Cualquier otra
 * palabra puede ser el nombre de alguien: ahí no se sabe.
 */
const BANK_WORDS =
  '(?:de|del|la|el|los|las|a|al|en|por|con|su|sus|y|e|otros?|otras?|uso|cobro|pagos?|recaudos?|transf[a-z]*|transacc?ion(?:es)?|operacion(?:es)?|interbancari[ao]s?|ach|pse|bre b|swift|giros?|nomina|proveedor(?:es)?|terceros|retiros?|avances?|cajeros?|consignacion(?:es)?|tarjetas?|debito|credito|tc|td|cuotas?|manejo|cheques?|chequeras?|servicios?|bancos?|bancari[ao]s?|banca|entidad(?:es)?|sucursal|oficina|virtual|movil|internet|portal|empresarial|linea|datafonos?|adquirencia|redeban|credibanco|qr|cuentas?|cta|ahorros?|corriente|saldos?|consultas?|extractos?|certificad[ao]s?|certificacion(?:es)?|reposicion|nacional(?:es)?|internacional(?:es)?|exterior|divisas?|mensual(?:es)?|mes|periodo|diari[ao]s?|cdt|inversion(?:es)?|fiducia|fondo|financier[ao]s?|favor|disponibilidad|automatic[ao]s?|bancolombia|davivienda|daviplata|nequi|bbva|occidente|bogota|popular|scotiabank|colpatria|itau|caja social|\\d+)';
const onlyBankWords = `(?: ${BANK_WORDS})*$`;

const RULES: Array<{
  concept: BankConcept;
  text: RegExp;
  /** Sin esto vale en los dos sentidos: también se devuelve una comisión. */
  type?: 'credit' | 'debit';
}> = [
  {
    concept: 'gmf',
    text: /(?:^| )(?:gmf|4 ?x ?(?:1 ?000|mil)|4 por (?:1 ?000|mil)|cuatro por mil|gravamen (?:a |al |a los )?mov[a-z]*)(?: |$)/,
  },
  {
    concept: 'withholding_ica',
    text: starts('rete ?ica|ret(?:encion)? (?:de )?ica|rte ?ica'),
    type: 'debit',
  },
  {
    concept: 'withholding_vat',
    text: starts('rete ?iva|ret(?:encion)? (?:de )?iva|rte ?iva'),
    type: 'debit',
  },
  {
    concept: 'withholding_source',
    text: starts(
      'rete ?fuente|rte ?f(?:ue|te|uente)|ret(?:encion)? (?:en )?(?:la )?f(?:ue|te|uente)',
    ),
    type: 'debit',
  },
  {
    concept: 'bank_fee_vat',
    text: starts(
      'iva (?:de |del |por |sobre )?(?:la |las )?(?:comis(?:ion(?:es)?)?(?: |$)|com |cuota (?:de )?manejo|serv|transf|cobro|cargo|pagos? automatic)',
    ),
  },
  {
    // Un IVA solo que entra puede ser una devolución de la DIAN.
    concept: 'bank_fee_vat',
    text: starts('iva$'),
    type: 'debit',
  },
  {
    concept: 'bank_fee',
    text: starts(`comis(?:ion(?:es)?)?${onlyBankWords}`),
  },
  {
    concept: 'bank_fee',
    text: starts(
      'cuota (?:de )?manejo|costo (?:de )?(?:transf|transaccion|servicio|bancario|chequera)[a-z]*|servicio (?:de )?(?:bancario|sucursal virtual|pago (?:a )?proveedores|pago (?:de )?nomina)',
    ),
  },
  {
    concept: 'interest_income',
    text: new RegExp(
      `^(?:(?:abono|pago|nc|nota credito) )?(?:de |por )?(?:interes(?:es)?|rendimientos?)${onlyBankWords}`,
    ),
    type: 'credit',
  },
  {
    concept: 'interest_expense',
    text: starts(
      'interes(?:es)? (?:de |por )?(?:mora|sobregiro|corriente|credito|prestamo|cartera)[a-z]*',
    ),
    type: 'debit',
  },
];
/** Con estas palabras el banco le paga a alguien; no es un costo suyo. */
const SOMEONE_ELSE = /cesantia|vendedor|asesor|empleado/;

/** Costo o ingreso del banco que dice la descripción; `null` = no se sabe. */
export function conceptOf(
  line: Pick<StatementLine, 'description' | 'type'>,
): BankConcept | null {
  const text = normalize(line.description);
  if (!text || SOMEONE_ELSE.test(text)) return null;
  const found = RULES.filter(
    (rule) => (!rule.type || rule.type === line.type) && rule.text.test(text),
  );
  return found[0]?.concept ?? null;
}

/** Una causa de la IA que no cabe en el sentido del movimiento no sirve. */
export function fitsDirection(
  concept: BankConcept,
  type: 'credit' | 'debit',
): boolean {
  const rule = RULES.find((item) => item.concept === concept);
  return !rule?.type || rule.type === type;
}

const ACQUIRER =
  /redeban|credibanco|incocredito|wompi|bold|datafono|payu|epayco|mercado ?pago|addi|sistecredito|adquirencia|compensacion|(?:abono|abn|ventas?) .*(?:visa|master|tarjeta|tc|td)/;
/** ¿El abono parece de un datáfono o una pasarela? */
export const isAcquirer = (line: StatementLine): boolean =>
  line.type === 'credit' && ACQUIRER.test(normalize(line.description));

const TRANSFER = /transf|traslado|envio|abono|consign|recarga|entre cuentas/;

// ─── Propuestas ──────────────────────────────────────────────────────

/** Movimiento de otra cuenta de la organización, todavía sin explicar. */
export interface OtherAccountLine extends StatementLine {
  bank_account_id: number;
  bank_account_name: string;
  /** Cuenta contable de ese banco: la contrapartida del traslado. */
  account_id: number;
}

export interface AdjustmentDraft {
  /** Igual mientras no cambie el concepto, el sentido ni su origen. */
  key: string;
  concept: AdjustmentConcept;
  /** Mes en el que se contabiliza, `YYYY-MM`, si junta varios movimientos. */
  month?: string;
  line_ids: number[];
  /** Registros que se cruzan junto con el ajuste. */
  supports: ReconciliationSupport[];
  /** Lo que mueve la cuenta del banco, en centavos y con signo. */
  cents: number;
  source: 'rules' | 'ai';
  confidence: number;
  /** En palabras, sin datos del extracto. */
  reason: string;
  /** Contrapartida que no se elige: la cuenta contable del otro banco. */
  fixed_account_id?: number;
  /** El movimiento del otro banco, para que la persona compare los dos. */
  counterpart?: OtherAccountLine;
}

export type CauseKind =
  | AdjustmentConcept
  | 'duplicate'
  | 'missing_support'
  | 'unrecorded_payment'
  | 'unknown';

export interface LineCause {
  kind: CauseKind;
  label: string;
  reason: string;
  source: 'rules' | 'ai';
}

/** Movimiento pendiente, con lo que la IA dijo de él si se le preguntó. */
export type PendingLine = StatementLine & {
  ai_cause?: string | null;
  ai_confidence?: number | null;
};

export interface CauseInput {
  /** Primer día del periodo: lo de antes se contabiliza en ese mes. */
  period_start: string;
  /** Movimientos pendientes que no tienen con qué cruzarse. */
  lines: PendingLine[];
  /** Movimientos ya cruzados aquí, para reconocer un cobro repetido. */
  matched: StatementLine[];
  /** Registros libres. */
  supports: ReconciliationSupport[];
  other_accounts: OtherAccountLine[];
  /** Registros sin pago del mismo valor que un abono, por movimiento. */
  unrecorded: ReadonlySet<number>;
  /** Conceptos que la persona descartó, como `concepto|movimiento`. */
  discarded: ReadonlySet<string>;
}

/** La causa que dio la IA, si cabe en el sentido del movimiento. */
const aiConceptOf = (line: PendingLine): BankConcept | null => {
  const concept = BANK_CONCEPTS.find((item) => item === line.ai_cause);
  return concept && fitsDirection(concept, line.type) ? concept : null;
};

/** Registros con los que se puede contar para armar un ajuste. */
const usable = (item: ReconciliationSupport): boolean =>
  item.selectable && !item.opening && !item.later && !item.closed_period;

/**
 * Con qué se podría cruzar cada pendiente. Lo que aparece aquí no se ajusta:
 * un ajuste de algo que ya está en los libros lo contaría dos veces.
 */
export function suggestPending(
  lines: PendingLine[],
  supports: ReconciliationSupport[],
  /** Sin contabilidad no hay ajustes que duplicar: basta lo cercano. */
  adjustable: boolean,
): {
  suggestions: Map<number, ProposedMatch[]>;
  /** Registros con un candidato cercano: no arman otro ajuste. */
  reserved: Set<string>;
} {
  const suggestions = suggestMatches(lines, supports);
  const reserved = new Set(
    [...suggestions.values()]
      .flat()
      .flatMap((match) =>
        match.supports.map(({ kind, id }) => supportKey(kind, id)),
      ),
  );
  if (!adjustable) return { suggestions, reserved };
  const add = (match: ProposedMatch) => {
    for (const id of match.line_ids) {
      suggestions.set(id, [...(suggestions.get(id) ?? []), match]);
    }
  };

  // Un abono de tarjetas no se ajusta completo, solo su comisión.
  const by_id = new Map(lines.map((line) => [line.id, line]));
  suggestRecorded(
    lines.filter((line) => conceptOf(line) || !isAcquirer(line)),
    supports,
    suggestions,
    (item) => {
      const line = by_id.get(item.id);
      return conceptOf(item) ?? (line ? aiConceptOf(line) : null);
    },
  ).forEach(add);

  const { card } = claimsOf(
    lines.filter((line) => !suggestions.has(line.id)),
    supports.filter(
      (item) => usable(item) && !reserved.has(supportKey(item.kind, item.id)),
    ),
  );
  for (const [id, sales] of card) {
    const fee = feeOf(by_id.get(id)!, sales);
    supports
      .filter(
        (item) => item.selectable && !item.opening && -signed(item) === fee,
      )
      .slice(0, 3)
      .forEach((item) =>
        add({
          line_ids: [id],
          supports: [...sales, item],
          rule: 'group',
          confidence: 0.3,
          reason: 'Las ventas menos un registro igual a lo descontado',
        }),
      );
  }
  return { suggestions, reserved };
}

/** Lo que el banco descontó de esas ventas, en centavos. */
const feeOf = (line: StatementLine, sales: ReconciliationSupport[]): number =>
  sales.reduce((sum, item) => sum + signed(item), 0) - signed(line);

/**
 * Causa de cada movimiento sin explicar y ajustes que se proponen. Un ajuste
 * por concepto y mes (P6): cada mes queda con su gasto.
 */
export function explainLines(input: CauseInput): {
  causes: Map<number, LineCause>;
  drafts: AdjustmentDraft[];
} {
  const causes = new Map<number, LineCause>();
  const drafts = new Map<string, AdjustmentDraft>();
  const claims = claimsOf(input.lines, input.supports.filter(usable));
  const recorded_fees = recordedFees(input.lines, claims.card, input.supports);
  const monthOf = (line: StatementLine): string =>
    (line.date < input.period_start ? input.period_start : line.date).slice(
      0,
      7,
    );

  const explain = (
    line: StatementLine,
    kind: CauseKind,
    label: string,
    reason: string,
    source: 'rules' | 'ai' = 'rules',
  ) => causes.set(line.id, { kind, label, reason, source });
  const propose = (line: StatementLine, draft: AdjustmentDraft) => {
    explain(
      line,
      draft.concept,
      CONCEPT_LABELS[draft.concept],
      draft.reason,
      draft.source,
    );
    if (input.discarded.has(`${draft.concept}|${line.id}`)) return;
    const same = drafts.get(draft.key);
    if (same) {
      same.line_ids.push(...draft.line_ids);
      same.cents += draft.cents;
      same.confidence = Math.min(same.confidence, draft.confidence);
    } else drafts.set(draft.key, draft);
  };

  for (const line of input.lines) {
    const cents = signed(line);
    const alone = { line_ids: [line.id], supports: [], cents };
    const concept = conceptOf(line);
    if (concept) {
      propose(line, {
        ...alone,
        key: `${concept}:${line.type}:${monthOf(line)}`,
        month: monthOf(line),
        concept,
        source: 'rules',
        confidence: 0.95,
        reason: 'El banco lo describe así',
      });
      continue;
    }

    const twin = input.matched.some(
      (item) =>
        signed(item) === cents &&
        item.date === line.date &&
        normalize(item.description) === normalize(line.description),
    );
    if (twin) {
      explain(
        line,
        'duplicate',
        'Posible cobro repetido',
        'Hay otro movimiento igual el mismo día que ya está cruzado',
      );
      continue;
    }

    const rounding = claims.rounding.get(line.id);
    if (rounding) {
      const difference = cents - signed(rounding);
      propose(line, {
        key: `rounding:${line.id}`,
        concept: 'rounding',
        line_ids: [line.id],
        supports: [rounding],
        cents: difference,
        source: 'rules',
        confidence: 0.8,
        reason: `Difiere de ${rounding.label} en ${money(difference)}`,
      });
      continue;
    }

    const transfer = transferOf(line, input.lines, input.other_accounts);
    if (transfer) {
      propose(line, {
        ...alone,
        // Con su otro lado: si cambia, lo que vio la persona ya no se aprueba.
        key: `transfer:${line.id}:${transfer.id}`,
        concept: 'transfer',
        source: 'rules',
        confidence: 0.85,
        reason: `Mismo valor en sentido contrario en ${transfer.bank_account_name}`,
        fixed_account_id: transfer.account_id,
        counterpart: transfer,
      });
      continue;
    }

    if (isAcquirer(line)) {
      const sales = claims.card.get(line.id);
      const recorded = recorded_fees.get(line.id);
      if (recorded) {
        explain(
          line,
          'missing_support',
          'Comisión posiblemente registrada',
          `${recorded.label} suma lo descontado en varios abonos. Revísalo antes de registrar otro ajuste`,
        );
      } else if (sales) {
        const total = sales.reduce((sum, item) => sum + signed(item), 0);
        propose(line, {
          key: `card_fee:${line.id}`,
          concept: 'card_fee',
          line_ids: [line.id],
          supports: sales,
          cents: cents - total,
          source: 'rules',
          confidence: 0.7,
          reason: `${sales.length === 1 ? 'Una venta suma' : `${sales.length} ventas suman`} ${money(total)}; el banco abonó ${money(cents)}`,
        });
      } else {
        explain(
          line,
          'missing_support',
          'Falta el soporte',
          'Parece un abono de tarjetas o pasarela, pero no está claro qué ventas trae. Pide el detalle de la comisión',
        );
      }
      continue;
    }

    if (input.unrecorded.has(line.id)) {
      explain(
        line,
        'unrecorded_payment',
        'Posible pago sin registrar',
        'Hay una venta o una cuenta por cobrar pendiente por el mismo valor',
      );
      continue;
    }

    const ai_cause = aiConceptOf(line);
    if (ai_cause) {
      propose(line, {
        ...alone,
        // Aparte de lo que se reconoce por regla: se aprueba por separado.
        key: `${ai_cause}:${line.type}:${monthOf(line)}:ai`,
        month: monthOf(line),
        concept: ai_cause,
        source: 'ai',
        confidence: Number(line.ai_confidence ?? 0),
        reason: 'Sugerido por IA',
      });
      continue;
    }
    explain(line, 'unknown', 'No sé', 'No reconocemos este movimiento');
  }
  return { causes, drafts: [...drafts.values()] };
}

/** Valor en pesos para un motivo: `$1.200` o `-$30`. */
export function money(cents: number): string {
  const text = (Math.abs(cents) / 100).toLocaleString('es-CO', {
    maximumFractionDigits: 2,
  });
  return `${cents < 0 ? '-' : ''}$${text}`;
}

/** El otro lado del traslado, solo si no hay duda de cuál es. */
function transferOf(
  line: StatementLine,
  lines: StatementLine[],
  others: OtherAccountLine[],
): OtherAccountLine | null {
  const opposite = (a: StatementLine, b: StatementLine) =>
    signed(a) === -signed(b) &&
    Math.abs(daysBetween(a.date, b.date)) <= TRANSFER_DAYS;
  const found = others.filter((other) => opposite(line, other));
  if (found.length !== 1) return null;
  const [other] = found;
  const rivals = lines.filter((item) => opposite(item, other));
  const named = [line, other].some((item) =>
    TRANSFER.test(normalize(item.description)),
  );
  return rivals.length === 1 && named ? other : null;
}

/**
 * Registros que se cruzarían junto con un redondeo o una comisión. Si dos
 * movimientos se disputan uno, ninguno se propone.
 */
function claimsOf(lines: StatementLine[], supports: ReconciliationSupport[]) {
  const rounding = new Map<number, ReconciliationSupport>();
  const card = new Map<number, ReconciliationSupport[]>();
  for (const line of lines) {
    if (conceptOf(line)) continue;
    const acquirer = isAcquirer(line);
    const near = supports.filter((item) => {
      const difference = Math.abs(signed(item) - signed(line));
      return (
        item.type === line.type &&
        toCents(line.amount) >= ROUNDING_MIN_VALUE_CENTS &&
        difference > 0 &&
        difference <= ROUNDING_LIMIT_CENTS &&
        !(
          acquirer &&
          signed(item) > signed(line) &&
          difference >= signed(item) * MIN_CARD_FEE
        ) &&
        Math.abs(daysBetween(item.date, line.date)) <= MATCH_DAYS
      );
    });
    if (near.length === 1) rounding.set(line.id, near[0]);
    else if (near.length === 0 && acquirer) {
      const groups = salesWithFee(line, supports);
      if (groups.length === 1) card.set(line.id, groups[0]);
    }
  }
  const uses = new Map<string, number>();
  for (const item of [...rounding.values(), ...[...card.values()].flat()]) {
    const key = supportKey(item.kind, item.id);
    uses.set(key, (uses.get(key) ?? 0) + 1);
  }
  const sole = (item: ReconciliationSupport) =>
    uses.get(supportKey(item.kind, item.id)) === 1;
  for (const [id, item] of rounding) if (!sole(item)) rounding.delete(id);
  for (const [id, items] of card) if (!items.every(sole)) card.delete(id);
  return { rounding, card };
}

/**
 * Abonos cuya comisión ya parece estar en los libros en un solo total. No se
 * pueden cruzar juntos (varios abonos con varias ventas), pero tampoco se
 * propone registrarla otra vez.
 */
function recordedFees(
  lines: StatementLine[],
  card: Map<number, ReconciliationSupport[]>,
  supports: ReconciliationSupport[],
): Map<number, ReconciliationSupport> {
  const fees = lines.flatMap((line) => {
    const sales = card.get(line.id);
    return sales
      ? {
          id: line.id,
          date: line.date,
          cents: feeOf(line, sales),
          channel: null,
        }
      : [];
  });
  const found = new Map<number, ReconciliationSupport>();
  for (const support of supports) {
    if (support.type !== 'debit' || !support.selectable || support.opening) {
      continue;
    }
    for (const group of wholeGroups(toCents(support.amount), fees)) {
      group.forEach(({ id }) => found.set(id, support));
    }
  }
  return found;
}

/**
 * Ventas completas de uno o varios días seguidos que superan el abono en una
 * comisión razonable. Con más de una posibilidad, no se escoge.
 */
function salesWithFee(
  line: StatementLine,
  supports: ReconciliationSupport[],
): ReconciliationSupport[][] {
  const target = toCents(line.amount);
  const pool = supports.filter((item) => {
    const days = daysBetween(item.date, line.date);
    return item.type === 'credit' && days >= 0 && days <= NEIGHBOR_DAYS;
  });
  const channels = new Set(pool.flatMap((item) => item.channel ?? []));
  const found = new Map<string, ReconciliationSupport[]>();
  for (const channel of [null, ...channels]) {
    const items = pool.filter(
      (item) => channel === null || item.channel === channel,
    );
    const days = [...new Set(items.map((item) => item.date))].sort();
    for (let from = 0; from < days.length; from++) {
      for (let to = from; to < days.length; to++) {
        const group = items.filter(
          (item) => item.date >= days[from] && item.date <= days[to],
        );
        const total = group.reduce(
          (sum, item) => sum + toCents(item.amount),
          0,
        );
        if (total > target && total - target <= total * MAX_CARD_FEE) {
          found.set(
            group.map((item) => supportKey(item.kind, item.id)).join(','),
            group,
          );
        }
      }
    }
  }
  return [...found.values()];
}
