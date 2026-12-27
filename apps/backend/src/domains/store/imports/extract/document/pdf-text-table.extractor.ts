import {
  classifyPageText,
  type PageReadMode,
} from '@common/ai-ingest/documents/page-content';
import type {
  DocumentPagesService,
  PdfTextItem,
} from '@common/ai-ingest/documents/document-pages.service';
import {
  IMPORT_LIMITS,
  IMPORT_MAX_ROWS,
  IMPORT_PDF_MAX_BYTES,
} from '../../contracts/import-decisions';
import type {
  Extractor,
  ExtractorContext,
  ExtractorInput,
  ImportSourceMeta,
} from '../../contracts/import-target-handler.types';
import type {
  ImportAiUsage,
  ImportDocumentHeaderField,
  RawTableChunk,
} from '../../contracts/imports-contract';
import { readWholeSource, throwIfAborted } from '../tabular/byte-source';
import {
  IMPORT_EXTRACT_CHUNK_ROWS,
  ImportExtractError,
  ImportRowLimitError,
} from '../tabular/tabular-limits';
import type { TabularExtractorDeps } from '../tabular/tabular-extract.types';

/**
 * E2 of the document pipeline (plan §7.2, u4-01): tables of PDF pages with
 * native text, WITHOUT AI and at zero cost (D20, S24).
 *
 * - Every page with native text (≥ `MIN_HINT_TEXT_CHARS`, mode `text` or
 *   `text+image` of `classifyPageText`) becomes a table: `grid` when its lines
 *   line up in a rectangular block of ≥ 2 columns (with its header), `raw`
 *   otherwise (one row per text line, «Columna 1…N», blank padding). A page of
 *   running text is a one-column `raw` table: no text page is ever dropped.
 * - `DocumentHeaderDetector` reads closed-list `clave: valor` pairs (NIT,
 *   Fecha, Total, Factura N.º, Proveedor and their variants) on every page,
 *   outside the grid blocks, into an editable `document_header`.
 * - Only `image` pages (scans) are mandatory AI work (`ai_pages`); a
 *   `text+image` page is solved here and only offers «Mejorar con IA»
 *   (`has_image`, reread of u4-06). Nothing here calls AI: `ai_usage` is 0.
 */

export const PDF_TEXT_EXTRACTED_BY = 'pdf_text' as const;
export type PdfTableLayout = 'grid' | 'raw';

/** Pages read per `readPdfTextItems` call (u4-00 reads by ranges). */
export const PDF_TEXT_PAGES_PER_READ = 10;

// ─── Geometry ───────────────────────────────────────────────────────────────

/** Items closer than this share a line: fraction of the taller item's height. */
const LINE_Y_TOLERANCE_EM = 0.45;
/** A horizontal gap at or above this (in em of the text height) starts a new cell. */
const CELL_GAP_EM = 0.9;
/** …and never below this many points (tiny fonts). */
const CELL_GAP_MIN_PT = 4;
/** Gap that still means «same word» (no space inserted when joining). */
const WORD_GAP_EM = 0.12;
/** Two blocks are separate when lines are further apart than this (em). */
const BLOCK_BREAK_EM = 2.6;
/** Column intervals closer than this (points) are the same column. */
const COLUMN_JOIN_PT = 1;
/** Share of filled cells a grid needs. */
const GRID_MIN_FILL = 0.6;
/** Rows a block without a header row needs to be a grid. */
const GRID_MIN_ROWS_WITHOUT_HEADER = 4;
/**
 * A one-cell line between grid rows continues the cell above (a wrapped cell)
 * only when it sits closer to the line above than this share of the block's
 * row pitch; at row pitch it is a line of its own (a category subtitle).
 */
const WRAP_PITCH_RATIO = 0.9;

/** One cell-sized run of text on a line (several pdf.js items joined). */
export interface PdfTextSegment {
  text: string;
  x0: number;
  x1: number;
  height: number;
}

/** One visual line of a page (items grouped by baseline). */
export interface PdfTextLine {
  /** 1-based position of the line on its page (the `f` of its `row_ref`). */
  number: number;
  y: number;
  height: number;
  segments: PdfTextSegment[];
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function itemHeight(item: PdfTextItem): number {
  return item.height > 0 ? item.height : 10;
}

/**
 * Groups the native text items of a page into lines (by baseline) and each
 * line into segments: items whose horizontal gap is under `CELL_GAP_EM` of the
 * text height are the same cell. Items with only whitespace never arrive
 * (u4-00 drops them).
 */
export function groupPdfTextLines(
  items: readonly PdfTextItem[],
): PdfTextLine[] {
  const usable = items.filter(
    (i) => i.str.trim() && Number.isFinite(i.x) && Number.isFinite(i.y),
  );
  usable.sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: { y: number; height: number; items: PdfTextItem[] }[] = [];
  for (const item of usable) {
    const h = itemHeight(item);
    const last = rows[rows.length - 1];
    if (
      last &&
      Math.abs(item.y - last.y) <=
        LINE_Y_TOLERANCE_EM * Math.max(h, last.height)
    ) {
      last.items.push(item);
      last.height = Math.max(last.height, h);
    } else {
      rows.push({ y: item.y, height: h, items: [item] });
    }
  }
  return rows.map((row, index) => {
    const sorted = [...row.items].sort((a, b) => a.x - b.x);
    const segments: PdfTextSegment[] = [];
    for (const item of sorted) {
      const h = itemHeight(item);
      const text = item.str.replace(/\s+/g, ' ');
      const x1 = item.x + Math.max(0, item.width);
      const prev = segments[segments.length - 1];
      if (prev) {
        const gap = item.x - prev.x1;
        const em = Math.max(h, prev.height);
        if (gap < Math.max(CELL_GAP_MIN_PT, CELL_GAP_EM * em)) {
          const glue =
            gap > WORD_GAP_EM * em &&
            !prev.text.endsWith(' ') &&
            !text.startsWith(' ')
              ? ' '
              : '';
          prev.text += glue + text;
          prev.x1 = Math.max(prev.x1, x1);
          prev.height = Math.max(prev.height, h);
          continue;
        }
      }
      segments.push({ text, x0: item.x, x1, height: h });
    }
    for (const s of segments) s.text = s.text.trim();
    return {
      number: index + 1,
      y: row.y,
      height: row.height,
      segments: segments.filter((s) => s.text),
    };
  });
}

// ─── Document header (clave: valor) ─────────────────────────────────────────

export type DocumentHeaderKey =
  | 'supplier'
  | 'nit'
  | 'invoice_number'
  | 'date'
  | 'total';

export const DOCUMENT_HEADER_LABELS: Record<DocumentHeaderKey, string> = {
  supplier: 'Proveedor',
  nit: 'NIT',
  invoice_number: 'Factura N.º',
  date: 'Fecha',
  total: 'Total',
};

/** One detected pair: editable in Revisar (u2-04 / u5-03); purged with the staging (D15). */
export interface DocumentHeaderPair {
  key: DocumentHeaderKey;
  label: string;
  /** As printed in the PDF (normalized later as a cell). */
  value: string;
  /** Opaque `<source_id>:p<page>:f<line>` of the line it was read from. */
  row_ref: string;
  page: number;
  extracted_by: typeof PDF_TEXT_EXTRACTED_BY;
}

interface HeaderKeyRule {
  key: DocumentHeaderKey;
  /** Label variants (the closed list of §7.2), most specific first. */
  label: RegExp;
  /** Value at the start of the text after the label; `null` = free text. */
  value: RegExp | null;
  /** Higher wins; on ties `pick` decides (first or last in the document). */
  specificity?: (label: string) => number;
  pick: 'first' | 'last';
}

const B = '(?<![\\p{L}\\p{N}])';
const E = '(?![\\p{L}\\p{N}])';
const NUM_MARK = String.raw`(?:\s*(?:n\.?\s?[º°o]\.?|no\.|no(?=\s)|n[uú]m(?:ero)?\.?|#))?`;

const DATE_VALUE =
  /^(?:\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}[/.-]\d{1,2}[/.-]\d{1,2}|\d{1,2}[-\s](?:de\s+)?[a-záéíóú]{3,10}\.?[-\s](?:de\s+)?\d{2,4})(?![\p{N}])/iu;
