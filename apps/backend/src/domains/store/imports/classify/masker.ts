/**
 * D8 · masking by value (plan §3.4 rules 1, 4, 6 and 8). Sole owner of the
 * masking of the universal importer: the classifier payload builder (K) and
 * the generic reader (L, u4-02) only consume it.
 *
 * Two marker families that never mix:
 * - K (classifier, irreversible, no sequence number): `[NIT-<n>]`,
 *   `[NUM-<n>]`, `[EMAIL]`, `[TELEFONO]`, `[NOMBRE]` (the only five of the
 *   plan; a whole address column is `[NOMBRE]`). `<n>` is the COUNT of digits of the
 *   value, never one of its digits. Only inside a `ClassifierPayload`; nothing
 *   comes back.
 * - L (reader, reversible, numbered per batch): `[DOC#<i>]`, `[NUM#<i>]`,
 *   `[EMAIL#<i>]`, `[TEL#<i>]`, `[NOM#<i>]`. Within a batch the same value
 *   gets the same marker; numbering restarts with every batch. The marker →
 *   value dictionary lives only in the memory of one `ValueMasker` (never in
 *   `import_*`, logs, Redis or S3, and it does not serialize).
 *
 * Detectors (one implementation for both families):
 * - e-mail: simplified RFC, checked per token (linear on any input);
 * - document: explicit `NIT`/`CC`/`CE`/`TI`/`PP` prefix, a NIT with its DV
 *   (`\d{6,10}-\d`, separators allowed) or any digit series of a column whose
 *   semantic type is `document`;
 * - phone: optional `+57`, 10 digits starting with 3 (mobile) or 60 (fixed),
 *   7 digits (local) or `+` and 8–15 digits;
 * - digit series of 6 or more digits (separators `.`, `-` and single spaces
 *   allowed) → `[NUM-<n>]`; dates, amounts after `$` or before `COP`, and
 *   the amounts of a money / quantity / percent column are kept (there only
 *   a NIT with DV or a bare 10-digit phone is still masked, rule 8);
 * - person name: static dictionary compared after folding case and accents.
 *   A unit (cell, segment) of 1–4 words with a dictionary word is a name
 *   (`isPersonNameText` of the normalizer, companies excluded); a one-word
 *   unit is spared in product, category, brand, color and size columns
 *   («Rosa» as a color). Inside a longer text, a run of 2 or more dictionary
 *   words (particles allowed between them) or a given name right after a
 *   person cue («de», «para», «señor»…) is masked, even when the text also
 *   carries a company word («Entregar en tienda a Juan Pérez»): the company
 *   word only stops the name run from growing over it.
 * - In doubt, mask (rule 8). Declared residual: a name outside the
 *   dictionary goes out as written.
 *
 * Free text (no cells) is segmented first: by line and, within a line, by
 * `,`, `;`, `|`, tab or two or more spaces; every segment is evaluated as a
 * cell, and a `label: value` segment evaluates its value on its own.
 *
 * Pure and deterministic: no I/O, no clock, no randomness.
 */
import type {
  ImportSemanticType,
  NormalizedColumn,
  NormalizedRow,
} from '../normalize/normalize.types';
import {
  CATALOG_NAME_WORDS,
  PERSON_GIVEN_NAMES,
  isDictionaryName,
  nameWords,
} from '../normalize/person-names.data';
import {
  isCompanyText,
  isEmailText,
  isPersonNameText,
} from '../normalize/value-parsers';

// ─── Markers ────────────────────────────────────────────────────────────────

/** What a masked value was (both families share the detectors). */
export type MaskKind = 'doc' | 'num' | 'email' | 'phone' | 'name';

/** K family (classifier): irreversible, never a sequence number. */
export const CLASSIFIER_MASK = {
  email: '[EMAIL]',
  phone: '[TELEFONO]',
  name: '[NOMBRE]',
  doc: (digits: number) => `[NIT-${digits}]`,
  num: (digits: number) => `[NUM-${digits}]`,
} as const;

/** L family (reader) marker prefixes: `[<PREFIX>#<i>]`. */
export const READER_MARKER_PREFIX: Readonly<Record<MaskKind, string>> = {
  doc: 'DOC',
  num: 'NUM',
  email: 'EMAIL',
  phone: 'TEL',
  name: 'NOM',
};

/** §3.4 rule 2: every classifier cell is cut to this many characters. */
export const CLASSIFIER_CELL_MAX_CHARS = 80;

