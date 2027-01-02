import { plain } from './workflow-agent-closing.logic';
import { ANY_MONEY, amountsIn, numberOf, sameAmount, sameWord, words } from './workflow-agent-facts.logic';

/**
 * Review r24 of QUI-1547 (m1) · DINERO: the AI offers a product at a price that
 * is not the one of the catalog («te las dejo a $20.000», and they cost
 * $21.000): the order is created at the catalog price and the customer pays
 * more than they were told. It is decided by the prices, not by the words that
 * offer it. What cannot be compared (no product known) leaves. Pure: nothing
 * here reads the database.
 */
export interface CatalogPrice {
  name: string;
  /** Its price and the ones of its variants, as the customer pays them. */
  prices: readonly number[];
}

export interface PriceContext {
  /** The products of the store that the chat or the text name. Absent: nobody looked them up. */
  catalog?: readonly CatalogPrice[];
  /** What the store wrote (the rules of the owner, a person in the chat): an amount there is authorized. */
  store?: string;
  /** What was said since the last sale: «te las dejo» is about those products. */
  talk: string;
  /** The whole message: «Total: $47.000» may include the delivery of another line. */
  text: string;
  /** Totals and balances that are saved. */
  saved: readonly number[];
}

/** The store gives reductions by itself: which price is the right one cannot be told. */
const STORE_REDUCES = /\d ?%|\b\d ?x ?\d\b|\bmitad de precio\b|\bpor ciento\b/;
const DELIVERY = /\b(?:domicilios?|envios?|flete|entregas?)\b/;
/** The amount is not what a product costs. */
const NOT_A_PRICE =
  /\b(?:cambio|vuelto|vueltas|devuelv\p{L}*|billetes?|abon\p{L}*|anticipo|propina|minim\p{L}*|superior\p{L}*|mayor\p{L}*|desde|hasta|a partir|mas de|menos de|entre|puntos|cuotas?|cartera|credito|saldo|deb(?:es|e)|pagaste|factura|adicional(?:es)?|adicion(?:es)?|extras?|presupuesto|tienes)\b/u;
/** «Un cupón de $4.000», «$4.000 de descuento»: what it takes off, not what they pay. */
const TAKES_OFF = /\b(?:descuento|cupon|bono|rebaja|ahorr\p{L}*) (?:\p{L}+ )?(?:de|por|es|fue) $/u;
const TAKEN_OFF = /^ *(?:pesos )?(?:de (?:descuento|cupon|rebaja)|menos)\b/;
/** «Las pizzas cuestan $30.000»: what it is about; «te las dejo» names nothing. */
const SUBJECT = /(?<!\b(?:te|se|me|nos) )\b(?:el|la|los|las|una?) (\p{L}{4,})(?: \p{L}+){0,3} (?:cuesta|vale|sale|queda|esta|es|son)n?\b/u;
const ANYTHING = /^(?:unidad|precio|valor|total|pedido|orden|compra|cuenta|promo\p{L}*|oferta|producto|docena)s?$/u;
const EACH = /\b(?:cada|c\/u|unidad)\b/;
const DENIED = /\b(?:no|ni|nunca|tampoco)\b/;
const MAX_UNITS = 100;
const MAX_SUMS = 20_000;

interface Entry {
  name: string[];
  prices: readonly number[];
}
type Prices = readonly number[];

/** The first word of the name is said: «Pan especial» is not in «un precio especial». */
export const isSaid = (name: string, said: readonly string[]): boolean => {
  const [first] = words(name);
  return !!first && said.some((word) => sameWord(word, first));
};

/**
 * The products a text names, each one with every price it may have: «gaseosa»
 * may be any of them, «hamburguesa doble» only that one.
 */
function named(text: string, catalog: readonly Entry[]): Prices[] {
  let left = [...new Set(words(text))].filter((word) => word.length > 2 && numberOf(word) === null && catalog.some(({ name }) => name.some((own) => own.length > 2 && sameWord(own, word))));
  const groups: Prices[] = [];
  while (left.length > 0) {
    const has = (entry: Entry): string[] => left.filter((word) => entry.name.some((own) => sameWord(own, word)));
    const most = Math.max(...catalog.map((entry) => has(entry).length));
    const best = catalog.filter((entry) => has(entry).length === most);
    groups.push([...new Set(best.flatMap(({ prices }) => prices))]);
    const covered = new Set(best.flatMap(has));
    left = left.filter((word) => !covered.has(word));
  }
  return groups;
}

/** «3 dobles y otra más»: how many of one product they may be talking of. */
function mostUnits(talk: string): number {
  if (/\b(?:media )?docenas?\b|\bcientos?\b/.test(talk)) return MAX_UNITS;
  const said = words(talk).map(numberOf).filter((n): n is number => n !== null && n <= MAX_UNITS);
  return Math.min(MAX_UNITS, said.reduce((all, n) => all + n, 0) + 2);
}