const MONEY_VALUE =
  /^(?:(?:COP|\$|USD)\s?)?-?\$?\s?\d{1,3}(?:([.,\s])\d{3}(?:\1\d{3})*|\d*)(?:[.,]\d{1,2})?(?![\p{N}])(?:\s?(?:COP|USD))?/iu;
/**
 * A NIT: digits grouped by 3 with one separator («900.123.456», «900 123 456»)
 * or plain digits, then an optional check digit. A loose number after a space
 * («NIT 900123456 12») is not part of it.
 */
const NIT_VALUE =
  /^(?:\d{1,3}(?:([.\s])\d{3})(?:\1\d{3})*|\d{6,15})(?:\s?-\s?\d)?(?![\p{N}])/u;
/**
 * An invoice number: one token with a digit («FE-10234», «4567»), optionally
 * after an uppercase prefix separated by a space («FE 10234», «SETP 990000001»).
 */
const INVOICE_VALUE =
  /^(?:\p{Lu}{1,6}\s(?=[\p{L}\p{N}-]*\p{N}))?(?=[\p{L}\p{N}-]*\p{N})[\p{L}\p{N}][\p{L}\p{N}-]{0,29}(?![\p{L}\p{N}])/u;

const HEADER_RULES: HeaderKeyRule[] = [
  {
    key: 'invoice_number',
    label: new RegExp(
      `${B}(?:n[uú]mero\\s+de\\s+factura|no\\.?\\s+(?:de\\s+)?factura|factura(?:\\s+electr[oó]nica(?:\\s+de\\s+(?:venta|compra))?|\\s+de\\s+(?:venta|compra)(?:\\s+electr[oó]nica)?)?(?:\\s+pos)?)${NUM_MARK}${E}`,
      'giu',
    ),
    value: INVOICE_VALUE,
    pick: 'first',
  },
  {
    key: 'nit',
    label: new RegExp(
      `${B}(?:n\\.\\s?i\\.\\s?t\\.?|nit\\.?)${NUM_MARK}(?![\\p{L}])`,
      'giu',
    ),
    value: NIT_VALUE,
    pick: 'first',
  },
  {
    key: 'date',
    label: new RegExp(
      `${B}fecha(?:\\s+de)?(?!\\s+(?:de\\s+)?(?:vencimiento|venc\\b|entrega|pago|l[ií]mite|corte|validaci[oó]n|nacimiento))(?:\\s+(?:emisi[oó]n|expedici[oó]n|factura(?:ci[oó]n)?|generaci[oó]n|elaboraci[oó]n))?${E}`,
      'giu',
    ),
    value: DATE_VALUE,
    pick: 'first',
  },
  {
    key: 'total',
    label: new RegExp(
      `${B}(?:total\\s+a\\s+pagar|neto\\s+a\\s+pagar|valor\\s+total|total\\s+factura|total\\s+neto|gran\\s+total|total(?!\\s+(?:de\\s+)?(?:iva|impuestos?|descuentos?|retenci|[ií]tems|unidades|cantidad|bruto|base|l[ií]neas|productos|cajas|kilos|peso)))${E}`,
      'giu',
    ),
    value: MONEY_VALUE,
    specificity: (label) => (/^total$/iu.test(label.trim()) ? 1 : 2),
    pick: 'last',
  },
  {
    key: 'supplier',
    label: new RegExp(`${B}(?:proveedor|raz[oó]n\\s+social)${E}`, 'giu'),
    value: null,
    pick: 'first',
  },
];

/** Lines about the buyer: their NIT is the customer's, not the supplier's. */
const BUYER_CONTEXT = new RegExp(
  `${B}(?:cliente|adquir(?:i?e)nte|comprador|se[ñn]or(?:es)?|facturar\\s+a|despachar\\s+a)${E}`,
  'iu',
);
/** Lines about the issuer: their NIT and name are the supplier's. */
const ISSUER_CONTEXT = new RegExp(`${B}(?:proveedor|emisor)${E}`, 'iu');
/**
 * «Vendedor» names the issuer only on a line without buyer context: on a
 * customer line («Señores: Mi Tienda NIT: … Vendedor: 01») it is the
 * salesperson code, and the NIT there is the buyer's.
 */