/**
 * Characters of one unit (cell, segment) the K detectors read: the classifier
 * output is cut to 80 characters anyway. The reader (L) is never cut: what it
 * gets back must restore to the exact original (rule 6); every detector is
 * linear, so a long unit only costs time proportional to its length.
 */
const CLASSIFIER_INPUT_MAX_CHARS = 4_000;

/**
 * Columns whose digits are amounts, never identities: kept as written.
 * `number` and `integer` are NOT here: a column of bare cédulas without a
 * header types as `integer` (rule 8).
 */
const AMOUNT_SEMANTICS: ReadonlySet<ImportSemanticType> = new Set([
  'money',
  'quantity',
  'percent',
]);

/** One-word dictionary values are kept in these columns («Rosa» color). */
const CATALOG_SEMANTICS: ReadonlySet<ImportSemanticType> = new Set([
  'product_name',
  'category',
  'brand',
  'color',
  'size',
]);

/** Codes, not phones: a 7- or 10-digit series here is `[NUM-<n>]`. */
const CODE_SEMANTICS: ReadonlySet<ImportSemanticType> = new Set([
  'sku',
  'barcode',
  'account_code',
]);

/** Words that announce a person right after them («Pedido de Juan»). */
const PERSON_CUES: ReadonlySet<string> = new Set([
  'de',
  'para',
  'a',
  'por',
  'sr',
  'sra',
  'srta',
  'don',
  'dona',
  'senor',
  'senora',
  'cliente',
  'contacto',
  'atiende',
  'vendedor',
  'vendedora',
  'asesor',
  'asesora',
  'nombre',
  'titular',
]);

/** Particles that may sit between two name words («María del Pilar»). */
const NAME_PARTICLES: ReadonlySet<string> = new Set([
  'de',
  'del',
  'la',
  'las',
  'los',
  'y',
]);

// ─── Core detector ──────────────────────────────────────────────────────────

/** Builds the marker of one detected value. */
type Tokenizer = (kind: MaskKind, original: string, digits: number) => string;

export interface MaskContext {
  /** Semantic type of the column the value comes from (`null`: free text). */
  semantic?: ImportSemanticType | null;
}

// Private-use sentinels hold a detected value while later detectors run, so
// a marker is never re-read (its digits, its letters). No digit, no letter.
const HOLD_OPEN = '\uE000';
const HOLD_CLOSE = '\uE001';
const HOLD_BASE = 0xe100;
const HOLD = /\uE000([\uE100-\uF8FF])\uE001/g;

