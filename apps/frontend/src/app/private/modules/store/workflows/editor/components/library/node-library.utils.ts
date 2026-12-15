import {
  WORKFLOW_CAPABILITIES,
  WORKFLOW_CAPABILITY_CATEGORIES,
  WorkflowStageType,
} from '../../../../../../../shared/workflows/contract/workflow-contract';
import { STAGE_PALETTE } from '../canvas/canvas.utils';
import { FlattenedNodeLibraryExtensions } from './node-library.registry';
import { TRIGGER_ENTRIES, triggerAreaLabel } from './trigger-library.utils';

/** Pure model of the node library side panel (QUI-1225, T9/T10). */

export type LibraryItemSource = 'stage' | 'switch' | 'capability' | 'extension' | 'trigger';

export interface LibraryItem {
  /** Unique id and drag payload: palette id, `logic:switch`, `cap:<key>`, `ext:<id>` or `trigger:<ref>`. */
  id: string;
  source: LibraryItemSource;
  /**
   * Palette id (`stage`), capability key (`capability`), extension node id
   * (`extension`) or trigger entry ref (`trigger`, see `TRIGGER_ENTRIES`).
   */
  ref: string;
  category: string;
  label: string;
  description: string;
  icon: string;
  /** Permission the user needs, shown on the item. */
  permission: string | null;
  /** Plan feature the store needs. */
  planFeature: string | null;
  /** AI nodes follow the plan switch «Nodos de IA en flujos». */
  aiNode: boolean;
  /** QUI-1252: sub-group inside the category (the area of a trigger: «Ventas», «WhatsApp»…). */
  group?: string;
}

export interface LibraryCategory {
  key: string;
  label: string;
  icon: string;
  order: number;
  /** Explanation shown instead of nodes (Disparadores). */
  note?: string;
}

export interface NodeLibrary {
  categories: LibraryCategory[];
  items: LibraryItem[];
}

export const LIBRARY_RECENT_KEY = '__recent';
export const LIBRARY_FAVORITES_KEY = '__favorites';
export const LOGIC_SWITCH_ID = 'logic:switch';
export const SWITCH_STAGE_NAME = 'Switch';
export const SWITCH_STAGE_DESCRIPTION =
  'En la pestaña Transiciones, cada salida lleva su condición y su destino; la última, sin condición, es el «si no».';

/** QUI-1215: «Agente de WhatsApp» (Responder con IA + the two chat tools). */
export const WHATSAPP_AGENT_CATEGORY = 'whatsapp_agent';

/**
 * Capabilities listed under «Agente de WhatsApp» instead of «Comunicación»
 * (an item lives in one category: its drag id is unique).
 */
const WHATSAPP_AGENT_CAPABILITIES: ReadonlySet<string> = new Set([
  'vendix.whatsapp.handoff',
  'vendix.whatsapp.end_turn',
]);

const CATEGORY_ICON: Record<string, string> = {
  triggers: 'zap',
  steps: 'list-checks',
  sales: 'shopping-cart',
  inventory: 'package',
  purchasing: 'truck',
  invoicing: 'receipt',
  accounting: 'calculator',
  receivables: 'wallet',
  crm: 'users',
  communication: 'message-circle',
  bookings: 'calendar-days',
  restaurant: 'utensils',
  people: 'briefcase',
  documents: 'file-stack',
  ai: 'sparkles',
  whatsapp_agent: 'message-circle',
  logic: 'git-branch',
  integrations: 'plug',
};

const STAGE_CATEGORY: Record<WorkflowStageType, string> = {
  form: 'steps',
  approval: 'steps',
  review: 'steps',
  automatic: 'steps',
  ai: 'ai',
  ai_agent: WHATSAPP_AGENT_CATEGORY,
  parallel: 'logic',
  subflow: 'logic',
  wait: 'logic',
  loop: 'logic',
  end: 'logic',
};

/** T10: names of the «Lógica» entries (mapped to existing stage types). */
const LOGIC_LABEL: Partial<Record<WorkflowStageType, string>> = {
  wait: 'Esperar',
  loop: 'Repetir',
  parallel: 'Ramas en paralelo / Unir',
  subflow: 'Subflujo',
  end: 'Fin',
};

const LOGIC_ORDER: readonly string[] = ['wait', 'loop', 'parallel', 'subflow', LOGIC_SWITCH_ID, 'end'];

