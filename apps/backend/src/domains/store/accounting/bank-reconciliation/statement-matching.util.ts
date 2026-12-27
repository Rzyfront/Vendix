/**
 * QUI-1330 — reglas puras del cruce y de los movimientos repetidos. Sin Nest
 * ni Prisma: se prueban solas.
 */

export type SupportKind = 'entry' | 'payment' | 'expense';

/** Registro de Vendix que puede soportar una línea del banco. */
export interface ReconciliationSupport {
  kind: SupportKind;
  id: number;
  /** Día calendario `YYYY-MM-DD`. */
  date: string;
  label: string;
  description: string;
  amount: number;
  /** Sentido visto desde el banco: `credit` = entra dinero. */
  type: 'credit' | 'debit';
  /** Si queda sin cruzar, impide completar. */
  required: boolean;
  /** Un asiento anulado o reversado explica la diferencia, pero no se cruza. */
  selectable: boolean;
  /**
   * Cruzado en otra conciliación que sigue abierta, o reversión de un asiento
   * de otro periodo.
   */
  blocked_by?: 'other_reconciliation' | 'other_period_reversal';
  /** De un periodo ya cerrado: solo lo cruza una persona. */
  closed_period?: boolean;
  /** Fecha en los días vecinos al periodo: se ofrece, no es obligatorio. */
  neighbor?: boolean;
  /** Posterior al último día del periodo: solo lo cruza una persona. */
  later?: boolean;
  /** Pendiente de un cierre con nota anterior. */
  carried?: boolean;
  /** Saldo con el que empezaron los libros: nunca pasó por el banco. */
  opening?: boolean;
  /** No dice de qué banco es: como mucho, el cruce es probable. */
  unassigned?: boolean;
  /** Referencia de la pasarela o del banco. */
  reference?: string | null;
  /** Medio de pago: un abono suele juntar las ventas de uno solo. */
  channel?: string | null;
}

export interface StatementLine {
  id: number;
  date: string;
  description: string;
  amount: number;
  type: 'credit' | 'debit';
  reference?: string | null;
  /**
   * Movimiento de los días vecinos al periodo: compite por los registros, pero
   * se cruza en su propia conciliación.
   */
  outside?: boolean;
  /** De un periodo anterior ya cerrado, sin explicar. */
  carried?: boolean;
}

export type MatchRule =
  | 'exact'
  | 'reference'
  | 'amount_date'
  | 'approximate'
  | 'group';

/** Un movimiento con varios registros, o varios movimientos con uno solo. */
export interface ProposedMatch {
  line_ids: number[];
  supports: ReconciliationSupport[];
  rule: MatchRule;
  /** Entre 0 y 1. */
  confidence: number;
  /** En palabras y sin datos del extracto. */
  reason: string;
}

/** Por debajo de esto el cruce se marca «Probable» (P4). */
export const PROBABLE_BELOW = 0.8;
/** Días de diferencia que el automático acepta entre banco y registro. */
export const MATCH_DAYS = 3;
/** Días vecinos que se ofrecen: un viernes con lunes festivo llega el martes. */
export const NEIGHBOR_DAYS = 5;

const GROUP_CONFIDENCE = 0.65;
const MAX_SUGGESTIONS = 5;
const MAX_GROUP_SUGGESTIONS = 3;
/** Registros que se combinan para sugerir sumas de dos o tres. */
const COMBINATION_POOL = 40;
/** Tope de combinaciones por lectura: la pantalla no espera por sugerencias. */
const COMBINATION_BUDGET = 300_000;

export const toCents = (value: unknown): number =>
  Math.round(Number(value ?? 0) * 100);

export const supportKey = (kind: SupportKind, id: number): string =>
  `${kind}:${id}`;

const keyOf = (support: ReconciliationSupport): string =>
  supportKey(support.kind, support.id);

/** Identifica un cruce para no repetir el que una persona deshizo. */
export function matchSignature(line_ids: number[], keys: string[]): string {
  return `${[...line_ids].sort((a, b) => a - b).join(',')}|${[...keys].sort().join(',')}`;
}

