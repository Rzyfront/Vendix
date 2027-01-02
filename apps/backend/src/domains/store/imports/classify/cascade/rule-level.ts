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
import { headerKey, mapColumnsBySynonyms, titleKey } from '@common/ai-ingest/sheets/column-mapper';
import {
  isImportUnsupportedKind,
  type ImportDeferredKind,
  type ImportDeferredKindEntry,
  type ImportTargetKey,
  type ImportUnsupportedKind,
  type MovementKind,
} from '../../contracts/imports-contract';
import { givesWay } from '@common/ai-ingest/sheets/column-title-rules';
import { UBL_DERIVED_TARGET, UBL_HEADERS } from '../../extract/tabular/xml.extractor';
import { isClosedTarget, isListedTitle, isRivalField, priceTitleDoubt } from './price-titles';
import { WHOLE_NAME_TITLES } from '../../../bulk-import/services/bulk-column-mapper.service';
import { importDefaultMovement } from '../../match/import-existing-choice';
import { isLongTitle } from '../../normalize/layout-detection';
import type { NormalizedColumn, NormalizedRow, NormalizedTable } from '../../normalize/normalize.types';
import { isUnitNotField } from '../../normalize/unit-columns';
import { isNotOfCustomer, takesColumn } from '../../staging/staging-layout';
import type { CascadeFormatOp, CascadeTableInput } from './cascade.types';
import {
  currentPlanOrBooking,
  hasOwnGoods,
  hasPersonDocument,
  hasStaffColumn,
  formatSignature,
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
  mayBeList,
  mentionsSupplier,
  namesAnotherRecord,
  namesMoney,
  namesGoods,
  namesRecord,
  namesStaff,
  onlyNamesContacts,
  onlyNamesPeople,
  onlyNamesRecords,
  peopleInTitle,
  openingOf,
  SETTLED_PAYROLL,
  offModuleSignature,
  tableNameOf,
  isAboutSomebody,
  isWarehouseSheet,
  warehouseList,
  type HistoryEvidence,
  type HistoryReading,
  type Resemblance,
  type SignatureKind,
} from './signatures';
import type { ImportSourceProfileRegistry, SourceProfile, SourceProfileMatch } from './source-profiles';
import {
  IMPORT_FORMAT_TARGETS,
  IMPORT_DEFERRED_TAKEN_BY,
  IMPORT_TARGET_SIGNAL_FIELDS,
  IMPORT_TARGET_SIGNAL_NAMES,
  IMPORT_TARGET_SPECIALIZES,
  IMPORT_TARGET_YIELDS_TO,
  movesStock,
  type CascadeTargetSpec,
} from './target-catalog';
import { IMPORT_IGNORE_COLUMN, IMPORT_STOCK_FIELDS } from './target-labels';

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
  /** Of two columns that name one amount equally well («Precio 1», «Precio 2»; «Existencias», «Inventario inicial»), the one that was taken: both are asked. */
  rivals?: ReadonlySet<number>;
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
      /** History under a name of its own: no module is offered. */
      locked?: true;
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
      /** {@link RuleCandidate.rivals} of `target`. */
      rivals?: ReadonlySet<number>;
      format_ops: CascadeFormatOp[];
      /** Every target scored, best first (K reads the top ones). */
      candidates: RuleCandidate[];
      /** It may be history (§18.3): only the person picks its module, no later level suggests one. */
      undecided?: true;
      /** Customers only because nothing says otherwise ({@link listedCustomers}): what the store confirmed for these headers wins. */
      deduced?: true;
      /** Nothing in it is of a module (§18.3): unless a later level names one, it is only kept. */
      unknown?: true;
    };

