import { computeNitDv } from '@common/utils/nit.util';
import type { ImportExistingMatchBy, ImportRowIssue } from '../contracts/imports-contract';
import {
  IMPORT_EXISTING_CODES,
  IMPORT_MATCHED_OTHER_STORE,
  type ImportExistingChange,
  type ImportExistingVerdict,
  type ImportExistingVerdicts,
  type ImportHomonym,
} from './import-existing.types';

/** Pure rules of the repeated rows (§18.4.1): no database, no tenant. */

// ─── Comparable values ──────────────────────────────────────────────────────

const plain = (value: unknown): string => (value === null || value === undefined ? '' : String(value).trim());

/** Trimmed, lower case; `null` when empty. */
export function textKey(value: unknown): string | null {
  return plain(value).toLowerCase() || null;
}

/** A name without accents, capitals nor double spaces («ñ» is a letter, not an accent). */
export function nameKey(value: unknown): string | null {
  const key = plain(value)
    .normalize('NFC')
    .toLowerCase()
    .replace(/ñ/g, '\u0001')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0001/g, 'ñ')
    .replace(/\s+/g, ' ')
    .trim();
  return key || null;
}

/** The letters and digits of a name: what the SQL of the readers narrows by before `nameKey` decides. */
export function coarseNameKey(value: unknown): string {
  return plain(value).toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '');
}

/** Digits of a phone without the country code: «+57 300…», «57300…» and «300…» are the same. */
export function phoneKey(value: unknown): string | null {
  const digits = plain(value).replace(/\D/g, '').replace(/^00/, '');
  if (!digits) return null;
  return digits.length === 12 && digits.startsWith('57') ? digits.slice(2) : digits;
}

/** Letters and digits of a document: compared without separators. */
export const documentKey = (value: unknown): string | null => (textKey(value) ?? '').replace(/[^0-9a-z]/g, '') || null;

/** A company NIT: nine digits that start with 8 or 9. */
const COMPANY_NIT = /^[89]\d{8}$/;

/**
 * Ways the same document may be stored: as is and, for a NIT, with its
 * verification digit glued (`9001234567`) or without it. A document of another
 * type never gains nor loses a digit; without a type only a company NIT does.
 */
export function documentForms(value: unknown, type: string | null): string[] {
  const key = documentKey(value);
  if (!key) return [];
  const forms = [key];
  const nit = type === null ? COMPANY_NIT : type.toUpperCase() === 'NIT' ? /^\d{5,}$/ : null;
  if (!nit) return forms;
  if (nit.test(key)) forms.push(`${key}${computeNitDv(key)}`);
  const body = nitWithGluedDv(key, type);
  if (body) forms.push(body);
  return forms;
}

/** The NIT inside `9001234567`, whose last digit is its verification digit; `null` when it is not that. */
export function nitWithGluedDv(value: unknown, type: string | null): string | null {
  const key = documentKey(value);
  if (!key || (type !== null && type.toUpperCase() !== 'NIT')) return null;
  const body = key.slice(0, -1);
  return COMPANY_NIT.test(body) && computeNitDv(body) === key.slice(-1) ? body : null;
}

export interface TypedDocument {
  number: string | null;
  /** `null` when nobody wrote it: it agrees with any type. */
  type: string | null;
}

/** Same document: types that agree and the same number, with or without its verification digit. */
export function sameDocument(a: TypedDocument, b: TypedDocument): boolean {
  if (a.type && b.type && a.type.toUpperCase() !== b.type.toUpperCase()) return false;
  const type = a.type ?? b.type;
  const [left, right] = [documentForms(a.number, type), documentForms(b.number, type)];
  return left.length > 0 && right.length > 0 && (left.includes(right[0]) || right.includes(left[0]));
}

// ─── One row against the records ────────────────────────────────────────────

export interface ExistingCandidate {
  id: number;
  label: string;
  /** Belongs to the store of the run (customers of another store: `false`). */
  here: boolean;
  /** Not archived. */
  active: boolean;
}

/** One key of the row and the records that carry it. */
export interface ExistingKey {
  by: ImportExistingMatchBy;
  field: string;
  /** As the person wrote it. */
  value: string;
  /** Taken from another field of the row: it is not the reason shown when the other one matches too. */
  derived?: boolean;
  candidates: readonly ExistingCandidate[];
}