const DAY_MS = 86_400_000;

const daysApart = (a: string, b: string): number =>
  Math.abs(Math.round((Date.parse(a) - Date.parse(b)) / DAY_MS));

/** Orden de dos días `YYYY-MM-DD`; `localeCompare` cuesta mucho más. */
const compareDays = (a: { date: string }, b: { date: string }): number =>
  a.date === b.date ? 0 : a.date < b.date ? -1 : 1;

/** Agrupa por valor y sentido: solo esos pueden cruzarse uno a uno. */
const valueKey = (item: { type: string; amount: number }) =>
  `${item.type}|${toCents(item.amount)}`;
function groupBy<T>(
  items: T[],
  key: (item: NoInfer<T>) => string,
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const value = key(item);
    const group = groups.get(value);
    if (group) group.push(item);
    else groups.set(value, [item]);
  }
  return groups;
}

/**
 * Lo de un sentido entre dos días alrededor de una fecha, en su orden
 * original, sin recorrer el mes completo por cada movimiento.
 */
function byDay<T extends { type: string; date: string }>(items: T[]) {
  const days = groupBy(
    items.map((item, index) => ({ item, index })),
    ({ item }) => `${item.type}|${item.date}`,
  );
  return (type: string, date: string, from: number, to: number): T[] => {
    const start = Date.parse(date);
    const found: Array<{ item: T; index: number }> = [];
    for (let day = from; day <= to; day++) {
      const key = new Date(start + day * DAY_MS).toISOString().slice(0, 10);
      found.push(...(days.get(`${type}|${key}`) ?? []));
    }
    return found.sort((a, b) => a.index - b.index).map(({ item }) => item);
  };
}
type DayIndex<T> = (
  type: string,
  date: string,
  from: number,
  to: number,
) => T[];

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

// ─── Referencias ─────────────────────────────────────────────────────

/** Números largos que identifican una operación; una fecha no lo hace. */
function referenceTokens(...texts: Array<string | null | undefined>): string[] {
  return texts
    .flatMap((text) => (text ?? '').toLowerCase().split(/[\s·|,;:]+/))
    .map((token) => token.replace(/[^a-z0-9]/g, ''))
    .filter(
      (token) =>
        token.length >= 6 &&
        (token.match(/\d/g)?.length ?? 0) >= 4 &&
        !/^(19|20)\d{6}$/.test(token) &&
        !/^\d{4}(19|20)\d{2}$/.test(token),
    );
}

/**
 * Pares que comparten una referencia que no aparece en ningún otro movimiento
 * ni registro. El número de la cuenta, que sale en todos, no cuenta.
 */
function referencePairs(
  lines: StatementLine[],
  supports: ReconciliationSupport[],
): Set<string> {
  const owners = <T>(items: T[], tokens: (item: T) => string[]) => {
    const index = new Map<string, T | null>();
    for (const item of items) {
      for (const token of new Set(tokens(item))) {
        index.set(token, index.has(token) ? null : item);
      }
    }
    return index;
  };
  const by_line = owners(lines, (line) =>
    referenceTokens(line.reference, line.description),
  );
  const by_support = owners(supports, (support) =>
    referenceTokens(support.reference, support.label, support.description),
  );
  const pairs = new Set<string>();
  for (const [token, line] of by_line) {
    const support = by_support.get(token);
    if (line && support) pairs.add(`${line.id}|${keyOf(support)}`);
  }
  return pairs;
}

// ─── Uno a uno ───────────────────────────────────────────────────────

function pairReason(
  line: StatementLine,
  support: ReconciliationSupport,
  evidence: { reference?: boolean; text?: boolean; contested?: boolean } = {},
): string {
  const days = daysApart(line.date, support.date);
  return [
    'Mismo valor',
    days === 0 ? 'mismo día' : `${plural(days, 'día', 'días')} de diferencia`,
    ...(evidence.reference ? ['misma referencia'] : []),
    ...(evidence.text ? ['misma descripción'] : []),
    ...(evidence.contested ? ['hay otros iguales en días cercanos'] : []),
    ...(support.unassigned
      ? [
          support.kind === 'expense'
            ? 'el gasto no dice de qué banco salió'
            : 'la venta no tiene banco asignado',
        ]
      : []),
  ].join(', ');
}

