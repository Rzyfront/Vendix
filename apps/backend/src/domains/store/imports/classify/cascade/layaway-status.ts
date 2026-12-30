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
const LINK = /^(se|ha|han|haber|sido|sea|ser|fue|esta|estan|aun|todavia|de|del|el|la|los|las|lo)$/;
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
const TERM = /^(plazos?|tiempo|fechas?)$/;
const PARTIAL = /^parcial/;
/** A plan that is there; said with a «no», nobody knows what it is. */
const THERE = /^(vigentes?|activ[oa]s?|abiert[oa]s?|curso|proceso|apartad[oa]s?|separad[oa]s?|reservad[oa]s?|corriente)$/;
const GOING = /^(pendientes?|vencid[oa]s?|mora|atrasad[oa]s?|dia|abonad[oa]s?|abonando|abonos?|pag\w*|credito|cuotas?|saldos?|deudas?|debe|debiendo|nuev[oa]s?|entreg\w*|cancelar|terminar|finalizar|completar|cerrar|separes?)$/;
const FILLER = /^(y|e|o|a|al|en|con|su|sus|ya|plan|planes|clientes?|productos?|articulos?|total|totalmente|complet[oa]s?|todo|toda|efectivo|tarjeta|transferencia)$/;

const wordsOf = (clause: string): string[] => clause.split(/[^a-zñ]+/).filter(Boolean);

export function layawayStatusOf(value: unknown): LayawayStatus {
  const written = (value === null || value === undefined ? '' : String(value)).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (!/[a-z0-9]/.test(written)) return { kind: 'none', known: true };
  let [cancelled, over, paid, undelivered, says, known] = [false, false, false, false, false, true];

  for (const clause of written.split(/[,;:/|()+.\n]| - | pero /)) {
    const words = wordsOf(clause);
    /** The word at `index` comes after a «no». */
    const denied = (index: number): boolean => {
      let at = index - 1;
      while (at >= 0 && LINK.test(words[at])) at -= 1;
      return at >= 0 && NOT.test(words[at]);
    };
    const partial = words.some((w) => PARTIAL.test(w));
    words.forEach((word, i) => {
      const before = (what: RegExp): boolean => words.some((w, at) => at < i && what.test(w) && !denied(at));
      const no = denied(i);
      if (DELIVERY.test(word) && (no || /^pendientes?$/.test(words[i + 1] ?? ''))) undelivered = true;
      else if (CANCELLED.test(word) && !no) {
        if (!before(MONEY)) cancelled = true;
        else if (ANNULLED.test(word)) known = false;
        else paid = true;
      } else if ((OVER.test(word) || DELIVERED.test(word)) && !no) {
        if (partial || before(TERM)) known = false;
        else if (!before(MONEY)) over = true;
        else if (DELIVERED.test(word)) known = false;
        else paid = true;
      } else if (PAID.test(word) && !no && !partial) paid = true;
      else if (PAY.test(word) && !no && !partial && words[i - 1] !== 'en' && !words.some((w) => NOT.test(w) || ANNULLED.test(w))) paid = true;

      if (THERE.test(word) && no) known = false;
      if ([THERE, GOING, CANCELLED, OVER, DELIVERED].some((what) => what.test(word))) says = true;
      else if (![FILLER, NOT, LINK, PARTIAL].some((what) => what.test(word))) known = false;
    });
  }
  if (cancelled) return { kind: 'cancelled', known: true };
  // «Terminado, sin entregar»: the store still has it.
  if (over && !undelivered) return { kind: 'over', known: true };
  return { kind: paid ? 'paid' : 'current', known: known && says };
}

/** Nothing to receive and nothing to hand over: it goes to the archive. */
export const layawayIsOver = (value: unknown): boolean => ['over', 'cancelled'].includes(layawayStatusOf(value).kind);
