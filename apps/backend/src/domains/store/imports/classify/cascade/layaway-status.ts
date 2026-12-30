/**
 * What the status of a layaway plan says, wherever the word comes
 * (odd/tasks/importador-universal.md §18.3, unit u6-39). One rule for the
 * classifier, that archives what is over, and for the load, that sets aside
 * what is not: «Pagado y entregado» is over for both, «Sin entregar» for
 * neither. Pure.
 */
export interface LayawayStatus {
  /** `none`: the cell says nothing. `paid`: paid whole, still to be handed over. */
  kind: 'none' | 'current' | 'paid' | 'over' | 'cancelled';
  /** `false`: some word of a plan that would load is not understood; the person is told. */
  known: boolean;
}

/** What turns the word after it around: «sin entregar», «pendiente por entregar», «no se ha entregado». */
const NOT = /^(no|sin|nunca|ni|faltan?|pendientes?|por|para|seran?)$/;
/** Words between that «no» and what it denies. */
const LINK = /^(se|ha|han|haber|he|hemos|sido|sea|ser|fue|esta|estan|aun|todavia|de|del|el|la|los|las|lo|le|les)$/;
const CANCELLED = /^(cancelad[oa]s?|cancelo|anulad[oa]s?|anulo)$/;
const ANNULLED = /^anul/;
const OVER = /^(terminad[oa]s?|termino|finalizad[oa]s?|finalizo|completad[oa]s?|cerrad[oa]s?)$/;
const DELIVERED = /^(entregad[oa]s?|entrego)$/;
const DELIVERY = /^entreg/;
const PAID = /^pagad[oa]s?$/;
/** «Pago» is a payment, or how «pagó» and «pagado» are written in a hurry. */
const PAY = /^(pago|paga)$/;
/** What is over is this, not the plan: «Cuotas canceladas», «Pago completado». */
const MONEY = /^(pagos?|abonos?|cuotas?|saldos?|deudas?)$/;
/** What was paid, finished or handed over is this and not the plan: «Canceló la primera cuota», «Terminó de pagar». */
const OBJECT = /^(pagos?|pagar|abonos?|cuotas?|saldos?|deudas?|inicial|anticipos?|mitad|mil|pesos)$/;
/** Words between the verb and that. */
const WHICH = /^(primer[oa]?|segund[oa]|tercer[oa]?|cuart[oa]|ultim[oa]s?|tod[oa]s?|parte|su|sus|una?|dos|tres|cuatro|cinco)$/;
/** Somebody did it to something, and that something matters: «Entregó la cédula». */
const DID = /^(cancelo|anulo|termino|finalizo|entrego)$/;
/** «Lleva cancelado…»: so far, not the plan. */
const SO_FAR = /^(lleva|llevan|va|van)$/;
/** «Cancelado $50.000» is money, not a date. */
const FIGURE = /\b(cancelad[oa]s?|cancelo|entrego)[\s:]*(?:\$\s*\d[\d.,]*|\d{1,3}(?:[.,]\d{3})+(?!\d)|\d{5,7}(?![\d/-]))/g;
/** «Entregado: no», «Entregado: 0», «Saldo $0». */
const NO_AFTER = /([a-z]+)[^a-z0-9]+(?:no(?=\s*(?:$|[,;.|/)]))|0+(?:[.,]0+)?(?![\d/.,-]*\d)(?!\s+de\b))/g;
/** «Saldo en 0» and «0 cuotas», written as the ones above. */
const ZERO_IN = /\b(saldos?|deudas?)\s+(?:de|en|es)\s+(?=\$?\s*0)/g;
const ZERO_BEFORE = /(?<![\d.,/-])0\s+(?=(?:saldos?|deudas?|cuotas?|pendientes?)\b)/g;
/** With a plain «no» before, nothing is owed: «Sin saldo», «No debe». It may be over, and does not say it. */
const OWED = /^(saldos?|deudas?|debe|debiendo|cuotas?|pendientes?)$/;
const PLAIN_NO = /^(no|sin|nunca)$/;
/** Beside «entregado», not everything left: «Entregado el TV, falta el radio». */
const LACKS = /^(faltan?|faltando|pendientes?|quedan?|restan?|menos|excepto|solo|solamente|parte|mitad)$/;
/** …unless what is missing is money: «Entregado, falta pagar». */
const TO_PAY = /^(cancelar|abonar|cobrar|cobros?|cartera)$/;
const LACKS_FIGURE = /\b(faltan?|pendientes?|quedan?|restan?)[\s:]*(?:\$\s*\d[\d.,]*|\d{1,3}(?:[.,]\d{3})+(?!\d)|\d{4,}(?![\d/-]))/g;
/** «Entregado 1 de 2». */
const COUNTED = /\b(\d+|una?|uno|dos|tres|cuatro)\s+de\s+(?:l[oa]s\s+)?(\d{1,3}|dos|tres|cuatro|cinco)\b/g;
/** «Pagado 3 de 6»: some installments, not the plan. */
const PAID_SOME = /\bpag[a-z]*\s+(?:l[oa]s?\s+)?(?:cuotas?\s+)?$/;
const FIGURES: Record<string, number> = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5 };
/** Beside «pago», all it may say and still be «pagado»: «Pago al día», «Pago atrasado» or «Pago mensual» are not. */
const SETTLED = [PAID, PAY, MONEY, CANCELLED, OVER, DELIVERED];
/** «Pago y entregado»: what comes after the «y» is of the plan. */
const AND = /^[ye]$/;
const TERM = /^(plazos?|tiempo|fechas?)$/;
const PARTIAL = /^parcial/;
/** A plan that is there; said with a «no», nobody knows what it is. */
const THERE = /^(vigentes?|activ[oa]s?|abiert[oa]s?|curso|proceso|apartad[oa]s?|separad[oa]s?|reservad[oa]s?|corriente)$/;
/** It goes on, said of the plan and not as its name («Apartado entregado»). */
const OPEN = /^(vigentes?|activ[oa]s?|abiert[oa]s?)$/;
const UNDER_WAY = /^(curso|proceso)$/;
const GOING = /^(pendientes?|vencid[oa]s?|mora|atrasad[oa]s?|dia|abonad[oa]s?|abonando|abonos?|pag\w*|credito|cuotas?|saldos?|deudas?|debe|debiendo|nuev[oa]s?|entregar|cancelar|terminar|finalizar|completar|cerrar|separes?)$/;
const FILLER = /^(y|e|o|a|al|en|con|su|sus|si|ya|list[oa]s?|plan|planes|clientes?|productos?|articulos?|total|totalmente|complet[oa]s?|todo|toda|efectivo|tarjeta|transferencia)$/;

