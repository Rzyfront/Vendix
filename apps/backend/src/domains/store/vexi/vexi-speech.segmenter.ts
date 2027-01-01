import {
  MAX_SEGMENT_LENGTH,
  MIN_CUT_FRACTION,
  SEGMENT_TARGETS,
  SENTENCE_TOLERANCE,
} from './vexi-speech.constants';

/**
 * Terminators that can close a spoken sentence.
 *
 * The lookahead is the whole trick: requiring whitespace or end-of-string after
 * the terminator is what keeps `3.14` and `1.500` from being read as two
 * numbers, and what keeps a cut from landing inside a decimal. Without it the
 * segmenter is subtly wrong on exactly the content a business assistant emits
 * most — amounts.
 */
const SENTENCE_END = /[.!?…]+(?=\s|$)/g;

/** Clause boundaries, same whitespace guard, same reason. */
const CLAUSE_END = /[,;:](?=\s|$)/g;

const WORD_CHAR = /[\p{L}\p{N}]/u;
const TRAILING_WORD = /([\p{L}\p{N}]+)$/u;

/**
 * Tokens that end in a period without ending a sentence. A false sentence end
 * here costs a needlessly short segment — audible, not wrong — so the list only
 * needs to cover what actually shows up in Spanish business prose.
 */
const ABBREVIATIONS = new Set([
  'sr',
  'sra',
  'srta',
  'dr',
  'dra',
  'ing',
  'lic',
  'av',
  'ud',
  'uds',
  'etc',
  'ej',
  'núm',
  'num',
  'no',
  'pág',
  'pag',
  'vs',
  'aprox',
  'ref',
  'cta',
  'cra',
  'tel',
  'apto',
  'art',
  'cl',
  'cll',
  'dg',
  'nro',
  'of',
  'cía',
  'cia',
  'ltda',
  'ee',
  'uu',
]);

/** Words a speaker pauses before: the best place for a cut without a comma. */
const CONNECTOR =
  /^(?:y|e|o|u|pero|que|porque|aunque|si|para|por(?!\s+ciento)|con|sin|como|cuando|donde|mientras|además|también|entonces|así|desde|hasta)\s/iu;

