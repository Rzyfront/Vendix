/**
 * QUI-1330 — reglas puras de causas y ajustes de la conciliación. Sin Nest ni
 * Prisma. Ante la duda no hay causa: la pantalla dice «No sé» y decide una
 * persona.
 */
import {
  farthestDays,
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
  | 'recorded_expense'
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
  recorded_expense: 'Pago de un gasto ya registrado',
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
/** Las que quedan a favor: la DIAN pide decir quién las practicó. */
export const isWithholding = (concept: CardFeePart): boolean =>
  concept.startsWith('withholding_');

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
const MONTHS =
  'enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre';
/** Lo que sigue a «cuota de manejo»: la tarjeta, el mes o un número. */
const cardWords = `(?: (?:${BANK_WORDS}|${MONTHS}|visa|master ?card|amex|clasica|gold|oro|platinum|black|joven|plan|tarj|tdc?|tcr?|t|deb|cred|x+\\d*|n|no|nro|num|ref))*$`;
/** Lo que sigue a «intereses crédito»: la clase de crédito o un número. */
const loanWords = `(?: (?:${BANK_WORDS}|${MONTHS}|mora|moratorios|sobregiro|prestamo|cartera|obligacion|rotativo|comercial|consumo|hipotecario|libranza|vencid[ao]s?|n|no|nro|num|ref))*$`;

/** Lo demás que se le puede mostrar a la IA: tampoco nombra a nadie. */
const SAFE_WORD = new RegExp(
  `^(?:${BANK_WORDS}|cargos?|cgo|descuentos?|dcto|db|nd|nc|notas?|reversion|reverso|devolucion|dev|ajustes?|abonos?|abn|cobros|comis(?:ion(?:es)?)?|com|costos?|gastos?|interes(?:es)?|int|rendimientos?|iva|ica|gmf|4x1000|4x|mil|gravamen|impuestos?|impto|imp|retenciones|retencion|ret|rte|rete|reteiva|reteica|retefuente|fte|fuente|sobregiro|prestamos?|cartera|obligacion|rotativo|comercial|consumo|hipotecario|libranza|vencid[ao]s?|serv|seguros?|polizas?|estudio|avaluo|mantenimiento|administracion|suscripcion|renovacion|plan|paquete|token|sms|mensajes?|alertas?|visa|mastercard|master|card|amex|tarj|deb|cred|nro|num|no|ref|valor|vr|total|saldo|tasa|usuario|clave|remesas?|talonarios?|fax|papeleria|correspondencia|garantia|fng|leasing|factoring|canje|sobre)$`,
);
const GMF_WORD = '4x1000';
/** Son términos del banco, pero también apellidos o nombres. */
const ALSO_A_NAME = /^(?:mora|fuente|oro|plata|popular|bogota)$/;

/**
 * La descripción sin nada que pueda ser el nombre de alguien, su documento o un
 * valor: solo quedan las palabras que usa un banco, y de los números, el 4x1000.
 * `null` si no queda ninguna.
 */
export function withoutNames(description: string): string | null {
  const words = normalize(description)
    .replace(/\b4 ?(?:x|por) ?(?:1 ?000|mil)\b/g, GMF_WORD)
    .split(' ');
  const safe = (word: string) =>
    word === GMF_WORD ||
    (SAFE_WORD.test(word) && !/\d/.test(word) && !ALSO_A_NAME.test(word));
  const alone = words.every((word) => safe(word) || ALSO_A_NAME.test(word));
  const shown = words.map((word) => (alone || safe(word) ? word : '[oculto]'));
  return shown.some((word) => /^[a-z]{3}/.test(word)) ? shown.join(' ') : null;
}

const RULES: Array<{
  concept: BankConcept;
  text: RegExp;
  /** Sin esto vale en los dos sentidos: también se devuelve una comisión. */
  type?: 'credit' | 'debit';
}> = [
  {
    concept: 'gmf',
    // Al comienzo: «traslado cuenta exenta GMF» no es el impuesto.
    text: starts(
      '(?:(?:impto|impuesto|imp|gobierno|gob|nacional|valor|vr|total|gravamen|de|del) )*(?:gmf|4 ?x ?(?:1 ?000|mil)|4 por (?:1 ?000|mil)|cuatro por mil|gravamen (?:a |al |a los )?mov[a-z]*)(?: (?!.*(?:traslado|exent))|$)',
    ),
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
      'iva (?:de |del |por |sobre )?(?:la |las )?(?:comis(?:ion(?:es)?)?(?: |$)|com |cuota (?:de )?manejo|transf|cobro|cargo|pagos? automatic)',
    ),
  },
  {
    concept: 'bank_fee_vat',
    text: starts(
      `iva (?:de |del |por |sobre )?(?:el |los )?servicios?${onlyBankWords}`,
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
      `cuota (?:de )?manejo${cardWords}|costos? (?:de )?(?:transf|transaccion|servicio|bancari|chequera)[a-z]*${onlyBankWords}|servicios? (?:de )?(?:bancari[ao]s?|sucursal virtual|pagos? (?:a )?proveedores|pagos? (?:de )?nomina)${onlyBankWords}`,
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
      `interes(?:es)? (?:de |por )?(?:mora|sobregiro|corriente|credito|prestamo|cartera)[a-z]*${loanWords}`,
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

/** Palabras de quien registra un gasto, no del banco. */
const RECORD_WORDS = new RegExp(
  `\\b(?:${MONTHS}|ene|feb|(?<!del )mar|abr|may|jun|jul|ago|sept?|oct|nov|dic|cobros|cargos|movimientos|wompi|bold|payu|epayco|mercado ?pago|addi|sistecredito|pasarelas?)\\b`,
  'g',
);
const BANK_EXPENSE = new RegExp(
  `^(?:(?:gastos?|cargos?|cobros?|servicios?|otros?) )*(?:(?:bancos?|bancari[ao]s?|financier[ao]s?|chequeras?)${onlyBankWords}|(?:datafonos?|extractos?)(?: ${BANK_WORDS})+$)`,
);
/** «Cuota de manejo + IVA»: el IVA que acompaña a otro nombre. */
const WITH_VAT =
  /(?<=\S) (?:(?:mas|con|incluye|incluido) )?(?:el |su )?iva(?: incluido)?(?= |$)/g;

/**
 * ¿El nombre de un gasto, o el de su categoría, dice que es un costo del
 * banco? Un gasto cualquiera del mismo valor no explica una comisión.
 */
export function namesBankCost(name: string | null | undefined): boolean {
  const text = normalize(
    normalize(name ?? '')
      .replace(RECORD_WORDS, ' ')
      .replace(/\bcuotas\b/g, 'cuota')
      .replace(/^ *(?:(?:pago|gasto)s? (?:de |del |por )?)+(?=\S)/, (words) =>
        /gasto/.test(words) ? 'gasto ' : '',
      ),
  );
  if (!text || SOMEONE_ELSE.test(text)) return false;
  return [text, text.replace(WITH_VAT, '')].some(
    (item) =>
      conceptOf({
        description: item.replace(/^gasto /, ''),
        type: 'debit',
      }) !== null || BANK_EXPENSE.test(item),
  );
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
  /redeban|credibanco|incocredito|wompi|\bbold|datafono|payu|epayco|mercado ?pago|\baddi\b|sistecredito|adquirencia|compensacion|(?:abono|abn|ventas?) .*(?:visa|master|tarjeta|\b(?:tc|td)\b)/;
/** ¿El abono parece de un datáfono o una pasarela? */
export const isAcquirer = (line: StatementLine): boolean =>
  line.type === 'credit' && ACQUIRER.test(normalize(line.description));

/** Comisión cobrada aparte del abono: «Comisión datáfono Redeban». */
export const isAcquirerFee = (line: PendingLine): boolean =>
  line.type === 'debit' &&
  (conceptOf(line) ?? aiConceptOf(line)) === 'bank_fee' &&
  /comis/.test(normalize(line.description)) &&
  ACQUIRER.test(normalize(line.description));

const TRANSFER = /transf|traslado|envio|abono|consign|recarga|entre cuentas/;

// ─── Propuestas ──────────────────────────────────────────────────────

/** Movimiento de otra cuenta de la organización, todavía sin explicar. */
export interface OtherAccountLine extends StatementLine {
  bank_account_id: number;
  bank_account_name: string;
  /** Cuenta contable de ese banco: la contrapartida del traslado. */
  account_id: number;
}

/**
 * Un costo que ya está en los libros, aunque no se pueda cruzar aquí: se
 * registró en Gastos o por caja, con fecha posterior, o por la organización.
 */
export interface RecordedCost extends ReconciliationSupport {
  origin:
    | 'paid'
    | 'unpaid'
    /** Gasto por aprobar: todavía no está en los libros, solo se avisa. */
    | 'pending'
    /** Dice que salió de otro banco propio. */
    | 'other_bank'
    /** Quien lo pagó dijo que salió de la caja o de otro medio. */
    | 'other_source'
    /** Lo registró la organización: esta tienda no puede corregirlo. */
    | 'organization'
    /** Toca este banco, después de los días que se ofrecen aquí. */
    | 'later'
    /** Toca este banco, pero esta tienda no lo ve. */
    | 'hidden';
  /** De dónde salió: la cuenta que se devuelve al pasarlo al banco. */
  account_id: number | null;
  /** La tienda de la que salió: el dinero vuelve a esa misma. */
  store_id: number | null;
  /** Es un costo del banco, no un gasto cualquiera del mismo valor. */
  bank_cost: boolean;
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
  /** Lo ya registrado que este ajuste pasa al banco, para no usarlo dos veces. */
  recorded?: RecordedCost[];
  /** Gastos del mismo valor que no dicen ser del banco: solo se avisan. */
  similar?: RecordedCost[];
  /** Gastos del banco de esas fechas que no explican ningún movimiento. */
  unrelated?: RecordedCost[];
}

export type CauseKind =
  | AdjustmentConcept
  | 'duplicate'
  | 'missing_support'
  | 'unrecorded_payment'
  | 'already_recorded'
  | 'unknown';

export interface LineCause {
  kind: CauseKind;
  label: string;
  reason: string;
  source: 'rules' | 'ai';
  /** Un gasto registrado por el mismo valor: puede ser este pago. */
  notice?: string;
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
  /** Costos ya contabilizados que no se pueden cruzar aquí. */
  recorded?: RecordedCost[];
  /** Pendientes de otros periodos: pueden ser los dueños de esos costos. */
  outside?: StatementLine[];
  /** Comisiones que Vendix registró sola y siguen por pagar. */
  commissions?: {
    /** De cada venta, por la clave de su registro. */
    by_sale: ReadonlyMap<string, RecordedCost[]>;
    /** Las de ventas con tarjeta o pasarela, desde el mes anterior. */
    card: RecordedCost[];
  };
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
  const commissionsOf = (sales: ReconciliationSupport[]): RecordedCost[] =>
    sales.flatMap(
      ({ kind, id }) =>
        input.commissions?.by_sale.get(supportKey(kind, id)) ?? [],
    );
  const costs = input.lines.flatMap((line): CostLine[] => {
    if (input.discarded.has(`recorded_expense|${line.id}`)) return [];
    const sales = claims.card.get(line.id);
    if (sales && commissionsOf(sales).length > 0) return [];
    if (sales) {
      const amount = feeOf(line, sales) / 100;
      return [{ ...line, type: 'debit', amount, cost: 'card_fee' }];
    }
    const cost = conceptOf(line) ?? aiConceptOf(line);
    return cost ? [{ ...line, cost }] : [];
  });
  const outside = (input.outside ?? []).filter((line) => conceptOf(line));
  const all_records = input.recorded ?? [];
  const pending = all_records.filter(({ origin }) => origin === 'pending');
  const records = all_records.filter(({ origin }) => origin !== 'pending');
  const recorded = assignRecorded(
    costs,
    outside,
    records.filter((record) => record.bank_cost),
  );
  const unexplained = (line: StatementLine) => !recorded.has(line.id);
  const similar = assignRecorded(
    costs.filter(unexplained),
    outside.filter(unexplained),
    records.filter((record) => !record.bank_cost),
  );
  // Aparte: otro gasto del mismo valor no puede tapar el que falta aprobar.
  const to_approve = assignRecorded(
    costs.filter(unexplained),
    outside.filter(unexplained),
    pending,
  );
  // Puede incluir uno de estos cobros con una suma que no se reconoce.
  const explained = new Set(
    [...recorded.values(), ...to_approve.values()].flat(),
  );
  const unrelated = all_records.filter(
    (record) =>
      record.bank_cost &&
      record.type === 'debit' &&
      ['paid', 'unpaid', 'pending', 'organization'].includes(record.origin) &&
      !explained.has(record),
  );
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
      for (const field of ['similar', 'unrelated'] as const) {
        const more = draft[field];
        if (more) {
          same[field] = [...new Set([...(same[field] ?? []), ...more])];
        }
      }
    } else drafts.set(draft.key, draft);
  };

  // Las que ya explican un abono neto no son un cobro aparte, y cada una se
  // paga una sola vez.
  const settled = new Set(
    [...claims.card.values()].flatMap(commissionsOf).map(({ id }) => id),
  );
  /**
   * Vendix ya registró esa comisión contra «Comisiones por pagar»: si es lo
   * que cobró el banco, se paga; si no, se avisa. Otro gasto lo doblaría.
   */
  const settleCommission = (
    line: StatementLine,
    draft: AdjustmentDraft,
    found: RecordedCost[],
    text: { sales: string; solution: string },
  ) => {
    const total = found.reduce((sum, item) => sum + toCents(item.amount), 0);
    const accounts = new Set(found.map((item) => item.account_id));
    const [account_id] = accounts;
    const registered = `Vendix ya registró ${money(total)} de comisión por ${text.sales}`;
    if (
      total !== Math.abs(draft.cents) ||
      accounts.size !== 1 ||
      account_id === null
    ) {
      return explain(
        line,
        'already_recorded',
        'Comisión ya registrada',
        `${registered} y el banco cobró ${money(Math.abs(draft.cents))}. No repitas el gasto: ${text.solution}`,
      );
    }
    if (input.discarded.has(`recorded_expense|${line.id}`)) {
      return propose(line, { ...draft, similar: found });
    }
    found.forEach(({ id }) => settled.add(id));
    propose(line, {
      line_ids: draft.line_ids,
      supports: draft.supports,
      cents: draft.cents,
      key: `expense:${found
        .slice(0, 4)
        .map((item) => item.id)
        .join('-')}:${line.id}`,
      concept: 'recorded_expense',
      source: 'rules',
      confidence: 0.8,
      reason: `${registered}. Se paga desde el banco, sin repetir el gasto`,
      fixed_account_id: account_id,
      recorded: found,
    });
  };

  /** Propone el ajuste, o lo que corresponda si el costo ya está registrado. */
  const proposeCost = (line: StatementLine, draft: AdjustmentDraft) => {
    const found = recorded.get(line.id);
    if (!found) {
      const unpaid = isAcquirerFee(line)
        ? (input.commissions?.card ?? []).filter(({ id }) => !settled.has(id))
        : [];
      const commissions = unpaid.filter((item) => isNear(line, item));
      if (commissions.length > 0) {
        return settleCommission(line, draft, commissions, {
          sales: 'las ventas con tarjeta de estas fechas',
          solution: 'registra el ajuste contra «Comisiones por pagar»',
        });
      }
      const before = unpaid.filter((item) => isMonthBefore(line, item));
      const due = Math.abs(draft.cents);
      if (
        before.some((item) => toCents(item.amount) === due) ||
        before.reduce((sum, item) => sum + toCents(item.amount), 0) === due
      ) {
        return explain(
          line,
          'already_recorded',
          'Comisión posiblemente registrada',
          `Vendix ya registró ${money(due)} de comisión por las ventas con tarjeta del mes anterior. Si es este cobro, registra el ajuste contra «Comisiones por pagar»; si es otro, contra la cuenta de comisiones`,
        );
      }
      const alike = [
        ...(to_approve.get(line.id) ?? []),
        ...(similar.get(line.id) ?? []),
      ].filter((item) => isNear(line, item));
      // Si ya dijo que no era un gasto registrado, no se le insiste.
      const loose =
        draft.cents < 0 && !input.discarded.has(`recorded_expense|${line.id}`)
          ? [...unrelated.filter((item) => isNear(line, item)), ...before]
          : [];
      return propose(line, {
        ...draft,
        ...(alike.length > 0 && { similar: alike }),
        ...(loose.length > 0 && { unrelated: loose }),
      });
    }
    const [{ account_id }] = found;
    const near = found.every((item) => isNear(line, item));
    if (
      !near ||
      account_id === null ||
      found.some(
        (item) => item.origin !== 'paid' || item.account_id !== account_id,
      )
    ) {
      return explain(
        line,
        'already_recorded',
        'Posiblemente ya registrado',
        recordedReason(found, near),
      );
    }
    const ids = found.slice(0, 4).map((item) => item.id);
    propose(line, {
      line_ids: draft.line_ids,
      supports: draft.supports,
      cents: draft.cents,
      // Con ventas de por medio, cada abono se aprueba aparte.
      key: [
        'expense',
        ids.join('-'),
        ...(draft.supports.length > 0 ? [line.id] : []),
      ].join(':'),
      concept: 'recorded_expense',
      source: 'rules',
      confidence: 0.7,
      reason: recordedReason(found, near),
      fixed_account_id: account_id,
      recorded: found,
    });
  };

  for (const line of input.lines) {
    const cents = signed(line);
    const alone = { line_ids: [line.id], supports: [], cents };
    const concept = conceptOf(line);
    if (concept) {
      proposeCost(line, {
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
        const draft: AdjustmentDraft = {
          key: `card_fee:${line.id}`,
          concept: 'card_fee',
          line_ids: [line.id],
          supports: sales,
          cents: cents - total,
          source: 'rules',
          confidence: 0.7,
          reason: `${sales.length === 1 ? 'Una venta suma' : `${sales.length} ventas suman`} ${money(total)}; el banco abonó ${money(cents)}`,
        };
        const commissions = commissionsOf(sales);
        if (commissions.length > 0) {
          settleCommission(line, draft, commissions, {
            sales: 'estas ventas',
            solution:
              'registra en Contabilidad la salida del banco contra «Comisiones por pagar», con la diferencia en su cuenta, y crúzala aquí con las ventas',
          });
        } else proposeCost(line, draft);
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
      proposeCost(line, {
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
    const same = all_records.filter(
      (item) =>
        signed(item) === cents && !explained.has(item) && isNear(line, item),
    );
    if (cents < 0 && same.length > 0) {
      causes.get(line.id)!.notice = sameValueNotice(same);
    }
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

type CostLine = StatementLine & { cost: AdjustmentConcept };

const shortDate = (date: string) => date.split('-').reverse().join('/');

/**
 * Del mismo mes, o a pocos días. Más lejos puede ser la cuota de otro mes.
 */
const isNear = (line: StatementLine, record: RecordedCost): boolean =>
  line.date.slice(0, 7) === record.date.slice(0, 7) ||
  Math.abs(daysBetween(line.date, record.date)) <= NEIGHBOR_DAYS;

/** Del mes calendario anterior al del movimiento. */
const isMonthBefore = (line: StatementLine, record: RecordedCost): boolean => {
  const month = new Date(`${line.date.slice(0, 7)}-01`);
  month.setUTCMonth(month.getUTCMonth() - 1);
  return month.toISOString().slice(0, 7) === record.date.slice(0, 7);
};

/** `Gasto #12 · Taxi (06/11/2026) y 2 más`. */
const recordName = (record: RecordedCost, total: number): string =>
  `${[record.label, record.description].filter(Boolean).join(' · ')} (${shortDate(record.date)}${record.origin === 'pending' ? ', por aprobar' : ''})${total > 1 ? ` y ${total - 1} más` : ''}`;

/** Aviso de los gastos que podrían ser este cobro; decide la persona. */
export function draftNotice({
  similar,
  unrelated,
}: Pick<AdjustmentDraft, 'similar' | 'unrelated'>): string | undefined {
  const notices = [
    ...(similar
      ? [
          `Mismo valor que ${recordName(similar[0], similar.length)}. Revisa que no sea este cobro`,
        ]
      : []),
    ...(unrelated
      ? [
          `${recordName(unrelated[0], unrelated.length)} no coincide con ningún movimiento. Revisa que no incluya este cobro`,
        ]
      : []),
  ];
  return notices.length > 0 ? notices.join('. ') : undefined;
}

/** Qué hacer si un pago cualquiera es el gasto que ya está registrado. */
function sameValueNotice(found: RecordedCost[]): string {
  const [record] = found;
  if (record.origin === 'hidden') return recordedReason(found, true);
  const next: Record<Exclude<RecordedCost['origin'], 'hidden'>, string> = {
    paid: 'registra el ajuste contra la cuenta de donde salió, como Caja, y no contra la del gasto',
    unpaid: 'márcalo como pagado en Gastos y vuelve aquí',
    pending: 'apruébalo y márcalo como pagado en Gastos antes de ajustar',
    other_bank: 'corrige primero de qué banco salió',
    other_source:
      'revisa primero de dónde salió: el gasto dice que no fue del banco',
    organization:
      'pide a quien lleva la contabilidad de la organización que lo pase a este banco',
    later: 'se cruza en la conciliación de esa fecha',
  };
  return `Mismo valor que ${recordName(record, found.length)}. Si es este pago, ${next[record.origin]}`;
}

/** Qué registro se parece y qué hacer con él. */
function recordedReason(found: RecordedCost[], near: boolean): string {
  const other = found.find((item) => item.origin !== 'paid') ?? found[0];
  if (other.origin === 'hidden') {
    return 'La organización tiene un registro por este valor que esta tienda no ve. Revísalo con quien lleva su contabilidad';
  }
  const text = recordName(other, found.length);
  switch (other.origin) {
    case 'later':
      return `${text} tiene este valor. Se cruza en la conciliación de esa fecha`;
    case 'unpaid':
      return `${text} ya está en los libros, sin pagar. Márcalo como pagado y vuelve aquí`;
    case 'other_bank':
      return `${text} ya está en los libros y salió de otro banco. Revísalo antes de registrar otro ajuste`;
    case 'other_source':
      return `${text} ya está en los libros y dice que no salió del banco. Revísalo antes de registrar otro ajuste`;
    case 'organization':
      return `${text} ya está en los libros y lo registró la organización. Pide a quien lleva su contabilidad que lo pase a este banco`;
    default:
      if (!near) {
        return `${text} tiene este valor, pero es de otra fecha. Si es otro cobro, registra el ajuste`;
      }
      if (
        found.some(
          (item) =>
            item.account_id === null || item.account_id !== other.account_id,
        )
      ) {
        return `${text} ya está en los libros y salió de varias cuentas. Corrígelo con un asiento en Contabilidad`;
      }
      return `${text} ya está en los libros y no salió del banco. Se corrige de dónde salió, sin repetir el gasto`;
  }
}

/**
 * Qué costo ya registrado corresponde a cada movimiento: uno por uno, un total
 * de varios movimientos o varios registros de uno solo. Cada registro se usa
 * una vez y gana el más cercano en fecha.
 */
function assignRecorded(
  costs: CostLine[],
  outside: StatementLine[],
  records: RecordedCost[],
): Map<number, RecordedCost[]> {
  const found = new Map<number, RecordedCost[]>();
  if (costs.length === 0 || records.length === 0) return found;
  const used = new Set<number>();
  const by_id = new Map(records.map((record) => [record.id, record]));
  const by_value = new Map<number, RecordedCost[]>();
  for (const record of records) {
    const key = signed(record);
    by_value.set(key, [...(by_value.get(key) ?? []), record]);
  }
  const single = (
    accept: (record: RecordedCost, line: StatementLine) => boolean,
  ) =>
    [...costs, ...outside]
      .flatMap((line) =>
        (by_value.get(signed(line)) ?? [])
          .filter((record) => accept(record, line))
          .map((record) => ({
            line,
            record,
            days: Math.abs(daysBetween(line.date, record.date)),
          })),
      )
      .sort((a, b) => a.days - b.days)
      .forEach(({ line, record }) => {
        if (found.has(line.id) || used.has(record.id)) return;
        found.set(line.id, [record]);
        used.add(record.id);
      });

  // Primero lo del mismo valor y cercano; lo lejano, después de los totales.
  single((record, line) => record.bank_cost && isNear(line, record));
  const line_of = new Map(costs.map((line) => [line.id, line]));
  const groups = suggestRecorded(
    costs.filter((line) => !found.has(line.id)),
    records.filter((record) => !used.has(record.id)),
    new Map(),
    (item) => line_of.get(item.id)?.cost ?? conceptOf(item),
  )
    .map((match) => ({
      match,
      days: Math.max(
        ...match.supports.map(({ date }) =>
          farthestDays(
            match.line_ids.map((id) => line_of.get(id)!),
            date,
          ),
        ),
      ),
    }))
    .sort((a, b) => a.days - b.days);
  for (const { match } of groups) {
    if (
      match.line_ids.length + match.supports.length === 2 ||
      match.line_ids.some((id) => found.has(id)) ||
      match.supports.some(({ id }) => used.has(id))
    ) {
      continue;
    }
    const group = match.supports.map(({ id }) => by_id.get(id)!);
    match.line_ids.forEach((id) => found.set(id, group));
    group.forEach(({ id }) => used.add(id));
  }
  single(() => true);
  return found;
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