/** Tokens that may hold an e-mail: anything between spaces and delimiters. */
/** Letters or digits on both sides of `@`: an address, even malformed. */
const LOOSE_EMAIL = /^[^\s@]*[\p{L}\d][^\s@]*@[^\s@]*[\p{L}\d][^\s@]*$/u;
const EMAIL_TOKEN = /[^\s,;|<>()[\]"'\uE000-\uF8FF]+/g;
/** Private-use characters already in the input (escaped before masking). */
const PRIVATE_USE_RUN = /[\uE000-\uF8FF]+/g;
/** An L marker already written in the input («[NOM#1]» typed by the user). */
const INPUT_READER_MARKER = /\[(DOC|NUM|EMAIL|TEL|NOM)#(\d{1,6})\]/g;
/**
 * A run of digits joined by single `.`, `-` or space, optional leading `+`
 * and optional area code in parentheses («(300) 1234567»).
 */
const DIGIT_RUN = /(?:\+\s?)?(?:\(\d{1,4}\)\s?)?\d+(?:[.\- ]\d+)*/g;
/** A figure written with dot thousands groups («1.250.000»). */
const THOUSANDS_GROUPS = /^\d{1,3}(?:\.\d{3})+$/;
/** Explicit document prefix right before a number («NIT 900…», «C.C. 52…»). */
const DOC_PREFIX =
  /(?<![\p{L}\d])(nit|c\.?\s?c|c\.?\s?e|t\.?\s?i|pp|pasaporte)(\.?:?\s*(?:no\.?\s*|n[°º]\.?\s*)?)(\d(?:[.\- ]?\d){4,19}(?:\s?-\s?\d)?|[a-z]{1,3}\d{4,14})(?![\p{L}\d])/giu;
const ISO_DATE = /^\d{4}[-.]\d{1,2}[-.]\d{1,2}$/;
const DMY_DATE = /^\d{1,2}[-.]\d{1,2}[-.]\d{2,4}$/;
const LETTER_WORD = /\p{L}+/gu;
/** `label: value` (the label is short and has no digits). */
const LABELED = /^([^:\d]{1,40}):(\s*)(.+)$/su;

function digitCount(text: string): number {
  let n = 0;
  for (const ch of text) if (ch >= '0' && ch <= '9') n++;
  return n;
}

function alnumCount(text: string): number {
  return text.replace(/[^\p{L}\d]/gu, '').length;
}

/** Most values one unit may hold (bounded by the private-use range). */
const MAX_HELD = 0xf8ff - HOLD_BASE;

/** `literal`: input text kept verbatim (escaped private-use characters). */
type HeldKind = MaskKind | 'literal';

class UnitMasker {
  private readonly held: { kind: HeldKind; original: string; digits: number }[] = [];

  /**
   * @param escapeReaderMarkers L only: a marker-shaped literal of the input
   *   («[NOM#1]») becomes a value of the batch, so `restore` gives it back
   *   as written instead of the value of the batch's own marker.
   */
  constructor(
    private readonly ctx: MaskContext,
    private readonly token: Tokenizer,
    private readonly escapeReaderMarkers = false,
  ) {}

  private emit(kind: HeldKind, original: string, digits: number): string {
    return kind === 'literal' ? original : this.token(kind, original, digits);
  }

  /**
   * Replaces a detected value by a sentinel. The marker itself is created in
   * `release`, left to right, so reader markers are numbered by position.
   */
  private hold(kind: HeldKind, original: string, digits: number): string {
    if (this.held.length >= MAX_HELD) {
      // Pathological input: mask the rest of the value as one series/name.
      return this.emit(kind, original, digits);
    }
    this.held.push({ kind, original, digits });
    return `${HOLD_OPEN}${String.fromCharCode(HOLD_BASE + this.held.length - 1)}${HOLD_CLOSE}`;
  }

  private release(text: string): string {
    return text.replace(HOLD, (_, ch: string) => {
      const entry = this.held[ch.charCodeAt(0) - HOLD_BASE];
      return entry ? this.emit(entry.kind, entry.original, entry.digits) : '';
    });
  }

  /**
   * Input that could be taken for masking machinery is held first: private-
   * use characters (the sentinels) come back verbatim, and in L a literal
   * marker becomes a value of the batch. The restored text equals the
   * original (rule 6) and no sentinel of the input is ever released.
   */
  private escapeInput(core: string): string {
    let out = core.replace(PRIVATE_USE_RUN, (run) => this.hold('literal', run, 0));
    if (this.escapeReaderMarkers)
      out = out.replace(INPUT_READER_MARKER, (marker, prefix: string) =>
        this.hold(readerKindOf(prefix), marker, 0),
      );
    return out;
  }

  /** One unit: a cell, a free-text segment or a header. */
  mask(unit: string): string {
    const lead = /^\s*/.exec(unit)?.[0] ?? '';
    const trail = unit.length > lead.length ? (/\s*$/.exec(unit)?.[0] ?? '') : '';
    const core = unit.slice(lead.length, unit.length - trail.length);
    if (!core) return unit;
    return `${lead}${this.release(this.maskCore(this.escapeInput(core)))}${trail}`;
  }

  private maskCore(core: string): string {
    // «Cliente: Juan Pérez»: the label stays, the value is a unit.
    const labeled = LABELED.exec(core);
    if (labeled && this.isNameUnit(labeled[3].trim())) {
      const value = labeled[3];
      const valueTrail = /\s*$/.exec(value)?.[0] ?? '';
      const name = value.slice(0, value.length - valueTrail.length);
      return `${this.maskSpans(labeled[1])}:${labeled[2]}${this.hold('name', name, 0)}${valueTrail}`;
    }
    // A whole-unit name (1–4 words, no digits): one marker for all of it.
    if (this.isNameUnit(core)) return this.hold('name', core, 0);
    return this.maskSpans(core);
  }

  /** Detectors over a text that is not a whole name. */
  private maskSpans(text: string): string {
    let out = this.maskEmails(text);
    out = this.maskPrefixedDocuments(out);
    out = this.maskDigitRuns(out);
    return this.maskNameRuns(out);
  }

  private maskEmails(text: string): string {
    if (!text.includes('@')) return text;
    return text.replace(EMAIL_TOKEN, (tok) => {
      if (!tok.includes('@')) return tok;
      const lead = /^[.:¡¿!?]*/.exec(tok)?.[0] ?? '';
      const trail = /[.:!?]*$/.exec(tok.slice(lead.length))?.[0] ?? '';
      const core = tok.slice(lead.length, tok.length - trail.length);
      // Rule 8: a malformed address («juan@x», no TLD) still leaks its
      // local part, so letters or digits on both sides of `@` mask too.
      return isEmailText(core) || LOOSE_EMAIL.test(core)
        ? `${lead}${this.hold('email', core, 0)}${trail}`
        : tok;
    });
  }

  private maskPrefixedDocuments(text: string): string {
    return text.replace(DOC_PREFIX, (_m, prefix: string, sep: string, num: string) => {
      // `<n>` is always the count of digits («Pasaporte AB123456» →
      // `[NIT-6]`), never a letter or a digit of the value.
      const digits = digitCount(num);
      return `${prefix}${sep}${this.hold('doc', num, digits)}`;
    });
  }

  private maskDigitRuns(text: string): string {
    const semantic = this.ctx.semantic ?? null;
    const amounts = !!semantic && AMOUNT_SEMANTICS.has(semantic);
    return text.replace(DIGIT_RUN, (run: string, offset: number, whole: string) => {
      const trimmed = run.trimEnd();
      const rest = run.slice(trimmed.length);
      const digits = digitCount(trimmed);
      if (digits < 6) return run;
      if (amounts) {
        // An amount column keeps its figures; a mistyped column of NITs or
        // phones («Valor» with cédulas) still masks what can only be one.
        const after = whole.slice(offset + trimmed.length, offset + trimmed.length + 3);
        const kind = amountColumnIdentity(trimmed, digits, after);
        return kind ? `${this.hold(kind, trimmed, digits)}${rest}` : run;
      }
      if (ISO_DATE.test(trimmed) || DMY_DATE.test(trimmed)) return run;
      const before = whole.slice(Math.max(0, offset - 4), offset);
      const after = whole.slice(offset + trimmed.length, offset + trimmed.length + 8);
      // An amount: «$1.250.000», «1.250.000 COP», «1.250.000,50».
      if (/\$\s?$/.test(before) || /^\s?(cop|pesos|usd)\b/i.test(after) || /^,\d{1,2}(?!\d)/.test(after))
        return run;
      return `${this.hold(this.classifyRun(trimmed, digits, semantic), trimmed, digits)}${rest}`;
    });
  }

  private classifyRun(
    run: string,
    digits: number,
    semantic: ImportSemanticType | null,
  ): MaskKind {
    if (semantic === 'document') return 'doc';
    // NIT with DV: ≥ 6 digits, a hyphen and one digit («900.123.456-7»).
    const dv = /^(\d[\d. ]*\d)\s?-\s?\d$/.exec(run);
    if (dv && digitCount(dv[1]) >= 6 && digitCount(dv[1]) <= 10) return 'doc';
    // Thousands groups («1.250.000») are a figure, never a phone.
    if (THOUSANDS_GROUPS.test(run)) return 'num';
    if (!(semantic && CODE_SEMANTICS.has(semantic)) && isPhoneRun(run, digits))
      return 'phone';
    return 'num';
  }

  /**
   * Runs of dictionary words inside a longer text. A company word anywhere in
   * the text does NOT spare the names around it («Entregar en tienda a Juan
   * Pérez»); it only never joins a name run.
   */
  private maskNameRuns(text: string): string {
    const words: { start: number; end: number; folded: string }[] = [];
    for (const m of text.matchAll(LETTER_WORD)) {
      words.push({
        start: m.index ?? 0,
        end: (m.index ?? 0) + m[0].length,
        folded: nameWords(m[0]).join(''),
      });
    }
    const spans: [number, number][] = [];
    // «Ferretería San José» is a company: its given name is not a person.
    const loneNames = this.loneNamesMasked() && !isCompanyText(text);
    const gapIsSpace = (a: number, b: number) =>
      /^\s+$/.test(text.slice(words[a].end, words[b].start));
    let i = 0;
    while (i < words.length) {
      if (!isDictionaryName(words[i].folded)) {
        i++;
        continue;
      }
      // Extend: name words, or particles followed by a name word.
      let last = i;
      let names = [words[i].folded];
      let j = i + 1;
      while (j < words.length && gapIsSpace(j - 1, j)) {
        if (isDictionaryName(words[j].folded)) {
          names.push(words[j].folded);
          last = j;
          j++;
          continue;
        }
        if (NAME_PARTICLES.has(words[j].folded)) {
          let k = j;
          while (k + 1 < words.length && NAME_PARTICLES.has(words[k + 1].folded) && gapIsSpace(k, k + 1)) k++;
          if (k + 1 < words.length && gapIsSpace(k, k + 1) && isDictionaryName(words[k + 1].folded)) {
            j = k + 1;
            continue;
          }
        }
        break;
      }
      const prev = i > 0 && gapIsSpace(i - 1, i) ? words[i - 1].folded : null;
      const several = names.length >= 2;
      // One given name: after a person cue, or alone with a capital in a
      // typed column that is not a catalog («Gracias Carlos por la compra»
      // in Observaciones). Free text keeps «Arroz Diana 500 g».
      const afterCue = prev !== null && PERSON_CUES.has(prev);
      const cued =
        names.length === 1 &&
        !CATALOG_NAME_WORDS.has(names[0]) &&
        (PERSON_GIVEN_NAMES.has(names[0])
          ? afterCue || (loneNames && isCapitalizedWord(text, words[i].start))
          : // A lone dictionary surname with a capital right after a person
            // cue («llamar a Gómez mañana»), outside catalog and code columns
            // («Salsa de Gómez» in a product column stays).
            afterCue &&
            isCapitalizedWord(text, words[i].start) &&
            this.surnamesAfterCueMasked());
      if (several || cued) {
        // Out-of-dictionary surnames right after the run («Juan Pérez
        // Yepes») and given names right before it, unless that word opens
        // the unit (a label: «Clientes Juan Pérez»), go with it.
        let first = i;
        while (
          last + 1 < words.length &&
          last - first < MAX_NAME_RUN_WORDS - 1 &&
          gapIsSpace(last, last + 1) &&
          isCapitalizedWord(text, words[last + 1].start) &&
          !NAME_PARTICLES.has(words[last + 1].folded) &&
          !isCompanyWord(text, words[last + 1])
        )
          last++;
        while (
          first - 1 > 0 &&
          last - first < MAX_NAME_RUN_WORDS - 1 &&
          gapIsSpace(first - 1, first) &&
          isCapitalizedWord(text, words[first - 1].start) &&
          !NAME_PARTICLES.has(words[first - 1].folded) &&
          !PERSON_CUES.has(words[first - 1].folded) &&
          !isCompanyWord(text, words[first - 1])
        )
          first--;
        spans.push([words[first].start, words[last].end]);
      }
      names = [];
      i = last + 1;
    }
    let out = text;
    for (let s = spans.length - 1; s >= 0; s--) {
      const [start, end] = spans[s];
      out = `${out.slice(0, start)}${this.hold('name', out.slice(start, end), 0)}${out.slice(end)}`;
    }
    return out;
  }

  /** A lone surname after a person cue masks in this column (or free text). */
  private surnamesAfterCueMasked(): boolean {
    const semantic = this.ctx.semantic ?? null;
    return (
      semantic === null ||
      (semantic !== 'company_name' &&
        !CATALOG_SEMANTICS.has(semantic) &&
        !CODE_SEMANTICS.has(semantic))
    );
  }

  /** A lone given name inside a longer text masks in this column. */
  private loneNamesMasked(): boolean {
    const semantic = this.ctx.semantic ?? null;
    return (
      !!semantic &&
      semantic !== 'company_name' &&
      !CATALOG_SEMANTICS.has(semantic) &&
      !CODE_SEMANTICS.has(semantic)
    );
  }

  /** §3.4 name rule for a whole unit (cell or segment). */
  private isNameUnit(text: string): boolean {
    if (text.includes(HOLD_OPEN)) return false;
    const semantic = this.ctx.semantic ?? null;
    const catalog = !!semantic && CATALOG_SEMANTICS.has(semantic);
    if (isPersonNameText(text)) {
      if (!catalog) return true;
      const words = nameWords(text).filter((w) => !NAME_PARTICLES.has(w));
      return words.length !== 1;
    }
    // §3.4: 2 to 4 capitalized words with a dictionary given name are a name
    // even when that given name is also a catalog word («Luz Marina»).
    return !catalog && isCapitalizedGivenNameUnit(text);
  }
}

function readerKindOf(prefix: string): MaskKind {
  const entry = Object.entries(READER_MARKER_PREFIX).find(([, p]) => p === prefix);
  return (entry?.[0] as MaskKind | undefined) ?? 'name';
}

/**
 * 2–4 words (particles aside), every one with a capital initial, one of them
 * a dictionary given name, no digit, no `@`, no company word.
 */
function isCapitalizedGivenNameUnit(text: string): boolean {
  if (/[\d@]/.test(text) || isCompanyText(text)) return false;
  const words = [...text.matchAll(LETTER_WORD)]
    .map((m) => ({ at: m.index ?? 0, folded: nameWords(m[0]).join('') }))
    .filter((w) => !NAME_PARTICLES.has(w.folded));
  if (words.length < 2 || words.length > 4) return false;
  if (!words.every((w) => isCapitalizedWord(text, w.at))) return false;
  return words.some((w) => PERSON_GIVEN_NAMES.has(w.folded));
}

/** Longest run of words one name marker covers (4 names + particles). */
const MAX_NAME_RUN_WORDS = 6;

function isCapitalizedWord(text: string, at: number): boolean {
  const ch = text.charAt(at);
  return ch !== ch.toLowerCase() && ch === ch.toUpperCase();
}

/** A word that alone marks a company («Ltda», «Tienda», «Servicios»). */
function isCompanyWord(text: string, word: { start: number; end: number }): boolean {
  return isCompanyText(text.slice(word.start, word.end));
}

/**
 * Inside a money / quantity / percent column: only what cannot be an amount
 * is masked — a NIT with DV, or a bare 10-digit series that is a phone (no
 * thousands separators, no decimals).
 */
function amountColumnIdentity(
  run: string,
  digits: number,
  after: string,
): MaskKind | null {
  const dv = /^(\d[\d. ]*\d)\s?-\s?\d$/.exec(run);
  if (dv && digitCount(dv[1]) >= 6 && digitCount(dv[1]) <= 10) return 'doc';
  if (/^\d{10}$/.test(run) && isPhoneRun(run, digits)) return 'phone';
  // Rule 8: a bare series of 10 or more digits (no thousands separators, no
  // decimals) reads as a cédula in a mislabeled column, not as an amount
  // («1032456789» → `[NUM-10]`; «1.032.456.789» and «1032456789,25» stay).
  if (/^\d{10,}$/.test(run) && !/^[.,]\d/.test(after)) return 'num';
  return null;
}

function isPhoneRun(run: string, digits: number): boolean {
  const plus = run.startsWith('+');
  let d = run.replace(/\D/g, '');
  if (d.startsWith('0057')) d = d.slice(4);
  else if ((plus || d.length === 12) && d.startsWith('57') && d.length === 12)
    d = d.slice(2);
  if (d.length === 10 && (d.startsWith('3') || d.startsWith('60'))) return true;
  if (plus && digits >= 8 && digits <= 15) return true;
  return !plus && digits === 7;
}

/**
 * Whether a value counts as a person name for the column rule (≥ 30 %, rule
 * 3). In catalog columns (product, brand…) a value counts only with two or
 * more dictionary words («Juan Pérez»): «Arroz Diana» or «Café Gloria» is
 * still masked by value (`[NOMBRE]`), but never adds up to hiding the whole
 * product column, the main signal K needs.
 */
export function isPersonNameValue(
  value: string,
  semantic?: ImportSemanticType | null,
): boolean {
  const text = value.trim();
  if (!text || !isPersonNameText(text)) return false;
  if (semantic && CATALOG_SEMANTICS.has(semantic))
    return (
      nameWords(text).filter((w) => !NAME_PARTICLES.has(w) && isDictionaryName(w))
        .length >= 2
    );
  return true;
}

function maskUnit(
  text: string,
  ctx: MaskContext,
  token: Tokenizer,
  maxChars = Number.POSITIVE_INFINITY,
  escapeReaderMarkers = false,
): string {
  const unit = text.length > maxChars ? text.slice(0, maxChars) : text;
  return new UnitMasker(ctx, token, escapeReaderMarkers).mask(unit);
}

// ─── Free text segmentation ─────────────────────────────────────────────────

export interface FreeTextPart {
  text: string;
  /** `true` for the separators (kept verbatim, never masked). */
  separator: boolean;
}

const SEGMENT_SEPARATOR = /(\r?\n|[,;|\t]| {2,})/;
const WHOLE_SEPARATOR = /^(?:\r?\n|[,;|\t]| {2,})$/;

/**
 * Splits free text into segments for the name rule: by line and, within a
 * line, by `,`, `;`, `|`, tab or two or more spaces. Joining every `text`
 * gives back the input.
 */
export function splitFreeTextSegments(text: string): FreeTextPart[] {
  return text
    .split(SEGMENT_SEPARATOR)
    .filter((part) => part !== '')
    .map((part) => ({ text: part, separator: WHOLE_SEPARATOR.test(part) }));
}

function maskFree(
  text: string,
  token: Tokenizer,
  maxChars = Number.POSITIVE_INFINITY,
  escapeReaderMarkers = false,
): string {
  return splitFreeTextSegments(text)
    .map((part) =>
      part.separator
        ? part.text
        : maskUnit(part.text, { semantic: null }, token, maxChars, escapeReaderMarkers),
    )
    .join('');
}

// ─── K family ───────────────────────────────────────────────────────────────

const classifierToken: Tokenizer = (kind, _original, digits) => {
  switch (kind) {
    case 'doc':
      return CLASSIFIER_MASK.doc(digits);
    case 'num':
      return CLASSIFIER_MASK.num(digits);
    case 'email':
      return CLASSIFIER_MASK.email;
    case 'phone':
      return CLASSIFIER_MASK.phone;
    case 'name':
      return CLASSIFIER_MASK.name;
  }
};

/**
 * Last step of every K string: no `#` (the L family is the only one with a
 * sequence number, rule 6), cut to `max` without leaving half a marker.
 */
export function finishClassifierText(
  text: string,
  max = CLASSIFIER_CELL_MAX_CHARS,
): string {
  let out = text.replace(/#/g, '№');
  if (out.length > max) {
    out = out.slice(0, max);
    // «… [NUM-1» → «…»: a marker cut in half is dropped, never left open.
    const open = out.lastIndexOf('[');
    if (open !== -1 && out.indexOf(']', open) === -1) out = out.slice(0, open);
    out = out.trimEnd();
  }
  return out;
}

/** One classifier cell masked by value (rule 4), with rules 2 and 6 applied. */
export function maskClassifierCell(
  value: string,
  semantic?: ImportSemanticType | null,
): string {
  const text = value.trim();
  if (!text) return '';
  return finishClassifierText(
    maskUnit(text, { semantic }, classifierToken, CLASSIFIER_INPUT_MAX_CHARS),
  );
}

/**
 * Free text with K markers (headers, file names, table ids): segmented, each
 * segment masked as a cell. Not cut to 80 (a caller cuts what it sends).
 */
export function maskClassifierText(text: string): string {
  return maskFree(text, classifierToken, CLASSIFIER_INPUT_MAX_CHARS).replace(
    /#/g,
    '№',
  );
}

/**
 * `true` when a text may travel to K as written: masking finds nothing in it
 * and it has no `#`. Rule 9 for the app-authored texts of a K call
 * (instructions, criteria): they must never carry a header or a cell value.
 */
export function isClassifierSafeText(text: string): boolean {
  return maskClassifierText(text) === text;
}

/** Whole-column replacement of rule 3 for one cell of a personal column. */
export function classifierColumnMask(
  value: string,
  semantic: ImportSemanticType,
): string {
  const text = value.trim();
  if (!text) return '';
  switch (semantic) {
    case 'email':
      return CLASSIFIER_MASK.email;
    case 'phone':
      return CLASSIFIER_MASK.phone;
    case 'document': {
      const digits = digitCount(text);
      return CLASSIFIER_MASK.doc(digits || alnumCount(text));
    }
    default:
      // Names, first/last names and addresses (none of the five K markers
      // describes an address; it carries names and numbers, rule 8).
      return CLASSIFIER_MASK.name;
  }
}

// ─── L family ───────────────────────────────────────────────────────────────

/** Any L marker, well formed. */
const READER_MARKER = /\[(DOC|NUM|EMAIL|TEL|NOM)#(\d{1,6})\]/g;
/**
 * Pieces of an L marker left after restoring (invented or deformed): an
 * opening bracket with a prefix, or a prefix glued to `#<digit>`. Upper case
 * only, so ordinary text («Bodega num #3», «Tel #2») is not doubtful.
 */
const READER_MARKER_RESIDUE = /\[\s*(?:DOC|NUM|EMAIL|TEL|NOM)\b|\b(?:DOC|NUM|EMAIL|TEL|NOM)#\d/;

export interface RestoredText {
  value: string;
  /**
   * `true` when the text carries a marker this batch never issued or a
   * deformed one: the caller leaves the cell doubtful («El valor no se pudo
   * recuperar», §7.2 E3u). Known markers are restored anyway.
   */
  unresolved: boolean;
}

/**
 * Reversible masker of ONE batch of the reader (L): `maskText` / `maskCell`
 * before the call, `restore` on the answer before the staging is written.
 * Create one per batch (or `reset()` between batches): the numbering
 * restarts and the dictionary is forgotten. The dictionary is private, does
 * not enumerate and does not serialize (`toJSON` reports only its size).
 */
export class ValueMasker {
  readonly #byValue = new Map<string, string>();
  readonly #byMarker = new Map<string, string>();
  #seq = 0;

  readonly #token: Tokenizer = (kind, original) => {
    const key = `${kind}\u0000${original}`;
    const known = this.#byValue.get(key);
    if (known) return known;
    this.#seq += 1;
    const marker = `[${READER_MARKER_PREFIX[kind]}#${this.#seq}]`;
    this.#byValue.set(key, marker);
    this.#byMarker.set(marker, original);
    return marker;
  };

  /** Free text (pasted text, `.txt`, native page text) masked by segment. */
  maskText(text: string): string {
    return maskFree(text, this.#token, Number.POSITIVE_INFINITY, true);
  }

  /** One cell of a column sent to L (rule 5), masked by value. */
  maskCell(value: string, semantic?: ImportSemanticType | null): string {
    if (!value.trim()) return value;
    return maskUnit(value, { semantic }, this.#token, Number.POSITIVE_INFINITY, true);
  }

  /** Markers back to the values of this batch. */
  restore(text: string): RestoredText {
    let unresolved = false;
    const value = text.replace(READER_MARKER, (marker) => {
      const original = this.#byMarker.get(marker);
      if (original === undefined) {
        unresolved = true;
        return marker;
      }
      return original;
    });
    // Residue check on what is left once the issued markers are taken out.
    const rest = text.replace(READER_MARKER, (marker) =>
      this.#byMarker.has(marker) ? '' : marker,
    );
    if (READER_MARKER_RESIDUE.test(rest)) unresolved = true;
    return { value, unresolved };
  }

  /** Markers issued in this batch. */
  get size(): number {
    return this.#byMarker.size;
  }

  /** New batch: numbering restarts and every value is forgotten. */
  reset(): void {
    this.#byValue.clear();
    this.#byMarker.clear();
    this.#seq = 0;
  }

  toJSON(): { markers: number } {
    return { markers: this.#byMarker.size };
  }
}

// ─── L tabular (rule 5) ─────────────────────────────────────────────────────

export interface ReaderTable {
  /** Indexes of the normalized columns that travel to L. */
  columns: number[];
  headers: string[];
  rows: string[][];
}

/** Share of name cells that masks (here: drops) a whole column (rule 3). */
export const PERSON_NAME_COLUMN_RATIO = 0.3;

/** Whether a column is personal for rule 3: its type, or ≥ 30 % names. */
export function isPersonalColumn(
  column: Pick<NormalizedColumn, 'index' | 'semantic' | 'personal'>,
  rows: readonly NormalizedRow[],
  sampleLimit = 200,
): boolean {
  if (column.personal) return true;
  let seen = 0;
  let names = 0;
  for (const row of rows) {
    const raw = row.cells[column.index]?.raw?.trim() ?? '';
    if (!raw) continue;
    seen++;
    if (isPersonNameValue(raw, column.semantic)) names++;
    if (seen >= sampleLimit) break;
  }
  return seen > 0 && names / seen >= PERSON_NAME_COLUMN_RATIO;
}

/**
 * The tabular input of L: personal columns never travel (rule 3, «columnas
 * personales fuera del LLM tabular»); the cells of the rest (Descripción,
 * Observaciones…) go through rule 4 by value with reversible markers of the
 * batch's `masker` (rule 5). Headers are masked too.
 */
export function maskTableForReader(
  columns: readonly NormalizedColumn[],
  rows: readonly NormalizedRow[],
  masker: ValueMasker,
): ReaderTable {
  const sent = columns.filter((c) => !isPersonalColumn(c, rows));
  return {
    columns: sent.map((c) => c.index),
    headers: sent.map((c) => masker.maskText(c.header)),
    rows: rows.map((row) =>
      sent.map((c) => masker.maskCell(row.cells[c.index]?.raw ?? '', c.semantic)),
    ),
  };
}