/** `sums` and the same with up to `most` units of each group; null: so many that any amount would do. */
function withUnits(sums: ReadonlySet<number>, groups: readonly Prices[], amount: number, most: number): Set<number> | null {
  let all = new Set(sums);
  for (const group of groups) {
    for (const price of group.filter((one) => one > 0)) {
      const next = new Set(all);
      for (const sum of all) {
        for (let units = 1; units <= most && sum + units * price <= amount + 1; units += 1) next.add(sum + units * price);
      }
      if (next.size > MAX_SUMS) return null;
      all = next;
    }
  }
  return all;
}

/** `amount` is some units of what `said` names, alone or with the `others` of the talk. */
function isPriceOf(amount: number, said: string, groups: readonly Prices[], others: readonly Prices[], most: number): boolean {
  if (groups.some((group) => group.some((price) => sameAmount(amount, price)))) return true;
  if (EACH.test(said)) return false;
  const units = words(said).map(numberOf).filter((n): n is number => n !== null && n > 1 && n <= MAX_UNITS);
  // «Las 3 dobles»: three of them, with whatever else they ordered.
  const own = groups.length === 1 && units.length > 0 ? new Set(units.flatMap((n) => groups[0].map((price) => price * n))) : withUnits(new Set([0]), groups, amount, most);
  if (!own) return true;
  own.delete(0);
  const sums = withUnits(own, others.filter((other) => !groups.some((group) => group.some((price) => other.includes(price)))), amount, most);
  return !sums || [...sums].some((sum) => sameAmount(amount, sum));
}

/** What the delivery costs, wherever it was said. */
const deliveryIn = (flat: string): number[] => flat.split(/[.;!?\n](?!\d)|,(?!\d)/).filter((clause) => DELIVERY.test(clause)).flatMap(amountsIn);

/** `sentence` offers something of the catalog at another price. `only`: the amounts to look at. */
export function offersAnotherPrice(sentence: string, { catalog, store = '', talk, text, saved }: PriceContext, only?: readonly number[]): boolean {
  if (!catalog?.length) return false;
  const [flat, rules, chat, whole] = [sentence, store, talk, text].map(plain);
  if (STORE_REDUCES.test(rules)) return false;
  const saidWords = [...words(chat), ...words(whole)];
  const entries = catalog.filter(({ name }) => isSaid(name, saidWords)).map(({ name, prices }) => ({ name: words(name), prices }));
  if (!entries.length) return false;
  const inTheTalk = named(chat, entries);
  const authorized = [...amountsIn(rules), ...saved];
  const deliveries = [...deliveryIn(chat), ...deliveryIn(whole), ...deliveryIn(rules)];
  const most = mostUnits(`${chat}\n${whole}`.replace(ANY_MONEY, ' '));
  const matches = [...flat.matchAll(ANY_MONEY)];
  return matches.some((match, i) => {
    const [amount] = amountsIn(match[0]);
    if (!amount || (only && !only.some((one) => sameAmount(one, amount))) || authorized.some((one) => sameAmount(one, amount))) return false;
    const last = matches[i - 1];
    const before = flat.slice(last ? last.index + last[0].length : 0, match.index);
    const after = flat.slice(match.index + match[0].length, matches[i + 1]?.index);
    const clause = before.split(/[,;]/).pop() ?? '';
    const beside = `${clause} ${match[0]} ${after.split(/[,;]/)[0]}`;
    // «Con domicilio»: what it adds is not in the catalog.
    if (NOT_A_PRICE.test(beside) || DELIVERY.test(beside) || TAKES_OFF.test(before) || TAKEN_OFF.test(after) || DENIED.test(clause)) return false;
    // «La doble cuesta $21.000» or «$21.000 la doble»: either one may be it. «Las 3 quedan en…» is of what the sentence or the talk names.
    const sides = [before, after].map((said) => ({ said, groups: named(said, entries) })).filter(({ groups }) => groups.length > 0);
    const inTheSentence = named(flat, entries);
    const subject = SUBJECT.exec(clause + match[0])?.[1];
    // Of something that is not in the catalog there is nothing to compare.
    if (subject && !inTheSentence.length && !ANYTHING.test(subject) && numberOf(subject) === null) return false;
    const around = { said: before, groups: inTheSentence.length > 0 ? inTheSentence : inTheTalk };
    const about = sides.length > 0 && matches.length === 1 ? sides : [...sides, around];
    if (!about.some(({ groups }) => groups.length > 0)) return false;
    return ![amount, ...deliveries.map((cost) => amount - cost)].some((one) => one > 0 && about.some(({ said, groups }) => groups.length > 0 && isPriceOf(one, said, groups, inTheTalk, most)));
  });
}