const BUILTIN_CATEGORIES: LibraryCategory[] = [
  // QUI-1252: real trigger nodes (they used to be a note pointing to the panel below the canvas).
  { key: 'triggers', label: 'Disparadores', icon: CATEGORY_ICON['triggers'], order: 0 },
  { key: 'steps', label: 'Pasos', icon: CATEGORY_ICON['steps'], order: 1 },
  ...WORKFLOW_CAPABILITY_CATEGORIES.filter((c) => c.key !== 'triggers').flatMap((c, index): LibraryCategory[] => {
    const category: LibraryCategory = {
      key: c.key as string,
      label: c.label as string,
      icon: CATEGORY_ICON[c.key] ?? 'puzzle',
      order: 2 + index,
    };
    // «Agente de WhatsApp» goes right after «Comunicación» (orders are 2..n; extensions start at 100).
    return c.key === 'communication'
      ? [
          category,
          {
            key: WHATSAPP_AGENT_CATEGORY,
            label: 'Agente de WhatsApp',
            icon: CATEGORY_ICON[WHATSAPP_AGENT_CATEGORY],
            order: category.order + 0.5,
          },
        ]
      : [category];
  }),
];

const EXTENSION_ORDER_BASE = 100;

function stageItems(): LibraryItem[] {
  const items: LibraryItem[] = STAGE_PALETTE.map((entry) => ({
    id: entry.id,
    source: 'stage' as const,
    ref: entry.id,
    category: STAGE_CATEGORY[entry.type],
    label: entry.type === 'ai' ? entry.label : (LOGIC_LABEL[entry.type] ?? entry.label),
    description: entry.hint,
    icon: entry.icon,
    permission: null,
    planFeature: null,
    aiNode: !!entry.aiTask || entry.type === 'ai_agent',
  }));
  items.push({
    id: LOGIC_SWITCH_ID,
    source: 'switch',
    ref: LOGIC_SWITCH_ID,
    category: 'logic',
    label: 'Switch (varias condiciones)',
    description: 'Una salida por condición más un «si no»: crea dos ejemplos para completar',
    icon: 'git-branch',
    permission: null,
    planFeature: null,
    aiNode: false,
  });
  // Logic entries in the order of T10; everything else keeps palette order.
  const rank = (item: LibraryItem) => {
    const at = LOGIC_ORDER.indexOf(item.id);
    return item.category === 'logic' && at >= 0 ? at : -1;
  };
  const logic = items.filter((i) => i.category === 'logic').sort((a, b) => rank(a) - rank(b));
  return [...items.filter((i) => i.category !== 'logic'), ...logic];
}

/** QUI-1252: one node per trigger the flow can start with, grouped by area. */
function triggerItems(): LibraryItem[] {
  return TRIGGER_ENTRIES.map((entry) => ({
    id: `trigger:${entry.ref}`,
    source: 'trigger' as const,
    ref: entry.ref,
    category: 'triggers',
    label: entry.label,
    description: entry.description,
    icon: entry.icon,
    // Triggers carry no permission or plan feature of their own: whoever edits the flow sets them.
    permission: null,
    planFeature: null,
    aiNode: false,
    group: triggerAreaLabel(entry),
  }));
}

function capabilityItems(): LibraryItem[] {
  // `node === false` capabilities (read tools) are AI tools only: never a canvas node.
  return WORKFLOW_CAPABILITIES.filter((c) => c.node).map((c) => ({
    id: `cap:${c.key}`,
    source: 'capability' as const,
    ref: c.key,
    category: WHATSAPP_AGENT_CAPABILITIES.has(c.key) ? WHATSAPP_AGENT_CATEGORY : c.category,
    label: c.label,
    description: c.description,
    icon: c.icon,
    permission: c.permission,
    planFeature: c.plan_feature,
    aiNode: false,
  }));
}

/** The whole library: built-in stage types, capabilities and the registered extensions. */
export function buildNodeLibrary(extensions: FlattenedNodeLibraryExtensions = { categories: [], nodes: [] }): NodeLibrary {
  const categories = new Map<string, LibraryCategory>(BUILTIN_CATEGORIES.map((c) => [c.key, c]));
  extensions.categories.forEach((c, index) => {
    if (!categories.has(c.key)) {
      categories.set(c.key, { key: c.key, label: c.label, icon: c.icon, order: c.order ?? EXTENSION_ORDER_BASE + index });
    }
  });
  const items = [...triggerItems(), ...stageItems(), ...capabilityItems()];
  const known = new Set(items.map((i) => i.id));
  for (const node of extensions.nodes) {
    const id = `ext:${node.id}`;
    if (known.has(id)) continue;
    known.add(id);
    if (!categories.has(node.category)) {
      categories.set(node.category, { key: node.category, label: node.category, icon: 'puzzle', order: 999 });
    }
    items.push({
      id,
      source: 'extension',
      ref: node.id,
      category: node.category,
      label: node.label,
      description: node.description,
      icon: node.icon,
      permission: node.permission ?? null,
      planFeature: node.planFeature ?? null,
      aiNode: false,
    });
  }
  return {
    categories: [...categories.values()].sort((a, b) => a.order - b.order),
    items,
  };
}

