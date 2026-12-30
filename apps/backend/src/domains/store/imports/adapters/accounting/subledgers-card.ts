import type { Prisma } from '@prisma/client';
import type { ImportDecisionOption } from '../../contracts/imports-contract';
import { ASK_WHO_READS_BOOKS, SUBLEDGERS_NO, countsOnBoth, isSubledgersYes, subledgersYesValue, type SubledgerColumn, type SubledgersBook } from '../import-subledgers-answer';
import { formatAmount } from './opening-balances.plan';

/**
 * Card D17 (§6.4, PERLA-CARTERA N1): whether a balance already includes the
 * stock, the receivables or the payables of the import. Pure. One card each,
 * with what the balance brings, what loads and the difference:
 *
 * - the balance brings nothing of it → «Sí» is not an option: it loads with its
 *   entry, or it would be in no books;
 * - the amounts are different → «Sí» asks to type CARGAR (its value says both);
 * - it is in another account than the one of the mapping → the card says so.
 */

type Decimal = Prisma.Decimal;

/** What one accounting says of one of the three. */
export interface SubledgersFigures extends SubledgersBook {
  /** Stores of the card, by name, when it asks about several. */
  names: string[];
  /** Account of 4 digits that is compared. */
  group: string;
  /** Account of the mapping. */
  mapped: string;
  /** Exact accounts of that group in the balance. */
  accounts: string[];
  /** On its own side: positive is what the balance brings. */
  balance: Decimal;
  /** Part of it that earlier imports already loaded without an entry. */
  used: Decimal;
  /** What this import loads. */
  coming: Decimal;
  /** With the balance of the import beside others: what those leave, without what was used. The load compares it. */
  live?: Decimal;
}

export interface SubledgersCard {
  column: SubledgerColumn;
  options: ImportDecisionOption[];
  suggested: string | null;
  subject: string;
  /**
   * `stores`: the ones the question is about, when the stock goes to several
   * (`id` null: central warehouse); `without`: the ones whose balance brings
   * no stock, which post their entries.
   */
  details: {
    message: string;
    stores?: { id: number | null; name: string }[];
    without?: { id: number | null; name: string }[];
    /** The card for who may not read the entries: without figures and without «Sí» (PERLA-ASIENTOS 8). */
    general: { message: string; no: string };
    books: (SubledgersBook & { account: string; accounts: string[]; balance: string; used: string; coming: string; difference: string; live?: string })[];
  };
}

const TEXTS: Readonly<Record<SubledgerColumn, { what: string; it: 'lo' | 'la'; label: string; moves: string }>> = {
  stock: { what: 'el inventario', it: 'lo', label: 'Inventario', moves: 'las ventas y los ajustes moverán la de tu mapeo' },
  receivables: { what: 'la cartera de clientes', it: 'la', label: 'Cuentas por cobrar', moves: 'los cobros bajarán la de tu mapeo' },
  payables: { what: 'la cartera de proveedores', it: 'la', label: 'Cuentas por pagar', moves: 'los pagos bajarán la de tu mapeo' },
};

