/**
 * Authoring format of the source-system profiles (D19, §3.3 «Perfiles de
 * sistemas de origen», u2-12). One versioned file per system and export
 * layout (`profiles/<system>.<version>.ts`) declares its sheets with the
 * header → field mapping AND the semantic type of each column (dates, money,
 * NIT with DV, PUC codes…).
 *
 * `compileSourceProfile` turns a definition into the `SourceProfile` that
 * `ImportSourceProfileRegistry.registerSourceProfile` (u2-02) stores: the
 * mapping and the export formats (`date_order`, `decimal_separator`), which
 * R turns into `format` ops for the ambiguous columns.
 *
 * The semantic type per column stays here, read with
 * `sourceProfileColumnHints`; `sourceProfileColumnSemantics` turns them into
 * `NormalizeInput.column_semantics`, so the normalizer reads those columns
 * with the declared type instead of inferring it (value-typed columns only;
 * names, phones and e-mails keep the inference that marks them personal).
 *
 * Columns the profile knows but the target has no field for («Handle»,
 * «Token», «Nivel», «Unidad de medida DIAN»…) are declared without `field`
 * and listed by `sourceProfileUnmappedHeaders`. They compile to
 * `IMPORT_IGNORE_COLUMN`: R settles them as «No importar esta columna», so a
 * recognised export costs 0 AI calls and opens no «Elige tú» card. Columns
 * the profile does not know go on to C/K.
 * Pure data: no AI, no I/O, no business writes.
 */
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import type {
  ImportDeferredKind,
  ImportTargetKey,
  ImportUnsupportedKind,
  MovementKind,
} from '../../contracts/imports-contract';
import {
  IMPORT_SEMANTIC_TYPES,
  type ImportDateOrder,
  type ImportDocumentKind,
  type ImportSemanticType,
} from '../../normalize/normalize.types';
import type { SourceProfile, SourceProfileSheet } from '../cascade/source-profiles';
import { IMPORT_IGNORE_COLUMN } from '../cascade/target-labels';

/** One column of an export the profile knows. */
export interface SourceProfileColumnDefinition {
  /** Header as the system writes it (compared with `headerKey`). */
  header: string;
  /** Field of the sheet's target. Unset: a column the target has no field for. */
  field?: string;
  /** How the normalizer must read it (u1-05 semantic type). */
  semantic: ImportSemanticType;
  /** `document` columns: which document the system writes there. */
  document_kind?: Exclude<ImportDocumentKind, 'mixed'>;
  /** Without a field: header whose field it takes when that column comes empty («Celular» for «Teléfono 1»). */
  stands_in_for?: string;
}

/** One sheet (or CSV) of an export. */
export interface SourceProfileSheetDefinition {
  /** Short Spanish name of the export («Productos», «Balance de prueba»). */
  name: string;
  target?: ImportTargetKey;
  deferred?: ImportDeferredKind;
  unsupported?: ImportUnsupportedKind;
  movement?: MovementKind;
  /** Headers that must ALL be present: the signature of this export. */
  required_headers: readonly string[];
  /** At least one of these must also be present, when given. */
  any_headers?: readonly string[];
  sheet_names?: readonly RegExp[];
  columns: readonly SourceProfileColumnDefinition[];
}

export interface SourceProfileDefinition {
  /** `import_tables.source_system` (≤ 32 chars, `[a-z0-9_]`). */
  system: string;
  /** Layout version, e.g. «nube-2024». Two layouts of a system are two files. */
  version: string;
  /** «Detectado: exportación de <label> · <módulo>». */
  label: string;
  /** Formats of every export of this version (applied as rule `format` ops). */
  formats: {
    date_order: ImportDateOrder;
    decimal_separator: ',' | '.';
  };
  /** Where the layout was taken from (public documentation, client file with permission). */
  source: string;
  sheets: readonly SourceProfileSheetDefinition[];
}

/** What the profile says about one column of a matched table. */
export interface SourceProfileColumnHint {
  field: string | null;
  semantic: ImportSemanticType;
  document_kind?: Exclude<ImportDocumentKind, 'mixed'>;
  /** `date` columns: the order the system writes. */
  date_order?: ImportDateOrder;
  /** numeric columns: the decimal separator the system writes. */
  decimal_separator?: ',' | '.';
}

const NUMERIC_SEMANTICS: ReadonlySet<ImportSemanticType> = new Set([
  'money',
  'number',
  'integer',
  'percent',
  'quantity',
]);

/** Order-free key of a signature (`required_headers` by `headerKey`). */
export function sourceProfileSignatureKey(headers: readonly string[]): string {
  return headers.map((h) => headerKey(h)).sort().join('|');
}