export function findLibraryItem(library: NodeLibrary, id: string | null | undefined): LibraryItem | null {
  return id ? (library.items.find((i) => i.id === id) ?? null) : null;
}

// ─── Search ───────────────────────────────────────────────────────────

/** Lowercase, accent-free text for searching. */
export function normalizeSearchText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/** Every word of `query` appears in the label, description, group or category label of `item`. */
export function libraryItemMatches(item: LibraryItem, categoryLabel: string, query: string): boolean {
  const words = normalizeSearchText(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = normalizeSearchText(`${item.label} ${item.description} ${item.group ?? ''} ${categoryLabel}`);
  return words.every((w) => haystack.includes(w));
}

// ─── Sections ─────────────────────────────────────────────────────────

export interface LibrarySection {
  key: string;
  label: string;
  icon: string;
  note?: string;
  items: LibraryItem[];
  /** «Recientes» / «Favoritos»: items repeated from their categories. */
  virtual: boolean;
}

/**
 * Sections to render. Without a query: «Favoritos», «Recientes» (when not
 * empty) and every category with nodes (or a note). With a query: only the
 * categories that have matches, flat-grouped.
 */
export function buildLibrarySections(library: NodeLibrary, query: string, prefs: LibraryPrefs): LibrarySection[] {
  const searching = normalizeSearchText(query).length > 0;
  const byCategory = new Map<string, LibraryItem[]>();
  const labelOf = new Map(library.categories.map((c) => [c.key, c.label]));
  for (const item of library.items) {
    if (searching && !libraryItemMatches(item, labelOf.get(item.category) ?? item.category, query)) continue;
    byCategory.set(item.category, [...(byCategory.get(item.category) ?? []), item]);
  }
  const sections: LibrarySection[] = [];
  if (!searching) {
    const pick = (ids: readonly string[]) =>
      ids.map((id) => findLibraryItem(library, id)).filter((i): i is LibraryItem => i !== null);
    const favorites = pick(prefs.favorites);
    const recents = pick(prefs.recents);
    if (favorites.length > 0) {
      sections.push({ key: LIBRARY_FAVORITES_KEY, label: 'Favoritos', icon: 'star', items: favorites, virtual: true });
    }
    if (recents.length > 0) {
      sections.push({ key: LIBRARY_RECENT_KEY, label: 'Recientes', icon: 'history', items: recents, virtual: true });
    }
  }
  for (const category of library.categories) {
    const items = byCategory.get(category.key) ?? [];
    if (items.length === 0 && !(category.note && !searching)) continue;
    sections.push({
      key: category.key,
      label: category.label,
      icon: category.icon,
      note: category.note,
      items,
      virtual: false,
    });
  }
  return sections;
}

// ─── Permission labels ────────────────────────────────────────────────

/** Readable names of the permissions the catalog nodes require (the key stays in `title`). */
const PERMISSION_LABEL: Record<string, string> = {
  'invoicing:write': 'Emitir facturas',
  'store:accounts_payable:payment': 'Pagar cuentas por pagar',
  'store:accounts_receivable:payment': 'Cobrar cartera',
  'store:crm_campaigns:send': 'Enviar campañas de CRM',
  'store:crm_tasks:manage': 'Gestionar tareas de CRM',
  'store:customers:create': 'Crear clientes',
  'store:customers:update': 'Editar clientes',
  'store:expenses:approve': 'Aprobar gastos',
  'store:expenses:create': 'Crear gastos',
  'store:expenses:pay': 'Pagar gastos',
  'store:inventory:adjustments:create': 'Crear ajustes de inventario',
  'store:inventory:suppliers:create': 'Crear proveedores',
  'store:inventory:suppliers:update': 'Editar proveedores',
  'store:orders:create': 'Crear órdenes de venta',
  'store:orders:order_flow:create': 'Avanzar el flujo de órdenes',
  'store:orders:purchase_orders:approve': 'Aprobar órdenes de compra',
  'store:orders:purchase_orders:cancel': 'Anular órdenes de compra',
  'store:orders:purchase_orders:create': 'Crear órdenes de compra',
  'store:orders:purchase_orders:pay': 'Pagar órdenes de compra',
  'store:orders:purchase_orders:receive': 'Recibir órdenes de compra',
  'store:payroll:employees:create': 'Crear empleados',
  'store:payroll:employees:update': 'Editar empleados',
  'store:reservations:create': 'Crear reservas',
  'store:reservations:update': 'Editar reservas',
  'store:stock-transfers:create': 'Crear traslados de inventario',
  'store:workflows:manage': 'Administrar flujos',
};

const PERMISSION_VERB: Record<string, string> = {
  create: 'Crear',
  update: 'Editar',
  delete: 'Eliminar',
  read: 'Ver',
  manage: 'Administrar',
  approve: 'Aprobar',
  cancel: 'Anular',
  pay: 'Pagar',
  payment: 'Registrar pagos',
  receive: 'Recibir',
  send: 'Enviar',
  use: 'Usar',
  write: 'Escribir',
};

/**
 * Readable Spanish name of a permission key: the known ones of the catalog,
 * otherwise «Verbo (módulo)» derived from the key (`store:whatsapp_agents:manage`
 * → «Administrar (whatsapp agents)»).
 */
export function permissionLabel(key: string): string {
  const known = PERMISSION_LABEL[key];
  if (known) return known;
  const parts = key.split(':').filter((p) => p && p !== 'store');
  if (parts.length === 0) return key;
  const action = parts[parts.length - 1];
  const module = parts.slice(0, -1).join(' ').replace(/[_-]+/g, ' ').trim();
  const verb = PERMISSION_VERB[action];
  if (!verb) {
    const text = parts.join(' ').replace(/[_-]+/g, ' ');
    return text.charAt(0).toUpperCase() + text.slice(1);
  }
  return module ? `${verb} (${module})` : verb;
}

// ─── Disabled reasons ─────────────────────────────────────────────────

export interface LibraryAccess {
  hasPermission: (permission: string) => boolean;
  /** Plan switch «Nodos de IA en flujos» (only an explicit `false` locks). */
  aiNodesEnabled: boolean;
  /** True when the plan lacks the feature. */
  planLocked: (feature: string) => boolean;
}

export interface LibraryItemState {
  /** Cannot be used at all: not draggable nor clickable. */
  disabled: boolean;
  /** The plan lacks it: shown disabled but a click opens the upgrade paywall. */
  locked: boolean;
  reason: string | null;
}

export function libraryItemState(item: LibraryItem, access: LibraryAccess): LibraryItemState {
  if (item.permission && !access.hasPermission(item.permission)) {
    return { disabled: true, locked: false, reason: `Te falta el permiso «${permissionLabel(item.permission)}».` };
  }
  if (item.aiNode && !access.aiNodesEnabled) {
    return { disabled: false, locked: true, reason: 'Requiere el plan IA Business.' };
  }
  if (item.planFeature && access.planLocked(item.planFeature)) {
    return { disabled: false, locked: true, reason: 'Requiere un plan que incluya esta función.' };
  }
  return { disabled: false, locked: false, reason: null };
}

// ─── Recents and favorites ────────────────────────────────────────────

export interface LibraryPrefs {
  recents: string[];
  favorites: string[];
}

export const LIBRARY_RECENTS_MAX = 6;
export const LIBRARY_FAVORITES_MAX = 30;

/** Minimal storage the preferences need (`localStorage` fits). */
export interface LibraryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const EMPTY_LIBRARY_PREFS: LibraryPrefs = { recents: [], favorites: [] };

export function libraryStorageKey(storeId: number | string | null | undefined, userId: number | string | null | undefined): string {
  return `vendix.workflows.library.${storeId ?? 0}.${userId ?? 0}`;
}

function cleanIds(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  const ids = value.filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 120);
  return [...new Set(ids)].slice(0, max);
}