export interface RuleLevelOptions {
  catalog: readonly CascadeTargetSpec[];
  profiles?: ImportSourceProfileRegistry | null;
  deferredKinds: Readonly<Partial<Record<ImportDeferredKind, ImportDeferredKindEntry>>>;
  contextHint?: ImportTargetKey | null;
  /** Today in the store (`YYYY-MM-DD`): a booking for today is not over. */
  today?: string;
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

const OF_ONE_UNIT = /^precio ((x|por) )?(und|unidad)$/;
const WHOLE_NAMES: ReadonlySet<string> = new Set(WHOLE_NAME_TITLES.map(headerKey));
const REACHES_SOMEBODY = /\b(documentos?|cedula|nit|cc|identificacion|rut|telefonos?|tel|cel|celular|movil|whatsapp|correo|e ?mail|cargo|salario|sueldo|clientes?)\b/;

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
  const present = new Set(withData.map((c) => titleKey(c.header)));
  // «Descripción» also names a product, but next to «Nombre» it is the
  // description: a header equal to the label of its own field stays there
  // when the other field has a header of its own.
  for (const field of spec.fields) {
    const label = titleKey(field.label);
    if (!present.has(label)) continue;
    for (const [key, list] of Object.entries(synonyms)) {
      const keys = list.map((s) => titleKey(s));
      if (key === field.key || !keys.includes(label) || !keys.some((k) => k !== label && present.has(k))) continue;
      synonyms[key] = list.filter((s) => titleKey(s) !== label);
    }
  }
  const names = new Set(Object.values(synonyms).flatMap((list) => list.map((s) => titleKey(s))));
  // «Precio proveedor» holds the word «precio» but it is not the sale price:
  // next to a supplier word only a whole known name maps; the rest is asked.
  const headers = withData
    .map((c) => c.header)
    .filter((h) => !ofProducts || !mentionsSupplier(h) || names.has(titleKey(h)));
  const titles = columns.map((c) => c.header);
  // «Unidad de medida» is no size: the table is as known with it as without it.
  const units = new Set<string>();
  const specOf = (field: string) => spec.fields.find((f) => f.key === field);
  const isListed = (header: string, field: string) => isListedTitle(header, specOf(field), synonyms[field], spec.key);
  const takes = (header: string, field: string): boolean | 'last' | 'whole' => {
    // «Nombres y apellidos, Firma» is not a list of customers: it takes a document or a way to reach them.
    if (field === 'full_name' && WHOLE_NAMES.has(headerKey(header)) && !titles.some((title) => REACHES_SOMEBODY.test(headerKey(title)))) return false;
    // «Tipo de IVA» is not «Tipo».
    if (field === 'product_type' && !isListed(header, field)) return false;
    const cells = columnCells(byHeader.get(header), rows);
    if (isUnitNotField(header, field, cells)) units.add(header);
    if (spec.key === 'customers' && isNotOfCustomer(header, field, cells)) return false;
    if (!takesColumn(header, field, titles, cells)) return false;
    // «Precio mayorista» is the sale price only when no other column is, and then it is asked.
    // «Precio por caja» does not give way: next to «Precio por unidad», the person says which one the store sells at.
    const doubt = priceTitleDoubt(header, specOf(field), spec.key);
    if (doubt) return doubt === 'pack' ? true : 'last';
    // A title that is in no list only says what the table is about: it is asked ({@link isListedTitle}).
    if (givesWay(header, field, titles)) return 'last';
    if (!isClosedTarget(spec.key)) return true;
    return isListed(header, field) ? 'whole' : 'last';
  };
  const mapping = mapColumnsBySynonyms(headers, synonyms, takes);
  // The same titles the other way round: where another column wins, only the order was deciding.
  const backwards = new Map([...mapColumnsBySynonyms([...headers].reverse(), synonyms, takes)].map(([header, field]) => [field, header]));
  const rivals = new Set<number>();
  // Two titles of the list of one amount: how long each one is says nothing of which one the store uses.
  const hasRival = (header: string, field: string): boolean =>
    isListed(header, field) &&
    headers.some((other) => {
      if (other === header || mapping.has(other)) return false;
      if (isListed(other, field)) return takes(other, field) === takes(header, field);
      // «Precio x unidad» next to «Precio x caja»: the store may sell either way.
      return OF_ONE_UNIT.test(titleKey(header)) && priceTitleDoubt(other, specOf(field), spec.key) === 'pack' && mapColumnsBySynonyms([other], synonyms, takes).get(other) === field;
    });
  const mapped = new Map<number, string>();
  const exact = new Set<number>();
  for (const [header, field] of mapping) {
    const index = byHeader.get(header);
    if (index === undefined) continue;
    mapped.set(index, field);
    if (isRivalField(specOf(field)) && (backwards.get(field) !== header || hasRival(header, field))) rivals.add(index);
    if (isListed(header, field)) exact.add(index);
  }
  const fieldsMapped = new Set(mapped.values());
  const required_ok = spec.required_groups.every((group) => group.some((f) => fieldsMapped.has(f)));
  const read = [...units].filter((header) => !mapping.has(header)).length;
  const coverage = withData.length ? (mapped.size + read) / withData.length : 0;
  const scoreValue = coverage + (required_ok && mapped.size > 0 ? 0.25 : 0) + exact.size * 0.001;
  return { key: spec.key, score: scoreValue, coverage, required_ok, columns: mapped, exact, rivals };
}