const SELLER_CONTEXT = new RegExp(`${B}vendedor${E}`, 'iu');
/** «Razón social» names a party: the issuer unless it sits in a buyer block. */
const PARTY_NAME = new RegExp(`${B}raz[oó]n\\s+social${E}`, 'iu');
/**
 * Lines after a buyer line without its own NIT that still belong to the buyer
 * block («ADQUIRIENTE» / «Razón social: …» / «NIT: …»), unless an issuer line
 * comes first. The block ends with the page.
 */
const BUYER_BLOCK_LINES = 3;

type LineParty = 'issuer' | 'neutral' | 'buyer';

function lineParty(lineText: string, inBuyerBlock: boolean): LineParty {
  if (ISSUER_CONTEXT.test(lineText)) return 'issuer';
  if (BUYER_CONTEXT.test(lineText)) return 'buyer';
  if (SELLER_CONTEXT.test(lineText)) return 'issuer';
  if (inBuyerBlock) return 'buyer';
  if (PARTY_NAME.test(lineText)) return 'issuer';
  return 'neutral';
}

/**
 * Which NIT and which name are the supplier's: one on an issuer line
 * (`Proveedor: X NIT: …`) beats a bare one, and a bare one beats one on a
 * buyer line or in a buyer block (`Cliente: Y NIT: …`, `ADQUIRIENTE` /
 * `Razón social: Y`); on ties the first in the document wins.
 */
const PARTY_SPECIFICITY: Record<LineParty, number> = {
  issuer: 3,
  neutral: 2,
  buyer: 1,
};

/** Every label of the closed list, to cut a value where the next key starts. */
const ANY_LABEL = new RegExp(
  HEADER_RULES.map((r) => r.label.source).join('|'),
  'giu',
);
const SEPARATOR = /^\s*(?:[:#]|=)?\s*/u;

interface HeaderCandidate extends DocumentHeaderPair {
  specificity: number;
  order: number;
}

function labelMatches(rule: HeaderKeyRule, text: string): RegExpExecArray[] {
  const out: RegExpExecArray[] = [];
  const re = new RegExp(rule.label.source, 'giu');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    out.push(m);
    if (m[0].length === 0) re.lastIndex += 1;
  }
  return out;
}

/** Where any closed-list label starts at or after `from` (`text.length` if none). */
function nextLabelStart(text: string, from: number): number {
  const re = new RegExp(ANY_LABEL.source, 'giu');
  re.lastIndex = from;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index >= from && m[0].length) return m.index;
    re.lastIndex = m.index + 1;
  }
  return text.length;
}

/**
 * Where the next REAL pair starts (a label followed by a value of its kind):
 * «Aseo Total SAS» is one supplier name, «NIT: 9… Fecha: 01/12/2026» two pairs.
 */