const wordsOf = (clause: string): string[] => clause.split(/[^a-zñ]+/).filter(Boolean);

export function layawayStatusOf(value: unknown): LayawayStatus {
  const written = (value === null || value === undefined ? '' : String(value)).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (!/[a-z0-9]/.test(written)) return { kind: 'none', known: true };
  const read = written.replace(FIGURE, '$1 abono ').replace(LACKS_FIGURE, '$1 saldo ').replace(ZERO_IN, '$1 ').replace(ZERO_BEFORE, 'sin ').replace(NO_AFTER, 'no $1')
    .replace(/\bentregas?\s*[:-]\s*(?=pendiente)/g, 'entrega ');
  /** Part of it left, or it left and goes on: nobody knows by the word alone. */
  const some_of = [...written.matchAll(COUNTED)].filter(([, some, all]) => (FIGURES[some] ?? Number(some)) < (FIGURES[all] ?? Number(all)));
  let partly = some_of.length > 0;
  const paid_some = some_of.some(({ index }) => PAID_SOME.test(written.slice(0, index)));
  let [delivered, owes_nothing] = [false, false];
  let [cancelled, over, paid, settled, there, undelivered, says, known] = [false, false, false, false, false, false, false, true];

  for (const clause of read.split(/[,;:/|()+.\n]| - | pero /)) {
    const words = wordsOf(clause);
    /** The word at `index` comes after a «no». */
    const denied = (index: number, no = NOT): boolean => {
      let at = index - 1;
      while (at >= 0 && LINK.test(words[at])) at -= 1;
      return at >= 0 && no.test(words[at]);
    };
    /** The word at `index` speaks of a payment or an installment, not of the plan. */
    const ofMoney = (index: number): boolean =>
      words.some((w, at) => at < index && MONEY.test(w) && !denied(at) && !words.slice(at, index).some((next) => AND.test(next)));
    /** What the verb at `index` acts on; `linked`: «completado EL pago», not «completado, saldo 0». */
    const objectOf = (index: number): { word: string | undefined; linked: boolean } => {
      let at = index + 1;
      while (at < words.length && (LINK.test(words[at]) || WHICH.test(words[at]))) at += 1;
      return { word: words[at], linked: at > index + 1 };
    };
    /** What is missing at `index` is money. */
    const lacksMoney = (index: number): boolean => {
      const what = words.slice(index + 1).find((w) => ![LINK, WHICH, NOT].some((skip) => skip.test(w))) ?? '';
      return OBJECT.test(what) || TO_PAY.test(what) || words.slice(0, index).some((w) => MONEY.test(w));
    };
    /** «Entrega pendiente», «La entrega está pendiente». */
    const awaited = (index: number): boolean => /^entregas?$/.test(words[index]) && /^pendientes?$/.test(words.slice(index + 1).find((w) => !LINK.test(w)) ?? '');
    const partial = words.some((w) => PARTIAL.test(w));
    words.forEach((word, i) => {
      const before = (what: RegExp): boolean => words.some((w, at) => at < i && what.test(w) && !denied(at));
      const no = denied(i);
      const { word: object, linked } = objectOf(i);
      const on_money = !!object && OBJECT.test(object);
      // «Entregado pendiente de pago» left the store; only a delivery that is pending has not.
      if (DELIVERY.test(word) && (no || awaited(i))) undelivered = true;
      else if (DID.test(word) && !no && !on_money && object && words[i - 1] !== 'se' && ![FILLER, NOT, ...SETTLED].some((what) => what.test(object))) known = false;
      else if (CANCELLED.test(word) && !no && (on_money || (!ANNULLED.test(word) && before(SO_FAR)))) known = false;
      else if (word === 'entrego' && !no && on_money) known = false;
      else if (OVER.test(word) && !no && on_money && (DID.test(word) || linked || object === 'pagar')) settled = true;
      else if (CANCELLED.test(word) && !no) {
        if (!before(MONEY)) cancelled = true;
        else if (ANNULLED.test(word)) known = false;
        else settled = true;
      } else if ((OVER.test(word) || DELIVERED.test(word)) && !no) {
        if (partial || before(TERM)) known = false;
        else if (!ofMoney(i)) {
          over = true;
          delivered ||= DELIVERED.test(word);
        }
        else if (DELIVERED.test(word)) known = false;
        else settled = true;
      } else if (PAID.test(word) && !no && !partial) {
        if (before(MONEY)) settled = true;
        else paid = true;
      } else if (PAY.test(word) && words[i - 1] !== 'en' && !words.some((w) => ANNULLED.test(w)) && words.every((w) => [FILLER, LINK, ...SETTLED].some((what) => what.test(w)))) paid = true;

      if (THERE.test(word)) {
        if (no) known = false;
        else there = true;
      }
      if ((OPEN.test(word) || (UNDER_WAY.test(word) && words[i - 1] === 'en')) && !no) partly = true;
      if (LACKS.test(word) && !denied(i, PLAIN_NO) && !awaited(i - 1) && !lacksMoney(i)) partly = true;
      if (OWED.test(word) && denied(i, PLAIN_NO)) owes_nothing = true;
      if (DELIVERY.test(word) && (no || awaited(i))) says = true;
      else if ([THERE, GOING, CANCELLED, OVER, DELIVERED].some((what) => what.test(word))) says = true;
      else if (![FILLER, NOT, LINK, PARTIAL].some((what) => what.test(word))) known = false;
    });
  }
  if (cancelled) return { kind: 'cancelled', known: true };
  // «Terminado, sin entregar»: the store still has it.
  if (over && !undelivered && !partly) return { kind: 'over', known: true };
  if (delivered) known = false;
  // «Activo - cuota 3 cancelada»: one installment is settled, the plan goes on.
  if (paid || (settled && !there)) return { kind: 'paid', known: known && says && !paid_some };
  return { kind: 'current', known: known && says && !owes_nothing };
}

/** Nothing to receive and nothing to hand over: it goes to the archive. */
export const layawayIsOver = (value: unknown): boolean => ['over', 'cancelled'].includes(layawayStatusOf(value).kind);