export type ExistingNoun = 'producto' | 'cliente' | 'proveedor';

const BY_LABELS: Readonly<Record<ImportExistingMatchBy, string>> = {
  sku: 'SKU',
  barcode: 'código de barras',
  document: 'documento',
  email: 'correo',
  code: 'código',
  nit: 'NIT',
  name: 'nombre',
};

const KEYS_TO_WRITE: Readonly<Record<ExistingNoun, string>> = {
  producto: 'su SKU o su código de barras',
  cliente: 'su documento o su correo',
  proveedor: 'su código o su NIT',
};

/** The store's own record first, then the active one, then the oldest. */
export function bestCandidate(candidates: readonly ExistingCandidate[]): ExistingCandidate | undefined {
  return [...candidates].sort(
    (a, b) => Number(b.here) - Number(a.here) || Number(b.active) - Number(a.active) || a.id - b.id,
  )[0];
}

export function existingVerdict(
  key: Pick<ExistingKey, 'by' | 'field' | 'value'>,
  record: Pick<ExistingCandidate, 'id' | 'here' | 'active'>,
  /** The row itself matches nothing: it goes with the row of its product that does. */
  through?: 'product_row' | 'variant_row' | 'parent',
): ImportExistingVerdict {
  if (!record.here) {
    // Nothing of that customer leaves the server: no name, no id, no values.
    return {
      kind: 'skip',
      matched_by: IMPORT_MATCHED_OTHER_STORE,
      existing_id: null,
      issue: {
        field: key.field,
        code: IMPORT_EXISTING_CODES.otherStore,
        message: 'Ya existe en otra tienda de tu organización. Podrás agregarlo a esta tienda en la próxima versión.',
        severity: 'warning',
        match: { by: key.by, other_store: true },
      },
    };
  }
  const reason = `mismo ${BY_LABELS[key.by]} ${key.value}`;
  const why = {
    parent: `es una variante de un producto que ya tienes (${reason})`,
    product_row: `es una variante de un producto que ya tienes (${reason}, en la fila de su producto)`,
    variant_row: `otra fila de este mismo producto ya está en tu tienda (${reason})`,
  };
  const what = `Ya existe${record.active ? '' : ' y está archivado'}: ${through ? why[through] : reason}`;
  return {
    kind: 'skip',
    matched_by: key.by,
    existing_id: record.id,
    issue: {
      field: key.field,
      code: IMPORT_EXISTING_CODES.existing,
      message: `${what}. No se carga y el registro queda igual.`,
      severity: 'warning',
      match: { by: key.by, value: key.value },
    },
  };
}

export function conflictVerdict(field: string, message: string): ImportExistingVerdict {
  return { kind: 'error', issue: { field, code: IMPORT_EXISTING_CODES.conflict, message, severity: 'error' } };
}

export function possibleVerdict(
  noun: ExistingNoun,
  field: string,
  name: string,
  record: Pick<ExistingCandidate, 'id'>,
): ImportExistingVerdict {
  return {
    kind: 'skip',
    matched_by: 'name',
    existing_id: record.id,
    issue: {
      field,
      code: IMPORT_EXISTING_CODES.possible,
      message: `Posible repetido: ya hay un ${noun} con el mismo nombre. No se carga; escribe ${KEYS_TO_WRITE[noun]} para volver a revisarlo.`,
      severity: 'warning',
      match: { by: 'name', value: name },
    },
  };
}

/**
 * The record all the keys of the row agree on. Keys that belong to different
 * records are a row error: nobody can tell which one is right.
 */
export function matchByKeys(keys: readonly ExistingKey[]): { key: ExistingKey; record: ExistingCandidate } | 'conflict' | null {
  const hits = keys.filter((key) => key.candidates.length > 0);
  if (hits.length === 0) return null;
  const common = hits[0].candidates.filter((c) => hits.every((hit) => hit.candidates.some((x) => x.id === c.id)));
  const record = bestCandidate(common);
  if (!record) return 'conflict';
  return { key: hits.find((hit) => !hit.derived) ?? hits[0], record };
}