function nextPairStart(text: string, from: number): number {
  let best = text.length;
  for (const rule of HEADER_RULES) {
    for (const m of labelMatches(rule, text)) {
      if (m.index < from || m.index >= best) continue;
      const after = text.slice(m.index + m[0].length);
      const valued = rule.value
        ? readValue(rule, after) != null
        : /^\s*[:#]\s*\S/u.test(after);
      if (valued) best = m.index;
    }
  }
  return best;
}

/** Drops trailing `:;,-` and spaces in one linear pass (no regex backtracking). */
function trimTrailingPunctuation(text: string): string {
  let end = text.length;
  while (end > 0 && /[\s:;,-]/u.test(text[end - 1])) end -= 1;
  return text.slice(0, end).trim();
}

function readValue(rule: HeaderKeyRule, raw: string): string | null {
  const text = raw.replace(SEPARATOR, '').trim();
  if (!text) return null;
  if (!rule.value) {
    const free = trimTrailingPunctuation(text);
    return /\p{L}/u.test(free) && free.length <= 120 ? free : null;
  }
  const m = rule.value.exec(text);
  return m ? m[0].trim() : null;
}

/**
 * Closed-list `clave: valor` detector over the lines of a document (§7.2 E2,
 * step 3). The value comes after the label in the same cell (`NIT: 900…`) or
 * in the next cell of the line (`Total │ $ 1.250.000`), and must look like its
 * kind (a NIT, a date, an amount, an invoice number); `Fecha de vencimiento`,
 * `Subtotal` or `Total IVA` are not the keys. One pair per key: the first one
 * in the document, except the total (the most specific label, then the last)
 * and the NIT and supplier name (an issuer line first, a buyer line or block
 * last: `PARTY_SPECIFICITY`); a bare «Total: 3» (a count) is not the total.
 */
export class DocumentHeaderDetector {
  private readonly candidates: HeaderCandidate[] = [];
  private order = 0;

  constructor(private readonly sourceId: number | string) {}

  /** Pairs found on one line (also used to tell form lines from table rows). */
  static pairsOfLine(
    line: PdfTextLine,
  ): { rule: HeaderKeyRule; label: string; value: string }[] {
    const texts = line.segments.map((s) => s.text);
    const found: {
      rule: HeaderKeyRule;
      label: string;
      value: string;
      at: number;
    }[] = [];
    texts.forEach((text, segIndex) => {
      // Every label with a value of its kind; overlapping labels resolve to
      // the earliest, then the longest («Fecha factura» over «factura»).
      const options: {
        rule: HeaderKeyRule;
        label: string;
        value: string;
        start: number;
        end: number;
      }[] = [];
      for (const rule of HEADER_RULES) {
        for (const m of labelMatches(rule, text)) {
          const value = this.valueAfter(
            rule,
            texts,
            segIndex,
            m.index,
            m.index + m[0].length,
          );
          if (value != null)
            options.push({
              rule,
              label: m[0],
              value,
              start: m.index,
              end: m.index + m[0].length,
            });
        }
      }
      options.sort((a, b) => a.start - b.start || b.end - a.end);
      // A bare «Total: 3» is a count of items, not the amount of the invoice.
      const isCount = (o: (typeof options)[number]) =>
        o.rule.key === 'total' &&
        /^total$/iu.test(o.label.trim()) &&
        /^\d{1,3}$/u.test(o.value);
      let reach = -1;
      for (const o of options) {
        if (o.start < reach || isCount(o)) continue;
        reach = o.end;
        found.push({
          rule: o.rule,
          label: o.label,
          value: o.value,
          at: segIndex * 10_000 + o.start,
        });
      }
    });
    return found
      .sort((a, b) => a.at - b.at)
      .map(({ rule, label, value }) => ({ rule, label, value }));
  }

  /** Value of a label spanning `start`..`end` of cell `segIndex`, or null. */
  private static valueAfter(
    rule: HeaderKeyRule,
    texts: readonly string[],
    segIndex: number,
    start: number,
    end: number,
  ): string | null {
    const text = texts[segIndex];
    const rest = text.slice(end, nextPairStart(text, end));
    // «Total» inside other words of its cell is an item name («Limpiador
    // Total 12.500», «Kit Total │ 1.250»), not the invoice total: there the
    // pair needs an explicit `:` / `#` and never takes the next cell.
    const insideText =
      rule.key === 'total' && !/^[\s\p{P}]*$/u.test(text.slice(0, start));
    if (insideText && !/^\s*[:#]/u.test(rest)) return null;
    // Free text (supplier) inside the cell needs an explicit `:` («El
    // proveedor se obliga…» is prose, «Proveedor: X» a pair).
    if (rule.value || /^\s*[:#]/u.test(rest)) {
      const value = readValue(rule, rest);
      if (value != null) return value;
    }
    // Label alone in its cell (`Total` │ `$ 1.250.000`): the value is the next cell.
    if (rest.replace(SEPARATOR, '').trim() || end + rest.length !== text.length)
      return null;
    const next = texts[segIndex + 1];
    const after = texts[segIndex + 2];
    // A free-text value from the next cell only when that cell ends the line
    // or is followed by another label (a form, not the header row of a table).
    const freeOk =
      rule.value != null || after == null || nextLabelStart(after, 0) === 0;
    if (next == null || !freeOk || nextLabelStart(next, 0) === 0) return null;
    return readValue(rule, next.slice(0, nextPairStart(next, 0)));
  }

  /** Feeds the lines of one page (outside its grid blocks). */
  addLines(page: number, lines: readonly PdfTextLine[]): void {
    let buyerBlockLeft = 0;
    for (const line of lines) {
      const lineText = line.segments.map((s) => s.text).join(' ');
      const party = lineParty(lineText, buyerBlockLeft > 0);
      const pairs = DocumentHeaderDetector.pairsOfLine(line);
      if (party === 'issuer') buyerBlockLeft = 0;
      else if (BUYER_CONTEXT.test(lineText))
        // A buyer line that already carries its NIT is the whole buyer block.
        buyerBlockLeft = pairs.some((p) => p.rule.key === 'nit')
          ? 0
          : BUYER_BLOCK_LINES;
      else if (buyerBlockLeft > 0) buyerBlockLeft -= 1;
      for (const pair of pairs) {
        this.candidates.push({
          key: pair.rule.key,
          label: DOCUMENT_HEADER_LABELS[pair.rule.key],
          value: pair.value,
          row_ref: `${this.sourceId}:p${page}:f${line.number}`,
          page,
          extracted_by: PDF_TEXT_EXTRACTED_BY,
          specificity:
            pair.rule.key === 'nit' || pair.rule.key === 'supplier'
              ? PARTY_SPECIFICITY[party]
              : (pair.rule.specificity?.(pair.label) ?? 1),
          order: this.order++,
        });
      }
    }
  }

  /** One pair per key, in the order of `DOCUMENT_HEADER_LABELS`. */
  result(): DocumentHeaderPair[] {
    const out: DocumentHeaderPair[] = [];
    for (const key of Object.keys(
      DOCUMENT_HEADER_LABELS,
    ) as DocumentHeaderKey[]) {
      const rule = HEADER_RULES.find((r) => r.key === key)!;
      const all = this.candidates.filter((c) => c.key === key);
      if (!all.length) continue;
      const best = all.reduce((a, b) => {
        if (b.specificity !== a.specificity)
          return b.specificity > a.specificity ? b : a;
        return rule.pick === 'last'
          ? b.order > a.order
            ? b
            : a
          : b.order < a.order
            ? b
            : a;
      });
      out.push({
        key: best.key,
        label: best.label,
        value: best.value,
        row_ref: best.row_ref,
        page: best.page,
        extracted_by: best.extracted_by,
      });
    }
    return out;
  }
}

/**
 * `document_header` pairs as the run view fields (§3.5 `ImportDocumentHeaderField`),
 * keeping each pair's `row_ref` (§7.2 `{ key, value, row_ref }`) as an extra
 * member so the viewer can highlight the source line; it stays assignable to
 * the view contract. `row_ref` uses the same `<source>:p<n>:f<line>` format as
 * the table `row_refs`: on a `raw` page it names the row Revisar may drop.
 */
export function documentHeaderFields(
  pairs: readonly DocumentHeaderPair[],
): (ImportDocumentHeaderField & { row_ref: string })[] {
  return pairs.map((p) => ({
    key: p.key,
    label: p.label,
    value: p.value,
    extracted_by: p.extracted_by,
    required: false,
    row_ref: p.row_ref,
  }));
}

/** Detects pairs in a list of free strings (one per line), e.g. for a quick check. */
export function detectDocumentHeader(
  lines: readonly string[],
  sourceId: number | string = 0,
): DocumentHeaderPair[] {
  const detector = new DocumentHeaderDetector(sourceId);
  detector.addLines(
    1,
    lines.map((text, i) => ({
      number: i + 1,
      y: i,
      height: 10,
      segments: text
        .split('\t')
        .map((t) => ({ text: t.trim(), x0: 0, x1: 0, height: 10 })),
    })),
  );
  return detector.result();
}

// ─── Tables ─────────────────────────────────────────────────────────────────

/** One table of a page, before it is cut into staging chunks. */
export interface PdfTextTable {
  /** Opaque: `p<n>` (or `p<n>t<k>` when a page has several grids). */
  table_key: string;
  /** «pág. 3» (or «pág. 3 · tabla 2»). */
  locator: string;
  page: number;
  layout: PdfTableLayout;
  headers: string[];
  rows: string[][];
  /** `<source_id>:p<page>:f<line>` of each row (its first line on the page). */
  row_refs: string[];
  extracted_by: typeof PDF_TEXT_EXTRACTED_BY;
  /** `text+image` page: Revisar offers «Mejorar con IA» (u4-06). */
  has_image: boolean;
  /**
   * u4-00 cut the page text at its caps: the last rows of the page may be
   * missing; the analysis lane turns it into a warning for Revisar.
   */
  truncated: boolean;
  /** Deterministic reader. */
  confidence: 1;
}

interface Column {
  x0: number;
  x1: number;
}

const NUMERIC_CELL = /^[-+(]?\s*(?:\$|COP)?\s*[\d.,\s]*\d[\d.,]*\s*%?\)?$/iu;

function isLabelValueSegment(text: string): boolean {
  return /^[\p{L}][\p{L} .º°#/()-]{1,30}:\s*\S/u.test(text);
}

/** A line that reads as a form (`Clave: valor` cells or a closed-list key first). */
function isFormLine(line: PdfTextLine): boolean {
  const pairs = DocumentHeaderDetector.pairsOfLine(line);
  if (pairs.length) {
    const first = line.segments[0]?.text ?? '';
    const startsWithKey = pairs.some((p) =>
      first.toLowerCase().startsWith(p.label.toLowerCase()),
    );
    if (startsWithKey) return true;
  }
  const lv = line.segments.filter((s) => isLabelValueSegment(s.text)).length;
  return lv > 0 && lv * 2 >= line.segments.length;
}

function columnsOf(lines: readonly PdfTextLine[]): Column[] {
  const spans = lines
    .flatMap((l) => l.segments.map((s) => ({ x0: s.x0, x1: s.x1 })))
    .sort((a, b) => a.x0 - b.x0);
  const cols: Column[] = [];
  for (const span of spans) {
    const last = cols[cols.length - 1];
    if (last && span.x0 <= last.x1 + COLUMN_JOIN_PT)
      last.x1 = Math.max(last.x1, span.x1);
    else cols.push({ ...span });
  }
  return cols;
}

function columnIndex(cols: readonly Column[], s: PdfTextSegment): number {
  const tol = COLUMN_JOIN_PT + 0.5;
  return cols.findIndex((c) => s.x0 >= c.x0 - tol && s.x1 <= c.x1 + tol);
}

interface GridBlock {
  lines: PdfTextLine[];
  rowLines: PdfTextLine[];
  /** One-cell lines right after the last row: the wrap of its cell, or a footer. */
  trailing: PdfTextLine[];
}

type BlockVerdict =
  | {
      grid: true;
      cols: Column[];
      cells: { line: PdfTextLine; cells: string[] }[];
      /** Every line the table took (rows, wraps, subtitles). */
      consumed: PdfTextLine[];
    }
  | { grid: false };

/**
 * Typical vertical distance between two consecutive rows of a block: the
 * median gap between row lines with nothing in between; when every row wraps,
 * the median gap between row lines (wider than any wrap).
 */
function rowPitch(block: GridBlock): number {
  const rowSet = new Set(block.rowLines);
  const adjacent: number[] = [];
  for (let i = 1; i < block.lines.length; i++) {
    if (rowSet.has(block.lines[i - 1]) && rowSet.has(block.lines[i])) {
      adjacent.push(block.lines[i].y - block.lines[i - 1].y);
    }
  }
  if (adjacent.length) return median(adjacent);
  const gaps = block.rowLines.slice(1).map((l, i) => l.y - block.rowLines[i].y);
  return median(gaps);
}

/** Only capitals (≥ 3 letters, no lowercase): «BEBIDAS», «LÁCTEOS Y HUEVOS». */
function isAllCaps(text: string): boolean {
  return (text.match(/\p{Lu}/gu) ?? []).length >= 3 && !/\p{Ll}/u.test(text);
}

/**
 * Whether a one-cell line inside a grid continues the cell above (a wrapped
 * cell) or is a line of its own (a category subtitle such as «BEBIDAS»).
 * Joining a subtitle into the row above would corrupt that row silently
 * (grid cells are not flagged for review), so in doubt the line stays apart.
 */
function continuesCellAbove(
  text: string,
  cellAbove: string,
  gapToLineAbove: number,
  pitch: number,
): boolean {
  if (!cellAbove) return false;
  if (/^\p{Ll}/u.test(text)) return true;
  if (isAllCaps(text) && /\p{Ll}/u.test(cellAbove)) return false;
  return gapToLineAbove < WRAP_PITCH_RATIO * pitch;
}

function judgeBlock(block: GridBlock): BlockVerdict {
  const cols = columnsOf(block.rowLines);
  if (cols.length < 2 || block.rowLines.length < 2) return { grid: false };
  const rowSet = new Set(block.rowLines);
  const pitch = rowPitch(block);
  const rows: { line: PdfTextLine; cells: string[] }[] = [];
  let filled = 0;
  let lineAbove: PdfTextLine | null = null;
  for (const line of block.lines) {
    const isRow = rowSet.has(line);
    const cells = cols.map(() => '');
    let own = isRow;
    if (!isRow) {
      // One-cell line (findBlocks only lets those in between rows).
      const seg = line.segments[0];
      const at = columnIndex(cols, seg);
      if (at < 0) return { grid: false };
      const prev = rows[rows.length - 1];
      if (!prev || !lineAbove) return { grid: false };
      if (
        continuesCellAbove(
          seg.text,
          prev.cells[at],
          line.y - lineAbove.y,
          pitch,
        )
      ) {
        prev.cells[at] = `${prev.cells[at]} ${seg.text}`;
      } else {
        own = true;
      }
    }
    if (own) {
      for (const seg of line.segments) {
        const at = columnIndex(cols, seg);
        if (at < 0 || cells[at]) return { grid: false };
        cells[at] = seg.text;
        filled += 1;
      }
      rows.push({ line, cells });
    }
    lineAbove = line;
  }
  // The wrap of the last row's cell joins it; the first line that is not a
  // wrap (a footer, a total) and everything below stay outside the table.
  const consumed = [...block.lines];
  for (const line of block.trailing) {
    const seg = line.segments[0];
    const at = columnIndex(cols, seg);
    const prev = rows[rows.length - 1];
    if (
      at < 0 ||
      !lineAbove ||
      !continuesCellAbove(seg.text, prev.cells[at], line.y - lineAbove.y, pitch)
    )
      break;
    prev.cells[at] = `${prev.cells[at]} ${seg.text}`;
    consumed.push(line);
    lineAbove = line;
  }
  if (rows[0].cells.some((c) => !c)) return { grid: false };
  const firstRow = headerRowVerdict(rows.map((r) => r.cells));
  // A first row of only text over columns of only text could be a header or
  // the first record: a grid cannot take `header_row` in Revisar (§7.6), so
  // guessing either way could lose or invent a record. The page stays raw,
  // where the person assigns the header.
  if (firstRow === 'ambiguous') return { grid: false };
  // Without a header row, two or three aligned lines are not a table yet
  // (a receipt's «producto · valor» lines): the page stays raw.
  if (firstRow === 'data' && rows.length < GRID_MIN_ROWS_WITHOUT_HEADER)
    return { grid: false };
  if (filled < GRID_MIN_FILL * rows.length * cols.length)
    return { grid: false };
  return { grid: true, cols, cells: rows, consumed };
}

/**
 * Candidate table blocks of a page: runs of consecutive lines with ≥ 2 cells
 * that are not form lines, allowing one-cell lines in between (wrapped cells)
 * and cut where the vertical gap is much larger than the text.
 */
function findBlocks(lines: readonly PdfTextLine[]): GridBlock[] {
  const blocks: GridBlock[] = [];
  let current: Omit<GridBlock, 'trailing'> | null = null;
  let pending: PdfTextLine[] = [];
  let prevLine: PdfTextLine | null = null;
  const close = () => {
    if (current && current.rowLines.length >= 2)
      blocks.push({ ...current, trailing: pending });
    current = null;
    pending = [];
  };
  for (const line of lines) {
    const gapBreak =
      prevLine != null &&
      line.y - prevLine.y >
        BLOCK_BREAK_EM * Math.max(line.height, prevLine.height);
    if (gapBreak) close();
    const rowLike = line.segments.length >= 2 && !isFormLine(line);
    if (rowLike) {
      if (!current) current = { lines: [], rowLines: [] };
      current.lines.push(...pending, line);
      current.rowLines.push(line);
      pending = [];
    } else if (current && line.segments.length === 1 && !isFormLine(line)) {
      pending.push(line);
    } else {
      close();
    }
    prevLine = line;
  }
  close();
  return blocks;
}

function uniqueHeaders(headers: string[]): string[] {
  const seen = new Map<string, number>();
  return headers.map((h, i) => {
    const base = h.trim() || `Columna ${i + 1}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base} (${n})`;
  });
}

function isTypedCell(text: string): boolean {
  return NUMERIC_CELL.test(text) || DATE_VALUE.test(text);
}

/**
 * Whether the first row of a grid is its header, the first record, or cannot
 * be told apart:
 * - `data`: some cell is blank, a number or a date (a header never is);
 * - `header`: every cell is text and at least one column below it holds
 *   numbers or dates (most of its filled cells), so the first row differs in
 *   type from the rows under it («Precio» over «$ 26.583»);
 * - `ambiguous`: every cell is text and so is every column («Laura Gómez │
 *   Bogotá │ Calle 10 # 5-20» could be a record as well as a header).
 */
function headerRowVerdict(
  rows: readonly (readonly string[])[],
): 'header' | 'data' | 'ambiguous' {
  const [first, ...body] = rows;
  if (first.some((c) => !c || isTypedCell(c))) return 'data';
  const typedBelow = first.some((_, col) => {
    const filled = body.map((r) => r[col]).filter((c) => c);
    const typed = filled.filter(isTypedCell).length;
    return typed > 0 && typed * 2 >= filled.length;
  });
  return typedBelow ? 'header' : 'ambiguous';
}

/**
 * Cells of a raw page placed by its X cuts (§7.2): the columns are the
 * segments of the widest row-like lines (≥ 2 cells, not form lines), each
 * column the union of the k-th segment of every such line. A narrower
 * row-like line puts each segment under the column it overlaps most, so a
 * line with a blank middle cell («Flete │ │ │ 50.000») keeps its values
 * under their columns instead of sliding left. When a line cannot be placed
 * without doubt (a segment overlaps no column, straddles two, or two
 * segments land in the same column or out of order), that line keeps its
 * cells in reading order: nothing is ever dropped or guessed. One-cell lines
 * (titles, running text) and form lines stay left-aligned.
 */
export function rawPageRows(lines: readonly PdfTextLine[]): string[][] {
  const rowLike = lines.filter((l) => l.segments.length >= 2 && !isFormLine(l));
  const width = Math.max(1, ...lines.map((l) => l.segments.length));
  const refWidth = Math.max(0, ...rowLike.map((l) => l.segments.length));
  const cols: Column[] = [];
  for (const line of rowLike) {
    if (line.segments.length !== refWidth) continue;
    line.segments.forEach((seg, k) => {
      const col = cols[k];
      if (!col) cols[k] = { x0: seg.x0, x1: seg.x1 };
      else {
        col.x0 = Math.min(col.x0, seg.x0);
        col.x1 = Math.max(col.x1, seg.x1);
      }
    });
  }
  const placeable = new Set(rowLike);
  const overlap = (seg: PdfTextSegment, col: Column) =>
    Math.max(0, Math.min(seg.x1, col.x1) - Math.max(seg.x0, col.x0));
  const place = (line: PdfTextLine): string[] | null => {
    const cells = Array.from({ length: width }, () => '');
    let last = -1;
    for (const seg of line.segments) {
      const scores = cols.map((c) => overlap(seg, c));
      const best = Math.max(...scores);
      if (best <= 0) return null;
      const at = scores.indexOf(best);
      const segWidth = Math.max(1, seg.x1 - seg.x0);
      // Straddles two columns: a merged cell, not one of them.
      if (scores.some((v, i) => i !== at && v >= 0.5 * segWidth)) return null;
      if (at <= last) return null;
      cells[at] = seg.text;
      last = at;
    }
    return cells;
  };
  return lines.map((line) => {
    if (placeable.has(line) && line.segments.length < refWidth) {
      const placed = place(line);
      if (placed) return placed;
    }
    const cells = line.segments.map((s) => s.text);
    while (cells.length < width) cells.push('');
    return cells;
  });
}

/**
 * A short block that is not a table but a pair of «label │ value» lines next
 * to a real grid (the «Subtotal │ 1.000.000» / «IVA 19% │ 190.000» footer, an
 * «Calle 10 # 5-20 │ Tel. 300…» heading): ≤ 2 lines of exactly two cells
 * whose first cell is text. It does not turn a page with a good grid into
 * raw; its lines stay outside the tables and feed the document header.
 */
function isLabelValueAside(block: GridBlock): boolean {
  return (
    block.rowLines.length <= 2 &&
    block.lines.length === block.rowLines.length &&
    block.rowLines.every(
      (l) => l.segments.length === 2 && !isTypedCell(l.segments[0].text),
    )
  );
}

export function rawColumnHeaders(count: number): string[] {
  return Array.from(
    { length: Math.max(1, count) },
    (_, i) => `Columna ${i + 1}`,
  );
}

export interface TabulatedPage {
  tables: Omit<PdfTextTable, 'has_image' | 'truncated'>[];
  /** Lines outside every grid block (where the document header is read). */
  outside: PdfTextLine[];
}

/**
 * E2 over the lines of one page: rectangular blocks of ≥ 2 columns become
 * `grid` tables (a «label │ value» aside such as a totals footer does not
 * spoil them); if the page has none, or any other block is irregular or of
 * only text with no way to tell its header from its first record, the whole
 * page is ONE `raw` table (one row per line, cells under the page's X cuts,
 * see `rawPageRows`), where Revisar can assign the header row (§7.6).
 */
export function tabulatePdfPage(
  lines: readonly PdfTextLine[],
  page: number,
  sourceId: number | string,
): TabulatedPage {
  const ref = (line: PdfTextLine) => `${sourceId}:p${page}:f${line.number}`;
  const content = lines.filter((l) => l.segments.length);
  if (!content.length) return { tables: [], outside: [] };

  const verdicts = findBlocks(content).map((block) => ({
    block,
    verdict: judgeBlock(block),
  }));
  const grids = verdicts.filter((v) => v.verdict.grid);
  const others = verdicts.filter((v) => !v.verdict.grid);
  if (grids.length && others.every((v) => isLabelValueAside(v.block))) {
    const inside = new Set<PdfTextLine>();
    const tables = grids.map(({ block, verdict }, k) => {
      if (!verdict.grid) throw new Error('grid verdict expected');
      verdict.consumed.forEach((l) => inside.add(l));
      const first = verdict.cells[0].cells;
      // `judgeBlock` already sent `ambiguous` first rows to raw.
      const hasHeader =
        headerRowVerdict(verdict.cells.map((r) => r.cells)) === 'header';
      const body = hasHeader ? verdict.cells.slice(1) : verdict.cells;
      const suffix = grids.length > 1 ? `t${k + 1}` : '';
      return {
        table_key: `p${page}${suffix}`,
        locator:
          grids.length > 1 ? `pág. ${page} · tabla ${k + 1}` : `pág. ${page}`,
        page,
        layout: 'grid' as const,
        headers: hasHeader
          ? uniqueHeaders(first)
          : rawColumnHeaders(verdict.cols.length),
        rows: body.map((r) => r.cells),
        row_refs: body.map((r) => ref(r.line)),
        extracted_by: PDF_TEXT_EXTRACTED_BY,
        confidence: 1 as const,
      };
    });
    return { tables, outside: content.filter((l) => !inside.has(l)) };
  }

  const rows = rawPageRows(content);
  return {
    tables: [
      {
        table_key: `p${page}`,
        locator: `pág. ${page}`,
        page,
        layout: 'raw',
        headers: rawColumnHeaders(rows[0].length),
        rows,
        row_refs: content.map(ref),
        extracted_by: PDF_TEXT_EXTRACTED_BY,
        confidence: 1,
      },
    ],
    outside: content,
  };
}

// ─── Extractor ──────────────────────────────────────────────────────────────

/** What one PDF page became. */
export interface PdfTextPageResult {
  page: number;
  mode: PageReadMode;
  text_chars: number;
  /** `text+image`: solved by E2, «Mejorar con IA» is optional (§7.6). */
  has_image: boolean;
  /** u4-00 cut the page text at its caps. */
  truncated: boolean;
  table_keys: string[];
}

export interface PdfTextExtraction {
  page_count: number;
  pages: PdfTextPageResult[];
  tables: PdfTextTable[];
  document_header: DocumentHeaderPair[];
  /** Mandatory AI work (L): only `image` pages (scans). Never a text page. */
  ai_pages: number[];
  /** `text+image` pages solved by E2 that may be improved with AI (u4-06). */
  improvable_pages: number[];
  /** E2 never calls AI. */
  ai_usage: ImportAiUsage;
}

/** Per-table metadata the analysis lane stores in `import_tables` (u1-01 columns). */
export interface PdfTextTableMeta {
  table_key: string;
  locator: string;
  page: number;
  layout: PdfTableLayout;
  extracted_by: typeof PDF_TEXT_EXTRACTED_BY;
  has_image: boolean;
  /** The page text was cut at u4-00's caps (see `PdfTextTable.truncated`). */
  truncated: boolean;
}

export interface PdfTextExtractorContext extends ExtractorContext {
  /** Row cap of the run (default `IMPORT_MAX_ROWS`). */
  maxRows?: number;
  /** Each table before its chunks: `import_tables.layout`, `extracted_by`. */
  onTable?: (table: PdfTextTableMeta) => void;
  /** At the end: pages, `document_header`, mandatory AI pages. */
  onDocument?: (doc: Omit<PdfTextExtraction, 'tables'>) => void;
}

/** The slice of `DocumentPagesService` (u4-00) E2 uses. */
export type PdfTextReader = Pick<
  DocumentPagesService,
  'openPdf' | 'readPdfTextItems'
>;

export const ZERO_AI_USAGE: Readonly<ImportAiUsage> = Object.freeze({
  total: 0,
  since_consent: 0,
  entries: [],
});

/**
 * `PdfTextTableExtractor` (E2): opens the PDF once (`openPdf`), reads its
 * native text items by ranges of 10 pages and turns every page with native
 * text into a `grid` or `raw` table plus the document header. Streams
 * `RawTableChunk`s like the tabular extractors; the table metadata and the
 * document summary go through `onTable` / `onDocument`.
 */
export class PdfTextTableExtractor implements Extractor {
  readonly key = 'pdf_text';

  constructor(
    private readonly pages: PdfTextReader,
    private readonly deps: TabularExtractorDeps = {},
  ) {}

  canHandle(src: ImportSourceMeta): boolean {
    // Upload classes, finer than `ImportFormatClass` ('pdf'); not wired yet.
    const format: string = src.format;
    return format === 'pdf_text' || format === 'pdf_scan';
  }

  /**
   * The whole extraction in memory (tables included): for specs and short
   * previews only. The analysis lane must use `extract()`, which streams the
   * tables chunk by chunk (a 500-page PDF must not sit in memory).
   */
  async analyze(
    input: ExtractorInput,
    ctx: PdfTextExtractorContext,
  ): Promise<PdfTextExtraction> {
    const tables: PdfTextTable[] = [];
    const box: { summary?: Omit<PdfTextExtraction, 'tables'> } = {};
    const onDocument = (d: Omit<PdfTextExtraction, 'tables'>) => {
      box.summary = d;
      ctx.onDocument?.(d);
    };
    for await (const table of this.tables(input, { ...ctx, onDocument })) {
      tables.push(table);
    }
    if (!box.summary)
      throw new Error('PDF text extraction ended without its summary');
    return { ...box.summary, tables };
  }

  async *extract(
    input: ExtractorInput,
    ctx: PdfTextExtractorContext,
  ): AsyncGenerator<RawTableChunk> {
    for await (const table of this.tables(input, ctx)) {
      ctx.onTable?.({
        table_key: table.table_key,
        locator: table.locator,
        page: table.page,
        layout: table.layout,
        extracted_by: table.extracted_by,
        has_image: table.has_image,
        truncated: table.truncated,
      });
      let at = 0;
      do {
        yield {
          table_key: table.table_key,
          locator: table.locator,
          headers: table.headers,
          rows: table.rows.slice(at, at + IMPORT_EXTRACT_CHUNK_ROWS),
          first_row_number: at + 1,
          done: at + IMPORT_EXTRACT_CHUNK_ROWS >= table.rows.length,
        };
        at += IMPORT_EXTRACT_CHUNK_ROWS;
      } while (at < table.rows.length);
    }
  }

  private async *tables(
    input: ExtractorInput,
    ctx: PdfTextExtractorContext,
  ): AsyncGenerator<PdfTextTable> {
    throwIfAborted(ctx.signal);
    // `readWholeSource` returns a given buffer as is: check the PDF cap here
    // too, before pdf.js opens it.
    if (input.buffer && input.buffer.length > IMPORT_PDF_MAX_BYTES)
      throw new ImportExtractError(
        'file_too_large',
        'El archivo es más grande de lo permitido para su tipo. Divídelo en archivos más pequeños.',
      );
    const buffer = await readWholeSource(
      input,
      this.deps,
      IMPORT_PDF_MAX_BYTES,
      ctx.signal,
    );
    const pdf = await this.pages.openPdf(buffer, {
      maxPagesTotal: IMPORT_LIMITS.maxPagesTotal,
    });
    const maxRows = ctx.maxRows ?? IMPORT_MAX_ROWS;
    const detector = new DocumentHeaderDetector(input.source_id);
    const pages: PdfTextPageResult[] = [];
    let rowCount = 0;
    try {
      for (
        let from = 1;
        from <= pdf.page_count;
        from += PDF_TEXT_PAGES_PER_READ
      ) {
        throwIfAborted(ctx.signal);
        const to = Math.min(pdf.page_count, from + PDF_TEXT_PAGES_PER_READ - 1);
        const read = await this.pages.readPdfTextItems(pdf, {
          pageRange: { from, to },
          maxPages: PDF_TEXT_PAGES_PER_READ,
        });
        for (const page of read.pages) {
          const mode = classifyPageText(page.text);
          const result: PdfTextPageResult = {
            page: page.page_number,
            mode,
            // Same measure `classifyPageText` decided the mode with.
            text_chars: page.text.replace(/\s+/g, ' ').trim().length,
            has_image: mode === 'text+image',
            truncated: page.truncated,
            table_keys: [],
          };
          pages.push(result);
          if (mode === 'image') continue;
          const tabulated = tabulatePdfPage(
            groupPdfTextLines(page.items),
            page.page_number,
            input.source_id,
          );
          detector.addLines(page.page_number, tabulated.outside);
          for (const table of tabulated.tables) {
            rowCount += table.rows.length;
            if (rowCount > maxRows)
              throw new ImportRowLimitError(rowCount, maxRows, true);
            result.table_keys.push(table.table_key);
            yield {
              ...table,
              has_image: result.has_image,
              truncated: result.truncated,
            };
          }
        }
      }
    } finally {
      await pdf.close();
    }
    ctx.onDocument?.({
      page_count: pdf.page_count,
      pages,
      document_header: detector.result(),
      ai_pages: pages.filter((p) => p.mode === 'image').map((p) => p.page),
      improvable_pages: pages.filter((p) => p.has_image).map((p) => p.page),
      ai_usage: { ...ZERO_AI_USAGE, entries: [] },
    });
  }
}

/**
 * Where the fast lane leaves a PDF after E2 (§7.2 «Aceptación antes de leer
 * con IA»): pages with native text are never mandatory AI work, so a PDF whose
 * pages all have native text goes to `ready` (with zero AI) whatever the AI
 * cap of the plan; only `image` pages ask for `ai_consent`, or end in
 * `ai_unavailable` when the plan cap is 0. The estimate itself is u4-04's.
 *
 * PROVISIONAL (pending wiring): no analysis lane runs document extractors
 * yet. This is the E2 side of the run-status rule, as a pure contract; the
 * unit that connects `PdfTextTableExtractor` to the analysis lane (persisting
 * `import_tables.layout` / `document_header` from `onTable` / `onDocument`)
 * must call it or fold it into u4-04's estimate, never keep a second rule. It
 * also leaves the rows of each page with `writeReadBatch` and a `saved` batch
 * (§18.2, u6-23): without them confirming refuses (`assertReadKept`).
 */
export function pdfTextLaneOutcome(
  extraction: Pick<PdfTextExtraction, 'ai_pages'>,
  plan: { aiPlanEnabled: boolean },
):
  | { status: 'ready'; ai_tokens: 0 }
  | {
      status: 'needs_input';
      reason: 'ai_consent' | 'ai_unavailable';
      ai_pages: number[];
      ai_tokens: 0;
    } {
  if (!extraction.ai_pages.length) return { status: 'ready', ai_tokens: 0 };
  return {
    status: 'needs_input',
    reason: plan.aiPlanEnabled ? 'ai_consent' : 'ai_unavailable',
    ai_pages: [...extraction.ai_pages],
    ai_tokens: 0,
  };
}
