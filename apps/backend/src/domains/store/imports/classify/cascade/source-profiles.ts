import { Injectable } from '@nestjs/common';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import {
  IMPORT_TARGET_KEYS,
  isImportDeferredKind,
  isImportUnsupportedKind,
  type ImportDeferredKind,
  type ImportTargetKey,
  type ImportUnsupportedKind,
  type MovementKind,
} from '../../contracts/imports-contract';

/**
 * Source-system profiles of the R level (D19, §3.3 «Perfiles de sistemas de
 * origen»). u2-12 fills this registry with one versioned profile per system
 * (Siigo, Alegra, World Office, Loggro, Shopify…) through
 * `registerSourceProfile`, from its own module. A recognised sheet is
 * decided without AI; a column the profile knows without a Vendix field maps
 * to `IMPORT_IGNORE_COLUMN` («No importar», by rule); the columns the profile
 * does not know go on to C/K (and to U without AI, D20).
 */

/** How one sheet of an export is recognised and mapped. */
export interface SourceProfileSheet {
  /** What the sheet holds: a target, or data the importer defers / does not import. */
  target?: ImportTargetKey;
  deferred?: ImportDeferredKind;
  unsupported?: ImportUnsupportedKind;
  /** Movement the export implies (e.g. `initial_stock` for a stock report). */
  movement?: MovementKind;
  /** Headers that must ALL be present (compared with `headerKey`). */
  required_headers: readonly string[];
  /** At least one of these must be present too, when given. */
  any_headers?: readonly string[];
  /** Sheet name patterns, when the export names its sheets. */
  sheet_names?: readonly RegExp[];
  /**
   * Header → field of the target (compared with `headerKey`). A column the
   * profile knows but the target has no field for maps to
   * `IMPORT_IGNORE_COLUMN`: R settles it as «No importar esta columna».
   */
  columns?: Readonly<Record<string, string>>;
  /** Column → the one it replaces when that one comes empty in the whole table (compared with `headerKey`). */
  stand_ins?: Readonly<Record<string, string>>;
  /** Formats of the export, applied as rule `format` ops (never AI). */
  formats?: {
    date_order?: 'dmy' | 'mdy' | 'ymd';
    decimal_separator?: ',' | '.';
  };
}

export interface SourceProfile {
  /** Stable id stored in `import_tables.source_system` (≤ 32 chars). */
  system: string;
  /** Version of the export layout, e.g. «2024.1». */
  version: string;
  /** Readable name for «Detectado: exportación de <label> · <módulo>». */
  label: string;
  sheets: readonly SourceProfileSheet[];
}

/** A profile sheet that matched a table. */
export interface SourceProfileMatch {
  profile: SourceProfile;
  sheet: SourceProfileSheet;
  /** Column index → field, for the columns the profile knows. */
  columns: Map<number, string>;
}

function problemsOf(profile: SourceProfile): string[] {
  const problems: string[] = [];
  if (!profile || typeof profile.system !== 'string' || !/^[a-z0-9_]{1,32}$/.test(profile.system))
    problems.push('system must match /^[a-z0-9_]{1,32}$/');
  if (!profile?.label?.trim()) problems.push('label is required');
  if (!profile?.version?.trim()) problems.push('version is required');
  if (!Array.isArray(profile?.sheets) || profile.sheets.length === 0)
    problems.push('at least one sheet');
  for (const [i, sheet] of (profile?.sheets ?? []).entries()) {
    const outcomes = [sheet.target, sheet.deferred, sheet.unsupported].filter(Boolean);
    if (outcomes.length !== 1)
      problems.push(`sheet ${i}: exactly one of target, deferred, unsupported`);
    if (sheet.target && !(IMPORT_TARGET_KEYS as readonly string[]).includes(sheet.target))
      problems.push(`sheet ${i}: unknown target "${sheet.target}"`);
    if (sheet.deferred && !isImportDeferredKind(sheet.deferred))
      problems.push(`sheet ${i}: "${sheet.deferred}" is not a deferred kind`);
    if (sheet.unsupported && !isImportUnsupportedKind(sheet.unsupported))
      problems.push(`sheet ${i}: unknown unsupported kind "${sheet.unsupported}"`);
    if (!Array.isArray(sheet.required_headers) || sheet.required_headers.length === 0)
      problems.push(`sheet ${i}: required_headers is empty`);
  }
  return problems;
}

/**
 * Registry of source profiles (one instance per process, shared by every
 * run). Registering the same `system` + `version` twice replaces it.
 */
@Injectable()
export class ImportSourceProfileRegistry {
  private readonly profiles = new Map<string, SourceProfile>();

  /** Adds (or replaces) a profile; a malformed one fails at boot. */
  registerSourceProfile(profile: SourceProfile): void {
    const problems = problemsOf(profile);
    if (problems.length > 0) {
      throw new Error(`Source profile "${profile?.system}": ${problems.join('; ')}`);
    }
    this.profiles.set(`${profile.system}@${profile.version}`, profile);
  }

  list(): SourceProfile[] {
    return [...this.profiles.values()];
  }

  /**
   * The most specific sheet whose required headers are all present (and its
   * sheet name, when the sheet declares names). `null` when none matches.
   */
  match(headers: readonly string[], sheetName?: string): SourceProfileMatch | null {
    const keys = headers.map((header) => headerKey(header));
    const index = new Map<string, number>();
    keys.forEach((key, i) => {
      if (key && !index.has(key)) index.set(key, i);
    });
    let best: SourceProfileMatch | null = null;
    let bestScore = 0;
    for (const profile of this.profiles.values()) {
      for (const sheet of profile.sheets) {
        if (!sheet.required_headers.every((h) => index.has(headerKey(h)))) continue;
        if (sheet.any_headers?.length && !sheet.any_headers.some((h) => index.has(headerKey(h))))
          continue;
        if (sheet.sheet_names?.length && !sheet.sheet_names.some((re) => re.test(sheetName ?? '')))
          continue;
        const columns = new Map<number, string>();
        for (const [header, field] of Object.entries(sheet.columns ?? {})) {
          const at = index.get(headerKey(header));
          if (at !== undefined) columns.set(at, field);
        }
        const score = sheet.required_headers.length * 10 + columns.size;
        if (score > bestScore) {
          best = { profile, sheet, columns };
          bestScore = score;
        }
      }
    }
    return best;
  }
}
