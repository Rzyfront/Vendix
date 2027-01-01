/**
 * R · Rules (§3.3): Vendix templates, source-system profiles (u2-12, D19),
 * standard formats (OFX, MT940, UBL), header shapes of deferred and
 * unsupported data, and the synonym matching of the mapper
 * (`mapColumnsBySynonyms`, the one `bulk-column-mapper.service.ts` uses).
 * Nothing leaves Vendix and nothing is charged. Pure.
 *
 * The context hint (`?context=`) only breaks a tie between targets that
 * score the same: every target is scored, none is filtered out (D11).
 */
import { headerKey, mapColumnsBySynonyms } from '@common/ai-ingest/sheets/column-mapper';
import type {
  ImportDeferredKind,
  ImportDeferredKindEntry,
  ImportTargetKey,
  ImportUnsupportedKind,
  MovementKind,
} from '../../contracts/imports-contract';
import { UBL_DERIVED_TARGET, UBL_HEADERS } from '../../extract/tabular/xml.extractor';
import { isLongTitle } from '../../normalize/layout-detection';
import type { NormalizedColumn, NormalizedRow, NormalizedTable } from '../../normalize/normalize.types';
import { isUnitNotField } from '../../normalize/unit-columns';
import type { CascadeFormatOp, CascadeTableInput } from './cascade.types';
import {
  formatSignature,
  hasOwnGoods,
  hasPersonDocument,
  hasStaffColumn,
  headerSignature,
  historyEvidence,
  invoiceColumn,
  isBusinessName,
  isCrewFile,
  isCustomerList,
  isCustomersFile,
  isHistoryRecord,
  isInvoiceList,
  isListOfOthers,
  isListSheet,
  isPastStock,
  isPlainCode,
  isSupplierDataHeader,
  isTradeName,
  mentionsSupplier,
  namesGoods,
  namesStaff,
  offModuleSignature,
  onlyNamesPeople,
  openingOf,
  peopleInTitle,
  tableNameOf,
  type HistoryEvidence,
  type SignatureKind,
} from './signatures';
import type { ImportSourceProfileRegistry, SourceProfile, SourceProfileMatch } from './source-profiles';
import {
  IMPORT_FORMAT_TARGETS,
  IMPORT_TARGET_SIGNAL_FIELDS,
  IMPORT_TARGET_SIGNAL_NAMES,
  IMPORT_TARGET_SPECIALIZES,
  IMPORT_TARGET_YIELDS_TO,
  type CascadeTargetSpec,
} from './target-catalog';
import { IMPORT_IGNORE_COLUMN } from './target-labels';

/** `source_system` of a table recognised as a Vendix template. */
export const VENDIX_TEMPLATE_SYSTEM = 'vendix_template';

/** R decides a target alone at or above this share of mapped columns… */
export const RULE_MIN_COVERAGE = 0.5;
/** …and only with this lead over the second target (else: tie → hint or K). */
export const RULE_MIN_MARGIN = 0.15;
/** Confidence of a synonym match (same as the mapper, `source: 'synonym'`). */
export const RULE_SYNONYM_CONFIDENCE = 0.95;

export interface RuleCandidate {
  key: ImportTargetKey;
  score: number;
  coverage: number;
  required_ok: boolean;
  /** Column index → field, by synonyms. */
  columns: Map<number, string>;
  /** Column indexes matched by an exact label / synonym (not a word inside). */
  exact: Set<number>;
  /** Set when a specialized target explains nothing its general target does not, or gives way to it ({@link IMPORT_TARGET_YIELDS_TO}). */
  dominated_by?: ImportTargetKey;
  /**
   * Set when the target needs a signal ({@link IMPORT_TARGET_SIGNAL_FIELDS},
   * {@link IMPORT_TARGET_SIGNAL_NAMES}) the table lacks and the context does
   * not name it: offered to K, never a winner, a tie or a template in R.
   */
  missing_signal?: true;
}

export type RuleOutcome =
  | {
      kind: 'deferred';
      deferred_kind: ImportDeferredKind;
      entry: ImportDeferredKindEntry;
      via: 'format' | 'headers' | 'profile';
      profile?: SourceProfile;
    }
  | {
      kind: 'unsupported';
      unsupported_kind: ImportUnsupportedKind;
      via: 'format' | 'headers' | 'profile';
      /** Header that says it is history (§18.3); without it, the name of the sheet does. */
      history_column?: string;
      profile?: SourceProfile;
    }
  | {
      kind: 'target';
      /** Target R decided, or `null` when it is for C / K / U. */
      target: ImportTargetKey | null;
      decided_by: 'rule' | 'context' | null;
      confidence: number | null;
      source_system?: string;
      profile?: SourceProfile;
      movement?: MovementKind;
      /** Column index → field decided by R (for `target`). */
      columns: Map<number, string>;
      /** Columns matched exactly (confidence 1). */
      exact: Set<number>;
      format_ops: CascadeFormatOp[];
      /** Every target scored, best first (K reads the top ones). */
      candidates: RuleCandidate[];
      /** It may be history (§18.3): only the person picks its module, no later level suggests one. */
      undecided?: true;
      /** Customers only because nothing says otherwise ({@link listedCustomers}): what the store confirmed for these headers wins. */
      deduced?: true;
    };

