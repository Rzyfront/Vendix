import type { AppPageDocument, AppPageTheme } from '../shared/app-page.contract';

/**
 * Apps F4 — tipos del chat de diseño con Vex en el constructor de apps.
 *
 * Alcance: todas las apps con editor de página EXCEPTO Tienda en línea
 * (`store_home`), que queda intocada.
 */
export const DESIGN_CHAT_APP_KINDS = [
  'product_page',
  'service_page',
  'booking',
] as const;

export type DesignChatAppKind = (typeof DESIGN_CHAT_APP_KINDS)[number];

export function isDesignChatAppKind(kind: unknown): kind is DesignChatAppKind {
  return (
    typeof kind === 'string' &&
    (DESIGN_CHAT_APP_KINDS as readonly string[]).includes(kind)
  );
}

/** Tope de cambios en la pila de historial del borrador por conversación. */
export const VEX_DESIGN_MAX_HISTORY = 20;

/** Marca en `ai_conversations.metadata.surface` que identifica hilos del editor de apps. */
export const VEX_DESIGN_CONVERSATION_SURFACE = 'apps_design';

export const VEX_DESIGN_OPERATIONS = [
  'set_theme',
  'set_block_prop',
  'set_block_media',
  'add_block',
  'remove_block',
  'reorder_blocks',
  'apply_preset',
  'set_brand',
] as const;

export type VexDesignOpName = (typeof VEX_DESIGN_OPERATIONS)[number];

export interface VexDesignSetThemeOp {
  op: 'set_theme';
  tokens: Record<string, unknown>;
}

export interface VexDesignSetBlockPropOp {
  op: 'set_block_prop';
  block_id: string;
  prop: string;
  value: unknown;
}

export interface VexDesignSetBlockMediaOp {
  op: 'set_block_media';
  block_id: string;
  media_id: number;
  prop?: string;
  item_index?: number;
  /** Campo prohibido: solo existe para detectar y rechazar URLs externas explícitamente. */
  url?: unknown;
}

export interface VexDesignAddBlockOp {
  op: 'add_block';
  block_type: string;
  position?: number;
  id?: string;
  enabled?: boolean;
  props?: Record<string, unknown>;
}

export interface VexDesignRemoveBlockOp {
  op: 'remove_block';
  block_id: string;
}

export interface VexDesignReorderBlocksOp {
  op: 'reorder_blocks';
  block_ids: string[];
}

export interface VexDesignApplyPresetOp {
  op: 'apply_preset';
  preset_id: string;
}

/** Cambia la marca de la PÁGINA pública (`document.brand`), nunca `store_settings`. */
export interface VexDesignSetBrandOp {
  op: 'set_brand';
  logo_media_id?: number;
  primary_color?: string;
  secondary_color?: string;
}

export type VexDesignOperation =
  | VexDesignSetThemeOp
  | VexDesignSetBlockPropOp
  | VexDesignSetBlockMediaOp
  | VexDesignAddBlockOp
  | VexDesignRemoveBlockOp
  | VexDesignReorderBlocksOp
  | VexDesignApplyPresetOp
  | VexDesignSetBrandOp;

export interface VexDesignChangeEntry {
  /** Identificador del turno que agrupa varios parches como un solo punto de deshacer. */
  turn_id?: string;
  previous: AppPageDocument;
  document: AppPageDocument;
  summary: string;
  /** Resumen del último parche individual aplicado en el turno. */
  last_patch_summary?: string;
  touched_block_id: string | null;
  /** Último bloque tocado por el parche individual más reciente del turno. */
  last_patch_touched_block_id?: string | null;
  op: VexDesignOpName;
  created_at: string;
}

export interface VexDesignDiscardedInfo {
  summary: string;
  touched_block_id: string | null;
  discarded_at: string;
}

export interface VexDesignSession {
  store_id: number;
  user_id: number;
  conversation_id: number;
  app_kind: DesignChatAppKind;
  initial_document: AppPageDocument;
  current_document: AppPageDocument;
  history: VexDesignChangeEntry[];
  /** Turno activo para agrupar sus parches en una única entrada del historial. */
  active_turn_id?: string | null;
  /** Última entrada descartada para propagar su `touched_block_id` en el stream SSE. */
  last_discarded?: VexDesignDiscardedInfo | null;
  media_base_url?: string;
  updated_at: string;
}

export interface VexDesignGalleryMediaSummary {
  id: number;
  alt: string | null;
  app_kind: string | null;
}

/** Foto recién subida a la galería que se anuncia en el turno actual. */
export interface VexDesignUploadedMedia {
  id: number;
  alt: string | null;
}

/** Contexto de la tienda que se inyecta en el prompt de diseño (ya acotado). */
export interface VexDesignStoreContext {
  name: string | null;
  store_type: string | null;
  industries: string[];
  branding: {
    primary_color: string | null;
    secondary_color: string | null;
    accent_color: string | null;
    has_logo: boolean;
  };
  products: { total: number; items: VexDesignCatalogItem[] };
  services: { total: number; items: VexDesignCatalogItem[] };
}

export interface VexDesignCatalogItem {
  name: string;
  price: string | null;
  has_image: boolean;
}

export interface VexDesignReadResult {
  app_kind: DesignChatAppKind;
  theme: AppPageTheme;
  hero: AppPageDocument['hero'] | null;
  blocks: Array<{
    id: string;
    type: string;
    enabled: boolean;
    props: Record<string, unknown>;
  }>;
  history_depth: number;
  can_discard: boolean;
  gallery_images: VexDesignGalleryMediaSummary[];
}

export interface VexDesignPatchSuccess {
  ok: true;
  app_kind: DesignChatAppKind;
  op: VexDesignOpName;
  document: AppPageDocument;
  summary: string;
  touched_block_id: string | null;
  history_depth: number;
  can_discard: boolean;
}

export interface VexDesignErrorResult {
  ok: false;
  error: string;
}

export type VexDesignPatchResult = VexDesignPatchSuccess | VexDesignErrorResult;

export interface VexDesignDiscardSuccess {
  ok: true;
  app_kind: DesignChatAppKind;
  document: AppPageDocument;
  discarded_summary: string;
  touched_block_id: string | null;
  history_depth: number;
  can_discard: boolean;
}

export type VexDesignDiscardResult =
  | VexDesignDiscardSuccess
  | VexDesignErrorResult;

export interface VexDesignResetSuccess {
  ok: true;
  app_kind: DesignChatAppKind;
  document: AppPageDocument;
  history_depth: 0;
  can_discard: false;
}

export type VexDesignResetResult = VexDesignResetSuccess | VexDesignErrorResult;

/** Contexto inyectado por el servidor en el stream-intent de Vex para el editor de apps. */
export interface VexDesignTurnContext {
  app_kind: DesignChatAppKind;
  prompt_context: string;
  allowed_tools: string[];
}