const similarText = (line: StatementLine, support: ReconciliationSupport) =>
  textSimilarity(
    line.description.slice(0, 80),
    support.description.slice(0, 80),
  ) > 0.8;

function pairConfidence(days: number, sole: boolean, unassigned = false) {
  const base = days === 0 ? 0.9 : 0.75 - 0.05 * days;
  return sole && !unassigned ? base : Math.min(base, 0.75);
}

/**
 * Cruza movimientos y registros del mismo valor y sentido. Primero lo que se
 * reconoce por referencia o descripción; después por fecha, siempre que no
 * sobre ningún otro candidato: si sobra, no escoge (P4).
 */
function matchSameValue(
  lines: StatementLine[],
  supports: ReconciliationSupport[],
  references: Set<string>,
): ProposedMatch[] {
  const proposals: ProposedMatch[] = [];
  let left_lines = lines;
  let left_supports = supports;
  const near = (a: { date: string }, b: { date: string }) =>
    daysApart(a.date, b.date) <= MATCH_DAYS;
  /** Hay otro igual cerca: el cruce es, como mucho, probable. */
  const isContested = (line: StatementLine, support: ReconciliationSupport) =>
    supports.filter((item) => near(item, line)).length > 1 ||
    lines.filter((item) => near(item, support)).length > 1;

  const propose = (
    line: StatementLine,
    support: ReconciliationSupport,
    rule: MatchRule,
    confidence: number,
    reason: string,
  ) => {
    proposals.push({
      line_ids: [line.id],
      supports: [support],
      rule,
      confidence,
      reason,
    });
  };

  const takeUnique = (
    accept: (line: StatementLine, support: ReconciliationSupport) => boolean,
    done: (line: StatementLine, support: ReconciliationSupport) => void,
  ) => {
    const edges = left_lines.flatMap((line) =>
      left_supports
        .filter((support) => accept(line, support))
        .map((support) => ({ line, support })),
    );
    const count = <T>(items: T[]) =>
      items.reduce(
        (map, item) => map.set(item, (map.get(item) ?? 0) + 1),
        new Map<T, number>(),
      );
    const of_line = count(edges.map((edge) => edge.line));
    const of_support = count(edges.map((edge) => edge.support));
    const unique = edges.filter(
      ({ line, support }) =>
        of_line.get(line) === 1 && of_support.get(support) === 1,
    );
    unique.forEach(({ line, support }) => done(line, support));
    const used_lines = new Set(unique.map((edge) => edge.line));
    const used_supports = new Set(unique.map((edge) => edge.support));
    left_lines = left_lines.filter((line) => !used_lines.has(line));
    left_supports = left_supports.filter((item) => !used_supports.has(item));
  };
  takeUnique(
    (line, support) => references.has(`${line.id}|${keyOf(support)}`),
    (line, support) =>
      propose(
        line,
        support,
        'reference',
        0.98,
        pairReason(line, support, { reference: true }),
      ),
  );
  // Lo que se cruza por descripción puede ser solo probable: quien queda por
  // descarte no es más seguro que eso.
  const rival_lines = left_lines;
  const rival_supports = left_supports;
  takeUnique(
    (line, support) => line.date === support.date && similarText(line, support),
    (line, support) =>
      propose(
        line,
        support,
        'exact',
        support.unassigned || isContested(line, support)
          ? pairConfidence(0, false)
          : 1,
        pairReason(line, support, {
          text: true,
          contested: isContested(line, support),
        }),
      ),
  );

  // Por fecha: el mismo día primero y, a igual distancia, el registro anterior
  // al movimiento.
  const order = <T extends { date: string; id: number }>(items: T[]) =>
    [...items].sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  const free_lines = new Set(order(left_lines));
  const free_supports = new Set(order(left_supports));
  const pairs: Array<{ line: StatementLine; support: ReconciliationSupport }> =
    [];
  for (let distance = 0; distance <= MATCH_DAYS; distance++) {
    for (const line of [...free_lines]) {
      const near = [...free_supports].filter(
        (support) => daysApart(line.date, support.date) === distance,
      );
      const support = near.find((item) => item.date <= line.date) ?? near[0];
      if (!support) continue;
      pairs.push({ line, support });
      free_lines.delete(line);
      free_supports.delete(support);
    }
  }

  for (const { line, support } of pairs) {
    const distance = daysApart(line.date, support.date);
    const other_support = [...free_supports].some((item) => near(item, line));
    const other_line = [...free_lines].some(
      (item) =>
        daysApart(item.date, support.date) <= distance &&
        // Dos movimientos idénticos: da igual cuál de los dos.
        (item.date !== line.date || item.description !== line.description),
    );
    if (other_support || other_line) continue;
    const contested =
      rival_supports.filter((item) => near(item, line)).length > 1 ||
      rival_lines.filter((item) => near(item, support)).length > 1;
    propose(
      line,
      support,
      distance === 0 ? 'amount_date' : 'approximate',
      pairConfidence(distance, !contested, support.unassigned),
      pairReason(line, support, { contested }),
    );
  }
  return proposals;
}

