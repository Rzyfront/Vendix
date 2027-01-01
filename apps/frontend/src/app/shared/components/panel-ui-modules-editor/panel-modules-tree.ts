import { APP_MODULES, type AppModule } from '../../constants/app-modules.constant';
import {
  PANEL_CATALOG,
  PANEL_CATALOG_WITH_APPS,
  type PanelCatalogEntry,
} from '../../constants/panel-catalog.constant';

/** `panel_ui` of one panel: an absent key counts as on. */
export type PanelModules = Record<string, boolean>;

/** An entry of the editor and the `panel_ui` keys behind it. */
export interface PanelModuleNode {
  key: string;
  label: string;
  icon?: string;
  description?: string;
  /** Any of them on shows the entry. Empty: a group, or a screen opened by permission alone. */
  shownBy: readonly string[];
  /** The ones its switch writes. */
  owns: readonly string[];
  /** Name of the entry that owns the key it is shown by. */
  goesWith?: string;
  /** A key of another entry without which this one never shows, whatever its own says. */
  needs?: { key: string; label: string };
  /** Entry that shows this one in a store whose industries lack its own key. */
  industryFallback?: { key: string; label: string };
  children: readonly PanelModuleNode[];
}

/**
 * Screens that live inside another one but keep a key of their own, when that
 * screen is not the parent they have in `APP_MODULES`.
 */
const SECTION_OF: Readonly<Record<string, string>> = {
  cartera_receivables: 'cartera_dashboard',
  cartera_payables: 'cartera_dashboard',
  cartera_aging: 'cartera_dashboard',
  marketing_email_templates: 'settings_templates',
  settings_print_formats: 'settings_templates',
};

const STORE_MODULES: readonly (AppModule & { parent?: string })[] = APP_MODULES.STORE_ADMIN.flatMap(
  (module) => [module, ...(module.children ?? []).map((child) => ({ ...child, parent: module.key }))],
);

function storeTree(catalog: readonly PanelCatalogEntry[]): readonly PanelModuleNode[] {
  const entries = catalog.flatMap((module) => [module, ...module.children]);
  // A key has one switch: the one of its namesake or, without it, of the first entry it shows.
  const owners = new Map<string, PanelCatalogEntry>();
  for (const entry of entries) {
    for (const key of entry.panelKeys) {
      if (!owners.has(key) || entry.key === key || entry.oneSwitch) owners.set(key, entry);
    }
  }

  const sections = new Map<string, PanelModuleNode[]>();
  for (const { key, label, parent, retired } of STORE_MODULES) {
    const host = SECTION_OF[key] ?? parent;
    if (retired || !host || owners.has(key)) continue;
    const list = sections.get(host) ?? [];
    list.push({ key, label, shownBy: [key], owns: [key], children: [] });
    sections.set(host, list);
  }

  const toNode = (entry: PanelCatalogEntry, isModule: boolean): PanelModuleNode => {
    const owned = entry.panelKeys.filter((key) => owners.get(key) === entry);
    const base = {
      key: entry.key,
      label: entry.label,
      icon: entry.icon,
      description: entry.description,
      shownBy: entry.panelKeys,
      needs: entry.sectionKey
        ? { key: entry.sectionKey, label: owners.get(entry.sectionKey)?.label ?? entry.sectionKey }
        : undefined,
      industryFallback: entry.industryFallback
        ? { key: entry.industryFallback, label: owners.get(entry.industryFallback)?.label ?? entry.industryFallback }
        : undefined,
    };
    if (isModule) {
      return { ...base, owns: owned, children: entry.children.map((child) => toNode(child, false)) };
    }
    // «Agenda» gathers two modules: each one keeps its switch inside.
    if (owned.length > 1 && !entry.oneSwitch) {
      return {
        ...base,
        owns: [],
        children: owned.map((key) => ({
          key,
          label: STORE_MODULES.find((module) => module.key === key)?.label ?? key,
          shownBy: [key],
          owns: [key],
          children: [],
        })),
      };
    }
    return {
      ...base,
      owns: owned,
      goesWith: owned.length ? undefined : owners.get(entry.panelKeys[0])?.label,
      children: sections.get(entry.key) ?? [],
    };
  };
  return catalog.map((module) => toNode(module, true));
}

/** In a store whose industries lack the key of an entry, it goes with the one that shows it there. */
export function withIndustryFallback(
  nodes: readonly PanelModuleNode[],
  isClosed: (key: string) => boolean,
): readonly PanelModuleNode[] {
  return nodes.map((node) => {
    const { industryFallback: fallback } = node;
    const children = withIndustryFallback(node.children, isClosed);
    return fallback && !isClosed(fallback.key) && node.owns.length && node.owns.every(isClosed)
      ? { ...node, children, shownBy: [fallback.key], owns: [], goesWith: fallback.label }
      : { ...node, children };
  });
}