/** «Tienda Norte, Tienda Sur y Tienda Centro» */
export const namesText = (names: readonly string[]): string =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}`;

const money = (amount: Decimal): string => `$${formatAmount(amount)}`;
const leftOf = (b: SubledgersFigures): Decimal => b.balance.minus(b.used);
export const bringsSubledger = (b: SubledgersFigures): boolean => leftOf(b).gt(0);

/** «Coinciden en total» (the whole group is compared, not account by account) or who is short, never as if the rest were a mistake. */
function gapText(b: SubledgersFigures): string {
  const difference = b.coming.minus(leftOf(b));
  if (difference.isZero()) return 'Coinciden en total';
  return difference.gt(0)
    ? `Al balance le faltan ${money(difference)}`
    : `Al balance le quedan ${money(difference.abs())} que esta carga no trae`;
}

function figuresText(b: SubledgersFigures, column: SubledgerColumn): string {
  const { label, moves } = TEXTS[column];
  const used = b.used.gt(0) ? `, de los que ${money(b.used)} ya corresponden a lo que cargaste antes` : '';
  const said = `${countsOnBoth(b.subject) ? 'Este balance y los que ya tenías traen' : 'El balance trae'} ${money(b.balance)} en ${label} (${b.accounts.join(', ')})${used}, y vas a cargar ${money(b.coming)}. ${gapText(b)}`;
  const others = b.accounts.filter((code) => !code.startsWith(b.mapped));
  return others.length > 0 && b.mapped
    ? `${said}. Tu balance usa la cuenta ${others.join(', ')} y tu mapeo la ${b.mapped}: ${moves}`
    : said;
}

/** The balance brings nothing of it, brings it on the other side, or all of it was already used. */
function noneText(b: SubledgersFigures, column: SubledgerColumn): string {
  if (!b.mapped) return `no podemos comparar tu balance: falta la cuenta de ${TEXTS[column].label} en Contabilidad → Mapeo de cuentas`;
  const both = countsOnBoth(b.subject);
  const label = b.group ? `${TEXTS[column].label} (${b.group})` : TEXTS[column].label;
  if (b.balance.gt(0)) return `los ${money(b.balance)} de ${label} que ${both ? 'traen este balance y los que ya tenías' : 'trae el balance'} ya corresponden a lo que cargaste antes`;
  if (b.balance.lt(0)) return `${both ? 'este balance y los que ya tenías traen' : 'el balance trae'} ${money(b.balance.abs())} de ${label} al lado contrario`;
  return `${both ? 'ni este balance ni los que ya tenías traen' : 'el balance no trae'} saldo de ${label}`;
}

/**
 * The question about the balances as somebody who may not read the entries
 * sees it (PERLA-ASIENTOS 8): no figures, and no «Sí» to give without them. An
 * answer already given is told in words, because its value has the amounts.
 */
export function subledgersCardWithoutFigures<T extends { chosen: string | null; suggested: string | null; options: ImportDecisionOption[]; details?: Record<string, unknown> }>(
  view: T,
): T {
  const { general, books: _books, ...details } = (view.details ?? {}) as Record<string, unknown> & { general?: Partial<SubledgersCard['details']['general']> };
  const answered = isSubledgersYes(view.chosen);
  const message = general?.message ?? `¿Tus saldos contables ya incluyen lo que vas a cargar? ${ASK_WHO_READS_BOOKS}.`;
  return {
    ...view,
    chosen: answered ? null : view.chosen,
    suggested: isSubledgersYes(view.suggested) ? null : view.suggested,
    options: view.options.filter((o) => !isSubledgersYes(o.value)).map((o) => ({ ...o, description: general?.no ?? '' })),
    details: { ...details, message: answered ? `${message} Ya se respondió que sí los incluyen.` : message },
  };
}

/** The same card for who may: the text without figures is not for them. */
export function subledgersCardWithFigures<T extends { details?: Record<string, unknown> }>(view: T): T {
  const { general: _general, ...details } = view.details ?? {};
  return view.details ? { ...view, details } : view;
}

/**
 * `several`: the stores the file puts stock in go to different accountings, so
 * the card names the ones it asks about; `rest`: some of them have no balance.
 */
export function subledgersCardOf(
  column: SubledgerColumn,
  books: readonly SubledgersFigures[],
  several: { id: number | null; name: string }[] | null,
  rest = false,
): SubledgersCard {
  const { what, it, label } = TEXTS[column];
  const bringing = books.filter(bringsSubledger);
  const asked = bringing.length > 0 ? bringing : books;
  const without = bringing.length > 0 ? books.filter((b) => !bringsSubledger(b)) : [];
  const storesOf = (of: readonly SubledgersFigures[]) => (several ?? []).filter((s) => of.some((b) => b.stores.includes(s.id)));
  const of = (b: SubledgersFigures, text: string) => (several && books.length > 1 ? `${namesText(b.names)}: ${text}` : text);
  const total = books.reduce((sum, b) => sum.plus(b.coming), books[0].coming.minus(books[0].coming));
  const names = namesText(storesOf(asked).map((s) => s.name));

  const asks = `¿${names ? `Los saldos contables de ${names}` : 'Tus saldos contables'} ya incluyen ${what}?`;

  const said: string[] = [];
  if (bringing.length > 0) {
    said.push(asks);
    said.push(...bringing.map((b) => `${of(b, figuresText(b, column))}.`));
    if (without.length > 0) said.push(...without.map((b) => `${of(b, noneText(b, column))}: ahí se carga con su asiento.`));
  } else {
    const reasons = books.map((b) => of(b, noneText(b, column))).join('; ');
    const start = several ? `En ${names}, ` : '';
    const text = `${start}${reasons}`;
    said.push(`${text.charAt(0).toUpperCase()}${text.slice(1)}: ${what} (${money(total)}) se carga con su asiento para que no quede por fuera de tu contabilidad.`);
  }
  if (several) {
    said.push(`Tu respuesta vale solo para ${asked.length === 1 ? 'esa contabilidad' : 'esas contabilidades'}.${rest ? ' Para las demás bodegas del archivo no cambia nada.' : ''}`);
  }

  const amounts = bringing.map((b) => ({ balance: leftOf(b), coming: b.coming }));
  const same = amounts.every((a) => a.balance.eq(a.coming));
  const yes = bringing.length > 0 ? subledgersYesValue(amounts) : null;
  const both = bringing.length === 1 ? ` ${label} queda en ${money(bringing[0].balance.plus(bringing[0].coming))}.` : '';
  return {
    column,
    options: [
      ...(yes
        ? [{
            value: yes,
            label: `Sí: cargar${it} sin asiento`,
            description: `${same ? 'Recomendada. ' : ''}${bringing.map((b) => of(b, gapText(b))).join('. ')}. ${column === 'stock' ? 'El inventario entra' : 'Los documentos quedan en Cartera'} y tu contabilidad no cambia.`,
          }]
        : []),
      {
        value: SUBLEDGERS_NO,
        label: `No: cargar${it} con su asiento`,
        description: yes ? `Su asiento se suma a los saldos del balance.${both} Si es lo mismo, quedará dos veces.` : 'Es la única forma de que quede en tus libros.',
      },
    ],
    // Recommended only when both are the same, as with the historical entries (PERLA-O6 c).
    suggested: yes ? (same ? yes : null) : SUBLEDGERS_NO,
    // «No» to a balance that brought nothing is not an answer about one that does.
    subject: books.map((b) => `${b.stores.map((id) => id ?? 'central').join('+')}=${b.subject}${bringsSubledger(b) ? '' : '/none'}`).join('|'),
    details: {
      message: said.join(' '),
      general: {
        message: bringing.length > 0
          ? `${asks} ${same ? '' : 'El saldo no coincide con lo que vas a cargar. '}${ASK_WHO_READS_BOOKS}.`
          : `${asks} No encontramos ahí ese saldo: ${what} se carga con su asiento para que no quede por fuera de tu contabilidad.`,
        no: yes ? 'Su asiento se suma a los saldos del balance. Si es lo mismo, quedará dos veces.' : 'Es la única forma de que quede en tus libros.',
      },
      ...(several ? { stores: storesOf(asked), without: storesOf(without) } : {}),
      books: asked.map((b) => ({
        stores: b.stores,
        subject: b.subject,
        account: b.group,
        accounts: b.accounts,
        balance: b.balance.toFixed(2),
        used: b.used.toFixed(2),
        coming: b.coming.toFixed(2),
        difference: b.coming.minus(leftOf(b)).toFixed(2),
        ...(b.live ? { live: b.live.toFixed(2) } : {}),
      })),
    },
  };
}