export interface RuleLevelOptions {
  catalog: readonly CascadeTargetSpec[];
  profiles?: ImportSourceProfileRegistry | null;
  deferredKinds: Readonly<Partial<Record<ImportDeferredKind, ImportDeferredKindEntry>>>;
  contextHint?: ImportTargetKey | null;
}

function hasData(index: number, rows: readonly NormalizedRow[]): boolean {
  return rows.some((row) => (row.cells[index]?.raw ?? '').trim() !== '');
}

/** What the rows say in a column. */
export const columnCells = (index: number | undefined, rows: readonly NormalizedRow[]): string[] =>
  index === undefined ? [] : rows.map((row) => row.cells[index]?.raw ?? '');

/**
 * What a recognised KIND means today: deferred while its key is in the list,
 * the target itself once its unit removed the key (if the catalog has it).
 */
function deferrableOutcome(
  kind: ImportDeferredKind,
  via: 'format' | 'headers' | 'profile',
  options: RuleLevelOptions,
): RuleOutcome | null {
  const entry = options.deferredKinds[kind];
  if (entry) return { kind: 'deferred', deferred_kind: kind, entry, via };
  return null;
}

function synonymsOf(spec: CascadeTargetSpec): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const field of spec.fields) {
    out[field.key] = [...new Set([...(field.synonyms ?? []), field.label, field.key.replace(/_/g, ' ')])];
  }
  return out;
}

/** Products and the targets that specialize it: their supplier columns are not loaded (§18.4.1). */
export function isProductTarget(key: ImportTargetKey): boolean {
  return key === 'products' || IMPORT_TARGET_SPECIALIZES[key] === 'products';
}

function score(
  spec: CascadeTargetSpec,
  columns: readonly NormalizedColumn[],
  rows: readonly NormalizedRow[],
): RuleCandidate {
  // Supplier columns of a products table are not loaded, but they are known
  // (§18.4.1): they never lower the coverage of the target.
  const ofProducts = isProductTarget(spec.key);
  const withData = columns.filter((c) => hasData(c.index, rows) && !(ofProducts && isSupplierDataHeader(c.header)));
  const byHeader = new Map(withData.map((c) => [c.header, c.index]));
  const synonyms = synonymsOf(spec);
  const present = new Set(withData.map((c) => headerKey(c.header)));
  // «Descripción» also names a product, but next to «Nombre» it is the
  // description: a header equal to the label of its own field stays there
  // when the other field has a header of its own.
  for (const field of spec.fields) {
    const label = headerKey(field.label);
    if (!present.has(label)) continue;
    for (const [key, list] of Object.entries(synonyms)) {
      const keys = list.map((s) => headerKey(s));
      if (key === field.key || !keys.includes(label) || !keys.some((k) => k !== label && present.has(k))) continue;
      synonyms[key] = list.filter((s) => headerKey(s) !== label);
    }
  }
  const names = new Set(Object.values(synonyms).flatMap((list) => list.map((s) => headerKey(s))));
  // «Precio proveedor» holds the word «precio» but it is not the sale price:
  // next to a supplier word only a whole known name maps; the rest is asked.
  const headers = withData
    .map((c) => c.header)
    .filter((h) => !ofProducts || !mentionsSupplier(h) || names.has(headerKey(h)));
  // «Unidad de medida» is no size: the table is as known with it as without it.
  const units = new Set<string>();
  const mapping = mapColumnsBySynonyms(headers, synonyms, (header, field) => {
    const cells = columnCells(byHeader.get(header), rows);
    if (!isUnitNotField(header, field, cells)) return true;
    units.add(header);
    return false;
  });
  const mapped = new Map<number, string>();
  const exact = new Set<number>();
  for (const [header, field] of mapping) {
    const index = byHeader.get(header);
    if (index === undefined) continue;
    mapped.set(index, field);
    const label = headerKey(header);
    if (synonyms[field].some((s) => headerKey(s) === label)) exact.add(index);
  }
  const fieldsMapped = new Set(mapped.values());
  const required_ok = spec.required_groups.every((group) => group.some((f) => fieldsMapped.has(f)));
  const read = [...units].filter((header) => !mapping.has(header)).length;
  const coverage = withData.length ? (mapped.size + read) / withData.length : 0;
  const scoreValue = coverage + (required_ok && mapped.size > 0 ? 0.25 : 0) + exact.size * 0.001;
  return { key: spec.key, score: scoreValue, coverage, required_ok, columns: mapped, exact };
}

/** A candidate R never picks alone: dominated or without its signal column. */
function isDemoted(c: RuleCandidate): boolean {
  return !!c.dominated_by || !!c.missing_signal;
}

/** A target R could decide alone: its required fields and half the columns. */
function isStrongCandidate(c: RuleCandidate): boolean {
  return !isDemoted(c) && c.required_ok && c.coverage >= RULE_MIN_COVERAGE;
}

/** Every column of the table equals a field label or key of the target. */
function isVendixTemplate(spec: CascadeTargetSpec, columns: readonly NormalizedColumn[]): boolean {
  const own = isProductTarget(spec.key) ? columns.filter((c) => !isSupplierDataHeader(c.header)) : columns;
  if (own.length === 0) return false;
  const labels = new Set(
    spec.fields.flatMap((f) => [headerKey(f.label), headerKey(f.key.replace(/_/g, ' '))]),
  );
  return own.every((c) => labels.has(headerKey(c.header)));
}

