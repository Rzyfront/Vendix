import { normalizeNit } from '@common/utils/nit.util';
import type {
  ImportRowIssue,
  ImportStagingRow,
} from '../../contracts/imports-contract';

/**
 * Document keys of the party targets (customers, suppliers, members) in the
 * universal importer (T0.4, S4 · S7).
 *
 * Matching and in-file duplicates compare canonical values:
 * - every document: trimmed, upper case, without dots, spaces or hyphens
 *   (`CustomersService.normalizeDocument`, the form customers are stored in;
 *   suppliers keep `tax_id` as typed, so their NIT is compared after
 *   canonicalizing the stored value too);
 * - NIT: the number WITHOUT its verification digit. A hyphen is the explicit
 *   number/DV boundary (`900.123.456-7` → `900123456` + `7`); without hyphen the
 *   whole value is the NIT and the DV comes from its own column
 *   (`CustomersService.splitNitAndDv`). A DV is never guessed by trimming a
 *   digit.
 */
export interface PartyDocumentFields {
  /** Field holding the document type (`CC`, `NIT`, …). */
  type: string;
  /** Field holding the document number. */
  number: string;
  /** Field holding the NIT verification digit. */
  dv: string;
  /** Field holding the person type (`NATURAL` / `JURIDICA`), if any. */
  personType?: string;
}

/**
 * Type of a document number that comes without type:
 * - `by_person_type`: NIT for a legal person, CC otherwise (customers writer);
 * - `nit_when_hyphenated`: NIT when it carries its DV (`900.123.456-7` or a DV
 *   column), else no type (suppliers keep the type optional);
 * - `none`: no type.
 */
export type UntypedDocumentRule = 'by_person_type' | 'nit_when_hyphenated' | 'none';

/** `900.123.456-7`: a number whose hyphen sets off a one-digit DV. */
const HYPHENATED_NIT = /^[\d.\s]+-\s*\d$/;

export interface CanonicalPartyDocument {
  type: string | null;
  number: string | null;
  dv: string | null;
  /** The DV written by the user does not match the DIAN modulo 11. */
  dvMismatch: boolean;
  /** DIAN DV of `number` (only for NIT). */
  expectedDv: string | null;
}

const text = (value: unknown): string =>
  value === null || value === undefined ? '' : String(value).trim();

/** Person type as the file writes it: «JURIDICA», «Jurídica» or «Persona jurídica» (Alegra, Siigo). */
export const partyPersonType = (value: unknown): 'JURIDICA' | 'NATURAL' | null => {
  const normalized = text(value)
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/^PERSONA\s+/, '');
  return normalized === 'JURIDICA' || normalized === 'NATURAL' ? normalized : null;
};

const isJuridica = (value: unknown): boolean => partyPersonType(value) === 'JURIDICA';

/** Canonical document of a row; `untyped` gives the type of a bare number. */
export function canonicalPartyDocument(
  data: Record<string, unknown>,
  fields: PartyDocumentFields,
  untyped: UntypedDocumentRule,
): CanonicalPartyDocument {
  const rawNumber = text(data[fields.number]);
  const rawDv = text(data[fields.dv]);
  let type = text(data[fields.type]).toUpperCase() || null;
  if (!type && rawNumber) {
    if (untyped === 'by_person_type') {
      type =
        fields.personType && isJuridica(data[fields.personType]) ? 'NIT' : 'CC';
    } else if (
      untyped === 'nit_when_hyphenated' &&
      (HYPHENATED_NIT.test(rawNumber) || /^\d$/.test(rawDv))
    ) {
      type = 'NIT';
    }
  }
  if (!rawNumber) {
    return {
      type,
      number: null,
      dv: rawDv || null,
      dvMismatch: false,
      expectedDv: null,
    };
  }

  if (type === 'NIT') {
    const cleanNumber = rawNumber.replace(/[\s.]/g, '');
    const nitInput = cleanNumber.includes('-')
      ? cleanNumber
      : cleanNumber + (rawDv ? `-${rawDv}` : '');
    const nit = normalizeNit(nitInput);
    const inlineConflict =
      cleanNumber.includes('-') &&
      !!rawDv &&
      nit.provided_dv !== null &&
      nit.provided_dv !== rawDv;
    return {
      type,
      number: nit.number || null,
      dv: nit.provided_dv ?? (rawDv || null),
      dvMismatch:
        inlineConflict || (nit.provided_dv !== null && nit.dv_mismatch),
      expectedDv: nit.dv || null,
    };
  }

  return {
    type,
    number: rawNumber.toUpperCase().replace(/[\s\-.]/g, '') || null,
    dv: rawDv || null,
    dvMismatch: false,
    expectedDv: null,
  };
}

/**
 * Copy of `row` whose document fields hold the canonical values, so the base
 * adapter matches `900.123.456-7` against the stored `900123456`. The staging
 * row itself is never mutated.
 */
export function withCanonicalDocument(
  row: ImportStagingRow,
  fields: PartyDocumentFields,
  untyped: UntypedDocumentRule,
): ImportStagingRow {
  const doc = canonicalPartyDocument(row.data, fields, untyped);
  const data: Record<string, unknown> = { ...row.data };
  if (doc.number !== null) data[fields.number] = doc.number;
  if (doc.type !== null && doc.number !== null) data[fields.type] = doc.type;
  if (doc.dv !== null) data[fields.dv] = doc.dv;
  return { ...row, data };
}

/**
 * Issues of the DV: it must be one digit, and for a NIT it must agree with
 * the DIAN modulo 11.
 */
export function nitDvIssues(
  row: ImportStagingRow,
  fields: PartyDocumentFields,
  untyped: UntypedDocumentRule,
): ImportRowIssue[] {
  const rawDv = text(row.data[fields.dv]);
  if (rawDv && !/^\d$/.test(rawDv)) {
    return [
      {
        field: fields.dv,
        code: 'invalid_dv',
        message: `El dígito de verificación «${rawDv}» debe ser un solo número del 0 al 9.`,
        severity: 'error',
      },
    ];
  }
  const doc = canonicalPartyDocument(row.data, fields, untyped);
  if (!doc.dvMismatch) return [];
  return [
    {
      field: fields.dv,
      code: 'nit_dv_mismatch',
      message: `El dígito de verificación «${doc.dv ?? ''}» no corresponde al NIT «${doc.number ?? ''}»: el módulo 11 de la DIAN da «${doc.expectedDv ?? ''}».`,
      severity: 'error',
      suggestion: doc.expectedDv ?? undefined,
    },
  ];
}

export const isEmptyValue = (value: unknown): boolean => text(value) === '';

export { isJuridica as isJuridicaPersonType };