/** Verdict of a row that stands alone (customers, suppliers and products without variants). */
export function decideRow(input: {
  noun: ExistingNoun;
  keys: readonly ExistingKey[];
  name: { field: string; value: string } | null;
  homonyms: readonly ExistingCandidate[];
}): ImportExistingVerdict | null {
  const { noun, keys, name, homonyms } = input;
  const match = matchByKeys(keys);
  if (match === 'conflict') {
    const [first, second] = keys.filter((key) => key.candidates.length > 0);
    return conflictVerdict(
      second.field,
      `El ${BY_LABELS[first.by]} ${first.value} y el ${BY_LABELS[second.by]} ${second.value} son de registros distintos. Corrige uno de los dos.`,
    );
  }
  if (match) return existingVerdict(match.key, match.record);
  const homonym = bestCandidate(homonyms);
  if (!homonym || !name) return null;
  const own = keys.find((key) => !key.derived) ?? keys[0];
  if (!own) return possibleVerdict(noun, name.field, name.value, homonym);
  return {
    kind: 'warning',
    issue: {
      field: name.field,
      code: IMPORT_EXISTING_CODES.sameName,
      message: `Ya hay un ${noun} llamado «${name.value}». Se crea otro porque su ${BY_LABELS[own.by]} es distinto.`,
      severity: 'warning',
    },
  };
}

// ─── A product with its variants ────────────────────────────────────────────

export interface ProductGroupRow {
  id: number;
  keys: readonly ExistingKey[];
}

export interface ProductGroupInput {
  /** The product row first, then its variants. */
  rows: readonly ProductGroupRow[];
  name: { field: string; value: string } | null;
  homonyms: readonly ExistingCandidate[];
  /** The file only adds variants to this product of the store. */
  parent?: { sku: string; record: ExistingCandidate };
}

/**
 * A product and its variants stand or fall together: a new variant of a
 * product of the store counts as «Ya existe», and a product is never created
 * next to a variant that belongs to another one.
 */
export function decideProductGroup(group: ProductGroupInput): ImportExistingVerdicts {
  const out: ImportExistingVerdicts = new Map();
  const matches = new Map(group.rows.map((row) => [row.id, matchByKeys(row.keys)]));
  const head = group.rows[0];
  const headMatch = matches.get(head.id);
  const found = [...matches.values()].filter((m): m is { key: ExistingKey; record: ExistingCandidate } => !!m && m !== 'conflict');
  const owner = group.parent
    ? { key: { by: 'sku' as const, field: 'parent_sku', value: group.parent.sku }, record: group.parent.record }
    : headMatch && headMatch !== 'conflict'
      ? headMatch
      : headMatch !== 'conflict' && new Set(found.map((m) => m.record.id)).size === 1
        ? found[0]
        : null;

  if (!owner && found.length === 0 && ![...matches.values()].includes('conflict')) {
    const verdict = decideRow({ noun: 'producto', keys: head.keys, name: group.name, homonyms: group.homonyms });
    if (!verdict) return out;
    // A repeated name leaves the whole product out; the notice is of its row.
    for (const row of verdict.kind === 'skip' ? group.rows : [head]) out.set(row.id, verdict);
    return out;
  }

  for (const row of group.rows) {
    const match = matches.get(row.id);
    if (match === 'conflict') {
      out.set(row.id, decideRow({ noun: 'producto', keys: row.keys, name: null, homonyms: [] })!);
    } else if (match && (!owner || match.record.id === owner.record.id)) {
      out.set(row.id, existingVerdict(match.key, match.record));
    } else if (match) {
      out.set(
        row.id,
        conflictVerdict(
          match.key.field,
          `El ${BY_LABELS[match.key.by]} ${match.key.value} es de otro producto, distinto al de las demás filas de este. Corrígelo.`,
        ),
      );
    } else if (owner) {
      const through = group.parent ? 'parent' : owner === headMatch ? 'product_row' : 'variant_row';
      out.set(row.id, existingVerdict(owner.key, owner.record, through));
    } else if (found.length > 0 || headMatch === 'conflict') {
      out.set(row.id, conflictVerdict('sku', 'Las filas de este producto son de registros distintos. Corrige sus códigos.'));
    }
  }
  return out;
}

// ─── Homonyms inside the file (customers, R21-6 = A) ────────────────────────

