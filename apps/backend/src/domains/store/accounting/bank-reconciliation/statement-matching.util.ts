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
  /** Entró a los libros después de cerrar el periodo de su fecha. */
  closed_period?: boolean;
}

export interface StatementLine {
  id: number;
  date: string;
  description: string;
  amount: number;
  type: 'credit' | 'debit';
}

export interface ProposedMatch {
  line_id: number;
  support: ReconciliationSupport;
  rule: 'exact' | 'amount_date' | 'approximate';
  confidence: number;
}

export const toCents = (value: unknown): number =>
  Math.round(Number(value ?? 0) * 100);

export const supportKey = (kind: SupportKind, id: number): string =>
  `${kind}:${id}`;

const DAY_MS = 86_400_000;

function daysApart(a: string, b: string): number {
  return Math.abs(Date.parse(a) - Date.parse(b)) / DAY_MS;
}

/** Mismas tres pasadas del cruce automático de siempre, sobre cualquier soporte. */
export function proposeMatches(
  lines: StatementLine[],
  supports: ReconciliationSupport[],
): ProposedMatch[] {
  const used = new Set<string>();
  const matched = new Set<number>();
  const proposals: ProposedMatch[] = [];
  const available = supports.filter(
    // Lo de un periodo ya cerrado lo decide una persona.
    (support) => support.selectable && !support.closed_period,
  );

  const candidatesOf = (line: StatementLine) =>
    available.filter(
      (support) =>
        !used.has(supportKey(support.kind, support.id)) &&
        support.type === line.type &&
        toCents(support.amount) === toCents(line.amount),
    );
  const take = (
    line: StatementLine,
    support: ReconciliationSupport | undefined,
    rule: ProposedMatch['rule'],
    confidence: number,
  ) => {
    if (!support) return;
    used.add(supportKey(support.kind, support.id));
    matched.add(line.id);
    proposals.push({ line_id: line.id, support, rule, confidence });
  };
  const pending = () => lines.filter((line) => !matched.has(line.id));

  for (const line of pending()) {
    take(
      line,
      candidatesOf(line).find(
        (support) =>
          support.date === line.date &&
          textSimilarity(line.description, support.description) > 0.8,
      ),
      'exact',
      1,
    );
  }
  for (const line of pending()) {
    take(
      line,
      candidatesOf(line).find((support) => support.date === line.date),
      'amount_date',
      0.75,
    );
  }
  for (const line of pending()) {
    const [best] = candidatesOf(line)
      .filter((support) => daysApart(support.date, line.date) <= 3)
      .map((support) => ({
        support,
        similarity: textSimilarity(line.description, support.description),
      }))
      .filter(({ similarity }) => similarity > 0.3)
      .sort((a, b) => b.similarity - a.similarity);
    take(line, best?.support, 'approximate', 0.5);
  }
  return proposals;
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
