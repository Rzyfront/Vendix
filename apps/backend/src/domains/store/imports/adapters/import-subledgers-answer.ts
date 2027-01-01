import { Prisma } from '@prisma/client';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import type { ImportDecisionKind } from '../contracts/imports-contract';

/**
 * D17 (§6.4): «¿Tus saldos contables ya incluyen…?». One card of the run for
 * each thing a balance may bring (`suggested.column`): the stock, what
 * customers owe and what is owed to suppliers (PERLA-CARTERA N1). A balance
 * with the inventory and without the receivables answers «Sí» to one only.
 *
 * Answers: `no` (its entries) or `yes:<balance>:<load>`, one pair per
 * accounting joined by `+`. The amounts go in the value: with others the card
 * asks again, and when they differ it asks to type CARGAR.
 */
export const SUBLEDGERS_KIND = 'opening_includes_subledgers' satisfies ImportDecisionKind;
export const SUBLEDGER_COLUMNS = ['stock', 'receivables', 'payables'] as const;
export type SubledgerColumn = (typeof SUBLEDGER_COLUMNS)[number];

export const SUBLEDGERS_NO = 'no';
const YES = /^yes:-?\d+\.\d{2}:\d+\.\d{2}(\+-?\d+\.\d{2}:\d+\.\d{2})*$/;

export interface SubledgersAmounts {
  balance: Prisma.Decimal;
  coming: Prisma.Decimal;
}

export const subledgersYesValue = (books: readonly SubledgersAmounts[]): string =>
  `yes:${books.map((b) => `${b.balance.toFixed(2)}:${b.coming.toFixed(2)}`).join('+')}`;

/** «Sí: sin asiento». */
export const isSubledgersYes = (value: string | null | undefined): boolean => !!value && YES.test(value);

/** What each balance brought when the person answered. */
export const subledgersBalances = (value: string | undefined): string[] =>
  value !== undefined && isSubledgersYes(value) ? value.slice('yes:'.length).split('+').map((pair) => pair.split(':')[0]) : [];

/** The balance brings another amount: it asks to type CARGAR. */
export const isTypedSubledgersYes = (value: string): boolean =>
  isSubledgersYes(value) && value.slice('yes:'.length).split('+').some((pair) => { const [balance, coming] = pair.split(':'); return balance !== coming; });

/** Which of the three a card is about. */
export const subledgerColumnOf = (suggested: unknown): string | null => {
  const column = (suggested as { column?: unknown } | null)?.column;
  return typeof column === 'string' ? column : null;
};

/**
 * Who answers what the reader may not see, and how: only the author of an
 * import answers its questions (§11.1), so somebody else has to make it or the
 * author gets the permission.
 */
export const ASK_WHO_READS_BOOKS =
  'Lo tiene que responder quien pueda ver los asientos de tu contabilidad: pide ese permiso al administrador, o pide a quien lo tenga que haga esta importación';

const MONEY = String.raw`-?\$[\d.,]*\d`;
/** Parts of the errors of a load that say what a balance or the entries bring, and the same without the figures. */
const BOOK_FIGURES: readonly (readonly [RegExp, string])[] = [
  [new RegExp(`ahora traen ${MONEY} para (?:él|ella) y no los ${MONEY} que revisaste`), 'lo que traen ahora no coincide con lo que revisaste'],
  [new RegExp(`no traían esta cartera y ahora traen ${MONEY}`), 'no traían esta cartera y ahora sí la traen'],
  [new RegExp(`dejan ${MONEY}.* esta tabla trae ${MONEY}(?:; con las otras hojas de esta importación, ${MONEY})?`), 'dejan saldo ahí'],
  [new RegExp(`las cifras ya no son las que revisaste: .* suma ${MONEY}`), 'lo que traen no coincide con lo que revisaste'],
];

/** What to do about an answer that no longer holds, when the row is loaded again from here. */
export const ANSWER_AGAIN = 'Usa «Corregir ahora» y responde otra vez';
/** That instruction, at the end of the errors of a load: whoever may not see the books cannot answer. */
const ANSWER_YOURSELF = new RegExp(String.raw`(?:: vuelve a cargar esta tabla y responde (?:otra vez|si ya la incluyen)|\. ${ANSWER_AGAIN})\.?$`);

/** The error of a load without the figures of the books. */
export const hideBookFigures = (message: string): string => BOOK_FIGURES.reduce((text, [figures, said]) => text.replace(figures, said), message);

/**
 * The error of a load for somebody who may not read the entries
 * (PERLA-ASIENTOS 8): it says that it does not match and who has to answer,
 * instead of asking them to.
 * One without figures of the books stays as it is.
 */
export function withoutBookFigures(message: string): string {
  const plain = hideBookFigures(message);
  if (plain === message) return message;
  const said = plain.replace(ANSWER_YOURSELF, '').replace(/\.$/, '');
  return `${said}${said.endsWith('?') ? '' : '.'} ${ASK_WHO_READS_BOOKS}`;
}

/** What the card saves of each accounting (`suggested.details.books`). */
export interface SubledgersBook {
  /** Its stores (`null`: the central warehouse). */
  stores: (number | null)[];
  /** `run` = the balance of this import; `live:<entries>` = the one in the books; `live:<entries>+run` = both, when that one stays. */
  subject: string;
}