// ─── Grupos ──────────────────────────────────────────────────────────

export interface GroupItem {
  date: string;
  cents: number;
  channel: string | null;
}

/**
 * Grupos que se explican solos: todo lo de uno o varios días seguidos, o todo
 * lo de un mismo medio en esos días, con suma exacta. Una suma casual de
 * cualquier subconjunto no basta para cruzar.
 */
export function wholeGroups<T extends GroupItem>(
  target: number,
  pool: T[],
): T[][] {
  const found = new Map<string, T[]>();
  const sizes = new Map<string, number>();
  for (const { channel } of pool) {
    if (channel) sizes.set(channel, (sizes.get(channel) ?? 0) + 1);
  }
  const channels = [...sizes.keys()].filter((key) => sizes.get(key) !== 1);
  for (const channel of [null, ...channels]) {
    const items = pool
      .filter((item) => channel === null || item.channel === channel)
      .sort(compareDays);
    const days = [...groupBy(items, (item) => item.date).values()].map(
      (group) => ({
        group,
        total: group.reduce((sum, item) => sum + item.cents, 0),
      }),
    );
    for (let from = 0; from < days.length; from++) {
      let total = 0;
      for (let to = from; to < days.length; to++) {
        total += days[to].total;
        if (total > target) break;
        if (total !== target) continue;
        const group = days.slice(from, to + 1).flatMap((day) => day.group);
        if (group.length > 1) {
          found.set(group.map((item) => pool.indexOf(item)).join(','), group);
        }
      }
    }
  }
  return [...found.values()];
}

type GroupLine = GroupItem & { line: StatementLine };
type GroupSupport = GroupItem & { support: ReconciliationSupport };

const asGroupLine = (line: StatementLine): GroupLine => ({
  line,
  date: line.date,
  cents: toCents(line.amount),
  channel: line.description
    .toLowerCase()
    .replace(/[\d\s]+/g, ' ')
    .trim(),
});
const asGroupSupport = (support: ReconciliationSupport): GroupSupport => ({
  support,
  date: support.date,
  cents: toCents(support.amount),
  channel: support.channel ?? null,
});

/** Ventas y gastos que caben en un movimiento: del mismo día o antes. */
const supportsBefore = (
  line: StatementLine,
  supports: DayIndex<ReconciliationSupport>,
): GroupSupport[] =>
  supports(line.type, line.date, -NEIGHBOR_DAYS, 0).map(asGroupSupport);

const linesNear = (
  support: ReconciliationSupport,
  lines: DayIndex<StatementLine>,
): GroupLine[] =>
  lines(support.type, support.date, -MATCH_DAYS, MATCH_DAYS).map(asGroupLine);

