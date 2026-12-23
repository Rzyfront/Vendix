/**
 * Catalog of the source-system profiles (D19, §3.3, u2-12): the versioned
 * definitions of `profiles/` registered on the R level through
 * `registerSourceProfile` of u2-02. The only cascade change it needed is that
 * R accepts `IMPORT_IGNORE_COLUMN` from a profile («No importar esta
 * columna» for a known column without a Vendix field).
 *
 * Adding a system or a new export layout is ONE new file in `profiles/` plus
 * its line in `IMPORT_SOURCE_PROFILE_DEFINITIONS`; the cascade stays as is.
 */
import { Injectable, OnModuleInit } from '@nestjs/common';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import type { ImportTargetKey } from '../../contracts/imports-contract';
import type { ImportSemanticType, NormalizeDeclaredColumn } from '../../normalize/normalize.types';
import {
  ImportSourceProfileRegistry,
  type SourceProfileMatch,
} from '../cascade/source-profiles';
import { IMPORT_TARGET_LABELS } from '../cascade/target-labels';
import { ALEGRA_2024 } from './profiles/alegra.2024';
import { LOGGRO_2024 } from './profiles/loggro.2024';
import { SHOPIFY_2024 } from './profiles/shopify.2024';
import { SIIGO_NUBE_2024 } from './profiles/siigo.nube-2024';
import { SIIGO_PYME_8 } from './profiles/siigo.pyme-8';
import { SQUARE_2024 } from './profiles/square.2024';
import { WOOCOMMERCE_9 } from './profiles/woocommerce.9';
import { WORLD_OFFICE_2023 } from './profiles/world-office.2023';
import {
  compileSourceProfile,
  sourceProfileColumnHints,
  sourceProfileSignatureKey,
  type SourceProfileColumnHint,
  type SourceProfileDefinition,
  type SourceProfileSheetDefinition,
} from './source-profile-definition';

/** Every built-in profile, one entry per system and export layout. */
export const IMPORT_SOURCE_PROFILE_DEFINITIONS: readonly SourceProfileDefinition[] = [
  SIIGO_NUBE_2024,
  SIIGO_PYME_8,
  ALEGRA_2024,
  WORLD_OFFICE_2023,
  LOGGRO_2024,
  SHOPIFY_2024,
  WOOCOMMERCE_9,
  SQUARE_2024,
];

/** Registers the given definitions (all the built-in ones by default). */
export function registerSourceProfiles(
  registry: ImportSourceProfileRegistry,
  definitions: readonly SourceProfileDefinition[] = IMPORT_SOURCE_PROFILE_DEFINITIONS,
): void {
  const seen = new Set<string>();
  for (const definition of definitions) {
    const id = `${definition.system}@${definition.version}`;
    // The registry replaces a repeated id: two files with the same id would
    // silently hide one of them, so that fails at boot.
    if (seen.has(id)) throw new Error(`Source profile "${id}" is defined twice`);
    seen.add(id);
    registry.registerSourceProfile(compileSourceProfile(definition));
  }
}

/** The definition and sheet behind a registry match (`null` for foreign profiles). */
export function sourceProfileDefinitionOf(
  match: Pick<SourceProfileMatch, 'profile' | 'sheet'>,
  definitions: readonly SourceProfileDefinition[] = IMPORT_SOURCE_PROFILE_DEFINITIONS,
): { definition: SourceProfileDefinition; sheet: SourceProfileSheetDefinition } | null {
  const definition = definitions.find(
    (d) => d.system === match.profile.system && d.version === match.profile.version,
  );
  if (!definition) return null;
  // Same object when the registry holds the compiled profile; otherwise the
  // sheet with the same signature (a profile compiled again from the file).
  let index = match.profile.sheets.indexOf(match.sheet);
  if (index < 0) {
    const wanted = sourceProfileSignatureKey(match.sheet.required_headers);
    index = definition.sheets.findIndex((s) => sourceProfileSignatureKey(s.required_headers) === wanted);
  }
  const sheet = index >= 0 ? definition.sheets[index] : undefined;
  return sheet ? { definition, sheet } : null;
}

/**
 * Semantic type per column of a recognised table (what the normalizer must
 * read in each column the profile knows), by column index. Empty when no
 * built-in profile recognises the headers.
 */