const PARTICLES = '(?:(?:de|del|la|las|los|san)\\s+)';
/** "María", "María de la": a name that may still go on. */
const NAME_BEFORE = new RegExp(
  `\\p{Lu}[\\p{L}\\p{N}'’&-]*(?:\\s+(?:de|del|la|las|los|san)){0,2}$`,
  'u',
);
const NAME_AFTER = new RegExp(`^${PARTICLES}{0,2}\\p{Lu}`, 'u');
/** A figure, or the symbol or code written before it. */
const FIGURE_BEFORE = /(?:\p{N}|[$€#+-]|\b(?:COP|USD|EUR|MXN|PEN))$/u;

/** Figures written in words: "treinta | y cinco", "dos | millones". */
const TENS_BEFORE = /(?:treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa)$/iu;
const FIGURE_AFTER = /^(?:mil|cien|ciento|mill[oó]n|millones)(?!\p{L})/iu;

const NUMBER_WORD =
  '(?:dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieci\\p{L}+|veinte|veinti\\p{L}+|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien|ciento|(?:dos|tres|cuatro|seis|sete|ocho|nove)cient[oa]s|quinient[oa]s|mil|mill[oó]n|millones)';
/** "dos millones | quinientos mil | pesos": the figure, or what it counts. */
const NUMBER_WORD_BEFORE = new RegExp(`(?<!\\p{L})${NUMBER_WORD}$`, 'iu');
/** "dos millones | y medio", "ciento veinte | y dos". */
const FIGURE_REST = `(?:medi[oa]|un[oa]?|${NUMBER_WORD})(?!\\p{L})`;
const FIGURE_GOES_ON = new RegExp(`^y\\s+${FIGURE_REST}`, 'iu');
const FIGURE_AND_BEFORE = new RegExp(`(?<!\\p{L})${NUMBER_WORD}\\s+y$`, 'iu');
const FIGURE_REST_AFTER = new RegExp(`^${FIGURE_REST}`, 'iu');

/** "12 millones de | pesos", "un millón de | pesos". */
const MILLIONS_OF_BEFORE = /(?<!\p{L})mill(?:[oó]n|ones)\s+de$/iu;
/** "3 | y media", "3 y | media". */
const HALF_AFTER = /^y\s+(?:medi[oa]|cuarto)(?!\p{L})/iu;
const DIGIT_AND_BEFORE = /\p{N}\s+y$/iu;
const HALF_REST_AFTER = /^(?:medi[oa]|cuarto)(?!\p{L})/iu;

const MONTH =
  '(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)';
/** "15 de | enero", "enero | de 2027", "enero de | 2027". */
const DAY_BEFORE = /\p{N}\s+de$/u;
const MONTH_BEFORE = new RegExp(`(?<!\\p{L})${MONTH}(\\s+del?)?$`, 'iu');
const MONTH_AFTER = new RegExp(`^${MONTH}(?!\\p{L})`, 'iu');

/** "Ferretería | y Pinturas", "Pérez y | Asociados": one name with an «y». */
const CAPITAL_BEFORE = /(?<![\p{L}\p{N}])\p{Lu}[\p{L}\p{N}'’&-]*$/u;
const NAME_AND_BEFORE = /(?<![\p{L}\p{N}])\p{Lu}[\p{L}\p{N}'’&-]*\s+[ye&]$/u;

/** "factura | Nro. 4589": the number belongs to the word before it. */
const NUMBER_LABEL_AFTER = /^(?:nro|n[uú]m|no)\.\s+\p{N}/iu;

/** How far past a space the words that follow it are looked at. */
const NEXT_WORDS = 40;

/**
 * Would a pause at this space fall inside a figure ("$ 1.500", "2 millones"),
 * a name ("Ana María", "María de la Cruz") or an abbreviation ("Cra. 45")?
 */
function splitsUnit(before: string, after: string): boolean {
  if (FIGURE_BEFORE.test(before) && !CONNECTOR.test(after)) return true;
  if (FIGURE_AFTER.test(after)) return true;
  if (NUMBER_LABEL_AFTER.test(after)) return true;
  if (/\p{N}$/u.test(before) && HALF_AFTER.test(after)) return true;
  if (DIGIT_AND_BEFORE.test(before) && HALF_REST_AFTER.test(after)) return true;
  if (MILLIONS_OF_BEFORE.test(before)) return true;
  if (TENS_BEFORE.test(before) && /^y\s/i.test(after)) return true;
  if (FIGURE_AND_BEFORE.test(before) && FIGURE_REST_AFTER.test(after)) return true;
  if (NUMBER_WORD_BEFORE.test(before))
    return !CONNECTOR.test(after) || FIGURE_GOES_ON.test(after);
  if (DAY_BEFORE.test(before) && MONTH_AFTER.test(after)) return true;
  const month = MONTH_BEFORE.exec(before);
  if (month && (month[1] ? /^\p{N}/u : /^del?\s+\p{N}/iu).test(after))
    return true;
  if (CAPITAL_BEFORE.test(before) && /^[ye&]\s+\p{Lu}/u.test(after)) return true;
  if (NAME_AND_BEFORE.test(before) && /^\p{Lu}/u.test(after)) return true;
  if (before.endsWith('.')) {
    const word = TRAILING_WORD.exec(before.slice(0, -1))?.[1];
    if (word && isAbbreviation(word)) return true;
  }
  return NAME_BEFORE.test(before) && NAME_AFTER.test(after);
}

/**
 * Index just past the first real sentence terminator from `from` on, or null if
 * none closed. An index equal to `text.length` is only a candidate while the
 * text is still arriving: the next character may turn "mitienda." into
 * "mitienda.vendix.com", "3." into "3.5" or "Bueno." into "Bueno...".
 */
export function firstSentenceEnd(text: string, from = 0): number | null {
  SENTENCE_END.lastIndex = from;

  let match: RegExpExecArray | null;
  while ((match = SENTENCE_END.exec(text)) !== null) {
    const end = match.index + match[0].length;

    // Only a lone period can be an abbreviation: "!", "?" and "…" never are,
    // and neither is "..." — a run of dots is a real pause.
    if (match[0] === '.') {
      const word = TRAILING_WORD.exec(text.slice(0, match.index))?.[1];
      if (word && isAbbreviation(word)) continue;
    }

    return end;
  }

  return null;
}

function isAbbreviation(word: string): boolean {
  // A single letter before a period is an initial ("J. Pérez"), never the end
  // of a sentence.
  if (word.length === 1 && WORD_CHAR.test(word)) return true;
  return ABBREVIATIONS.has(word.toLowerCase());
}

/**
 * Index just past the last clause boundary within the first `limit` characters
 * of `text`, or null. The whole text is looked at, so a comma that ends the
 * window but not the figure ("1,|5") is never a boundary; with `open`, neither
 * is one that ends a text still being written.
 */
export function lastClauseEnd(
  text: string,
  limit = text.length,
  open = false,
): number | null {
  CLAUSE_END.lastIndex = 0;

  let last: number | null = null;
  let match: RegExpExecArray | null;
  while ((match = CLAUSE_END.exec(text)) !== null) {
    const end = match.index + match[0].length;
    if (end > limit || (open && end === text.length)) break;
    last = end;
  }

  return last;
}

export function hasWordCharacter(text: string): boolean {
  return WORD_CHAR.test(text);
}

/**
 * Cuts a streaming answer into speakable segments, growing the budget as it
 * goes.
 *
 * One instance per turn, because the budget depends on how many segments have
 * already been emitted: the first is sized to *start* sound as early as
 * possible, later ones to sound like sentences. See `SEGMENT_TARGETS`.
 *
 * Does not clean markdown itself: `VexiSpeechTurn` runs the answer through
 * `SpeechMarkdownFilter` before it reaches the segmenter, so a code block or a
 * JSON payload is removed whole instead of being split across two segments.
 * Captions and history never pass through here and keep their formatting.
 */
export class VexiSpeechSegmenter {
  private buffer = '';
  private emitted = 0;
  /**
   * What was already searched in vain in `buffer`. Text only gets appended, so
   * those answers are final: looking again with every letter makes a long text
   * without pauses cost its length squared, and it blocks the whole process.
   */
  private windowSpent = false;
  private searchedTo = 0;
  /** Where the search for a sentence end goes on; null once none can be used. */
  private sentenceFrom: number | null = 0;

  /**
   * Feeds newly streamed text and returns whatever became speakable.
   *
   * One letter at a time, so the cuts depend on the text and never on how it
   * arrived: what is already paid is recognised by the exact text of its
   * segment, and «Escuchar» receives at once what the live answer received in
   * pieces.
   */
  push(chunk: string): string[] {
    const out: string[] = [];
    for (const letter of chunk) {
      this.buffer += letter;
      out.push(...this.drain(false));
    }
    return out;
  }

  /**
   * End of turn: emits the remainder even if it never closed a sentence.
   * Without this a final "…y ya está" with no period would never be spoken.
   */
  flush(): string[] {
    return this.drain(true);
  }

  /** Text held back waiting for a boundary. Diagnostics only. */
  pending(): string {
    return this.buffer;
  }

  private drain(force: boolean): string[] {
    const out: string[] = [];

    // Bounded rather than `while (true)`: every branch of findCut either
    // consumes at least one character or returns null, but a regression that
    // broke that invariant would hang the SSE turn instead of failing a test.
    for (let guard = 0; guard < 10_000; guard++) {
      this.buffer = this.buffer.replace(/^\s+/, '');
      if (!this.buffer) break;

      const cut = this.findCut(force);
      if (cut === null) break;

      const raw = this.buffer.slice(0, cut).trim();
      this.buffer = this.buffer.slice(cut);
      this.windowSpent = false;
      this.searchedTo = 0;
      this.sentenceFrom = 0;

      // Punctuation or stray glyphs on their own are consumed, never spoken:
      // a synthesizer handed "—" either errors or emits a noise.
      if (!hasWordCharacter(raw)) continue;

      out.push(raw);
      this.emitted++;
    }

    return out;
  }

  private currentTarget(): number {
    const index = Math.min(this.emitted, SEGMENT_TARGETS.length - 1);
    return SEGMENT_TARGETS[index];
  }

  private findCut(force: boolean): number | null {
    const target = this.currentTarget();
    const buffer = this.buffer;

    // Best case: a sentence closed and it is not absurdly long. Taking it whole
    // beats honouring the budget — the budget exists to bound latency, and a
    // complete sentence already bounds it.
    const sentence = this.usableSentenceEnd(target);
    if (sentence !== null) {
      // Only the next character tells a full stop from "ferreteria.com", "3.5"
      // or "Bueno...": the cut waits for it, or for the end of the answer.
      return force || sentence < buffer.length ? sentence : null;
    }

    if (this.windowSpent) return this.cutPastWindow(target, force);

    if (buffer.length < target) {
      // Nothing closed and not enough text to spend the budget on. Waiting is
      // correct mid-stream; at end of turn there is nothing left to wait for.
      return force ? buffer.length : null;
    }

    // Over budget with no usable sentence: cut at the best boundary inside the
    // window. A runaway sentence lands here, which is the point — it must not
    // hold the audio hostage until it finally closes.
    const floor = Math.floor(target * MIN_CUT_FRACTION);

    const clause = lastClauseEnd(buffer, target, !force);
    if (clause !== null && clause > floor) return clause;

    // The best pause may be the last one, still waiting for its next words.
    if (!force && this.awaitsWords(floor, target)) return null;
    const space = this.pauseWithin(floor, target, force);
    if (space !== null) return space;
    this.windowSpent = true;

    return this.cutPastWindow(target, force);
  }

  /** First sentence end short enough to be taken whole, searching only what is new. */
  private usableSentenceEnd(target: number): number | null {
    if (this.sentenceFrom === null) return null;
    const buffer = this.buffer;
    const longest = target * SENTENCE_TOLERANCE;
    const sentence = firstSentenceEnd(buffer, this.sentenceFrom);
    if (sentence !== null && sentence <= longest) return sentence;

    if (sentence !== null || buffer.length > longest) {
      this.sentenceFrom = null;
      return null;
    }
    // A run of dots still being written ("etc." → "etc...") is read again whole.
    let next = buffer.length;
    while (next > this.sentenceFrom && /[.!?…]/.test(buffer[next - 1])) next--;
    this.sentenceFrom = next;
    return null;
  }

  private cutPastWindow(target: number, force: boolean): number | null {
    const buffer = this.buffer;
    // Nothing to cut on yet. A longer segment is better than a word, a figure
    // or a name in two halves: take the first pause past the budget, or wait.
    const end = Math.min(buffer.length, MAX_SEGMENT_LENGTH + 1);
    for (let at = Math.max(target, this.searchedTo); at < end; at++) {
      if (/[,;:]/.test(buffer[at - 1]) && /\s/.test(buffer[at])) return at;
      if (this.canPauseAt(at, force)) return at;
      // Its next words are all here: this place will never be a pause.
      if (at + NEXT_WORDS <= buffer.length) this.searchedTo = at + 1;
    }
    if (buffer.length > MAX_SEGMENT_LENGTH) return this.cutAtLimit();
    return force ? buffer.length : null;
  }

  /** No pause in the longest segment allowed: its last space, off a figure. */
  private cutAtLimit(): number {
    let last: number | null = null;
    for (let at = MAX_SEGMENT_LENGTH; at > MAX_SEGMENT_LENGTH / 2; at--) {
      if (!/\s/.test(this.buffer[at])) continue;
      if (!/[\p{N}$€]\s[\p{N}$€]|[$€]\s/u.test(this.buffer.slice(at - 1, at + 2)))
        return at;
      last ??= at;
    }
    return last ?? MAX_SEGMENT_LENGTH;
  }

  /** Is the window still missing the words that decide its last pauses? */
  private awaitsWords(floor: number, target: number): boolean {
    if (this.buffer.length <= target) return true;
    for (let at = target; at > floor; at--)
      if (/\s/.test(this.buffer[at]) && !this.knowsNextWords(at)) return true;
    return false;
  }

  /** The next two words decide whether a figure or a name goes on. */
  private knowsNextWords(at: number): boolean {
    const after = this.buffer.slice(at + 1, at + NEXT_WORDS);
    return /^\S+\s+\S+\s/.test(after) || after.length >= NEXT_WORDS - 1;
  }

  /** Last space of the window worth pausing at: a line end or a connector first. */
  private pauseWithin(
    floor: number,
    target: number,
    force: boolean,
  ): number | null {
    let last: number | null = null;
    for (let at = target; at > floor; at--) {
      if (!this.canPauseAt(at, force)) continue;
      if (
        this.buffer[at] === '\n' ||
        CONNECTOR.test(this.buffer.slice(at + 1, at + NEXT_WORDS))
      )
        return at;
      last ??= at;
    }
    return last;
  }

  private canPauseAt(at: number, force: boolean): boolean {
    if (this.buffer[at] === '\n') return true;
    if (!/\s/.test(this.buffer[at] ?? '')) return false;
    // "10 | por ciento", "Ana | de la Cruz": while they arrive, no cut here.
    if (!force && !this.knowsNextWords(at)) return false;
    const after = this.buffer.slice(at + 1, at + NEXT_WORDS);
    return !splitsUnit(this.buffer.slice(Math.max(0, at - 60), at), after);
  }
}
