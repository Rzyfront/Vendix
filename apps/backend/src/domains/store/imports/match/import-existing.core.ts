import { computeNitDv } from '@common/utils/nit.util';
import { IMPORT_ENABLED_SCOPE } from '../contracts/import-decisions';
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
export const COMPANY_NIT = /^[89]\d{8}$/;
/** `79.123.456-1`: the hyphen sets off the verification digit. */
const HYPHENATED_NIT = /^([\d.\s]+)-\s*(\d)$/;

const isNit = (type: string | null): boolean => type?.toUpperCase() === 'NIT';
/** The NIT of a person is its cédula plus a verification digit: both types name the same number. */
const isNitOrCedula = (type: string | null): boolean => isNit(type) || type?.toUpperCase() === 'CC';

/**
 * Digits before the hyphen of `79.123.456-1`; `null` when it is not a NIT with
 * its verification digit. A cédula written that way needs the right digit.
 */
export function nitBeforeHyphen(value: unknown, type: string | null): string | null {
  const [, head, dv] = HYPHENATED_NIT.exec(plain(value)) ?? [];
  const digits = (head ?? '').replace(/\D/g, '');
  if (!digits || (type !== null && !isNitOrCedula(type))) return null;
  return type === null || isNit(type) || computeNitDv(digits) === dv ? digits : null;
}

/** Document to compare: without separators, nor the verification digit its hyphen sets off. */
export const documentNumber = ({ number, type }: TypedDocument): string | null =>
  nitBeforeHyphen(number, type) ?? documentKey(number);

/**
 * Ways the document may be stored, to look for it: as is and, unless it is of
 * another type, with its verification digit glued (`791234561`) or without it.
 * It is wider than the rule: {@link sameDocument} decides.
 */