const shortDay = (date: string) => date.slice(5).split('-').reverse().join('/');
function daySpan(items: Array<{ date: string }>): string {
  const days = items.map((item) => item.date).sort();
  const [first, last] = [days[0], days[days.length - 1]];
  return first === last
    ? `del ${shortDay(first)}`
    : `del ${shortDay(first)} al ${shortDay(last)}`;
}

function severalSupports(
  line: StatementLine,
  supports: ReconciliationSupport[],
): ProposedMatch {
  return {
    line_ids: [line.id],
    supports,
    rule: 'group',
    confidence: GROUP_CONFIDENCE,
    reason: `Suma exacta de ${supports.length} registros ${daySpan(supports)}`,
  };
}
function severalLines(
  lines: StatementLine[],
  support: ReconciliationSupport,
): ProposedMatch {
  return {
    line_ids: lines.map((line) => line.id),
    supports: [support],
    rule: 'group',
    confidence: GROUP_CONFIDENCE,
    reason: `${lines.length} movimientos ${daySpan(lines)} suman exacto este registro`,
  };
}

function matchGroups(
  lines: StatementLine[],
  supports: ReconciliationSupport[],
): ProposedMatch[] {
  // Lo que ya tiene un candidato de su mismo valor no se mete en un grupo.
  const near = (a: { date: string }, b: { date: string }) =>
    daysApart(a.date, b.date) <= MATCH_DAYS;
  const supports_by_value = groupBy(supports, valueKey);
  const lines_by_value = groupBy(lines, valueKey);
  const alone_line = new Set(
    lines.filter(
      (line) =>
        !supports_by_value
          .get(valueKey(line))
          ?.some((item) => near(line, item)),
    ),
  );
  const alone_support = new Set(
    supports.filter(
      (item) =>
        !lines_by_value.get(valueKey(item))?.some((line) => near(line, item)),
    ),
  );
  const supports_by_day = byDay(supports);
  const lines_by_day = byDay(lines);
  const candidates: ProposedMatch[] = [];
  for (const line of alone_line) {
    const groups = wholeGroups(
      toCents(line.amount),
      supportsBefore(line, supports_by_day),
    );
    if (
      groups.length === 1 &&
      groups[0].every(({ support }) => alone_support.has(support))
    ) {
      candidates.push(
        severalSupports(
          line,
          groups[0].map((item) => item.support),
        ),
      );
    }
  }
  for (const support of alone_support) {
    const groups = wholeGroups(
      toCents(support.amount),
      linesNear(support, lines_by_day),
    );
    if (
      groups.length === 1 &&
      groups[0].every(({ line }) => alone_line.has(line))
    ) {
      candidates.push(
        severalLines(
          groups[0].map((item) => item.line),
          support,
        ),
      );
    }
  }
  // Dos grupos que se disputan algo: decide una persona.
  const uses = new Map<string, number>();
  const membersOf = (match: ProposedMatch) => [
    ...match.line_ids.map((id) => `line:${id}`),
    ...match.supports.map(keyOf),
  ];
  for (const member of candidates.flatMap(membersOf)) {
    uses.set(member, (uses.get(member) ?? 0) + 1);
  }
  return candidates.filter((match) =>
    membersOf(match).every((member) => uses.get(member) === 1),
  );
}

