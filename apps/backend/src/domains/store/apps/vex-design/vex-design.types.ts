import type { AppPageDocument, AppPageTheme } from '../shared/app-page.contract';
import { appSections } from '../shared/app-sections.registry';

/**
 * Apps F4 — tipos del chat de diseño con Vex en el constructor de apps.
 *
 * Alcance: todas las apps con editor de página, incluido el inicio de
 * tienda (`store_home`, QUI-1091, valida contra su propio contrato). La
 * Tienda en línea (`ecommerce`) queda fuera: está apagada en el registro de
 * secciones. QUI-1091 Fase B suma `landing`, cuyo borrador es un
 * `CrmLandingDocument` (no un `AppPageDocument`).
 *
 * Nota de tipos: `current_document` y los resultados se tipan como
 * `AppPageDocument` por compatibilidad con los consumidores de las páginas;
 * cuando `app_kind === 'landing'` el valor real es un `CrmLandingDocument`
 * y solo se reenvía como JSON (ver `vex-design.landing.ts`).
 */
export const DESIGN_CHAT_APP_KINDS = [
  'product_page',
  'service_page',
  'booking',
  'store_home',
  'landing',
] as const;

export type DesignChatAppKind = (typeof DESIGN_CHAT_APP_KINDS)[number];

/** Apps del chat de diseño cuyo documento es un `AppPageDocument`. */
export type PageDesignKind = Exclude<DesignChatAppKind, 'landing'>;

export function isDesignChatAppKind(kind: unknown): kind is DesignChatAppKind {
  return (
    typeof kind === 'string' &&
    (DESIGN_CHAT_APP_KINDS as readonly string[]).includes(kind) &&
    appSections(kind).enabled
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
  /** QUI-1091: logo de la tienda en línea propuesto por Vex, pendiente de confirmar. */
  pending_store_logo?: VexDesignStoreLogoProposal | null;
  updated_at: string;
}

/** QUI-1091: propuesta de logo de la tienda en línea (se aplica solo al confirmar). */
export interface VexDesignStoreLogoProposal {
  proposal_id: string;
  media_id: number;
  summary: string;
  /** URL estable de la imagen para mostrarla en la tarjeta de confirmación. */
  preview_url: string | null;
  created_at: string;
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
    /** En la landing es `!hidden`. */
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

/**
 * QUI-1091 — imagen de la galería de ESTA tienda que Vex propone como logo de
 * la tienda en línea (`stores.logo_url` + `store_settings.branding.logo_url`).
 */
export interface VexDesignStoreLogoCandidate {
  media_id: number;
  alt: string | null;
  s3_key: string;
  /** Hay un logo configurado hoy (se reemplaza al confirmar). */
  has_current_logo: boolean;
}

export type VexDesignStoreLogoCheck =
  | { ok: true; candidate: VexDesignStoreLogoCandidate }
  | VexDesignErrorResult;

export type VexDesignStoreLogoProposeResult =
  | { ok: true; proposal: VexDesignStoreLogoProposal }
  | VexDesignErrorResult;

export type VexDesignStoreLogoResult =
  | { ok: true; media_id: number; summary: string }
  | VexDesignErrorResult;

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