export function sourceProfileHintsFor(
  registry: ImportSourceProfileRegistry,
  headers: readonly string[],
  sheetName?: string,
): Map<number, SourceProfileColumnHint> {
  const match = registry.match(headers, sheetName);
  const found = match ? sourceProfileDefinitionOf(match) : null;
  return found ? sourceProfileColumnHints(found.definition, found.sheet, headers) : new Map();
}

/** Value-typed columns whose declared type the normalizer takes as is. */
const DECLARED_TO_NORMALIZER: ReadonlySet<ImportSemanticType> = new Set<ImportSemanticType>([
  'document',
  'account_code',
  'sku',
  'barcode',
  'date',
  'money',
  'number',
  'integer',
  'percent',
  'quantity',
]);

/**
 * `NormalizeInput.column_semantics` for a recognised table: the declared type
 * (NIT with DV, PUC code as text, date order, decimal separator) of each
 * value-typed column the profile knows, keyed by `headerKey`. The analysis
 * lane passes it to `TableNormalizer` (u1-05) once the headers of a sheet are
 * known; then a NIT under «Código tercero» or a PUC code that looks like an
 * integer is read as the profile says, not as inferred. Names, phones and
 * e-mails are left to the inference (it marks them personal for masking, D8).
 * Empty when no built-in profile recognises the headers.
 */
export function sourceProfileColumnSemantics(
  registry: ImportSourceProfileRegistry,
  headers: readonly string[],
  sheetName?: string,
): Record<string, NormalizeDeclaredColumn> {
  const out: Record<string, NormalizeDeclaredColumn> = {};
  for (const [index, hint] of sourceProfileHintsFor(registry, headers, sheetName)) {
    if (!DECLARED_TO_NORMALIZER.has(hint.semantic)) continue;
    out[headerKey(headers[index])] = {
      semantic: hint.semantic,
      ...(hint.document_kind ? { document_kind: hint.document_kind } : {}),
      ...(hint.date_order ? { date_order: hint.date_order } : {}),
      ...(hint.decimal_separator ? { decimal_separator: hint.decimal_separator } : {}),
    };
  }
  return out;
}

/**
 * Copy of the `imports.notice.source_system_detected` notice (§14.9):
 * «Detectado: exportación de Siigo · Productos». The cascade stores the key
 * with `{ system, target }`; this is the one place that renders it in the
 * backend (Vex, reports), so the wording stays the same everywhere.
 */
export function sourceSystemDetectedText(params: { system: string; target: string }): string {
  return `Detectado: exportación de ${params.system} · ${params.target}`;
}

/** Same copy from a profile label and a target key. */
export function sourceSystemDetectedTextFor(label: string, target: ImportTargetKey): string {
  return sourceSystemDetectedText({ system: label, target: IMPORT_TARGET_LABELS[target] });
}

/**
 * Fills `ImportSourceProfileRegistry` with the built-in profiles at boot.
 *
 * HANDOFF to whoever mounts `IMPORT_CASCADE_PROVIDERS` (the analysis lane,
 * u2-03 / u2-04): nothing is wired in production by this unit.
 * 1. Add `IMPORT_SOURCE_PROFILE_PROVIDERS` next to `IMPORT_CASCADE_PROVIDERS`;
 *    without it the registry stays empty and R recognises no export.
 * 2. Declared types need the headers, which the normalizer finds itself
 *    (exports carry title rows): normalize once, take
 *    `columns.map((c) => c.header)`, call `sourceProfileColumnSemantics`
 *    and, when it is not empty, normalize again with `column_semantics`
 *    (`declaredInput` in `source-profile-cascade.spec.ts` is that path).
 *    Without step 2 the inference still reads the columns and R emits the
 *    profile's `format` ops for the ambiguous ones.
 */
@Injectable()
export class ImportSourceProfileCatalog implements OnModuleInit {
  constructor(private readonly registry: ImportSourceProfileRegistry) {}

  onModuleInit(): void {
    registerSourceProfiles(this.registry);
  }
}

/** Providers of this catalog: add them next to `IMPORT_CASCADE_PROVIDERS`. */
export const IMPORT_SOURCE_PROFILE_PROVIDERS = [ImportSourceProfileCatalog];