/** Reads the preferences; a missing, corrupt or unavailable storage gives empty ones. */
export function readLibraryPrefs(storage: LibraryStorage | null, key: string): LibraryPrefs {
  if (!storage) return EMPTY_LIBRARY_PREFS;
  try {
    const raw = storage.getItem(key);
    if (!raw) return EMPTY_LIBRARY_PREFS;
    const parsed = JSON.parse(raw) as Partial<LibraryPrefs> | null;
    return {
      recents: cleanIds(parsed?.recents, LIBRARY_RECENTS_MAX),
      favorites: cleanIds(parsed?.favorites, LIBRARY_FAVORITES_MAX),
    };
  } catch {
    return EMPTY_LIBRARY_PREFS;
  }
}

/** Writes the preferences; a full or blocked storage is ignored. */
export function writeLibraryPrefs(storage: LibraryStorage | null, key: string, prefs: LibraryPrefs): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(prefs));
  } catch {
    // Quota or privacy mode: the library still works for this session.
  }
}

/** `id` first, without repeats, at most LIBRARY_RECENTS_MAX. */
export function recordRecent(prefs: LibraryPrefs, id: string): LibraryPrefs {
  return { ...prefs, recents: [id, ...prefs.recents.filter((r) => r !== id)].slice(0, LIBRARY_RECENTS_MAX) };
}

export function toggleFavorite(prefs: LibraryPrefs, id: string): LibraryPrefs {
  if (prefs.favorites.includes(id)) return { ...prefs, favorites: prefs.favorites.filter((f) => f !== id) };
  return { ...prefs, favorites: [id, ...prefs.favorites].slice(0, LIBRARY_FAVORITES_MAX) };
}
