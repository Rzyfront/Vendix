import {
  PERMISSION_CATALOG,
  PERMISSION_THEMES,
} from '../../constants/permission-catalog/permission-catalog';
import type { PermissionModuleKey } from '../../constants/permission-catalog/permission-catalog.types';
import {
  PERMISSION_MODULES,
  type PermissionModule,
} from '../../constants/permission-catalog/permission-modules';

/** What the API returns about a permission; the rest comes from the catalog. */
export interface RolePermissionItem {
  readonly id: number;
  readonly name: string;
  readonly description?: string | null;
  /** The backend rejects adding or removing it: shown, never changed. */
  readonly locked?: boolean;
}

export type PermissionLevel = 'none' | 'view' | 'all' | 'custom';
export type PermissionShortcut = Exclude<PermissionLevel, 'custom'>;
export type PermissionFilter = 'all' | 'on' | 'sensitive';

export interface PermissionRow {
  readonly id: number;
  readonly label: string;
  readonly viewOnly: boolean;
  readonly sensitive: boolean;
  readonly locked: boolean;
  readonly searchText: string;
}

export interface PermissionThemeGroup {
  readonly theme: string;
  readonly rows: readonly PermissionRow[];
}

export interface PermissionCard extends PermissionModule {
  readonly themes: readonly PermissionThemeGroup[];
  /** Every row of the card, whatever the search or the filter hide. */
  readonly rows: readonly PermissionRow[];
}

const UNKNOWN_THEME = 'Sin tema';
const STOP_WORDS = new Set([
  'a', 'al', 'con', 'de', 'del', 'el', 'en', 'la', 'las', 'lo', 'los', 'o', 'para', 'por', 'un', 'una', 'y',
]);

export function normalizeText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/** Words of the search, without accents, filler words or plural ending. */
export function searchTerms(query: string): string[] {
  const words = normalizeText(query)
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const useful = words.filter((word) => !STOP_WORDS.has(word));
  return (useful.length ? useful : words).map((word) =>
    word.length > 4 ? word.replace(/(?<=[^aeiou])es$|s$/, '') : word,
  );
}

function toRow(item: RolePermissionItem, moduleLabel: string, theme: string): PermissionRow {
  const known = PERMISSION_CATALOG.get(item.name)?.entry;
  const label = known?.label ?? (item.description?.trim() || item.name);
  return {
    id: item.id,
    label,
    // Not classified: never «solo ver», and among the sensitive ones.
    viewOnly: known?.viewOnly ?? false,
    sensitive: known?.sensitive ?? true,
    locked: item.locked ?? false,
    searchText: normalizeText(
      [label, known?.words ?? item.name, moduleLabel, theme].join(' '),
    ),
  };
}

/** Groups by module and theme in catalog order; what it does not know goes to «Otros». */
export function buildPermissionCards(items: readonly RolePermissionItem[]): PermissionCard[] {
  const byName = new Map(items.map((item) => [item.name, item]));
  const themesByModule = new Map<PermissionModuleKey, PermissionThemeGroup[]>();
  const modules = new Map(PERMISSION_MODULES.map((module) => [module.key, module]));

  const add = (key: PermissionModuleKey, theme: string, found: RolePermissionItem[]) => {
    if (!found.length) return;
    const moduleLabel = modules.get(key)?.label ?? '';
    const themes = themesByModule.get(key) ?? [];
    themes.push({ theme, rows: found.map((item) => toRow(item, moduleLabel, theme)) });
    themesByModule.set(key, themes);
  };

  for (const { module, theme, permissions } of PERMISSION_THEMES) {
    add(
      module,
      theme,
      permissions.flatMap(({ name }) => byName.get(name) ?? []),
    );
  }
  add(
    'other',
    UNKNOWN_THEME,
    items.filter((item) => !PERMISSION_CATALOG.has(item.name)),
  );

  return PERMISSION_MODULES.flatMap((module) => {
    const themes = themesByModule.get(module.key);
    return themes ? [{ ...module, themes, rows: themes.flatMap(({ rows }) => rows) }] : [];
  });
}

/** Its name says «Ver…», but it also changes something: «Solo ver» leaves it off. */
export function leftOutOfView(rows: readonly PermissionRow[]): PermissionRow[] {
  return rows.filter(({ label, viewOnly }) => !viewOnly && /^ver\b/i.test(label));
}

export function countOn(rows: readonly PermissionRow[], selected: ReadonlySet<number>): number {
  return rows.reduce((total, row) => total + (selected.has(row.id) ? 1 : 0), 0);
}

export function levelOf(
  rows: readonly PermissionRow[],
  selected: ReadonlySet<number>,
): PermissionLevel {
  const on = countOn(rows, selected);
  if (on === 0) return 'none';
  if (on === rows.length) return 'all';
  return rows.every((row) => selected.has(row.id) === row.viewOnly) ? 'view' : 'custom';
}

/** Only touches the rows of the card: every other id of the role stays as it is. */
export function applyShortcut(
  rows: readonly PermissionRow[],
  shortcut: PermissionShortcut,
  selected: ReadonlySet<number>,
): Set<number> {
  const next = new Set(selected);
  for (const row of rows) {
    if (row.locked) continue;
    if (shortcut === 'all' || (shortcut === 'view' && row.viewOnly)) next.add(row.id);
    else next.delete(row.id);
  }
  return next;
}

export function filterThemes(
  card: PermissionCard,
  terms: readonly string[],
  matches: (row: PermissionRow) => boolean,
): PermissionThemeGroup[] {
  return card.themes
    .map(({ theme, rows }) => ({
      theme,
      rows: rows.filter(
        (row) => matches(row) && terms.every((term) => row.searchText.includes(term)),
      ),
    }))
    .filter(({ rows }) => rows.length > 0);
}

/** What saving has to add and remove. */
export function permissionChanges(
  original: ReadonlySet<number>,
  selected: ReadonlySet<number>,
): { toAdd: number[]; toRemove: number[] } {
  return {
    toAdd: [...selected].filter((id) => !original.has(id)),
    toRemove: [...original].filter((id) => !selected.has(id)),
  };
}