export interface HomonymRow extends ImportHomonym {
  id: number;
  row_ref: string;
  row_number: number;
  /** Its table: the ones of a file go in the order the person sees them. */
  table_id: bigint;
  /** Name of its sheet, to point at a row of another one. */
  sheet: string | null;
}

/** «fila 5», and the sheet when it is another one. */
const rowOf = (other: HomonymRow, row: HomonymRow): string =>
  other.table_id === row.table_id
    ? `fila ${other.row_number}`
    : `fila ${other.row_number} de ${other.sheet ? `«${other.sheet}»` : 'otra hoja'}`;

/**
 * Rows of one file with the same name, in the order of its sheets and rows,
 * each against the previous ones that will be created. `rows` are only the rows that would be
 * created. Decided here once: the load never decides it again, so the result
 * does not depend on the page a row falls in.
 */
export function decideHomonyms(rows: readonly HomonymRow[]): ImportExistingVerdicts {
  const out: ImportExistingVerdicts = new Map();
  const created = new Map<string, HomonymRow[]>();
  for (const row of [...rows].sort((a, b) => Number(a.table_id - b.table_id) || a.row_number - b.row_number || a.id - b.id)) {
    const previous = [...new Set(row.names.flatMap((name) => created.get(name) ?? []))];
    if (!row.strong && previous.length > 0) {
      const same = previous.find((other) => !row.phone || !other.phone || row.phone === other.phone);
      if (same) {
        out.set(row.id, {
          kind: 'skip',
          matched_by: 'name',
          existing_id: null,
          issue: {
            field: 'first_name',
            code: IMPORT_EXISTING_CODES.possible,
            message: `Posible repetido de la ${rowOf(same, row)}: tiene el mismo nombre. No se carga; escribe su documento, su correo o un teléfono distinto para volver a revisarlo.`,
            severity: 'warning',
            match: { by: 'name', same_file_row: same.row_ref },
          },
        });
        continue;
      }
      out.set(row.id, {
        kind: 'warning',
        issue: {
          field: 'phone',
          code: IMPORT_EXISTING_CODES.sameNameInFile,
          message: `La ${rowOf(previous[0], row)} tiene el mismo nombre con otro teléfono: se crean las dos.`,
          severity: 'warning',
        },
      });
    }
    for (const name of row.names) created.set(name, [...(created.get(name) ?? []), row]);
  }
  return out;
}

// ─── What the file would change ─────────────────────────────────────────────

export type ChangeKind = 'text' | 'number' | 'phone' | 'boolean' | 'list';

const shown = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.length > 0 ? value.map(String).join(', ') : null;
  if (typeof value === 'boolean') return value ? 'Sí' : 'No';
  return String(value).trim() || null;
};

const comparable = (value: unknown, kind: ChangeKind): string => {
  const text = shown(value);
  if (text === null) return '';
  if (kind === 'number') return Number.isFinite(Number(text)) ? String(Number(text)) : text;
  if (kind === 'phone') return phoneKey(text) ?? '';
  if (kind === 'list') {
    return text
      .split(',')
      .map((item) => nameKey(item))
      .filter(Boolean)
      .sort()
      .join('|');
  }
  return text;
};

/** A cell the file fills and that says something else; an empty cell changes nothing. */
export function changeOf(field: string, before: unknown, after: unknown, kind: ChangeKind = 'text'): ImportExistingChange[] {
  if (shown(after) === null || comparable(before, kind) === comparable(after, kind)) return [];
  const show = (value: unknown) => (kind === 'number' && shown(value) !== null ? comparable(value, kind) : shown(value));
  return [{ field, before: show(before), after: show(after) }];
}

// ─── Notices of the row ─────────────────────────────────────────────────────

/** Notice of a key taken from another field (R21-4 = A). */
export function derivedIssue(field: string, message: string): ImportRowIssue {
  return { field, code: IMPORT_EXISTING_CODES.derived, message, severity: 'warning' };
}

/** The notices of a row that survive a new validation of it: the derived key. */
export function derivedIssues(errors: unknown): ImportRowIssue[] {
  return (Array.isArray(errors) ? (errors as ImportRowIssue[]) : []).filter((i) => i?.code === IMPORT_EXISTING_CODES.derived);
}