const RUN_SUBJECT = 'run';
export const subledgersSubject = (entry_ids: readonly number[], with_run: boolean): string =>
  [...(entry_ids.length > 0 ? [`live:${entry_ids.join(',')}`] : []), ...(with_run ? [RUN_SUBJECT] : [])].join('+');
/** The entries in the books a subject names. */
export const subledgersEntries = (subject: string): number[] =>
  subject.startsWith('live:') ? subject.slice('live:'.length).split('+')[0].split(',').map(Number) : [];
/** The balance of this same import is part of it: what it brings was already compared in Revisar, from the same file. */
export const countsOnRun = (subject: string): boolean => subject === RUN_SUBJECT || subject.endsWith(`+${RUN_SUBJECT}`);
/** The balance of the import and the ones the books already had, together. */
export const countsOnBoth = (subject: string): boolean => countsOnRun(subject) && subject !== RUN_SUBJECT;

const detailsOf = (suggested: unknown): Record<string, unknown> =>
  ((suggested as { details?: unknown } | null)?.details ?? {}) as Record<string, unknown>;
const storeIds = (value: unknown): (number | null)[] | null =>
  Array.isArray(value) ? value.map((store: { id: number | null }) => (store.id === null ? null : Number(store.id))) : null;

/** Every store whose books a card shows (`null`: the central warehouse); none when it does not say. */
export const subledgersCardStores = (suggested: unknown): (number | null)[] => {
  const { books, without } = detailsOf(suggested);
  return [...(Array.isArray(books) ? (books as SubledgersBook[]).flatMap((b) => b.stores) : []), ...(storeIds(without) ?? [])];
};

/** Stores (`null`: the central warehouse) an answer speaks for. */
export type SubledgersStores = ReadonlySet<number | null>;

/**
 * Stores the card named (`suggested.details.stores`), when the stock of the
 * import goes to several: the answer is about their balances and nobody
 * else's. `null` = it named none, so it speaks for the store of the import.
 */
export function subledgersStoresOf(suggested: unknown): SubledgersStores | null {
  const stores = storeIds(detailsOf(suggested).stores);
  return stores && new Set(stores);
}

/** Whether an answer is about the balance of that store: one that names none ({@link subledgersStoresOf}), only of the store of the import. */
export const subledgersSpeakFor = (stores: SubledgersStores | null, store_id: number | null, run_store_id: number): boolean =>
  stores ? stores.has(store_id) : store_id === run_store_id;

/** Whether the card already said that the balance of that store brings nothing of this: its stock posts. */
export const subledgersPostsIn = (suggested: unknown, store_id: number | null): boolean =>
  !!storeIds(detailsOf(suggested).without)?.includes(store_id);

/** What the person had in sight of the balance of a store when they answered. */
export interface SubledgersSeen {
  stores: (number | null)[];
  /** `null`: the card only said that it brings nothing of this. */
  subject: string | null;
  /** What it brought, without what other imports had used. */
  left: Prisma.Decimal;
  /** Of both balances together, what the one already in the books left by itself. `null` = it is not both, or the card does not say. */
  live: Prisma.Decimal | null;
}

/** `null` = the card does not say. */
export function subledgersSeenOf(suggested: unknown, store_id: number | null): SubledgersSeen | null {
  if (subledgersPostsIn(suggested, store_id)) return { stores: [store_id], subject: null, left: new Prisma.Decimal(0), live: null };
  const { books } = detailsOf(suggested) as { books?: (SubledgersBook & { balance: string; used: string; live?: string })[] };
  const book = Array.isArray(books) ? books.find((b) => b.stores.includes(store_id)) : undefined;
  return book ? { stores: book.stores, subject: book.subject, left: new Prisma.Decimal(book.balance).minus(book.used), live: book.live === undefined ? null : new Prisma.Decimal(book.live) } : null;
}

/** At the load: the balance in the books of a store. `left: null` = the one of this same import is part of it. */
export interface SubledgersNow {
  subject: string;
  left: Prisma.Decimal | null;
  /** With the one of this import beside others: what those leave, the only part that can be compared yet. */
  live?: Prisma.Decimal;
}

/**
 * After a «No» to a balance that brought nothing: what the one there is now
 * leaves for it, or `null` when it still brings nothing. Beside the balance of
 * this import only the others can be compared: one that was not in sight, or
 * that leaves another amount than it did. The same ones were already answered.
 */
export function newlyBrought(seen: SubledgersSeen, now: SubledgersNow): Prisma.Decimal | null {
  if (now.left) return now.left.gt(0) ? now.left : null;
  if (!now.live?.gt(0)) return null;
  return now.subject === seen.subject && seen.live?.eq(now.live) ? null : now.live;
}

type Client = Parameters<typeof importScopedQueryRaw>[0];

/** {@link subledgersStoresOf}, of the answer about the stock in force of a run. */
export async function subledgersStoresOfRun(db: Client, run_id: number, store_id: number): Promise<SubledgersStores | null> {
  const [card] = await importScopedQueryRaw<{ suggested: unknown }[]>(
    db,
    importScopedSql`SELECT d."suggested" FROM "import_decisions" d
      WHERE d."run_id" = ${run_id} AND ${tenantSql({ store_id }, 'd')} AND d."kind" = ${SUBLEDGERS_KIND}
        AND d."table_id" IS NULL AND d."status" = 'resolved' AND d."suggested" ->> 'column' = 'stock'
      ORDER BY d."id" DESC LIMIT 1`,
  );
  return card ? subledgersStoresOf(card.suggested) : null;
}