function organizationTree(): readonly PanelModuleNode[] {
  const toNode = (module: AppModule): PanelModuleNode => ({
    key: module.key,
    label: module.label,
    icon: module.icon,
    description: module.description,
    shownBy: [module.key],
    owns: [module.key],
    children: (module.children ?? []).filter((child) => !child.retired).map(toNode),
  });
  return APP_MODULES.ORG_ADMIN.map(toNode);
}

const STORE_TREE = storeTree(PANEL_CATALOG);
const STORE_TREE_WITH_APPS = storeTree(PANEL_CATALOG_WITH_APPS);
const ORGANIZATION_TREE = organizationTree();

const withoutLoyalty = (tree: readonly PanelModuleNode[]): readonly PanelModuleNode[] =>
  tree.map((node) =>
    node.key === 'marketing'
      ? { ...node, children: node.children.filter((child) => child.key !== 'marketing_loyalty') }
      : node,
  );
const STORE_TREE_WITHOUT_LOYALTY = withoutLoyalty(STORE_TREE);
const STORE_TREE_WITH_APPS_WITHOUT_LOYALTY = withoutLoyalty(STORE_TREE_WITH_APPS);

/**
 * Without knowing the store, «Apps» is included so that no switch is missing.
 * «Fidelidad» is left out of the stores Vendix does not offer it to.
 */
export function panelModulesTree(
  appType: string,
  appsEnabled = true,
  loyaltyAvailable = true,
): readonly PanelModuleNode[] {
  if (appType === 'ORG_ADMIN') return ORGANIZATION_TREE;
  if (appType !== 'STORE_ADMIN') return [];
  if (!loyaltyAvailable) return appsEnabled ? STORE_TREE_WITH_APPS_WITHOUT_LOYALTY : STORE_TREE_WITHOUT_LOYALTY;
  return appsEnabled ? STORE_TREE_WITH_APPS : STORE_TREE;
}

/** Keys the editor has always written for a panel, whatever they had. */
export function basePanelKeys(appType: string): readonly string[] {
  return (APP_MODULES[appType] ?? []).flatMap((module) => [
    module.key,
    ...(module.children ?? []).map((child) => child.key),
  ]);
}

/** Every key switched inside an entry, its own included. */
export function keysInside(node: PanelModuleNode): string[] {
  return [...node.owns, ...node.children.flatMap(keysInside)];
}

/** The entry shows, as long as the ones it lives in do. */
export function isNodeOn(node: PanelModuleNode, isOn: (key: string) => boolean): boolean {
  if (node.needs && !isOn(node.needs.key)) return false;
  if (node.shownBy.length) return node.shownBy.some(isOn);
  // A group without a key shows for what it switches: «Asistente fiscal», that goes
  // with «Configuración», does not keep «Finanzas» on (nor in the menu, `leavesWithGroup`).
  const switched = node.children.filter((child) => keysInside(child).length);
  if (switched.length) return switched.some((child) => isNodeOn(child, isOn));
  // A screen opened by permission, always.
  return !node.children.length || node.children.some((child) => isNodeOn(child, isOn));
}

export interface SwitchOptions {
  isGated: (key: string) => boolean;
  /** Switching off the last submodule switches off the module, that would be left empty. */
  closeEmptyModule: boolean;
}

/**
 * Switches an entry and everything inside it. Off and on again leaves all its
 * submodules on. What the industry or the store closed is never written.
 */
export function switchPanelNode(
  modules: PanelModules,
  chain: readonly PanelModuleNode[],
  on: boolean,
  { isGated, closeEmptyModule }: SwitchOptions,
): PanelModules {
  const next = { ...modules };
  const isOn = (key: string) => next[key] !== false && !isGated(key);
  const write = (keys: readonly string[], value: boolean) => {
    for (const key of keys) if (!isGated(key)) next[key] = value;
  };
  const node = chain[chain.length - 1];
  const ancestors = chain.slice(0, -1);

  if (on) {
    ancestors.forEach((ancestor, level) => {
      if (!ancestor.owns.length || isNodeOn(ancestor, isOn)) return;
      // It was off as a whole: only the one being switched on comes back.
      write(ancestor.owns, true);
      for (const other of ancestor.children) {
        if (other !== chain[level + 1]) write(keysInside(other), false);
      }
    });
  }
  write(keysInside(node), on);

  const [module] = chain;
  if (!on && closeEmptyModule && chain.length === 2 && !module.children.some((child) => isNodeOn(child, isOn))) {
    write(module.owns, false);
  }
  return next;
}