/** Columns of the profile, with each stand-in («Celular») in the place of its column when that one is empty. */
function withStandIns(match: SourceProfileMatch, table: Pick<NormalizedTable, 'columns' | 'rows'>): Map<number, string> {
  const columns = new Map(match.columns);
  const at = (header: string) => table.columns.find((c) => headerKey(c.header) === headerKey(header))?.index;
  const empty = (index: number) => table.rows.every((row) => !row.cells[index]?.raw);
  for (const [header, replaced] of Object.entries(match.sheet.stand_ins ?? {})) {
    const [own, main] = [at(header), at(replaced)];
    if (own === undefined || main === undefined || !empty(main) || empty(own)) continue;
    columns.set(own, columns.get(main)!);
    columns.set(main, IMPORT_IGNORE_COLUMN);
  }
  return columns;
}

function profileFormatOps(
  formats: NonNullable<SourceProfile['sheets'][number]['formats']>,
  columns: readonly NormalizedColumn[],
): CascadeFormatOp[] {
  const ops: CascadeFormatOp[] = [];
  for (const column of columns) {
    if (
      formats.date_order &&
      column.semantic === 'date' &&
      (column.date_ambiguous || column.date_order !== formats.date_order)
    )
      ops.push({ op: 'date_order', column: column.header, column_index: column.index, order: formats.date_order });
    if (formats.decimal_separator && column.decimal_ambiguous)
      ops.push({ op: 'decimal_separator', column: column.header, column_index: column.index, separator: formats.decimal_separator });
  }
  return ops;
}

/** Names of a sheet that say which kind of product its rows are. */
const PRODUCT_SHEET_NAMES: Partial<Record<ImportTargetKey, RegExp>> = {
  services: /\bservicios?\b/,
  menu_items: /\b(menus?|carta|platos)\b/,
};
/** Fields any list may have («Estado», «Orden»): they do not tell a service or a dish from a product. */
const GENERIC_FIELDS: ReadonlySet<string> = new Set(['status', 'is_active', 'sort_order', 'record_kind']);

/** Names of a service or a dish field that a list of products uses for its own things («Stock mínimo», «Días de garantía»). */
const LOOSE_HEADERS: ReadonlySet<string> = new Set([
  ...['minimo', 'maximo', 'dias', 'tipo', 'clase', 'capacidad', 'entidad', 'grupo', 'detalle', 'orden', 'posicion', 'incluye', 'salida'],
]);
/** Words that name a service or a dish inside a longer header («Duración (min)», «Mínimo de personas»). */
const OWN_WORDS = /\b(servicios?|plan|estacion|duracion|noches|personas|pax|cupos?|anticipo|menu|carta|platos?|seccion)\b/;

/**
 * All a specialized target explains apart from its `base` are headers `base`
 * also knows («Nombre» and «Descripción» both name a product), generic ones,
 * or loose words («mínimo») found inside a header about something else.
 */
function lacksOwnSignal(
  candidate: RuleCandidate,
  base: RuleCandidate,
  options: RuleLevelOptions,
  columns: readonly NormalizedColumn[],
): boolean {
  const known = new Set(Object.values(synonymsOf(options.catalog.find((s) => s.key === base.key)!)).flat().map(headerKey));
  return [...candidate.columns].every(
    ([index, field]) => {
      const header = headerKey(columns.find((c) => c.index === index)!.header);
      if (base.columns.has(index) || GENERIC_FIELDS.has(field) || known.has(header) || LOOSE_HEADERS.has(header)) return true;
      return !OWN_WORDS.test(header) && !candidate.exact.has(index);
    },
  );
}

/**
 * The deferred target a table belongs to, or `null` when an enabled one
 * explains it as well: it wins alone (no strong enabled target), by R's own
 * margin, as its Vendix template, or in a tie the person's context names it.
 * A service or a dish without a column of its own is a product, as when both
 * targets are on, unless the name of its sheet says otherwise.
 */
function bestDeferred(
  scored: readonly RuleCandidate[],
  options: RuleLevelOptions,
  columns: readonly NormalizedColumn[],
  sheetName: string | undefined,
): ImportTargetKey | null {
  const isOff = (c: RuleCandidate) => !!options.deferredKinds[c.key];
  const enabled = scored.find((c) => isStrongCandidate(c) && !isOff(c));
  /** The enabled module it specializes, when that one explains the table too. */
  const baseOf = (c: RuleCandidate) =>
    scored.find((b) => b.key === IMPORT_TARGET_SPECIALIZES[c.key] && isStrongCandidate(b) && !isOff(b));
  const sheet = headerKey(sheetName ?? '');
  const named = scored.find(
    (c) =>
      isOff(c) &&
      c.required_ok &&
      c.coverage >= RULE_MIN_COVERAGE &&
      !!baseOf(c) &&
      PRODUCT_SHEET_NAMES[c.key]?.test(sheet),
  );
  if (named) return named.key;
  // A sheet called «Productos» that Products explains is what it says.
  if (/\bproductos?\b/.test(sheet) && scored.some((c) => c.key === 'products' && isStrongCandidate(c) && !isOff(c))) return null;
  const strong = scored.filter((c) => {
    const base = baseOf(c);
    return isStrongCandidate(c) && !(base && lacksOwnSignal(c, base, options, columns));
  });
  const best = strong.find(isOff);
  if (!best) return null;
  if (!enabled || best.score - enabled.score >= RULE_MIN_MARGIN) return best.key;
  const isTemplate = (c: RuleCandidate) => isVendixTemplate(options.catalog.find((s) => s.key === c.key)!, columns);
  if (isTemplate(best) && !isTemplate(enabled)) return best.key;
  const hinted = strong.find((c) => isOff(c) && c.key === options.contextHint);
  return hinted && enabled.score - hinted.score < RULE_MIN_MARGIN ? hinted.key : null;
}

