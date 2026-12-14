/**
 * Catalog of the source-system profiles (D19, §3.3, u2-12): the versioned
 * definitions of `profiles/` registered on the R level through
 * `registerSourceProfile` of u2-02, without touching `classify/cascade/`.
 *
 * Adding a system or a new export layout is ONE new file in `profiles/` plus
 * its line in `IMPORT_SOURCE_PROFILE_DEFINITIONS`; the cascade stays as is.
 */
import { Injectable, OnModuleInit } from '@nestjs/common';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import type { ImportTargetKey } from '../../contracts/imports-contract';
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
    const signature = (headers: readonly string[]) => headers.map((h) => headerKey(h)).join('|');
    const wanted = signature(match.sheet.required_headers);
    index = definition.sheets.findIndex((s) => signature(s.required_headers) === wanted);
  }
  const sheet = index >= 0 ? definition.sheets[index] : undefined;
  return sheet ? { definition, sheet } : null;
}

/**
 * Semantic type per column of a recognised table (what the normalizer must
 * read in each column the profile knows). Empty when no built-in profile
 * recognises the headers. Published contract with no production consumer
 * yet: wiring it needs a per-column type input in `TableNormalizer` (u1-05)
 * and the call in the analysis lane (u2-03/u2-04); see the u2-12 BLOQUEO.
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
 * Goes in the module that provides `IMPORT_CASCADE_PROVIDERS` (the analysis
 * lane, u2-03), next to them. Without it the registry stays empty in
 * production and R recognises no export (pending, u2-12 report).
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