export function documentForms(document: TypedDocument): string[] {
  const number = documentNumber(document);
  if (!number) return [];
  const { type } = document;
  if ((type !== null && !isNitOrCedula(type)) || !/^\d{5,}$/.test(number)) return [number];
  const body = number.slice(0, -1);
  return [number, `${number}${computeNitDv(number)}`, ...(computeNitDv(body) === number.slice(-1) ? [body] : [])];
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

/**
 * Same document: types that agree and the same number, with or without its
 * verification digit. A glued digit only counts on a NIT, or on a company
 * number without a type: a cédula never loses its last digit.
 */
export function sameDocument(a: TypedDocument, b: TypedDocument): boolean {
  if (a.type && b.type && a.type.toUpperCase() !== b.type.toUpperCase() && !(isNitOrCedula(a.type) && isNitOrCedula(b.type))) return false;
  const [left, right] = [documentNumber(a), documentNumber(b)];
  if (!left || !right) return false;
  if (left === right) return true;
  const [bare, glued] = left.length < right.length ? [{ ...a, number: left }, { ...b, number: right }] : [{ ...b, number: right }, { ...a, number: left }];
  if (!/^\d{5,}$/.test(bare.number) || glued.number !== `${bare.number}${computeNitDv(bare.number)}`) return false;
  if (bare.type !== null && !isNitOrCedula(bare.type)) return false;
  return isNit(glued.type) || (glued.type === null && (isNit(bare.type) || COMPANY_NIT.test(bare.number)));
}

// ─── One row against the records ────────────────────────────────────────────

export interface ExistingCandidate {
  id: number;
  label: string;
  /** Belongs to the store of the run (customers of another store: `false`). */
  here: boolean;
  /** Not archived. */
  active: boolean;
  /** Archived by the undo of an import: choosing to update it brings it back. */
  undone?: boolean;
  /** Seen by the store, but the module of its data does not let it edit it: a supplier shared by the organization. */
  shared?: true;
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

/** Where that key is written. */
const OWN_KEY_FIELD: Readonly<Record<ExistingNoun, string>> = { producto: 'sku', cliente: 'document_number', proveedor: 'code' };

const KEYS_TO_WRITE: Readonly<Record<ExistingNoun, string>> = {
  producto: 'su SKU o su código de barras',
  cliente: 'su documento o su correo',
  proveedor: 'su código o su NIT',
};

const archivedOf = (record: Pick<ExistingCandidate, 'active' | 'undone'>): { archived?: 'import' | 'person' } =>
  record.active ? {} : { archived: record.undone ? 'import' : 'person' };

/** What a customer of another store can do here depends on what the scope lets choose. */
const otherStoreMessage = (active: boolean): string =>
  `Ya existe${active ? '' : ' y está archivado'} en otra tienda de tu organización. ${
    IMPORT_ENABLED_SCOPE.existing_choices.includes('update')
      ? active
        ? 'Elige «Actualizar» para agregarlo a esta tienda, sin cambiar sus datos.'
        : 'Elige «Actualizar» para reactivarlo y agregarlo a esta tienda, sin cambiar sus datos. También volverá a verse activo en la otra.'
      : 'Podrás agregarlo a esta tienda en la próxima versión.'
  }`;

/** Why a record the store sees is not changed from it. */
export const SHARED_RECORD = 'Desde esta tienda no se puede cambiar.';

/** The store's own record first, then the active one, then the oldest. */
export function bestCandidate(candidates: readonly ExistingCandidate[]): ExistingCandidate | undefined {
  return [...candidates].sort(
    (a, b) => Number(b.here) - Number(a.here) || Number(!!a.shared) - Number(!!b.shared) || Number(b.active) - Number(a.active) || a.id - b.id,
  )[0];
}

export function existingVerdict(
  key: Pick<ExistingKey, 'by' | 'field' | 'value'>,
  record: Pick<ExistingCandidate, 'id' | 'here' | 'active' | 'undone' | 'shared'>,
  /** The row itself matches nothing: it goes with the row of its product that does. */
  through?: 'product_row' | 'variant_row' | 'parent',
): ImportExistingVerdict {
  if (!record.here) {
    // Nothing of that customer leaves the server: no name, no id, no values.
    return {
      kind: 'skip',
      matched_by: IMPORT_MATCHED_OTHER_STORE,
      existing_id: null,
      ...archivedOf(record),
      issue: {
        field: key.field,
        code: IMPORT_EXISTING_CODES.otherStore,
        message: otherStoreMessage(record.active),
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
    ...archivedOf(record),
    ...(through && through !== 'parent' ? { through } : {}),
    issue: {
      field: key.field,
      code: IMPORT_EXISTING_CODES.existing,
      message: `${what}. No se carga y el registro queda igual.${record.shared ? ` ${SHARED_RECORD}` : ''}`,
      severity: 'warning',
      match: { by: key.by, value: key.value, ...(record.shared ? { shared: true as const } : {}) },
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
  record: Pick<ExistingCandidate, 'id'> & Partial<Pick<ExistingCandidate, 'active' | 'undone' | 'shared'>>,
): ImportExistingVerdict {
  return {
    kind: 'skip',
    matched_by: 'name',
    existing_id: record.id,
    ...archivedOf({ active: record.active ?? true, undone: record.undone }),
    separate: { field: OWN_KEY_FIELD[noun], ask: KEYS_TO_WRITE[noun] },
    issue: {
      field,
      code: IMPORT_EXISTING_CODES.possible,
      message: `Posible repetido: ya hay un ${noun} con el mismo nombre. No se carga; escribe ${KEYS_TO_WRITE[noun]} para volver a revisarlo.${record.shared ? ` ${SHARED_RECORD}` : ''}`,
      severity: 'warning',
      match: { by: 'name', value: name, ...(record.shared ? { shared: true as const } : {}) },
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
  const conflict = [...matches.values()].includes('conflict');
  const found = [...matches.values()].filter((m): m is { key: ExistingKey; record: ExistingCandidate } => !!m && m !== 'conflict');
  const owner = group.parent
    ? { key: { by: 'sku' as const, field: 'parent_sku', value: group.parent.sku }, record: group.parent.record }
    : headMatch && headMatch !== 'conflict'
      ? headMatch
      : headMatch !== 'conflict' && new Set(found.map((m) => m.record.id)).size === 1
        ? found[0]
        : null;

  if (!owner && found.length === 0 && !conflict) {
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
    } else if (found.length > 0 || conflict) {
      // Also when only a variant has the two keys: the product is not created without it.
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
  /** Name of its file, to point at a row of another file. */
  file?: string | null;
}

/** «fila 5», its sheet when it is another one, and its file when it is another file. */
const rowOf = (other: HomonymRow, row: HomonymRow): string => {
  const at = `fila ${other.row_number}`;
  if (other.table_id === row.table_id) return at;
  if (other.file && other.file !== row.file) {
    const sheet = other.sheet && !/\.(csv|tsv|txt)$/i.test(other.file) && !other.sheet.includes(other.file) ? `, hoja «${other.sheet}»` : '';
    return `${at} del archivo «${other.file}»${sheet}`;
  }
  return `${at} de ${other.sheet ? `«${other.sheet}»` : 'otra hoja'}`;
};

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
          separate: { field: 'document_number', ask: 'su documento o su correo' },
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
    for (const name of row.names) {
      const list = created.get(name);
      if (list) list.push(row);
      else created.set(name, [row]);
    }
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

/**
 * A cell the file fills and that says something else. An empty cell changes
 * nothing, unless it `clears` the field («Reemplazar»).
 */
export function changeOf(field: string, before: unknown, after: unknown, kind: ChangeKind = 'text', clears = false): ImportExistingChange[] {
  if ((shown(after) === null && !clears) || comparable(before, kind) === comparable(after, kind)) return [];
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