/** A candidate R never picks alone: dominated or without its signal column. */
function isDemoted(c: RuleCandidate): boolean {
  return !!c.dominated_by || !!c.missing_signal;
}

/** A target R could decide alone: its required fields and half the columns. */
function isStrongCandidate(c: RuleCandidate): boolean {
  return !isDemoted(c) && c.required_ok && c.coverage >= RULE_MIN_COVERAGE;
}

/** The module finds in the table the price, the cost or the stock of its products («Valor» is one too). */
function findsPriceOrStock(c: RuleCandidate, options: RuleLevelOptions): boolean {
  if (!isProductTarget(c.key)) return false;
  const fields = options.catalog.find((s) => s.key === c.key)!.fields;
  return [...c.columns.values()].some((key) => IMPORT_STOCK_FIELDS.has(key) || fields.find((f) => f.key === key)?.type === 'money');
}

/**
 * The table lists warehouses: it says so, or every column is one of a
 * warehouse and some tells more than its name and code. «Código, Nombre,
 * Bodega» is where each product is kept.
 */
function isWarehouses(c: RuleCandidate, headers: readonly string[], sheet: string): boolean {
  const said = warehouseList(headers, sheet);
  return said === 'says' || (said === 'may' && c.coverage === 1 && [...c.columns.values()].some((field) => field !== 'name' && field !== 'code'));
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
    if (formats.decimal_separator && column.decimal_ambiguous && !column.decimal_contradicts)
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

/** «Proveedor», «Precio proveedor»: what a list of products also says of each one. */
const OF_THE_GOODS = /^((precio|costo|valor|codigo|cod|referencia|ref) (de |del )?)?(proveedor|supplier|vendor)$/;

/** Fields only one of the two parties identifies itself with. The rest («Contacto», «Notas») says nothing about which one it is. */
const PARTY_OWN_FIELDS: Partial<Record<ImportTargetKey, string>> = { suppliers: 'code', customers: 'last_name' };

/**
 * «Clientes: Nombre, Cédula, Teléfono» fits employees as well: the sheet says
 * which list it is, unless it names somebody else too or a column is of the
 * staff («Cargo»). Only against employees: any other tie is not about persons.
 * `names[0]` is the sheet; the rest, its headers.
 */
function partyInSheetName([sheet, ...headers]: readonly string[], live: readonly RuleCandidate[], best: RuleCandidate): RuleCandidate | null {
  const tied = live.filter((c) => !PARTY_SHEET_NAMES[c.key] && isStrongCandidate(c) && best.score - c.score < RULE_MIN_MARGIN);
  if (tied.length === 0 || tied.some((c) => c.key !== 'employees') || isListOfOthers(sheet) || hasStaffColumn(headers)) return null;
  const named = (Object.keys(PARTY_SHEET_NAMES) as ImportTargetKey[]).filter((key) => PARTY_SHEET_NAMES[key]!.test(headerKey(sheet)));
  if (named.length !== 1 || headers.some((h) => Object.entries(PARTY_SHEET_NAMES).some(([key, party]) => key !== named[0] && party!.test(headerKey(h))))) return null;
  return live.find((c) => c.key === named[0] && isStrongCandidate(c)) ?? null;
}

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
  // «Clientes» with «Tipo de identificación» fits employees as well as customers, or better.
  if (best.key === 'employees') return partyInSheetName(names, live, best) ?? undefined;
  if (!PARTY_SHEET_NAMES[best.key]) return undefined;
  // «Productos: Código, Nombre» has no price, and it is still not a list of persons.
  if (namesGoods(names[0]) && !live.some((c) => isProductTarget(c.key) && isStrongCandidate(c)) && !names.some((name) => Object.values(PARTY_SHEET_NAMES).some((party) => party!.test(headerKey(name)) && !OF_THE_GOODS.test(headerKey(name))))) return null;
  if (best.key === 'customers' && (isListOfOthers(names[0]) || files.some((file) => isFileOfOthers(file) && !isNamedLikeOthers(file))) && !names.some((name) => PARTY_SHEET_NAMES.customers!.test(headerKey(name)))) return null;
  const byTitle = partyInSheetName(names, live, best);
  if (byTitle) return byTitle;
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
/** «contactos.xlsx», «clientes y contactos.xlsx»: the file names nobody else. */
const isContactsFile = (name: string): boolean => onlyNamesContacts(wordsOfFile(name.replace(/\.\w{2,5}(?=[/\\]|$)/g, '')));
/** «proveedores.xlsx», «terceros.xlsx», «equipo.xlsx»: others, in words no customer list has. */
const isFileOfParty = (name: string): boolean => {
  const words = headerKey(wordsOfFile(name));
  return /\bterceros?\b/.test(words) || PARTY_SHEET_NAMES.suppliers!.test(words) || isCrewFile(name.replace(/^.*\//, '').replace(/\.\w+$/, ''));
};

/** «empleados.xlsx», «lista_proveedores.zip»: whoever is in its tables, the file does not say they are customers. */
const isFileOfOthers = (name: string): boolean => {
  if (isFileOfParty(name)) return true;
  // «clientes y contactos.xlsx» is of customers: a customer is a contact too.
  if (isContactsFile(name) && PARTY_SHEET_NAMES.customers!.test(headerKey(wordsOfFile(name)))) return false;
  // «clientes por vendedor.xlsx», «clientes_vendedor_ana.xlsx» are of customers; each folder of a ZIP is read apart.
  return name.split('/').map(wordsOfFile).some((part) => !isCustomersFile(part) && isListOfOthers(part.replace(/^(.*\bclientes) por \S+/i, '$1')));
};

/**
 * «Ferretería Los Socios.xlsx», «Técnicos del Sur.xlsx»: the name of a business
 * with a word of a list in it. Without a document it is not a doubt.
 * «contactos equipo clientes.xlsx» names lists, not a business.
 */
const isNamedLikeOthers = (name: string): boolean =>
  !/\b(clientes|contactos)\b/.test(headerKey(wordsOfFile(name))) && !isFileOfParty(name) && !namesStaff(wordsOfFile(name)) && !name.split('/').some((part) => onlyNamesPeople(wordsOfFile(part)));

/**
 * The titles with «CONTACTOS» read as «Clientes» when the sheet, a column,
 * another title or the file already says customers and none of them says
 * somebody else, nor does the module it was opened from: a customer is a contact too (u5-58).
 */
function contactsAsCustomers(input: CascadeTableInput, options: RuleLevelOptions): readonly string[] {
  const titles = input.titles ?? [];
  if (PEOPLE_CONTEXTS.has(options.contextHint ?? '')) return titles;
  const isContacts = (title: string) => onlyNamesContacts(title) && peopleInTitle(title)?.who === 'doubt';
  if (!input.table || !titles.some(isContacts)) return titles;
  const files = input.file_names ?? [];
  const signs = [tableName(input), ...input.table.columns.map((c) => c.header)];
  const others = titles.filter((title) => !isContacts(title));
  const saysOther = (name: string) => (isListOfOthers(name) && !onlyNamesContacts(name)) || PARTY_SHEET_NAMES.suppliers!.test(headerKey(name));
  if (files.some((name) => isFileOfOthers(name) && !isContactsFile(name)) || [...signs, ...others].some(saysOther)) return titles;
  const saysCustomers =
    [...signs, ...files.map(wordsOfFile)].some((name) => PARTY_SHEET_NAMES.customers!.test(headerKey(name))) || others.some((title) => peopleInTitle(title)?.who === 'customers');
  return saysCustomers ? titles.map((title) => (isContacts(title) ? 'Clientes' : title)) : titles;
}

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
 * document and how to reach them (u5-54). `null`: it is not that table, or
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
  if (input.titles_unread) return null;
  return isCustomerList(headers, names, cellsOf(input), input.others_beyond_sample) ? customers : null;
}

/** Fields that do not name a record. */
const FIGURE_TYPES: ReadonlySet<string> = new Set(['date', 'money', 'number', 'integer', 'percent']);

/** Headers of any list: alone they do not tell which module it is of. */
const ANY_LIST_HEADERS: ReadonlySet<string> = new Set(['codigo', 'cod', 'nombre', 'descripcion', 'item']);

/** What the module needs is in the table under a header that says more than «Código» or «Nombre». */
function hasOwnRequired(key: ImportTargetKey, scored: readonly RuleCandidate[], options: RuleLevelOptions, columns: readonly NormalizedColumn[]): boolean {
  const required = new Set(options.catalog.find((s) => s.key === key)!.required_groups.flat());
  return [...(scored.find((c) => c.key === key)?.columns ?? [])].some(
    ([index, field]) => required.has(field) && !ANY_LIST_HEADERS.has(headerKey(columns.find((c) => c.index === index)!.header)),
  );
}

/**
 * Nobody knows what the table is: no module finds in it what names one of its
 * records («Producto», «NIT»; a date or an amount is of anything), nor a header
 * that may be one shortened («Desc art», «Ref int»), which the person would
 * recognize. Without its own headers there is nothing to say so.
 */
function isUnknownTable(input: CascadeTableInput, scored: readonly RuleCandidate[], options: RuleLevelOptions): boolean {
  const table = input.table;
  if (!table || table.header_source === 'positional' || table.rows.length === 0 || options.contextHint) return false;
  // A document or free text was written by the reader, not by the person.
  if (input.format !== 'sheet' && input.format !== 'zip') return false;
  const names = (spec: CascadeTargetSpec): string[] => {
    const synonyms = synonymsOf(spec);
    return spec.required_groups.flat().flatMap((key) => (FIGURE_TYPES.has(spec.fields.find((f) => f.key === key)?.type ?? '') ? [] : synonyms[key] ?? []));
  };
  const explains = (c: RuleCandidate): boolean => {
    const spec = options.catalog.find((s) => s.key === c.key)!;
    const required = new Set(spec.required_groups.flat());
    return c.required_ok || [...c.columns.values()].some((key) => required.has(key) && !FIGURE_TYPES.has(spec.fields.find((f) => f.key === key)?.type ?? ''));
  };
  const headers = table.columns.map((c) => c.header);
  if (scored.some(explains) || namesRecord(headers, options.catalog.flatMap(names)) || mayBeList(headers, tableName(input))) return false;
  const needed = new Set(
    options.catalog.flatMap((spec) => {
      const synonyms = synonymsOf(spec);
      return spec.required_groups.flat().flatMap((field) => (synonyms[field] ?? []).flatMap((name) => headerKey(name).split(' ')));
    }),
  );
  const words = table.columns.flatMap((c) => headerKey(c.header).split(' ')).filter((word) => word.length >= 3 && !needed.has(word));
  return !words.some((word) => [...needed].some((name) => name.length > word.length + 1 && name.startsWith(word)));
}

/** How sure the headers, the name and the sampled cells of a table are about it being history. */
function historyOf(input: CascadeTableInput, reading: HistoryReading = {}): HistoryEvidence | null {
  return historyEvidence(
    (input.table?.columns ?? []).map((c) => c.header),
    tableName(input),
    cellsOf(input),
    { beyond: input.beyond_sample, ...reading },
  );
}

/** The sampled cells, in the order of the headers. */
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
export function isStockHistory(input: CascadeTableInput, options: RuleLevelOptions): boolean {
  return stockHistoryKind(input, options) !== null;
}

/**
 * Which history {@link isStockHistory} says it is, or `null`. The invoices only
 * their headers tell count when level R sets them aside: the same decision.
 */
export function stockHistoryKind(input: CascadeTableInput, options: RuleLevelOptions): ImportUnsupportedKind | null {
  if (!input.table) return null;
  const match = options.profiles?.match(input.table.columns.map((c) => c.header), input.sheet_name);
  if (match) return isPastStock(match.sheet.unsupported) ? match.sheet.unsupported! : null;
  const history = historyOf(input);
  if (isHistoryRecord(history)) return history.kind;
  const rule = ruleLevel(input, options);
  return rule.kind === 'unsupported' && (rule.locked || isPastStock(rule.unsupported_kind)) ? rule.unsupported_kind : null;
}

/** Default movement R picks when the table did not say (low impact first). */
export function defaultMovement(spec: CascadeTargetSpec): MovementKind | undefined {
  return importDefaultMovement(spec.key, spec.movements);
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
 * What is written above it is a hint like the name of its sheet (u5-54). A
 * title speaks when it changes what the columns alone say, or is the name of a
 * list of persons ({@link peopleInTitle}): a sentence that only has the word
 * «cliente» in it changes nothing; when two of them, or the name of the sheet, say different
 * things, the person is asked. It never touches what is already settled (the
 * export of another system, a template, a module that is off, the archive, the
 * module its sheet or its own columns say, {@link isSettled}), it never takes a
 * table out of a module that is on, it only sets one aside when it is the name
 * of that list ({@link onlyNamesRecords}), and it never makes one past stock by itself:
 * Revisar does not see the titles, and the lock of a history is read again there.
 */
export function ruleLevel(input: CascadeTableInput, given: RuleLevelOptions): RuleOutcome {
  const titles = contactsAsCustomers(input, given);
  if (titles !== input.titles && titles.length > 0) {
    const rule = readTable({ ...input, titles: [...titles] }, given);
    // Only to take it to Clientes: under any other module the title was a doubt, and it still is.
    if (rule.kind === 'target' && rule.target === 'customers') return rule;
  }
  return readTable(input, given);
}

function readTable(input: CascadeTableInput, given: RuleLevelOptions): RuleOutcome {
  // A module that is off and whose data the archive keeps meanwhile (warehouses, u6-07) is only a kind of the archive;
  // one whose data another module takes (batches, u6-08) leaves them to it.
  const options = { ...given, catalog: given.catalog.filter((spec) => !(given.deferredKinds[spec.key] && (isImportUnsupportedKind(spec.key) || IMPORT_DEFERRED_TAKEN_BY[spec.key]))) };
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
  const archives = titled.kind === 'unsupported' && (!!named.target || !!titled.locked || isPastStock(titled.unsupported_kind));
  if (verdicts.size === 1 && !sheetSpeaks && !archives) {
    if (titled.kind === 'target') return titled;
    // To set a table aside the title has to be the name of the list, not the one of a business (u5-58).
    const says = (text: string) => verdictOf(readAs(text)) === verdictOf(titled);
    return said.some(({ title }) => onlyNamesRecords(title, says)) ? titled : undecided;
  }
  return undecided;
}

/**
 * The module of a table is already said by the name of its sheet, or by columns
 * only it has: the name of a business above it changes nothing (u5-54).
 */
function isSettled(target: ImportTargetKey | null, sheet: string, headers: readonly string[]): 'goods' | 'people' | null {
  if (!target) return null;
  const party = PARTY_SHEET_NAMES[target];
  if (party) return [sheet, ...headers].some((name) => party.test(headerKey(name))) ? 'people' : null;
  return namesGoods(sheet) || hasOwnGoods(headers) ? 'goods' : null;
}

/** Modules whose few required columns («Nombre», «Código», «Valor») any other sheet has too. */
const LOOSE_TARGETS: ReadonlySet<ImportTargetKey> = new Set(['suppliers', 'customers', 'products', 'services', 'menu_items', 'inventory_adjustments', 'org_inventory_adjustments']);

/**
 * {@link ruleByColumns}, unless the sheet says its rows are something else
 * («Gastos», «Plan de cuentas», «Marcas»): then the person says where it goes.
 * The export of another system is what its profile says.
 */
function ruleByName(input: CascadeTableInput, options: RuleLevelOptions): RuleOutcome {
  const rule = ruleByColumns(input, options);
  if (rule.kind !== 'target' || !rule.target || rule.profile || !LOOSE_TARGETS.has(rule.target) || !input.table) return rule;
  const named = [tableName(input), input.table.columns.map((c) => c.header)] as const;
  // «Préstamos: Nombre, Cédula» are still persons; only goods come out of a sheet of money.
  if (!namesAnotherRecord(...named) && !(!PARTY_SHEET_NAMES[rule.target] && namesMoney(...named))) return rule;
  return { kind: 'target', target: null, decided_by: null, confidence: null, columns: new Map(), exact: new Set(), format_ops: [], candidates: rule.candidates, undecided: true };
}

/** {@link ruleLevel} by the columns and the name of the sheet. */
function ruleByColumns(input: CascadeTableInput, options: RuleLevelOptions): RuleOutcome {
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
        rivals: mapped?.rivals,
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
    if (candidate.key === 'locations' && !isWarehouses(candidate, headers, tableName(input))) candidate.missing_signal = true;
  }
  const batches = scored.find((c) => c.key === 'inventory_batches');
  if (batches) {
    const reason = [...(scored.find((c) => c.key === 'inventory_adjustments')?.columns ?? [])].find(([, field]) => field === 'adjustment_type')?.[0];
    const reasons = reason === undefined ? [] : table.rows.map((row) => row.cells[reason]?.raw ?? '');
    if (movesStock({ sheet: tableName(input), headers, files: input.file_names ?? [] }, reasons)) batches.missing_signal = true;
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
  const warehouses = options.catalog.some((spec) => spec.key === 'locations');
  const reading: HistoryReading = { today: options.today, beyond: input.beyond_sample, warehouses };
  const off = () => bestDeferred(scored, options, table.columns, input.sheet_name);
  const offModule = offModuleSignature(headers, (kind) => !!options.deferredKinds[kind]);
  const supported = candidates.some(isStrongCandidate) && !isInvoiceList(headers);
  const headerSig = supported ? null : headerSignature(headers, reading);
  let history = historyOf(input, reading);
  // The invoices and the open balances only their headers tell are as much of
  // what happened as the rest: no kind of the archive, plan or booking takes
  // them for having a quote, a plate or a booking (§5.6).
  const recorded = historyOf(input, { ...reading, archive: false });
  const invoices = !offModule && !recorded && isPastStock(headerSig?.kind) && !off();
  if (history?.level === 'strong' && history.kind === SETTLED_PAYROLL.kind) {
    // A payroll already paid keeps its name, and the lock.
    if (invoices) history = { ...history, locked: true };
  } else if (offModule || invoices) {
    history = recorded;
  }
  const undecided = { ...empty, candidates, undecided: true } as RuleOutcome;
  // The list of warehouses, with its module on: what the signature kept in the archive goes to it. Another
  // module that explains the columns competes with it below, unless the sheet is called «Bodegas»: «Código,
  // Nombre, Dirección» there are warehouses, and people («Apellido», «Correo») are asked about.
  const places = warehouses && !recorded && !offModule ? candidates.find((c) => c.key === 'locations' && c.required_ok) : undefined;
  const rival = candidates.some((c) => c.key !== 'locations' && isStrongCandidate(c));
  const sheetOfPlaces = isWarehouseSheet(tableName(input));
  if (places && rival && sheetOfPlaces && isAboutSomebody(headers)) return undecided;
  if (places && (!rival || sheetOfPlaces) && warehouseList(headers, tableName(input)) === 'says') {
    return {
      ...empty,
      target: places.key,
      decided_by: 'rule',
      confidence: Math.round(Math.min(1, places.coverage) * 100) / 100,
      movement: defaultMovement(options.catalog.find((s) => s.key === places.key)!),
      columns: places.columns,
      exact: places.exact,
      candidates,
    };
  }
  let doubtful = false;
  // What only resembles data of no module gives way to the module that
  // explains it; without one, a product or a person in it is asked about.
  const explaining = candidates.filter(isStrongCandidate);
  const valued = explaining.some((c) => findsPriceOrStock(c, options));
  // A module that is off keeps the name of its table and the way to load it
  // today. On a sheet called as the kind it needs all its required fields, and
  // «Código, Nombre» are of anything: a cost center is not a dish.
  const isOff = (r: Resemblance): boolean => {
    const key = off();
    if (key && (!r.named || hasOwnRequired(key, scored, options, table.columns))) return true;
    if (headerSig?.outcome !== 'deferrable' || !options.deferredKinds[headerSig.kind]) return false;
    return !r.named || scored.find((c) => c.key === headerSig.kind)?.required_ok !== false;
  };
  const verdict = (r: Resemblance): 'stays' | 'asks' | 'archive' => {
    if (explaining.length > 0) return valued ? r.valued : r.enabled;
    return isOff(r) ? 'stays' : r.nobody;
  };
  let stays = false;
  if (history?.level === 'strong' && history.resembles) {
    const said = verdict(history.resembles);
    stays = said === 'stays';
    doubtful = said === 'asks';
    if (stays) history = historyOf(input, { ...reading, archive: false });
  }
  if (history?.level === 'strong' && !doubtful) {
    return { kind: 'unsupported', unsupported_kind: history.kind, via: 'headers', ...(history.cause.column ? { history_column: history.cause.column } : {}), ...(history.locked ? { locked: true } : {}) };
  }
  if (doubtful) return undecided;
  const plan = offModule || invoices || stays ? null : currentPlanOrBooking(headers, tableName(input), cellsOf(input), reading);
  const planIs = plan && options.deferredKinds[plan.kind] ? verdict(plan.resembles) : null;
  if (planIs === 'asks') return undecided;
  const offKind = offModule ?? (planIs === 'archive' ? plan!.kind : null) ?? (history ? null : off());
  if (offKind) return deferrableOutcome(offKind, 'headers', options)!;
  if (history) return undecided;
  if (headerSig?.outcome === 'unsupported') {
    // Loose words of an invoice on a sheet called «Productos» do not decide either.
    if (isPastStock(headerSig.kind) && isListSheet(tableName(input))) return undecided;
    // The same signs as for the rest of the archive: «Bodega, Dirección, Producto» may be a list.
    if (!isPastStock(headerSig.kind) && headerSig.kind !== SETTLED_PAYROLL.kind && mayBeList(headers, tableName(input), { kind: headerSig.kind })) return undecided;
    const said = isPastStock(headerSig.kind) ? invoiceColumn(headers) : undefined;
    return { kind: 'unsupported', unsupported_kind: headerSig.kind, via: 'headers', ...(said ? { history_column: said } : {}) };
  }
  if (headerSig?.outcome === 'deferrable') {
    const deferred = deferrableOutcome(headerSig.kind, 'headers', options);
    if (deferred) return deferred;
  }
  const unknown = isUnknownTable(input, scored, options) ? { unknown: true as const } : {};
  if (candidates.length === 0) return { ...empty, ...unknown } as RuleOutcome;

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
  if (!best) return { ...empty, candidates, ...unknown } as RuleOutcome;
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
  if (!winner) return { ...empty, candidates, ...unknown } as RuleOutcome;

  const spec = options.catalog.find((s) => s.key === winner!.key)!;
  return {
    kind: 'target',
    target: winner.key,
    decided_by: decidedBy,
    confidence: Math.round(Math.min(1, winner.coverage) * 100) / 100,
    movement: defaultMovement(spec),
    columns: winner.columns,
    exact: winner.exact,
    rivals: winner.rivals,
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
    rivals: candidate?.rivals,
    format_ops: [],
    candidates: candidate ? [candidate] : [],
  };
}