/** Lo que se cruza sin preguntar: lo claro y lo probable (P4). */
export function proposeMatches(
  lines: StatementLine[],
  supports: ReconciliationSupport[],
  undone: ReadonlySet<string> = new Set(),
): ProposedMatch[] {
  const available = supports.filter(
    // Lo de un periodo ya cerrado lo decide una persona.
    (support) =>
      support.selectable && !support.closed_period && !support.opening,
  );
  const references = referencePairs(lines, available);
  const by_value = groupBy(available, valueKey);
  const lines_by_value = groupBy(
    lines.filter((line) => by_value.has(valueKey(line))),
    valueKey,
  );

  const pairs = [...lines_by_value].flatMap(([key, same]) =>
    matchSameValue(same, by_value.get(key) ?? [], references),
  );
  const used_lines = new Set(pairs.flatMap((match) => match.line_ids));
  const used_supports = new Set(
    pairs.flatMap((match) => match.supports.map(keyOf)),
  );
  const groups = matchGroups(
    lines.filter((line) => !used_lines.has(line.id)),
    available.filter((support) => !used_supports.has(keyOf(support))),
  );

  const outside = new Set(
    lines.filter((line) => line.outside).map((line) => line.id),
  );
  return [...pairs, ...groups].filter(
    (match) =>
      !match.line_ids.some((id) => outside.has(id)) &&
      // Una venta de después del cierre pudo llegar en otro abono: compite,
      // pero la decide una persona.
      !match.supports.some((support) => support.later) &&
      !undone.has(matchSignature(match.line_ids, match.supports.map(keyOf))),
  );
}

// ─── Sugerencias ─────────────────────────────────────────────────────

/** Combinaciones de dos o tres con suma exacta; ninguna si hay demasiadas. */
function exactCombinations<T extends GroupItem>(
  target: number,
  pool: T[],
  budget: { left: number },
): T[][] {
  const found: T[][] = [];
  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      const two = pool[i].cents + pool[j].cents;
      if (two === target) found.push([pool[i], pool[j]]);
      if (two < target) {
        for (let k = j + 1; k < pool.length; k++) {
          if (budget.left-- <= 0) return [];
          if (two + pool[k].cents === target) {
            found.push([pool[i], pool[j], pool[k]]);
          }
        }
      }
      // Muchas sumas casuales no explican nada.
      if (found.length > MAX_GROUP_SUGGESTIONS) return [];
    }
  }
  return found;
}

/** Candidatos por movimiento pendiente, para que una persona escoja. */
export function suggestMatches(
  lines: StatementLine[],
  supports: ReconciliationSupport[],
): Map<number, ProposedMatch[]> {
  const available = supports.filter((support) => support.selectable);
  const references = referencePairs(lines, available);
  const budget = { left: COMBINATION_BUDGET };
  const result = new Map<number, ProposedMatch[]>();
  const add = (match: ProposedMatch) => {
    for (const id of match.line_ids) {
      result.set(id, [...(result.get(id) ?? []), match]);
    }
  };

  const by_value = groupBy(available, valueKey);
  const supports_by_day = byDay(available);
  for (const line of lines) {
    (by_value.get(valueKey(line)) ?? [])
      .map((support) => ({
        support,
        days: daysApart(line.date, support.date),
        reference: references.has(`${line.id}|${keyOf(support)}`),
      }))
      .filter(
        ({ support, days, reference }) =>
          reference ||
          support.closed_period ||
          support.carried ||
          line.carried ||
          days <= NEIGHBOR_DAYS,
      )
      .sort(
        (a, b) => Number(b.reference) - Number(a.reference) || a.days - b.days,
      )
      .slice(0, MAX_SUGGESTIONS)
      .forEach(({ support, days, reference }, _, all) =>
        add({
          line_ids: [line.id],
          supports: [support],
          rule: reference ? 'reference' : 'approximate',
          confidence: reference
            ? 0.98
            : Math.max(
                0.3,
                pairConfidence(days, all.length === 1, support.unassigned),
              ),
          reason: pairReason(line, support, { reference }),
        }),
      );
  }

  const groupsOf = <T extends GroupItem>(target: number, pool: T[]): T[][] => {
    const whole = wholeGroups(target, pool);
    if (whole.length > 0) return whole.slice(0, MAX_GROUP_SUGGESTIONS);
    return exactCombinations(target, pool.slice(0, COMBINATION_POOL), budget);
  };
  const single = new Set(result.keys());
  const paired = new Set(
    [...result.values()].flat().flatMap((match) => match.supports.map(keyOf)),
  );
  for (const line of lines) {
    if (single.has(line.id)) continue;
    const near = supportsBefore(line, supports_by_day).sort((a, b) =>
      compareDays(b, a),
    );
    groupsOf(toCents(line.amount), near).forEach((group) =>
      add(
        severalSupports(
          line,
          group.map((item) => item.support),
        ),
      ),
    );
  }
  const loose = byDay(lines.filter((line) => !single.has(line.id)));
  for (const support of available) {
    if (paired.has(keyOf(support))) continue;
    groupsOf(toCents(support.amount), linesNear(support, loose)).forEach(
      (group) =>
        add(
          severalLines(
            group.map((item) => item.line),
            support,
          ),
        ),
    );
  }
  return result;
}