/** Names of a sheet that tell a list of suppliers from one of customers: both are a name and a NIT. */
const PARTY_SHEET_NAMES: Partial<Record<ImportTargetKey, RegExp>> = {
  suppliers: /\b(proveedor|proveedores|suppliers?|vendors?)\b/,
  customers: /\b(clientes?|customers?)\b/,
};

/** Fields only one of the two parties identifies itself with. The rest («Contacto», «Notas») says nothing about which one it is. */
const PARTY_OWN_FIELDS: Partial<Record<ImportTargetKey, string>> = { suppliers: 'code', customers: 'last_name' };

/**
 * Customers or suppliers: both are a name and a NIT, and suppliers know more
 * optional columns, so the score alone does not tell them apart. The name of
 * the sheet or a header that names one («Nombre cliente») does; without them,
 * a field only one of the two has. `undefined`: it is not that doubt, the
 * score decides. `null`: nothing tells them apart, or the name says one and
 * the columns are not of it: the person is asked. `names[0]` is the one of the
 * table; the rest, its headers. `files`: only make it doubt. A plain «Código»
 * next to the document of a person is of nobody in particular: a program
 * numbers its customers too, so it does not make them suppliers.
 */
function partyOf(best: RuleCandidate, live: readonly RuleCandidate[], names: readonly string[], files: readonly string[]): RuleCandidate | null | undefined {
  if (!PARTY_SHEET_NAMES[best.key]) return undefined;
  if (best.key === 'customers' && (isListOfOthers(names[0]) || files.some((file) => isFileOfOthers(file) && !isNamedLikeOthers(file))) && !names.some((name) => PARTY_SHEET_NAMES.customers!.test(headerKey(name)))) return null;
  const rival = live.find((c) => c.key !== best.key && PARTY_SHEET_NAMES[c.key]);
  if (!rival) return undefined;
  // Another module explains it as well: that tie is not about the party.
  if (live.some((c) => !PARTY_SHEET_NAMES[c.key] && isStrongCandidate(c) && best.score - c.score < RULE_MIN_MARGIN)) return undefined;
  const named = [best, rival].filter((c) => names.some((name) => PARTY_SHEET_NAMES[c.key]!.test(headerKey(name))));
  if (named.length === 1) return isStrongCandidate(named[0]) ? named[0] : null;
  if (!isStrongCandidate(best) || !isStrongCandidate(rival)) return undefined;
  const own = PARTY_OWN_FIELDS[best.key]!;
  const headers = names.slice(1);
  if (best.key === 'suppliers' && hasPersonDocument(headers) && headers.some(isPlainCode)) return null;
  const identified = named.length === 0 && [...best.columns.values()].includes(own) && best.score - rival.score >= RULE_MIN_MARGIN;
  return identified ? best : null;
}

/** The words of a file name, without its extension («listaProveedores2026.xls» → «lista Proveedores 2026»). */
const wordsOfFile = (name: string): string =>
  name.replace(/\.[a-z]\w{1,4}$/i, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([a-zA-Z])(?=\d)/g, '$1 ').replace(/[^\p{L}\d,&+]+/gu, ' ').trim();