/** Problems of a definition beyond the registry's own checks (fail at boot). */
export function definitionProblems(definition: SourceProfileDefinition): string[] {
  const problems: string[] = [];
  if (!definition.source?.trim()) problems.push('source is required');
  const signatures = new Map<string, number>();
  for (const [i, sheet] of definition.sheets.entries()) {
    if (!sheet.name?.trim()) problems.push(`sheet ${i}: name is required`);
    // Two sheets with one signature: the match (and `sourceProfileDefinitionOf`)
    // could not tell them apart.
    const signature = sourceProfileSignatureKey(sheet.required_headers);
    const twin = signatures.get(signature);
    if (twin !== undefined) problems.push(`sheet ${i}: same required_headers as sheet ${twin}`);
    else signatures.set(signature, i);
    const keys = new Set<string>();
    const fields = new Set<string>();
    for (const column of sheet.columns) {
      const key = headerKey(column.header);
      if (keys.has(key)) problems.push(`sheet ${i}: header "${column.header}" repeated`);
      keys.add(key);
      if (column.field) {
        if (fields.has(column.field)) problems.push(`sheet ${i}: field "${column.field}" mapped twice`);
        fields.add(column.field);
      }
      if (!(IMPORT_SEMANTIC_TYPES as readonly string[]).includes(column.semantic))
        problems.push(`sheet ${i}: unknown semantic "${column.semantic}"`);
      if (column.document_kind && column.semantic !== 'document')
        problems.push(`sheet ${i}: document_kind on a non-document column "${column.header}"`);
    }
    for (const column of sheet.columns) {
      if (!column.stands_in_for) continue;
      const main = sheet.columns.find((c) => headerKey(c.header) === headerKey(column.stands_in_for!));
      if (column.field || !main?.field)
        problems.push(`sheet ${i}: "${column.header}" cannot stand in for "${column.stands_in_for}"`);
    }
    for (const header of [...sheet.required_headers, ...(sheet.any_headers ?? [])]) {
      if (!keys.has(headerKey(header)))
        problems.push(`sheet ${i}: signature header "${header}" is not a declared column`);
    }
  }
  return problems;
}

/**
 * Headers the sheet declares without a field: known columns Vendix does not
 * store. `compileSourceProfile` passes them to the registry as
 * `IMPORT_IGNORE_COLUMN`, so R settles them as «No importar esta columna».
 */
export function sourceProfileUnmappedHeaders(sheet: SourceProfileSheetDefinition): string[] {
  return sheet.columns.filter((c) => !c.field).map((c) => c.header);
}

/** The registry form of a definition (u2-02 `SourceProfile`). */
export function compileSourceProfile(definition: SourceProfileDefinition): SourceProfile {
  const problems = definitionProblems(definition);
  if (problems.length > 0) {
    throw new Error(`Source profile "${definition.system}@${definition.version}": ${problems.join('; ')}`);
  }
  return {
    system: definition.system,
    version: definition.version,
    label: definition.label,
    sheets: definition.sheets.map(
      (sheet): SourceProfileSheet => ({
        ...(sheet.target ? { target: sheet.target } : {}),
        ...(sheet.deferred ? { deferred: sheet.deferred } : {}),
        ...(sheet.unsupported ? { unsupported: sheet.unsupported } : {}),
        ...(sheet.movement ? { movement: sheet.movement } : {}),
        required_headers: [...sheet.required_headers],
        ...(sheet.any_headers ? { any_headers: [...sheet.any_headers] } : {}),
        ...(sheet.sheet_names ? { sheet_names: [...sheet.sheet_names] } : {}),
        // Known columns without a field are settled by R as «No importar».
        columns: Object.fromEntries(
          sheet.columns.map((c) => [c.header, c.field ?? IMPORT_IGNORE_COLUMN]),
        ),
        ...(sheet.columns.some((c) => c.stands_in_for)
          ? { stand_ins: Object.fromEntries(sheet.columns.flatMap((c) => (c.stands_in_for ? [[c.header, c.stands_in_for]] : []))) }
          : {}),
        formats: { ...definition.formats },
      }),
    ),
  };
}

/**
 * Semantic type per column of a table a profile sheet recognised (read by
 * `sourceProfileColumnSemantics`, see the file header): what the normalizer of u1-05
 * must read in each column (dates in the system's order,
 * money with its decimal separator, NIT with DV, PUC codes as text). Columns
 * the profile does not declare are absent (they go on to C/K).
 */
export function sourceProfileColumnHints(
  definition: SourceProfileDefinition,
  sheet: SourceProfileSheetDefinition,
  headers: readonly string[],
): Map<number, SourceProfileColumnHint> {
  const byKey = new Map(sheet.columns.map((c) => [headerKey(c.header), c]));
  const hints = new Map<number, SourceProfileColumnHint>();
  headers.forEach((header, index) => {
    const column = byKey.get(headerKey(header));
    if (!column) return;
    hints.set(index, {
      field: column.field ?? null,
      semantic: column.semantic,
      ...(column.document_kind ? { document_kind: column.document_kind } : {}),
      ...(column.semantic === 'date' ? { date_order: definition.formats.date_order } : {}),
      ...(NUMERIC_SEMANTICS.has(column.semantic)
        ? { decimal_separator: definition.formats.decimal_separator }
        : {}),
    });
  });
  return hints;
}