/** La comisión y su IVA: suelen registrarse juntos, sin el 4×1000. */
const FEE = 'bank_fee';
const FEE_VAT = 'bank_fee_vat';

/** Días entre un registro y el más lejano de sus movimientos. */
export const farthestDays = (
  items: Array<{ date: string }>,
  date: string,
): number => Math.max(...items.map((item) => daysApart(item.date, date)));

/** Primero lo más cercano: el mismo total puede repetirse cada mes. */
const closestFirst = <T extends { date: string }>(
  groups: T[][],
  date: string,
): T[][] =>
  [...groups].sort((a, b) => farthestDays(a, date) - farthestDays(b, date));

/**
 * Cada comisión con el IVA de su mismo día, por `sentido|total`. Si hay varias
 * iguales, cada una va con un IVA distinto.
 */
function feesWithVat(
  costs: Array<GroupLine & { cost: string }>,
): Map<string, GroupLine[][]> {
  const pairs = new Map<string, GroupLine[][]>();
  const days = groupBy(costs, ({ line }) => `${line.type}|${line.date}`);
  for (const day of days.values()) {
    const by_cents = (cost: string) => [
      ...groupBy(
        day.filter((item) => item.cost === cost),
        ({ cents }) => `${cents}`,
      ).values(),
    ];
    const vats = by_cents(FEE_VAT);
    for (const fees of by_cents(FEE)) {
      for (const taxes of vats) {
        const key = `${fees[0].line.type}|${fees[0].cents + taxes[0].cents}`;
        const same = fees
          .slice(0, taxes.length)
          .map((fee, index) => [fee, taxes[index]]);
        pairs.set(key, [...(pairs.get(key) ?? []), ...same]);
      }
    }
  }
  return pairs;
}

/**
 * Lo que puede estar ya en los libros con otra fecha: quien registra las
 * comisiones a fin de mes, una por una o en un total, no las tiene cerca del
 * día del banco. Mira todos los registros a la vista y solo sugiere: decide una
 * persona. `costOf` dice qué costo del banco es un movimiento o un registro.
 */