/** «proveedores.xlsx», «terceros.xlsx», «equipo.xlsx»: others, in words no customer list has. */
const isFileOfParty = (name: string): boolean => {
  const words = headerKey(wordsOfFile(name));
  return /\bterceros?\b/.test(words) || PARTY_SHEET_NAMES.suppliers!.test(words) || isCrewFile(name.replace(/^.*\//, '').replace(/\.\w+$/, ''));
};

/** «empleados.xlsx», «lista_proveedores.zip»: whoever is in its tables, the file does not say they are customers. */
const isFileOfOthers = (name: string): boolean =>
  // «clientes por vendedor.xlsx», «clientes_vendedor_ana.xlsx» are of customers; each folder of a ZIP is read apart.
  isFileOfParty(name) || name.split('/').map(wordsOfFile).some((part) => !isCustomersFile(part) && isListOfOthers(part.replace(/^(.*\bclientes) por \S+/i, '$1')));

/**
 * «Ferretería Los Socios.xlsx», «Técnicos del Sur.xlsx»: the name of a business
 * with a word of a list in it. Without a document it is not a doubt.
 */
const isNamedLikeOthers = (name: string): boolean =>
  !isFileOfParty(name) && !namesStaff(wordsOfFile(name)) && !name.split('/').some((part) => onlyNamesPeople(wordsOfFile(part)));

/** The table has no sheet and is called as its file («ferreteria.csv», also inside a ZIP). */
function isNamedAsFile(input: CascadeTableInput): boolean {
  if (input.sheet_name !== undefined) return false;
  const bare = (name: string) => headerKey(name.replace(/^.*[/\\]/, '').replace(/\.[a-z0-9]{2,5}$/i, ''));
  const name = bare(tableName(input));
  return !!input.file_names?.some((file) => bare(file) !== '' && name.endsWith(bare(file)));
}

/** Screens of people who are not customers: opened from one of them, the list may be of them. */
const PEOPLE_CONTEXTS: ReadonlySet<string> = new Set(['suppliers', 'employees', 'memberships']);

/**
 * The customers of a table that only says it is of persons, with their
 * document and how to reach them (QUI-1469). `null`: it is not that table, or
 * something else speaks: a name that says one of the two parties, its file,
 * the screen it was opened from, or another module that explains a column customers do not.
 */
function listedCustomers(live: readonly RuleCandidate[], input: CascadeTableInput, options: RuleLevelOptions): RuleCandidate | null {
  const customers = live.find((c) => c.key === 'customers');
  if (!customers || !isStrongCandidate(customers)) return null;
  const headers = input.table!.columns.map((c) => c.header);
  const said = [tableName(input), ...headers].map(headerKey);
  if (Object.values(PARTY_SHEET_NAMES).some((party) => said.some((name) => party!.test(name)))) return null;
  const others = live.filter((c) => c !== customers && isStrongCandidate(c));
  if (PEOPLE_CONTEXTS.has(options.contextHint ?? '') || others.some((c) => c.key === options.contextHint)) return null;
  if (input.file_names?.some(isFileOfOthers)) return null;
  if (others.some((c) => !PARTY_SHEET_NAMES[c.key] && [...c.columns.keys()].some((index) => !customers.columns.has(index)))) return null;
  // A CSV has no sheets: its name is the one of the file, already read above.
  const names = [...(isNamedAsFile(input) ? [] : [tableName(input)]), ...(input.titles ?? [])];
  return isCustomerList(headers, names, cellsOf(input), input.others_beyond_sample) ? customers : null;
}

/** How sure the headers, the name and the sampled cells of a table are about it being history. */
function historyOf(input: CascadeTableInput): HistoryEvidence | null {
  return historyEvidence((input.table?.columns ?? []).map((c) => c.header), tableName(input), cellsOf(input));
}

const cellsOf = (input: CascadeTableInput): string[][] => {
  const columns = input.table?.columns ?? [];
  return (input.table?.rows ?? []).map((row) => columns.map((c) => row.cells[c.index]?.raw ?? ''));
};

/** The sheet, or the file when it has no sheets («ventas.csv»). */
const tableName = (input: CascadeTableInput): string => input.sheet_name ?? tableNameOf(input.locator);

/**
 * §18.3 · the table says it is history, whatever module the person moved it
 * to: it already happened, so it never loads. A recognised export of another
 * system is what its profile says.
 */
export function isStockHistory(input: CascadeTableInput, profiles?: ImportSourceProfileRegistry | null): boolean {
  if (!input.table) return false;
  const match = profiles?.match(input.table.columns.map((c) => c.header), input.sheet_name);
  if (match) return isPastStock(match.sheet.unsupported);
  return isHistoryRecord(historyOf(input));
}

/** Default movement R picks when the table did not say (low impact first). */
export function defaultMovement(spec: CascadeTargetSpec): MovementKind | undefined {
  const movements = spec.movements;
  if (movements.length === 1) return movements[0];
  if (movements.includes('upsert')) return 'upsert';
  if (movements.includes('create')) return 'create';
  return movements[0];
}

/**
 * The header row our extractor writes for a UBL document (u2-05): one inside
 * a ZIP, or one whose head is longer than the sample, has no `head_text` that
 * says so.
 */
function ublSignature(input: CascadeTableInput): SignatureKind | null {
  const columns = input.table?.columns ?? [];
  const isUbl =
    (input.format === 'xml' || input.format === 'zip') &&
    columns.length === UBL_HEADERS.length &&
    columns.every((c, i) => headerKey(c.header) === headerKey(UBL_HEADERS[i]));
  return isUbl ? { outcome: 'deferrable', kind: UBL_DERIVED_TARGET, via: 'format' } : null;
}

const verdictOf = (rule: RuleOutcome): string =>
  rule.kind === 'target' ? `target:${rule.target ?? ''}` : rule.kind === 'deferred' ? `deferred:${rule.deferred_kind}` : `unsupported:${rule.unsupported_kind}`;

/**
 * Level R for one table. Never throws; an empty catalog simply leaves the
 * table for C / K / U.
 *
 * What is written above it is a hint like the name of its sheet (QUI-1469). A
 * title speaks when it changes what the columns alone say, or is the name of a
 * list of persons ({@link peopleInTitle}): a sentence that only has the word
 * «cliente» in it changes nothing; when two of them, or the name of the sheet, say different
 * things, the person is asked. It never touches what is already settled (the
 * export of another system, a template, a module that is off, the archive, the
 * module its sheet or its own columns say, {@link isSettled}), it never takes a
 * table out of a module that is on, and it never makes one history by itself:
 * Revisar does not see the titles, and the lock of a history is read again there.
 */
export function ruleLevel(input: CascadeTableInput, options: RuleLevelOptions): RuleOutcome {
  const named = ruleByName(input, options);
  const titles = input.titles ?? [];
  if (titles.length === 0 || !input.table || named.kind !== 'target' || named.source_system) return named;
  const undecided: RuleOutcome = { kind: 'target', target: null, decided_by: null, confidence: null, columns: new Map(), exact: new Set(), format_ops: [], candidates: named.candidates, undecided: true };
  const readAs = (sheet_name: string) => ruleByName({ ...input, titles: undefined, sheet_name }, { ...options, profiles: null });
  const plain = readAs('');
  const plainly = verdictOf(plain);
  const headers = input.table.columns.map((c) => c.header);
  /** A name nobody knows («El Rincón de Ana») decides nothing: it only leaves a list of persons in doubt ({@link listedCustomers}). */
  const speaks = (name: string, rule: RuleOutcome): boolean => {
    // «Proveedores Unidos SAS», «Precios clientes mayoristas», «CLIENTES» over a
    // «Cargo»: it does not say which of the two they are.
    // «CLIENTES FERRETERÍA EL PAISA SAS» does.
    const isBusiness = isBusinessName(name) && peopleInTitle(name)?.who !== 'customers';
    if (rule.kind === 'target' && rule.target && PARTY_SHEET_NAMES[rule.target] && (isBusiness || namesGoods(name) || hasStaffColumn(headers))) return false;
    if (verdictOf(rule) !== plainly) return rule.kind !== 'target' || !!rule.target || isListOfOthers(name) || Object.values(PARTY_SHEET_NAMES).some((party) => party!.test(headerKey(name)));
    if (rule.kind !== 'target') return false;
    return rule.target ? !!PARTY_SHEET_NAMES[rule.target]?.test(headerKey(name)) : isListOfOthers(name) && onlyNamesPeople(name);
  };
  /** «Ferretería y Servicios», «MENÚ»: it would take the table to a module that is off, out of one that is on. */
  const leaves = (rule: RuleOutcome): boolean => rule.kind === 'deferred' && plain.kind === 'target' && !!plain.target;
  const settled = isSettled(named.target, tableName(input), headers);
  /** «VENTAS DE ENERO» may be of what is under it; «Distribuciones y Ventas ABC» is a name. */
  const opens = (title: string, rule: RuleOutcome): boolean => {
    if (isTradeName(title, (word) => verdictOf(readAs(word)) !== plainly)) return false;
    const opening = openingOf(title);
    return !!opening && (opening === headerKey(title) || verdictOf(readAs(opening)) === verdictOf(rule));
  };
  /** It is, or may be, a list of persons by its columns alone. */
  const ofPeople = plain.kind === 'target' && (!plain.target || !!PARTY_SHEET_NAMES[plain.target]) && plain.candidates.some((c) => PARTY_SHEET_NAMES[c.key] && isStrongCandidate(c));
  /** The title names somebody who is not a customer: whatever the columns say, it does not go to Clientes alone. */
  const doubts = (title: string): boolean => {
    const people = ofPeople ? peopleInTitle(title) : null;
    if (people?.who !== 'doubt' || (settled === 'people' && !people.clear)) return false;
    // The code of the supplier already says that they are not customers.
    return plain.kind === 'target' && (plain.target !== 'suppliers' || people.both);
  };
  /** «Servicio al cliente», «Proveedor: Granos Andinos», «Personal de servicio al cliente»: it has the word, and it is not the name of the list. */
  const isAside = (title: string, rule: RuleOutcome): boolean =>
    rule.kind === 'target' && !rule.undecided && (peopleInTitle(title)?.who ?? 'doubt') === 'doubt' && (isListOfOthers(title) || Object.values(PARTY_SHEET_NAMES).some((party) => party!.test(headerKey(title))));
  const said = titles
    .map((title) => {
      const rule = readAs(title);
      if (rule.kind !== 'unsupported' && doubts(title)) return { title, rule: undecided, doubt: true };
      return { title, rule: isLongTitle(title) && rule.kind === 'target' && rule.target && verdictOf(rule) !== plainly ? undecided : rule, doubt: false };
    })
    .filter(({ title, rule, doubt }) => {
      if (doubt) return true;
      if (isAside(title, rule)) return false;
      if (!speaks(title, rule) || leaves(rule)) return false;
      if (settled === 'people') return onlyNamesPeople(title);
      if (isLongTitle(title) && rule.kind !== 'target') return false;
      return !named.target || rule.kind !== 'unsupported' || (!settled && opens(title, rule));
    });
  if (!named.target && said.some(({ doubt }) => doubt)) return undecided;
  const verdicts = new Set(said.map(({ rule }) => verdictOf(rule)));
  if (verdicts.size === 0 || (verdicts.size === 1 && verdicts.has(verdictOf(named)))) return named;
  const [{ rule: titled }] = said;
  const sheet = tableName(input);
  const sheetSpeaks = isListSheet(sheet) || speaks(sheet, ruleByName({ ...input, titles: undefined }, options));
  const archives = titled.kind === 'unsupported' && (!!named.target || isPastStock(titled.unsupported_kind));
  if (verdicts.size === 1 && !sheetSpeaks && !archives) return titled;
  return undecided;
}

/**
 * The module of a table is already said by the name of its sheet, or by columns
 * only it has: the name of a business above it changes nothing (QUI-1469).
 */
function isSettled(target: ImportTargetKey | null, sheet: string, headers: readonly string[]): 'goods' | 'people' | null {
  if (!target) return null;
  const party = PARTY_SHEET_NAMES[target];
  if (party) return [sheet, ...headers].some((name) => party.test(headerKey(name))) ? 'people' : null;
  return namesGoods(sheet) || hasOwnGoods(headers) ? 'goods' : null;
}

/** {@link ruleLevel} by the columns and the name of the sheet. */
function ruleByName(input: CascadeTableInput, options: RuleLevelOptions): RuleOutcome {
  const formatSig = formatSignature(input.format, input.head_text) ?? ublSignature(input);
  if (formatSig) {
    if (formatSig.outcome === 'unsupported')
      return { kind: 'unsupported', unsupported_kind: formatSig.kind, via: 'format' };
    const deferred = deferrableOutcome(formatSig.kind, 'format', options);
    if (deferred) return deferred;
    const spec = options.catalog.find((s) => s.key === formatSig.kind);
    // A format target is settled here: its rows read like past sales (§18.3).
    if (spec && (!input.table || IMPORT_FORMAT_TARGETS.has(spec.key))) {
      const mapped = input.table ? score(spec, input.table.columns, input.table.rows) : null;
      return {
        kind: 'target',
        target: spec.key,
        decided_by: 'rule',
        confidence: 1,
        movement: defaultMovement(spec),
        columns: mapped?.columns ?? new Map(),
        exact: mapped?.exact ?? new Set(),
        format_ops: [],
        candidates: [],
      };
    }
  }

  const table = input.table;
  const empty: RuleOutcome = {
    kind: 'target',
    target: null,
    decided_by: null,
    confidence: null,
    columns: new Map(),
    exact: new Set(),
    format_ops: [],
    candidates: [],
  };
  if (!table || table.columns.length === 0) return empty;
  const headers = table.columns.map((c) => c.header);

  // 1. Source-system profiles (D19).
  const match = options.profiles?.match(headers, input.sheet_name) ?? null;
  if (match) {
    const { profile, sheet } = match;
    if (sheet.unsupported)
      return { kind: 'unsupported', unsupported_kind: sheet.unsupported, via: 'profile', profile };
    const targetKey = sheet.target ?? sheet.deferred;
    const off = targetKey ? deferrableOutcome(targetKey, 'profile', options) : null;
    if (off) return { ...off, profile } as RuleOutcome;
    const spec = options.catalog.find((s) => s.key === targetKey);
    if (spec) {
      // A profile also names the columns it knows but the target has no
      // field for: R settles them as «No importar esta columna» (u2-12), so
      // a recognised export costs no K call and opens no «Elige tú» card.
      const known = new Set([...spec.fields.map((f) => f.key), IMPORT_IGNORE_COLUMN]);
      const columns = new Map([...withStandIns(match, table)].filter(([, field]) => known.has(field)));
      return {
        kind: 'target',
        target: spec.key,
        decided_by: 'rule',
        confidence: 1,
        source_system: profile.system,
        profile,
        // A movement the scope does not open gives way to the default one.
        movement: sheet.movement && spec.movements.includes(sheet.movement) ? sheet.movement : defaultMovement(spec),
        columns,
        exact: new Set(columns.keys()),
        format_ops: sheet.formats ? profileFormatOps(sheet.formats, table.columns) : [],
        candidates: [],
      };
    }
  }

  // 2. Vendix templates and synonyms over EVERY target (D11: no filter).
  // A deferred target is scored too: a table it explains best is that target
  // «aún no se importa aquí», never the enabled module it resembles (§5.6).
  const scored = options.catalog
    .filter((spec) => !IMPORT_FORMAT_TARGETS.has(spec.key))
    .map((spec) => score(spec, table.columns, table.rows))
    .filter((c) => c.columns.size > 0);
  for (const candidate of scored) {
    const general = IMPORT_TARGET_SPECIALIZES[candidate.key];
    const base = general ? scored.find((c) => c.key === general) : undefined;
    if (base && [...candidate.columns.keys()].every((index) => base.columns.has(index))) {
      candidate.dominated_by = base.key;
    }
  }
  for (const candidate of scored) {
    if (options.contextHint === candidate.key) continue;
    const signal = IMPORT_TARGET_SIGNAL_FIELDS[candidate.key];
    const mapped = new Set(candidate.columns.values());
    if (signal && !signal.some((field) => mapped.has(field))) candidate.missing_signal = true;
    const named = IMPORT_TARGET_SIGNAL_NAMES[candidate.key];
    if (named && ![...headers, input.sheet_name ?? ''].some((name) => named.test(headerKey(name)))) candidate.missing_signal = true;
  }
  for (const candidate of scored) {
    const yields = IMPORT_TARGET_YIELDS_TO[candidate.key];
    if (!yields || options.contextHint === candidate.key) continue;
    const mapped = [...candidate.columns.values()];
    const general = scored.find((c) => c.key === yields.to);
    if (general && isStrongCandidate(general) && mapped.some((field) => yields.fields.includes(field))) {
      candidate.dominated_by = general.key;
    }
  }
  // Demoted candidates go last: still offered to K, never a tie in R.
  scored.sort((a, b) => Number(isDemoted(a)) - Number(isDemoted(b)) || b.score - a.score);
  const candidates = scored.filter((c) => !options.deferredKinds[c.key]);

  // 3. Header shapes of unsupported / deferred data. A shape is a few loose
  // words, so it only decides when no supported target explains the table:
  // a customers list with «Segmento» or an employees sheet with «Centro de
  // costos» stays in its module (D11: classified by its content).
  // Except the history that says it is (§18.3): it wins even over a strong
  // candidate. When it only may be, nobody decides: the person is asked.
  const history = historyOf(input);
  if (history?.level === 'strong') {
    return { kind: 'unsupported', unsupported_kind: history.kind, via: 'headers', ...(history.cause.column ? { history_column: history.cause.column } : {}) };
  }
  const undecided = { ...empty, candidates, undecided: true } as RuleOutcome;
  const offKind =
    offModuleSignature(headers, (kind) => !!options.deferredKinds[kind]) ??
    (history ? null : bestDeferred(scored, options, table.columns, input.sheet_name));
  if (offKind) return deferrableOutcome(offKind, 'headers', options)!;
  if (history) return undecided;
  const supported = candidates.some(isStrongCandidate) && !isInvoiceList(headers);
  const headerSig = supported ? null : headerSignature(headers);
  if (headerSig?.outcome === 'unsupported') {
    // Loose words of an invoice on a sheet called «Productos» do not decide either.
    if (isPastStock(headerSig.kind) && isListSheet(tableName(input))) return undecided;
    const said = isPastStock(headerSig.kind) ? invoiceColumn(headers) : undefined;
    return { kind: 'unsupported', unsupported_kind: headerSig.kind, via: 'headers', ...(said ? { history_column: said } : {}) };
  }
  if (headerSig?.outcome === 'deferrable') {
    const deferred = deferrableOutcome(headerSig.kind, 'headers', options);
    if (deferred) return deferred;
  }
  if (candidates.length === 0) return empty;

  const templateCandidates = candidates.filter((candidate) => {
    if (isDemoted(candidate) || !candidate.required_ok) return false;
    const spec = options.catalog.find((s) => s.key === candidate.key)!;
    return isVendixTemplate(spec, table.columns);
  });
  const templateMatch =
    templateCandidates.length > 1 && options.contextHint
      ? templateCandidates.find((c) => c.key === options.contextHint) ?? templateCandidates[0]
      : templateCandidates[0];
  if (templateMatch) {
    const spec = options.catalog.find((s) => s.key === templateMatch.key)!;
    return {
      kind: 'target',
      target: spec.key,
      decided_by: templateCandidates.length > 1 && options.contextHint === spec.key ? 'context' : 'rule',
      confidence: 1,
      source_system: VENDIX_TEMPLATE_SYSTEM,
      movement: defaultMovement(spec),
      columns: templateMatch.columns,
      exact: new Set(templateMatch.columns.keys()),
      format_ops: [],
      candidates,
    };
  }

  const live = candidates.filter((c) => !isDemoted(c));
  const [best, second] = live;
  if (!best) return { ...empty, candidates } as RuleOutcome;
  const tied = candidates.filter((c) => isStrongCandidate(c) && best.score - c.score < RULE_MIN_MARGIN);
  const listed = listedCustomers(live, input, options);
  const party = listed ?? partyOf(best, live, [tableName(input), ...headers], input.file_names ?? []);
  const strong = isStrongCandidate;
  let winner: RuleCandidate | null = null;
  let decidedBy: 'rule' | 'context' | null = null;
  if (party) {
    winner = party;
    decidedBy = 'rule';
  } else if (party === undefined && strong(best) && (!second || best.score - second.score >= RULE_MIN_MARGIN)) {
    winner = best;
    decidedBy = 'rule';
  } else if (options.contextHint) {
    // Tie: the hint breaks it among the targets that score like the best one,
    // or between the two parties.
    const hinted = (party === null ? live.filter((c) => strong(c) && PARTY_SHEET_NAMES[c.key]) : tied).find((c) => c.key === options.contextHint);
    if (hinted) {
      winner = hinted;
      decidedBy = 'context';
    }
  }
  if (!winner) return { ...empty, candidates } as RuleOutcome;

  const spec = options.catalog.find((s) => s.key === winner!.key)!;
  return {
    kind: 'target',
    target: winner.key,
    decided_by: decidedBy,
    confidence: Math.round(Math.min(1, winner.coverage) * 100) / 100,
    movement: defaultMovement(spec),
    columns: winner.columns,
    exact: winner.exact,
    format_ops: [],
    candidates,
    ...(listed && winner === listed ? { deduced: true as const } : {}),
  };
}

/**
 * R for a target the PERSON chose (re-analysis): no signature, profile or
 * scoring against other targets, only the synonyms of that target fill the
 * columns. Movement and the rest follow the cascade (high impact still asks).
 */
export function forcedTargetRule(
  input: CascadeTableInput,
  spec: CascadeTargetSpec,
): Extract<RuleOutcome, { kind: 'target' }> {
  const table = input.table;
  const candidate = table && table.columns.length ? score(spec, table.columns, table.rows) : null;
  return {
    kind: 'target',
    target: spec.key,
    decided_by: null,
    confidence: null,
    columns: candidate?.columns ?? new Map(),
    exact: candidate?.exact ?? new Set(),
    format_ops: [],
    candidates: candidate ? [candidate] : [],
  };
}