export function suggestRecorded(
  lines: StatementLine[],
  supports: ReconciliationSupport[],
  known: ReadonlyMap<number, ProposedMatch[]>,
  costOf: (
    item: Pick<StatementLine, 'id' | 'description' | 'type'>,
  ) => string | null,
): ProposedMatch[] {
  const available = supports.filter(
    (support) => support.selectable && !support.opening,
  );
  const found = new Map<string, ProposedMatch>();
  const add = (match: ProposedMatch) =>
    found.set(matchSignature(match.line_ids, match.supports.map(keyOf)), match);

  const by_value = groupBy(available, valueKey);
  const loose = lines.filter((line) => !known.has(line.id));
  for (const line of loose) {
    [...(by_value.get(valueKey(line)) ?? [])]
      .sort(
        (a, b) => daysApart(line.date, a.date) - daysApart(line.date, b.date),
      )
      .slice(0, MAX_SUGGESTIONS)
      .forEach((support) =>
        add({
          line_ids: [line.id],
          supports: [support],
          rule: 'approximate',
          confidence: 0.3,
          reason: pairReason(line, support),
        }),
      );
  }

  // Un total por concepto, de las comisiones con su IVA o de todos los costos
  // del banco juntos. Con y sin lo que ya tiene un candidato: ese parecido puede ser casual.
  const costs = lines.flatMap((line) => {
    const cost = costOf(line);
    return cost ? { ...asGroupLine(line), channel: null, cost } : [];
  });
  const alone = costs.filter(
    ({ line }) => !known.has(line.id) && !by_value.has(valueKey(line)),
  );
  for (const set of alone.length === costs.length ? [costs] : [costs, alone]) {
    const pools = [
      ...groupBy(set, ({ line, cost }) => `${line.type}|${cost}`).values(),
      ...groupBy(
        set.filter(({ cost }) => cost === FEE || cost === FEE_VAT),
        ({ line }) => line.type,
      ).values(),
      ...groupBy(set, ({ line }) => line.type).values(),
    ];
    for (const pool of pools) {
      for (const support of available) {
        if (support.type !== pool[0].line.type) continue;
        closestFirst(wholeGroups(toCents(support.amount), pool), support.date)
          .slice(0, MAX_GROUP_SUGGESTIONS)
          .forEach((group) =>
            add(
              severalLines(
                group.map((item) => item.line),
                support,
              ),
            ),
          );
      }
    }
  }

  // Un solo cobro con su IVA, aunque ese día haya otros. Cada registro toma el
  // par libre más cercano, para que varios iguales no se disputen el mismo.
  for (const [key, pairs] of feesWithVat(costs)) {
    const free = new Set(pairs);
    for (const support of by_value.get(key) ?? []) {
      const days = (pair: GroupLine[]) => farthestDays(pair, support.date);
      const pair = (free.size > 0 ? [...free] : pairs).reduce((best, item) =>
        days(item) < days(best) ? item : best,
      );
      free.delete(pair);
      add(
        severalLines(
          pair.map((item) => item.line),
          support,
        ),
      );
    }
  }

  // Un solo cobro del banco, registrado por partes.
  const recorded = available
    .filter((support) => costOf({ ...support, id: 0 }) !== null)
    .map((support) => ({ ...asGroupSupport(support), channel: null }));
  for (const { line } of alone) {
    wholeGroups(
      toCents(line.amount),
      recorded.filter(({ support }) => support.type === line.type),
    )
      .slice(0, MAX_GROUP_SUGGESTIONS)
      .forEach((group) =>
        add(
          severalSupports(
            line,
            group.map((item) => item.support),
          ),
        ),
      );
  }
  return [...found.values()];
}

export interface RepeatableRow {
  date: Date;
  amount: number;
  type: 'credit' | 'debit';
  description: string;
}

/** Contenido de un movimiento: lo que lo hace igual a otro. */
export function rowFingerprint(row: RepeatableRow): string {
  return [
    toDayString(row.date),
    toCents(row.amount),
    row.type,
    row.description.trim(),
  ].join('|');
}

/**
 * Separa lo nuevo de lo ya importado contando movimientos iguales: si el
 * archivo trae dos QR idénticos y no hay ninguno guardado, entran los dos; al
 * volver a subirlo, los dos ya existen (H13).
 */
export function splitRepeatedRows<T extends RepeatableRow>(
  rows: T[],
  existing: RepeatableRow[],
): { fresh: T[]; repeated: number } {
  const stored = new Map<string, number>();
  for (const row of existing) {
    const key = rowFingerprint(row);
    stored.set(key, (stored.get(key) ?? 0) + 1);
  }
  const fresh: T[] = [];
  let repeated = 0;
  for (const row of rows) {
    const key = rowFingerprint(row);
    const left = stored.get(key) ?? 0;
    if (left > 0) {
      stored.set(key, left - 1);
      repeated++;
    } else {
      fresh.push(row);
    }
  }
  return { fresh, repeated };
}

/**
 * Día calendario de una fecha del extracto. Los lectores construyen la fecha
 * en hora local del proceso; una columna `date` de la base llega como
 * medianoche UTC.
 */
export function toDayString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function textSimilarity(a: string, b: string): number {
  const left = (a ?? '').toLowerCase().trim();
  const right = (b ?? '').toLowerCase().trim();
  if (!left || !right) return 0;
  if (left === right) return 1;
  let previous = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    for (let j = 1; j <= right.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return 1 - previous[right.length] / Math.max(left.length, right.length);
}
