import { randomUUID } from 'crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { RequestContextService } from '@common/context/request-context.service';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { DomainConfigService } from '@common/config/domain.config';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  CRM_LANDING_SCHEMA_VERSION,
  CrmBlock,
  CrmLandingDocument,
  validateCrmLandingDocument,
} from '../../crm/crm-blocks.contract';
import { appSections } from '../shared/app-sections.registry';
import {
  appHeroFieldsFor,
  APP_PAGE_BLOCKS,
  APP_PAGE_SCHEMA_VERSION,
  APP_THEME_FIELDS,
  AppPageBlock,
  AppPageDocument,
  AppPageTheme,
  FieldSpec,
  MAX_APP_PAGE_BLOCKS,
  SINGLE_APP_PAGE_BLOCKS,
  readAppPage,
  validateAppPage,
} from '../shared/app-page.contract';
import {
  THEME_TOKEN_LABELS,
  blockLabel,
  landingBlockLabel,
  buildDesignChatPromptContext,
} from './vex-design.catalog';
import {
  LANDING_BLOCK_FIELDS,
  LANDING_LINK_PROPS,
  LANDING_THEME_FIELDS,
  LANDING_THEME_LABELS,
  findLandingUrlViolation,
  validateLandingFieldValue,
} from './vex-design.landing';
import { findPresetForApp, listPresetsForApp } from './vex-design.presets';
import { getDefaultStoreSettings } from '../../settings/defaults/default-store-settings';
import {
  DesignChatAppKind,
  PageDesignKind,
  VEX_DESIGN_MAX_HISTORY,
  VexDesignAddBlockOp,
  VexDesignApplyPresetOp,
  VexDesignChangeEntry,
  VexDesignDiscardedInfo,
  VexDesignDiscardResult,
  VexDesignGalleryMediaSummary,
  VexDesignOpName,
  VexDesignOperation,
  VexDesignStoreLogoCheck,
  VexDesignStoreLogoProposeResult,
  VexDesignStoreLogoResult,
  VexDesignPatchResult,
  VexDesignReadResult,
  VexDesignRemoveBlockOp,
  VexDesignReorderBlocksOp,
  VexDesignResetResult,
  VexDesignSession,
  VexDesignSetBlockMediaOp,
  VexDesignSetBlockPropOp,
  VexDesignSetBrandOp,
  VexDesignSetThemeOp,
  VexDesignStoreContext,
  VexDesignUploadedMedia,
  isDesignChatAppKind,
} from './vex-design.types';

/** TTL de la sesión de borrador en Redis (2 horas). */
const SESSION_TTL_SECONDS = 7200;

const BLOCK_ID_SAFE_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** Propiedades de URL prohibidas en escritura directa para evitar URLs externas. */
const URL_PROP_KINDS = new Set<FieldSpec['kind']>(['url', 'url_list']);

/** Campos `url` que son enlaces (video, publicación), no imágenes: se aceptan por set_block_prop. */
const LINK_URL_PROPS = new Set(['video_url', 'link_url']);

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

/** Tope de ítems de catálogo (productos / servicios) que se resumen en el prompt. */
const CONTEXT_CATALOG_LIMIT = 15;

function cloneDoc(doc: AppPageDocument): AppPageDocument {
  return JSON.parse(JSON.stringify(doc)) as AppPageDocument;
}

function canonicalDoc(doc: AppPageDocument): string {
  return JSON.stringify(doc);
}

function emptyDraft(): AppPageDocument {
  return { schema_version: APP_PAGE_SCHEMA_VERSION, blocks: [] };
}

function emptyLandingDraft(): CrmLandingDocument {
  return { schema_version: CRM_LANDING_SCHEMA_VERSION, blocks: [] };
}

/** Landing drafts travel typed as `AppPageDocument` (see `vex-design.types.ts`). */
function cloneLanding(doc: CrmLandingDocument): CrmLandingDocument {
  return JSON.parse(JSON.stringify(doc)) as CrmLandingDocument;
}

function asLanding(doc: AppPageDocument): CrmLandingDocument {
  return doc as unknown as CrmLandingDocument;
}

function fromLanding(doc: CrmLandingDocument): AppPageDocument {
  return doc as unknown as AppPageDocument;
}

/** Block ids a landing section can never take (`theme` addresses the logo in set_block_media). */
const LANDING_RESERVED_BLOCK_IDS = new Set(['theme']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Apps F4 — servicio del chat de diseño con Vex.
 *
 * Mantiene la pila de borradores por conversación (tope de 20 cambios) en
 * Redis con respaldo en memoria, valida cada parche con `validateAppPage`
 * antes de aceptarlo, y jamás escribe ni publica en `store_apps`: solo el
 * dueño desde el editor guarda o publica.
 */
/** Tope del respaldo en memoria (solo se usa cuando Redis falla). */
const MAX_MEMORY_SESSIONS = 200;

@Injectable()
export class VexDesignService {
  private readonly logger = new Logger(VexDesignService.name);
  private readonly memorySessions = new Map<string, VexDesignSession>();

  constructor(
    private readonly prisma: StorePrismaService,
    @Optional() @Inject(REDIS_CLIENT) private readonly redis?: Redis,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  /**
   * QUI-1091 — valida que `mediaId` sea una imagen activa de la galería de
   * ESTA tienda para usarla como logo de la tienda en línea. No escribe nada:
   * alimenta la propuesta que el dueño confirma.
   */
  async checkStoreLogoCandidate(
    storeId: number,
    mediaId: unknown,
  ): Promise<VexDesignStoreLogoCheck> {
    if (typeof mediaId !== 'number' || !Number.isInteger(mediaId) || mediaId < 1) {
      return {
        ok: false,
        error:
          'Debes indicar un "media_id" entero positivo de la galería de la tienda (nunca una URL externa).',
      };
    }
    // Validación estricta de tenant: solo imágenes activas de ESTA tienda.
    const media = await this.prisma.store_app_media.findFirst({
      where: { id: mediaId, store_id: storeId, kind: 'image', deleted_at: null },
      select: { id: true, alt: true, s3_key: true },
    });
    if (!media?.s3_key) {
      return {
        ok: false,
        error: `No encontré la imagen #${mediaId} en la galería de esta tienda.`,
      };
    }
    const store = await this.prisma.stores.findFirst({
      where: { id: storeId },
      select: { logo_url: true },
    });
    return {
      ok: true,
      candidate: {
        media_id: media.id,
        alt: media.alt ?? null,
        s3_key: media.s3_key,
        has_current_logo: Boolean(store?.logo_url),
      },
    };
  }

  /**
   * QUI-1091 — Vex PROPONE el logo de la tienda en línea: valida la imagen
   * (galería de esta tienda) y guarda la propuesta en la sesión de diseño. No
   * escribe en la tienda; reemplaza cualquier propuesta anterior.
   */
  async proposeStoreLogo(
    storeId: number,
    conversationId: number,
    mediaId: unknown,
  ): Promise<VexDesignStoreLogoProposeResult> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) {
      return { ok: false, error: 'No hay una sesión de diseño activa para esta conversación.' };
    }
    const check = await this.checkStoreLogoCandidate(storeId, mediaId);
    if (!check.ok) return check;
    const media = await this.prisma.store_app_media.findFirst({
      where: { id: check.candidate.media_id, store_id: storeId },
      select: { public_token: true },
    });
    const label = check.candidate.alt ? ` («${check.candidate.alt}»)` : '';
    const proposal = {
      proposal_id: randomUUID(),
      media_id: check.candidate.media_id,
      summary: `Cambiar el logo de la tienda en línea por la imagen #${check.candidate.media_id}${label} de la galería`,
      preview_url: media?.public_token
        ? this.buildStableMediaUrl(media.public_token, session.media_base_url)
        : null,
      created_at: new Date().toISOString(),
    };
    await this.saveSession({ ...session, pending_store_logo: proposal, updated_at: proposal.created_at });
    return { ok: true, proposal };
  }

  /** La propuesta de logo pendiente de la conversación (para la tarjeta del chat). */
  async getPendingStoreLogo(storeId: number, conversationId: number) {
    const session = await this.loadSession(storeId, conversationId);
    return session?.pending_store_logo ?? null;
  }

  /**
   * QUI-1091 — el dueño confirma la propuesta: solo la de ESTA conversación,
   * de quien abrió la sesión y con el mismo `proposal_id` (un solo uso). Se
   * revalida la imagen antes de escribir.
   */
  async confirmStoreLogo(params: {
    storeId: number;
    userId: number;
    conversationId: number;
    proposalId: unknown;
  }): Promise<VexDesignStoreLogoResult> {
    const session = await this.loadSession(params.storeId, params.conversationId);
    const pending = session?.pending_store_logo;
    if (!session || !pending || session.user_id !== params.userId) {
      return { ok: false, error: 'No hay un cambio de logo pendiente de confirmar.' };
    }
    if (typeof params.proposalId !== 'string' || params.proposalId !== pending.proposal_id) {
      return { ok: false, error: 'La propuesta de logo ya no está vigente. Pídele a Vex que la vuelva a proponer.' };
    }
    // Un solo uso: se consume antes de escribir para que un doble clic no la repita.
    await this.saveSession({ ...session, pending_store_logo: null, updated_at: new Date().toISOString() });
    return this.setStoreLogo(params.storeId, pending.media_id);
  }

  /**
   * QUI-1091 — cambia el logo de la tienda en línea (lo que el inicio de la
   * tienda lee como `store_logo_url`). Solo corre tras la confirmación del
   * dueño (la herramienta exige `requiresConfirmation`). Reutiliza
   * `SettingsService.updateSettings({ app: { logo_url } })`, la misma escritura
   * que Ajustes: actualiza `stores.logo_url` y `store_settings.branding.logo_url`
   * e invalida la caché de la PWA. Ese campo es también el logo del panel: no
   * existe un logo propio de la tienda en línea separado del de la tienda.
   */
  private async setStoreLogo(
    storeId: number,
    mediaId: unknown,
  ): Promise<VexDesignStoreLogoResult> {
    // `updateSettings` escribe en la tienda del request: debe ser la misma.
    const requestStoreId = RequestContextService.getStoreId();
    if (requestStoreId !== storeId) {
      return { ok: false, error: 'La tienda activa no coincide con la del cambio.' };
    }
    const check = await this.checkStoreLogoCandidate(storeId, mediaId);
    if (!check.ok) return check;
    // Carga diferida: evita arrastrar el grafo de Ajustes (y ciclos) al módulo de apps.
    const { SettingsService } = await import('../../settings/settings.service');
    const settings = this.moduleRef?.get(SettingsService, { strict: false });
    if (!settings) {
      return { ok: false, error: 'No pude acceder a los ajustes de la tienda.' };
    }
    await settings.updateSettings({ app: { logo_url: check.candidate.s3_key } });
    const label = check.candidate.alt ? ` («${check.candidate.alt}»)` : '';
    return {
      ok: true,
      media_id: check.candidate.media_id,
      summary: `Logo de la tienda en línea: imagen #${check.candidate.media_id}${label} de la galería`,
    };
  }

  /**
   * Inicializa o sincroniza la sesión del borrador para `(storeId, conversationId)`.
   * Valida que la app admita chat y que el borrador
   * entrante cumpla `app-page.contract.ts`.
   *
   * Si el borrador entrante difiere del `current_document` almacenado (por una
   * edición manual en el editor o una propuesta no aplicada), reconcilia la
   * pila de `history` truncando snapshots obsoletos para que descartar nunca
   * restaure un documento desactualizado.
   */
  async initOrSyncSession(params: {
    storeId: number;
    userId: number;
    conversationId: number;
    appKind: string;
    draft?: unknown;
    mediaBaseUrl?: string;
    turnId?: string;
  }): Promise<VexDesignSession> {
    if (!isDesignChatAppKind(params.appKind)) {
      throw new Error(
        `La app "${params.appKind}" no admite el chat de diseño con Vex.`,
      );
    }

    const appKind = params.appKind;
    const incomingDraft = await this.resolveValidatedDraft(
      params.storeId,
      appKind,
      params.draft,
    );

    const existing = await this.loadSession(
      params.storeId,
      params.conversationId,
    );

    if (existing) {
      if (existing.app_kind !== appKind) {
        throw new Error(
          `Esta conversación pertenece a "${existing.app_kind}" y no puede editar "${appKind}".`,
        );
      }
      if (existing.user_id !== params.userId) {
        throw new Error(
          'Esta conversación pertenece a otro usuario de la tienda.',
        );
      }

      const reconciledHistory = this.reconcileHistoryForDraft(
        existing,
        incomingDraft,
      );

      const next: VexDesignSession = {
        ...existing,
        current_document: cloneDoc(incomingDraft),
        history: reconciledHistory,
        active_turn_id: params.turnId ?? null,
        last_discarded: null,
        media_base_url: params.mediaBaseUrl ?? existing.media_base_url,
        updated_at: new Date().toISOString(),
      };
      await this.saveSession(next);
      return next;
    }

    const created: VexDesignSession = {
      store_id: params.storeId,
      user_id: params.userId,
      conversation_id: params.conversationId,
      app_kind: appKind,
      initial_document: cloneDoc(incomingDraft),
      current_document: cloneDoc(incomingDraft),
      history: [],
      active_turn_id: params.turnId ?? null,
      last_discarded: null,
      media_base_url: params.mediaBaseUrl,
      updated_at: new Date().toISOString(),
    };
    await this.saveSession(created);
    return created;
  }

  /** Devuelve el resumen del borrador actual y fotos de galería disponibles. */
  async readDraft(
    storeId: number,
    conversationId: number,
    expectedAppKind?: DesignChatAppKind,
  ): Promise<VexDesignReadResult | null> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return null;
    if (expectedAppKind && session.app_kind !== expectedAppKind) return null;

    const galleryImages = await this.listStoreGalleryImages(storeId);
    if (session.app_kind === 'landing') {
      const landing = asLanding(session.current_document);
      return {
        app_kind: session.app_kind,
        // Las claves del tema de la landing difieren de las de las páginas.
        theme: (landing.theme ?? {}) as unknown as AppPageTheme,
        hero: null,
        blocks: landing.blocks.map((b) => ({
          id: b.id,
          type: b.type,
          enabled: b.hidden !== true,
          props: b.props,
        })),
        history_depth: session.history.length,
        can_discard: session.history.length > 0,
        gallery_images: galleryImages,
      };
    }
    return {
      app_kind: session.app_kind,
      theme: session.current_document.theme ?? {},
      hero: session.current_document.hero ?? null,
      blocks: session.current_document.blocks.map((b) => ({
        id: b.id,
        type: b.type,
        enabled: b.enabled,
        props: b.props,
      })),
      history_depth: session.history.length,
      can_discard: session.history.length > 0,
      gallery_images: galleryImages,
    };
  }

  /** Construye el contexto completo de diseño para el prompt del turno de Vex. */
  async buildPromptContext(
    storeId: number,
    conversationId: number,
    options?: { uploadedMediaIds?: number[] },
  ): Promise<string | null> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return null;
    // Solo fotos activas de ESTA tienda; los ids ajenos se ignoran en silencio.
    const uploadedMedia = await this.resolveUploadedMedia(
      storeId,
      options?.uploadedMediaIds,
    );
    const galleryImages = await this.listStoreGalleryImages(
      storeId,
      uploadedMedia.map((m) => m.id),
    );
    const storeContext = await this.readStoreContext(storeId);
    return buildDesignChatPromptContext({
      appKind: session.app_kind,
      draft: session.current_document,
      galleryImages,
      storeContext,
      uploadedMedia,
    });
  }

  /** Filtra los ids a imágenes activas de la tienda (kind image, no borradas). */
  private async resolveUploadedMedia(
    storeId: number,
    ids?: number[],
  ): Promise<VexDesignUploadedMedia[]> {
    const unique = [
      ...new Set((ids ?? []).filter((id) => Number.isInteger(id) && id > 0)),
    ].slice(0, 6);
    if (unique.length === 0) return [];
    try {
      const rows = await this.prisma.store_app_media.findMany({
        where: {
          id: { in: unique },
          store_id: storeId,
          kind: 'image',
          deleted_at: null,
        },
        select: { id: true, alt: true },
      });
      return rows
        .filter((row) => unique.includes(row.id))
        .map((row) => ({ id: row.id, alt: row.alt }));
    } catch {
      return [];
    }
  }

  /**
   * Lee (acotado y por tienda) nombre, nicho, branding y resumen del catálogo.
   * `stores` no tiene scope automático: se filtra siempre por `storeId`.
   * Un fallo de lectura devuelve `null` (el prompt lo declara, no inventa).
   */
  private async readStoreContext(
    storeId: number,
  ): Promise<VexDesignStoreContext | null> {
    try {
      const [store, settingsRow] = await Promise.all([
        this.prisma.stores.findFirst({
          where: { id: storeId },
          select: {
            name: true,
            logo_url: true,
            store_type: true,
            industries: true,
          },
        }),
        this.prisma.store_settings.findFirst({
          where: { store_id: storeId },
          select: { settings: true },
        }),
      ]);
      const settings = isPlainObject(settingsRow?.settings)
        ? settingsRow.settings
        : {};
      const branding = isPlainObject(settings['branding'])
        ? settings['branding']
        : {};
      // QUI-1091: los colores de fábrica (`default-store-settings.ts`) no son
      // la marca de la tienda: una tienda que nunca la configuró cuenta como
      // «sin colores configurados».
      const factoryBranding = getDefaultStoreSettings().branding as unknown as Record<string, unknown>;
      const color = (key: string): string | null => {
        const value = branding[key];
        if (typeof value !== 'string' || !HEX_COLOR_RE.test(value.trim())) return null;
        const factory = factoryBranding[key];
        if (typeof factory === 'string' && factory.trim().toLowerCase() === value.trim().toLowerCase()) {
          return null;
        }
        return value.trim();
      };

      const catalogSelect = {
        name: true,
        base_price: true,
        product_images: { take: 1, select: { id: true } },
      } as const;
      // QUI-1091: los platos de restaurante (`prepared`) también son productos.
      const readGroup = async (types: Array<'physical' | 'prepared' | 'service'>) => {
        const where = {
          store_id: storeId,
          state: 'active' as const,
          product_type: { in: types },
        };
        const [total, rows] = await Promise.all([
          this.prisma.products.count({ where }),
          this.prisma.products.findMany({
            where,
            orderBy: { id: 'desc' },
            take: CONTEXT_CATALOG_LIMIT,
            select: catalogSelect,
          }),
        ]);
        return {
          total,
          items: rows.map((row) => ({
            name: String(row.name),
            price:
              row.base_price !== null && row.base_price !== undefined
                ? String(row.base_price)
                : null,
            has_image: (row.product_images?.length ?? 0) > 0,
          })),
        };
      };
      const [products, services] = await Promise.all([
        readGroup(['physical', 'prepared']),
        readGroup(['service']),
      ]);

      return {
        name: store?.name ?? null,
        store_type: store?.store_type ?? null,
        industries: Array.isArray(store?.industries)
          ? store.industries.map(String)
          : [],
        branding: {
          primary_color: color('primary_color'),
          secondary_color: color('secondary_color'),
          accent_color: color('accent_color'),
          has_logo: Boolean(
            (typeof branding['logo_url'] === 'string' &&
              branding['logo_url']) ||
              store?.logo_url,
          ),
        },
        products,
        services,
      };
    } catch (error) {
      this.logger.warn(
        `No se pudo leer el contexto de la tienda ${storeId} para el diseño: ${(error as Error).message}`,
      );
      return null;
    }
  }

  /** Devuelve el último cambio registrado en la sesión (para emitir frames SSE). */
  async getLatestState(
    storeId: number,
    conversationId: number,
    expectedAppKind?: DesignChatAppKind,
  ): Promise<{
    app_kind: DesignChatAppKind;
    document: AppPageDocument;
    initial_document: AppPageDocument;
    latest_change: VexDesignChangeEntry | null;
    last_discarded: VexDesignDiscardedInfo | null;
    history_depth: number;
    can_discard: boolean;
  } | null> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return null;
    if (expectedAppKind && session.app_kind !== expectedAppKind) return null;

    return {
      app_kind: session.app_kind,
      document: cloneDoc(session.current_document),
      initial_document: cloneDoc(session.initial_document),
      latest_change:
        session.history.length > 0
          ? session.history[session.history.length - 1]
          : null,
      last_discarded: session.last_discarded ?? null,
      history_depth: session.history.length,
      can_discard: session.history.length > 0,
    };
  }

  /**
   * Aplica UNA operación acotada al borrador de la conversación.
   * Si la validación del contrato falla, devuelve error legible y deja el
   * borrador y la pila completamente intactos.
   *
   * Cuando hay un turno activo (`turnId` o `session.active_turn_id`), varios
   * parches del mismo turno se agrupan en una única entrada de `history` para
   * que un solo «Descartar» revierta todo el turno sin dejar residuos en Redis.
   */
  async patchDraft(
    storeId: number,
    conversationId: number,
    operation: VexDesignOperation,
    expectedAppKind?: DesignChatAppKind,
    options?: { turnId?: string },
  ): Promise<VexDesignPatchResult> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) {
      return {
        ok: false,
        error:
          'No hay un borrador abierto para esta conversación. Abre el editor de la app e inténtalo de nuevo.',
      };
    }
    if (expectedAppKind && session.app_kind !== expectedAppKind) {
      return {
        ok: false,
        error: `La conversación está asociada a "${session.app_kind}" y no a "${expectedAppKind}".`,
      };
    }

    const previous = cloneDoc(session.current_document);

    if (session.app_kind === 'landing') {
      const applied = await this.applyLandingOperation(
        session,
        asLanding(cloneDoc(session.current_document)),
        operation,
      );
      if (!applied.ok) return applied;
      const validation = validateCrmLandingDocument(applied.draft);
      if (!validation.valid) {
        return {
          ok: false,
          error: `El cambio no cumple el contrato de la landing: ${validation.errors.slice(0, 4).join(' ')}`,
        };
      }
      return this.commitPatch(
        session,
        previous,
        fromLanding(applied.draft),
        applied.summary,
        applied.touchedBlockId,
        operation.op,
        options,
      );
    }

    const draft = cloneDoc(session.current_document);

    let summary = '';
    let touchedBlockId: string | null = null;

    switch (operation.op) {
      case 'set_theme': {
        const res = this.applySetTheme(draft, operation);
        if (!res.ok) return res;
        summary = res.summary;
        touchedBlockId = null;
        break;
      }
      case 'set_block_prop': {
        const res = this.applySetBlockProp(session.app_kind, draft, operation);
        if (!res.ok) return res;
        summary = res.summary;
        touchedBlockId = res.touchedBlockId;
        break;
      }
      case 'set_block_media': {
        const res = await this.applySetBlockMedia(
          session,
          draft,
          operation,
        );
        if (!res.ok) return res;
        summary = res.summary;
        touchedBlockId = res.touchedBlockId;
        break;
      }
      case 'add_block': {
        const res = this.applyAddBlock(session.app_kind, draft, operation);
        if (!res.ok) return res;
        summary = res.summary;
        touchedBlockId = res.touchedBlockId;
        break;
      }
      case 'remove_block': {
        const res = this.applyRemoveBlock(draft, operation);
        if (!res.ok) return res;
        summary = res.summary;
        touchedBlockId = res.touchedBlockId;
        break;
      }
      case 'reorder_blocks': {
        const res = this.applyReorderBlocks(draft, operation);
        if (!res.ok) return res;
        summary = res.summary;
        touchedBlockId = res.touchedBlockId;
        break;
      }
      case 'apply_preset': {
        const res = this.applyPreset(session.app_kind, draft, operation);
        if (!res.ok) return res;
        summary = res.summary;
        touchedBlockId = null;
        break;
      }
      case 'set_brand': {
        const res = await this.applySetBrand(session, draft, operation);
        if (!res.ok) return res;
        summary = res.summary;
        touchedBlockId = null;
        break;
      }
      default:
        return {
          ok: false,
          error: `Operación "${String((operation as { op?: unknown }).op)}" no permitida.`,
        };
    }

    // Validación obligatoria con el mismo parser del contrato (`app-page.contract.ts`).
    const validation = validateAppPage(session.app_kind, draft);
    if (!validation.valid || !validation.value) {
      return {
        ok: false,
        error: `El cambio no cumple el contrato de la app: ${validation.errors.slice(0, 4).join(' ')}`,
      };
    }

    return this.commitPatch(
      session,
      previous,
      validation.value,
      summary,
      touchedBlockId,
      operation.op,
      options,
    );
  }

  /** Registra el parche validado en la pila (agrupando por turno) y persiste la sesión. */
  private async commitPatch(
    session: VexDesignSession,
    previous: AppPageDocument,
    nextDoc: AppPageDocument,
    summary: string,
    touchedBlockId: string | null,
    op: VexDesignOpName,
    options?: { turnId?: string },
  ): Promise<VexDesignPatchResult> {
    const now = new Date().toISOString();
    const effectiveTurnId = options?.turnId ?? session.active_turn_id ?? undefined;
    const topEntry =
      session.history.length > 0
        ? session.history[session.history.length - 1]
        : null;

    let nextHistory: VexDesignChangeEntry[];
    if (effectiveTurnId && topEntry && topEntry.turn_id === effectiveTurnId) {
      // Agrupa todos los parches de un mismo turno en un solo punto de la pila,
      // conservando el `previous` previo al turno para revertirlos en bloque.
      const merged: VexDesignChangeEntry = {
        ...topEntry,
        document: cloneDoc(nextDoc),
        summary: topEntry.summary ? `${topEntry.summary}; ${summary}` : summary,
        last_patch_summary: summary,
        touched_block_id: touchedBlockId ?? topEntry.touched_block_id,
        last_patch_touched_block_id: touchedBlockId,
        op,
        created_at: now,
      };
      nextHistory = [...session.history.slice(0, -1), merged];
    } else {
      const entry: VexDesignChangeEntry = {
        ...(effectiveTurnId ? { turn_id: effectiveTurnId } : {}),
        previous,
        document: cloneDoc(nextDoc),
        summary,
        last_patch_summary: summary,
        touched_block_id: touchedBlockId,
        last_patch_touched_block_id: touchedBlockId,
        op,
        created_at: now,
      };
      nextHistory = [...session.history, entry];
      // Tope de 20 elementos en la pila de historial del borrador.
      while (nextHistory.length > VEX_DESIGN_MAX_HISTORY) {
        nextHistory.shift();
      }
    }

    const updatedSession: VexDesignSession = {
      ...session,
      current_document: cloneDoc(nextDoc),
      history: nextHistory,
      last_discarded: null,
      updated_at: now,
    };
    await this.saveSession(updatedSession);

    return {
      ok: true,
      app_kind: session.app_kind,
      op,
      document: nextDoc,
      summary,
      touched_block_id: touchedBlockId,
      history_depth: nextHistory.length,
      can_discard: nextHistory.length > 0,
    };
  }

  /** Descarta el último cambio aplicado al borrador (undo del borrador, no del publicado). */
  async discardLast(
    storeId: number,
    conversationId: number,
    expectedAppKind?: DesignChatAppKind,
  ): Promise<VexDesignDiscardResult> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) {
      return {
        ok: false,
        error: 'No hay una sesión de diseño activa para esta conversación.',
      };
    }
    if (expectedAppKind && session.app_kind !== expectedAppKind) {
      return {
        ok: false,
        error: `La conversación pertenece a "${session.app_kind}" y no a "${expectedAppKind}".`,
      };
    }
    if (session.history.length === 0) {
      return {
        ok: false,
        error: 'No hay cambios recientes en el borrador para descartar.',
      };
    }

    const nextHistory = [...session.history];
    const popped = nextHistory.pop()!;
    const restored = cloneDoc(popped.previous);
    const now = new Date().toISOString();

    const updatedSession: VexDesignSession = {
      ...session,
      current_document: restored,
      history: nextHistory,
      last_discarded: {
        summary: popped.summary,
        touched_block_id: popped.touched_block_id,
        discarded_at: now,
      },
      updated_at: now,
    };
    await this.saveSession(updatedSession);

    return {
      ok: true,
      app_kind: session.app_kind,
      document: cloneDoc(restored),
      discarded_summary: popped.summary,
      touched_block_id: popped.touched_block_id,
      history_depth: nextHistory.length,
      can_discard: nextHistory.length > 0,
    };
  }

  /** Revierte el borrador al documento previo al inicio de la conversación. */
  async resetToInitial(
    storeId: number,
    conversationId: number,
    expectedAppKind?: DesignChatAppKind,
  ): Promise<VexDesignResetResult> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) {
      return {
        ok: false,
        error: 'No hay una sesión de diseño activa para esta conversación.',
      };
    }
    if (expectedAppKind && session.app_kind !== expectedAppKind) {
      return {
        ok: false,
        error: `La conversación pertenece a "${session.app_kind}" y no a "${expectedAppKind}".`,
      };
    }

    const restored = cloneDoc(session.initial_document);
    const updatedSession: VexDesignSession = {
      ...session,
      current_document: restored,
      history: [],
      active_turn_id: null,
      last_discarded: null,
      updated_at: new Date().toISOString(),
    };
    await this.saveSession(updatedSession);

    return {
      ok: true,
      app_kind: session.app_kind,
      document: cloneDoc(restored),
      history_depth: 0,
      can_discard: false,
    };
  }

  // ---------------------------------------------------------------------------
  // Operaciones acotadas
  // ---------------------------------------------------------------------------

  private applySetTheme(
    draft: AppPageDocument,
    op: VexDesignSetThemeOp,
  ): { ok: true; summary: string } | { ok: false; error: string } {
    if (!isPlainObject(op.tokens) || Object.keys(op.tokens).length === 0) {
      return {
        ok: false,
        error: 'Debes indicar al menos un token de tema en "tokens".',
      };
    }

    const nextTheme: Record<string, unknown> = { ...(draft.theme ?? {}) };
    const changedLabels: string[] = [];

    for (const [key, value] of Object.entries(op.tokens)) {
      if (!(key in APP_THEME_FIELDS)) {
        return {
          ok: false,
          error: `El token de tema "${key}" no existe en el catálogo permitido.`,
        };
      }
      if (value === null || value === '') {
        delete nextTheme[key];
        changedLabels.push(`${THEME_TOKEN_LABELS[key] ?? key} restaurado`);
      } else {
        nextTheme[key] = value;
        changedLabels.push(
          `${THEME_TOKEN_LABELS[key] ?? key}: ${String(value)}`,
        );
      }
    }

    if (Object.keys(nextTheme).length > 0) {
      draft.theme = nextTheme as AppPageDocument['theme'];
    } else {
      delete draft.theme;
    }

    return {
      ok: true,
      summary: `Tema: ${changedLabels.join('; ')}`,
    };
  }

  private applySetBlockProp(
    appKind: PageDesignKind,
    draft: AppPageDocument,
    op: VexDesignSetBlockPropOp,
  ):
    | { ok: true; summary: string; touchedBlockId: string }
    | { ok: false; error: string } {
    const blockId = typeof op.block_id === 'string' ? op.block_id.trim() : '';
    const prop = typeof op.prop === 'string' ? op.prop.trim() : '';
    if (!blockId || !prop) {
      return {
        ok: false,
        error: 'Debes indicar "block_id" y "prop" para modificar una propiedad.',
      };
    }

    // Caso 1: portada virtual (`hero`).
    if (blockId === 'hero') {
      const fieldSpec = appHeroFieldsFor(appKind)[prop];
      if (!fieldSpec) {
        return {
          ok: false,
          error: `La propiedad "${prop}" no existe en el catálogo de la portada (hero).`,
        };
      }
      // Las imágenes deben ir por `set_block_media` (nunca URLs externas libres).
      const urlError = this.rejectExternalUrlValue(
        prop,
        fieldSpec,
        op.value,
        'set_block_prop',
      );
      if (urlError) {
        return { ok: false, error: urlError };
      }
      const nextHero: Record<string, unknown> = { ...(draft.hero ?? {}) };
      if (op.value === null || op.value === '') {
        delete nextHero[prop];
      } else {
        nextHero[prop] = op.value;
      }
      if (Object.keys(nextHero).length > 0) {
        draft.hero = nextHero as AppPageDocument['hero'];
      } else {
        delete draft.hero;
      }
      return {
        ok: true,
        touchedBlockId: 'hero',
        summary: `Portada: ${this.describePropChange(prop, op.value)}`,
      };
    }

    // Caso 2: bloque dentro de `blocks[]`.
    const block = draft.blocks.find((b) => b.id === blockId);
    if (!block) {
      return {
        ok: false,
        error: `No existe ningún bloque con id "${blockId}" en el borrador.`,
      };
    }

    if (prop === 'enabled') {
      if (typeof op.value !== 'boolean') {
        return {
          ok: false,
          error: 'La propiedad "enabled" debe ser verdadero o falso.',
        };
      }
      block.enabled = op.value;
      return {
        ok: true,
        touchedBlockId: block.id,
        summary: `${blockLabel(block.type)}: ${op.value ? 'visible' : 'oculto'}`,
      };
    }

    const blockSpec = APP_PAGE_BLOCKS[appKind][block.type];
    const fieldSpec = blockSpec?.[prop];
    if (!fieldSpec) {
      return {
        ok: false,
        error: `La propiedad "${prop}" no existe en el catálogo del bloque "${block.type}".`,
      };
    }

    const urlError = this.rejectExternalUrlValue(
      prop,
      fieldSpec,
      op.value,
      'set_block_prop',
    );
    if (urlError) {
      return { ok: false, error: urlError };
    }

    const nextProps: Record<string, unknown> = { ...block.props };
    if (op.value === null || op.value === '') {
      delete nextProps[prop];
    } else {
      nextProps[prop] = op.value;
    }
    block.props = nextProps;

    return {
      ok: true,
      touchedBlockId: block.id,
      summary: `${blockLabel(block.type)}: ${this.describePropChange(prop, op.value)}`,
    };
  }

  /** Cambia el logo / colores de la PÁGINA pública (`document.brand`), nunca `store_settings`. */
  private async applySetBrand(
    session: VexDesignSession,
    draft: AppPageDocument,
    op: VexDesignSetBrandOp,
  ): Promise<{ ok: true; summary: string } | { ok: false; error: string }> {
    const hasLogo = op.logo_media_id !== undefined && op.logo_media_id !== null;
    const hasPrimary =
      op.primary_color !== undefined && op.primary_color !== null;
    const hasSecondary =
      op.secondary_color !== undefined && op.secondary_color !== null;
    if (!hasLogo && !hasPrimary && !hasSecondary) {
      return {
        ok: false,
        error:
          'Indica al menos "logo_media_id", "primary_color" o "secondary_color" para cambiar la marca de la página.',
      };
    }
    for (const [key, value] of [
      ['primary_color', op.primary_color],
      ['secondary_color', op.secondary_color],
    ] as const) {
      if (
        value !== undefined &&
        value !== null &&
        (typeof value !== 'string' || !HEX_COLOR_RE.test(value))
      ) {
        return {
          ok: false,
          error: `"${key}" debe ser un color hexadecimal #RRGGBB (por ejemplo #1A73E8).`,
        };
      }
    }

    const nextBrand: Record<string, unknown> = { ...(draft.brand ?? {}) };
    const parts: string[] = [];

    if (hasLogo) {
      const mediaId = op.logo_media_id;
      if (typeof mediaId !== 'number' || !Number.isInteger(mediaId) || mediaId < 1) {
        return {
          ok: false,
          error:
            'Debes indicar un "logo_media_id" entero positivo de la galería de la tienda (nunca una URL externa).',
        };
      }
      // Validación estricta de tenant: solo imágenes activas de ESTA tienda.
      const media = await this.prisma.store_app_media.findFirst({
        where: {
          id: mediaId,
          store_id: session.store_id,
          kind: 'image',
          deleted_at: null,
        },
        select: { id: true, public_token: true, alt: true },
      });
      if (!media) {
        return {
          ok: false,
          error: `No encontré la imagen #${mediaId} en la galería de esta tienda.`,
        };
      }
      nextBrand['logo_url'] = this.buildStableMediaUrl(
        media.public_token,
        session.media_base_url,
      );
      parts.push(
        media.alt ? `logo «${media.alt}»` : `logo de la galería (#${media.id})`,
      );
    }
    if (hasPrimary) {
      nextBrand['primary_color'] = op.primary_color;
      parts.push(`color principal ${op.primary_color}`);
    }
    if (hasSecondary) {
      nextBrand['secondary_color'] = op.secondary_color;
      parts.push(`color secundario ${op.secondary_color}`);
    }

    draft.brand = nextBrand as AppPageDocument['brand'];
    return { ok: true, summary: `Marca de la página: ${parts.join(', ')}` };
  }

  private async applySetBlockMedia(
    session: VexDesignSession,
    draft: AppPageDocument,
    op: VexDesignSetBlockMediaOp,
  ): Promise<
    | { ok: true; summary: string; touchedBlockId: string }
    | { ok: false; error: string }
  > {
    if (op.url !== undefined) {
      return {
        ok: false,
        error:
          'No se permiten URLs externas. Usa únicamente un "media_id" de la galería de la tienda.',
      };
    }

    if (
      typeof op.media_id !== 'number' ||
      !Number.isInteger(op.media_id) ||
      op.media_id < 1
    ) {
      return {
        ok: false,
        error:
          'Debes indicar un "media_id" entero positivo de la galería de la tienda (nunca una URL externa).',
      };
    }

    const blockId = typeof op.block_id === 'string' ? op.block_id.trim() : '';
    if (!blockId) {
      return {
        ok: false,
        error: 'Debes indicar el "block_id" donde se colocará la imagen.',
      };
    }

    // Validación estricta de tenant: solo imágenes activas de ESTA tienda.
    const media = await this.prisma.store_app_media.findFirst({
      where: {
        id: op.media_id,
        store_id: session.store_id,
        kind: 'image',
        deleted_at: null,
      },
      select: { id: true, public_token: true, alt: true },
    });

    if (!media) {
      return {
        ok: false,
        error: `No encontré la imagen #${op.media_id} en la galería de esta tienda.`,
      };
    }

    const stableUrl = this.buildStableMediaUrl(
      media.public_token,
      session.media_base_url,
    );
    const imageLabel = media.alt ? `imagen «${media.alt}»` : `imagen de la galería (#${media.id})`;

    // Portada (`hero`)
    if (blockId === 'hero') {
      const targetProp = op.prop?.trim() || 'image_url';
      if (targetProp !== 'image_url' && targetProp !== 'background_image_url') {
        return {
          ok: false,
          error: `La portada solo admite imágenes en "image_url" o "background_image_url", no en "${targetProp}".`,
        };
      }
      draft.hero = {
        ...(draft.hero ?? {}),
        [targetProp]: stableUrl,
      };
      return {
        ok: true,
        touchedBlockId: 'hero',
        summary:
          targetProp === 'background_image_url'
            ? `Portada: fondo con ${imageLabel}`
            : `Portada: ${imageLabel}`,
      };
    }

    const block = draft.blocks.find((b) => b.id === blockId);
    if (!block) {
      return {
        ok: false,
        error: `No existe ningún bloque con id "${blockId}" en el borrador.`,
      };
    }

    const blockSpec =
      APP_PAGE_BLOCKS[session.app_kind as PageDesignKind][block.type];
    const targetProp =
      op.prop?.trim() ||
      (block.type === 'gallery'
        ? 'image_urls'
        : blockSpec?.['image_url']
          ? 'image_url'
          : 'background_image_url');

    // Caso 1: `gallery.image_urls`
    if (targetProp === 'image_urls') {
      const field = blockSpec?.['image_urls'];
      if (!field || field.kind !== 'url_list') {
        return {
          ok: false,
          error: `El bloque "${block.type}" no admite una lista de imágenes en "image_urls".`,
        };
      }
      const current = Array.isArray(block.props['image_urls'])
        ? [...(block.props['image_urls'] as string[])]
        : [];
      if (op.item_index !== undefined) {
        if (
          typeof op.item_index !== 'number' ||
          !Number.isInteger(op.item_index) ||
          op.item_index < 0 ||
          op.item_index >= current.length
        ) {
          return {
            ok: false,
            error: `El índice ${String(op.item_index)} no existe en "${block.id}.image_urls".`,
          };
        }
        current[op.item_index] = stableUrl;
      } else {
        if (current.length >= field.max) {
          return {
            ok: false,
            error: `La galería ya alcanzó el máximo de ${field.max} imágenes.`,
          };
        }
        current.push(stableUrl);
      }
      block.props = { ...block.props, image_urls: current };
      return {
        ok: true,
        touchedBlockId: block.id,
        summary: `${blockLabel(block.type)}: ${imageLabel}`,
      };
    }

    // Caso 2: imagen dentro de `items[item_index]` (ej. `highlights.items[].image_url` o `team.items[].photo_url`)
    if (
      (targetProp === 'items.image_url' || targetProp === 'items.photo_url') &&
      blockSpec?.['items']?.kind === 'list'
    ) {
      const subKey = targetProp.split('.')[1];
      const listSpec = blockSpec['items'];
      if (listSpec.item[subKey]?.kind !== 'url') {
        return {
          ok: false,
          error: `El bloque "${block.type}" no admite imágenes en "${targetProp}".`,
        };
      }
      const items = Array.isArray(block.props['items'])
        ? [...(block.props['items'] as Array<Record<string, unknown>>)]
        : [];
      const index = op.item_index ?? 0;
      if (!Number.isInteger(index) || index < 0 || index >= items.length) {
        return {
          ok: false,
          error: `El elemento ${index} no existe en "${block.id}.items".`,
        };
      }
      items[index] = { ...items[index], [subKey]: stableUrl };
      block.props = { ...block.props, items };
      return {
        ok: true,
        touchedBlockId: block.id,
        summary: `${blockLabel(block.type)} (elemento ${index + 1}): ${imageLabel}`,
      };
    }

    // Caso 3: campo escalar `url` del catálogo (`image_url`, `background_image_url`)
    const scalarSpec = blockSpec?.[targetProp];
    if (!scalarSpec || scalarSpec.kind !== 'url' || targetProp === 'map_url') {
      return {
        ok: false,
        error: `La propiedad "${targetProp}" del bloque "${block.type}" no acepta imágenes de la galería.`,
      };
    }

    block.props = { ...block.props, [targetProp]: stableUrl };
    return {
      ok: true,
      touchedBlockId: block.id,
      summary: `${blockLabel(block.type)}: ${imageLabel}`,
    };
  }

  private applyAddBlock(
    appKind: PageDesignKind,
    draft: AppPageDocument,
    op: VexDesignAddBlockOp,
  ):
    | { ok: true; summary: string; touchedBlockId: string }
    | { ok: false; error: string } {
    const blockType =
      typeof op.block_type === 'string' ? op.block_type.trim() : '';
    const catalog = APP_PAGE_BLOCKS[appKind];
    if (!blockType || !(blockType in catalog)) {
      return {
        ok: false,
        error: `El tipo de bloque "${blockType}" no está disponible en ${appKind}.`,
      };
    }

    if (draft.blocks.length >= MAX_APP_PAGE_BLOCKS) {
      return {
        ok: false,
        error: `La página ya tiene el máximo permitido de ${MAX_APP_PAGE_BLOCKS} secciones.`,
      };
    }

    if (
      SINGLE_APP_PAGE_BLOCKS[appKind].includes(blockType) &&
      draft.blocks.some((b) => b.type === blockType)
    ) {
      return {
        ok: false,
        error: `La sección "${blockLabel(blockType)}" solo puede aparecer una vez en esta app.`,
      };
    }

    const props = isPlainObject(op.props) ? { ...op.props } : {};
    const spec = catalog[blockType];
    for (const [key, val] of Object.entries(props)) {
      const fieldSpec = spec[key];
      if (!fieldSpec) {
        return {
          ok: false,
          error: `La propiedad "${key}" no existe en el catálogo del bloque "${blockType}".`,
        };
      }
      const urlError = this.rejectExternalUrlValue(
        key,
        fieldSpec,
        val,
        'add_block',
      );
      if (urlError) {
        return { ok: false, error: urlError };
      }
    }

    const id = this.generateBlockId(draft.blocks, blockType, op.id);
    if (!id) {
      return {
        ok: false,
        error: `El identificador "${String(op.id)}" no es válido o ya existe.`,
      };
    }

    const newBlock: AppPageBlock = {
      id,
      type: blockType,
      enabled: op.enabled !== false,
      props,
    };

    const position =
      typeof op.position === 'number' && Number.isInteger(op.position)
        ? Math.max(0, Math.min(draft.blocks.length, op.position))
        : draft.blocks.length;

    draft.blocks.splice(position, 0, newBlock);

    return {
      ok: true,
      touchedBlockId: id,
      summary: `Sección agregada: ${blockLabel(blockType)}`,
    };
  }

  private applyRemoveBlock(
    draft: AppPageDocument,
    op: VexDesignRemoveBlockOp,
  ):
    | { ok: true; summary: string; touchedBlockId: string | null }
    | { ok: false; error: string } {
    const blockId = typeof op.block_id === 'string' ? op.block_id.trim() : '';
    if (!blockId) {
      return { ok: false, error: 'Debes indicar el "block_id" a eliminar.' };
    }
    if (blockId === 'hero') {
      return {
        ok: false,
        error:
          'La portada (hero) no se puede eliminar; puedes ajustar sus campos o limpiarla.',
      };
    }
    const index = draft.blocks.findIndex((b) => b.id === blockId);
    if (index < 0) {
      return {
        ok: false,
        error: `No existe ningún bloque con id "${blockId}" en el borrador.`,
      };
    }
    const [removed] = draft.blocks.splice(index, 1);
    return {
      ok: true,
      touchedBlockId: null,
      summary: `Sección eliminada: ${blockLabel(removed.type)}`,
    };
  }

  private applyReorderBlocks(
    draft: AppPageDocument,
    op: VexDesignReorderBlocksOp,
  ):
    | { ok: true; summary: string; touchedBlockId: string | null }
    | { ok: false; error: string } {
    if (!Array.isArray(op.block_ids) || op.block_ids.length === 0) {
      return {
        ok: false,
        error: 'Debes indicar el nuevo orden completo en "block_ids".',
      };
    }

    const byId = new Map(draft.blocks.map((b) => [b.id, b]));
    const requested = op.block_ids.filter(
      (id): id is string => typeof id === 'string' && id !== 'hero',
    );
    const unique = new Set(requested);

    if (
      unique.size !== draft.blocks.length ||
      requested.length !== draft.blocks.length ||
      requested.some((id) => !byId.has(id))
    ) {
      return {
        ok: false,
        error:
          'El nuevo orden debe incluir exactamente los mismos ids de bloques actuales sin duplicados ni faltantes.',
      };
    }

    draft.blocks = requested.map((id) => byId.get(id)!);
    return {
      ok: true,
      touchedBlockId: draft.blocks[0]?.id ?? null,
      summary: `Secciones reordenadas (${draft.blocks.map((b) => blockLabel(b.type)).join(' → ')})`,
    };
  }

  private applyPreset(
    appKind: DesignChatAppKind,
    draft: AppPageDocument,
    op: VexDesignApplyPresetOp,
  ): { ok: true; summary: string } | { ok: false; error: string } {
    const presetId =
      typeof op.preset_id === 'string' ? op.preset_id.trim() : '';
    const preset = findPresetForApp(appKind, presetId);
    if (!preset) {
      const available = listPresetsForApp(appKind)
        .map((p) => p.id)
        .join(', ');
      return {
        ok: false,
        error: `El preset "${presetId}" no existe para esta app. Disponibles: ${available}.`,
      };
    }

    draft.theme = { ...preset.theme };
    if (preset.hero_defaults) {
      draft.hero = {
        ...(draft.hero ?? {}),
        ...preset.hero_defaults,
      };
    }

    return {
      ok: true,
      summary: `Estilo aplicado: ${preset.name} (${preset.industry})`,
    };
  }

  // ---------------------------------------------------------------------------
  // Operaciones de la landing (QUI-1091 Fase B)
  // ---------------------------------------------------------------------------

  /**
   * Aplica UNA operación al borrador de la landing (`CrmLandingDocument`).
   * Las secciones, únicas y tope salen del registro de secciones; los props
   * de cada sección, de `vex-design.landing.ts`. `apply_preset` y `set_brand`
   * no existen en la landing y se rechazan sin tocar nada.
   */
  private async applyLandingOperation(
    session: VexDesignSession,
    draft: CrmLandingDocument,
    op: VexDesignOperation,
  ): Promise<
    | {
        ok: true;
        draft: CrmLandingDocument;
        summary: string;
        touchedBlockId: string | null;
      }
    | { ok: false; error: string }
  > {
    let res:
      | { ok: true; summary: string; touchedBlockId: string | null }
      | { ok: false; error: string };
    switch (op.op) {
      case 'set_theme':
        res = this.landingSetTheme(draft, op);
        break;
      case 'set_block_prop':
        res = this.landingSetBlockProp(draft, op);
        break;
      case 'set_block_media':
        res = await this.landingSetBlockMedia(session, draft, op);
        break;
      case 'add_block':
        res = this.landingAddBlock(draft, op);
        break;
      case 'remove_block':
        res = this.landingRemoveBlock(draft, op);
        break;
      case 'reorder_blocks':
        res = this.landingReorderBlocks(draft, op);
        break;
      case 'apply_preset':
        return {
          ok: false,
          error:
            'La landing no usa presets de estilo. Ajusta los colores, las tipografías y los bordes con "set_theme".',
        };
      case 'set_brand':
        return {
          ok: false,
          error:
            'La landing no tiene "set_brand". Usa "set_theme" para los colores (primary_color, secondary_color) y "set_block_media" con block_id="theme" y prop="logo_url" para el logo.',
        };
      default:
        return {
          ok: false,
          error: `Operación "${String((op as { op?: unknown }).op)}" no permitida.`,
        };
    }
    return res.ok ? { ...res, draft } : res;
  }

  private landingSetTheme(
    draft: CrmLandingDocument,
    op: VexDesignSetThemeOp,
  ): { ok: true; summary: string; touchedBlockId: null } | { ok: false; error: string } {
    if (!isPlainObject(op.tokens) || Object.keys(op.tokens).length === 0) {
      return {
        ok: false,
        error: 'Debes indicar al menos un token de tema en "tokens".',
      };
    }
    const nextTheme: Record<string, unknown> = { ...(draft.theme ?? {}) };
    const changed: string[] = [];
    for (const [key, value] of Object.entries(op.tokens)) {
      const spec = LANDING_THEME_FIELDS[key];
      if (!spec) {
        return {
          ok: false,
          error: `El token de tema "${key}" no existe en la landing. Permitidos: ${Object.keys(LANDING_THEME_FIELDS).join(', ')}.`,
        };
      }
      const label = LANDING_THEME_LABELS[key] ?? key;
      if (value === null || value === '') {
        delete nextTheme[key];
        changed.push(`${label} restaurado`);
        continue;
      }
      if (key === 'logo_url') {
        return {
          ok: false,
          error:
            'El logo se asigna desde la galería: usa "set_block_media" con block_id="theme", prop="logo_url" y un media_id de la tienda.',
        };
      }
      const error = validateLandingFieldValue(key, spec, value);
      if (error) return { ok: false, error };
      nextTheme[key] = value;
      changed.push(`${label}: ${String(value)}`);
    }
    if (Object.keys(nextTheme).length > 0) {
      draft.theme = nextTheme as CrmLandingDocument['theme'];
    } else {
      delete draft.theme;
    }
    return { ok: true, summary: `Tema: ${changed.join('; ')}`, touchedBlockId: null };
  }

  private landingSetBlockProp(
    draft: CrmLandingDocument,
    op: VexDesignSetBlockPropOp,
  ):
    | { ok: true; summary: string; touchedBlockId: string }
    | { ok: false; error: string } {
    const blockId = typeof op.block_id === 'string' ? op.block_id.trim() : '';
    const prop = typeof op.prop === 'string' ? op.prop.trim() : '';
    if (!blockId || !prop) {
      return {
        ok: false,
        error: 'Debes indicar "block_id" y "prop" para modificar una propiedad.',
      };
    }
    const block = draft.blocks.find((b) => b.id === blockId);
    if (!block) {
      return {
        ok: false,
        error: `No existe ningún bloque con id "${blockId}" en el borrador.`,
      };
    }

    // Mostrar/ocultar: `hidden` (ausente = visible); `enabled` se acepta como su inverso.
    if (prop === 'hidden' || prop === 'enabled') {
      if (typeof op.value !== 'boolean') {
        return {
          ok: false,
          error: `La propiedad "${prop}" debe ser verdadero o falso.`,
        };
      }
      const hide = prop === 'hidden' ? op.value : !op.value;
      if (hide) block.hidden = true;
      else delete block.hidden;
      return {
        ok: true,
        touchedBlockId: block.id,
        summary: `${landingBlockLabel(block.type)}: ${hide ? 'oculto' : 'visible'}`,
      };
    }

    const fieldSpec = LANDING_BLOCK_FIELDS[block.type]?.[prop];
    if (!fieldSpec) {
      return {
        ok: false,
        error: `La propiedad "${prop}" no existe en el catálogo del bloque "${block.type}".`,
      };
    }

    const nextProps: Record<string, unknown> = { ...block.props };
    if (op.value === null || op.value === '') {
      delete nextProps[prop];
    } else {
      const error =
        validateLandingFieldValue(prop, fieldSpec, op.value) ??
        findLandingUrlViolation(prop, fieldSpec, op.value, block.props[prop]);
      if (error) return { ok: false, error };
      nextProps[prop] = op.value;
    }
    block.props = nextProps;
    return {
      ok: true,
      touchedBlockId: block.id,
      summary: `${landingBlockLabel(block.type)}: ${this.describePropChange(prop, op.value)}`,
    };
  }

  private async landingSetBlockMedia(
    session: VexDesignSession,
    draft: CrmLandingDocument,
    op: VexDesignSetBlockMediaOp,
  ): Promise<
    | { ok: true; summary: string; touchedBlockId: string }
    | { ok: false; error: string }
  > {
    if (op.url !== undefined) {
      return {
        ok: false,
        error:
          'No se permiten URLs externas. Usa únicamente un "media_id" de la galería de la tienda.',
      };
    }
    if (
      typeof op.media_id !== 'number' ||
      !Number.isInteger(op.media_id) ||
      op.media_id < 1
    ) {
      return {
        ok: false,
        error:
          'Debes indicar un "media_id" entero positivo de la galería de la tienda (nunca una URL externa).',
      };
    }
    const blockId = typeof op.block_id === 'string' ? op.block_id.trim() : '';
    if (!blockId) {
      return {
        ok: false,
        error: 'Debes indicar el "block_id" donde se colocará la imagen.',
      };
    }

    const isTheme = blockId === 'theme';
    const block = isTheme ? undefined : draft.blocks.find((b) => b.id === blockId);
    if (!isTheme && !block) {
      return {
        ok: false,
        error: `No existe ningún bloque con id "${blockId}" en el borrador.`,
      };
    }
    const targetProp =
      op.prop?.trim() ||
      (isTheme
        ? 'logo_url'
        : block!.type === 'hero'
          ? 'image_url'
          : block!.type === 'store_gallery'
            ? 'images'
            : 'background_image_url');

    // Resuelve el destino ANTES de consultar la galería para no leer en vano.
    if (isTheme && targetProp !== 'logo_url') {
      return {
        ok: false,
        error: 'En block_id="theme" solo se puede asignar "logo_url".',
      };
    }
    const spec = isTheme ? LANDING_THEME_FIELDS['logo_url'] : LANDING_BLOCK_FIELDS[block!.type]?.[targetProp];
    if (!spec || !(spec.kind === 'url' || spec.kind === 'url_list' || (spec.kind === 'list' && spec.item['url']?.kind === 'url')) || LANDING_LINK_PROPS.has(targetProp)) {
      return {
        ok: false,
        error: `La propiedad "${targetProp}" ${isTheme ? 'del tema' : `del bloque "${block!.type}"`} no acepta imágenes de la galería.`,
      };
    }

    const media = await this.prisma.store_app_media.findFirst({
      where: {
        id: op.media_id,
        store_id: session.store_id,
        kind: 'image',
        deleted_at: null,
      },
      select: { id: true, public_token: true, alt: true },
    });
    if (!media) {
      return {
        ok: false,
        error: `No encontré la imagen #${op.media_id} en la galería de esta tienda.`,
      };
    }
    const stableUrl = this.buildStableMediaUrl(
      media.public_token,
      session.media_base_url,
    );
    const imageLabel = media.alt
      ? `imagen «${media.alt}»`
      : `imagen de la galería (#${media.id})`;

    if (isTheme) {
      draft.theme = { ...(draft.theme ?? {}), logo_url: stableUrl };
      return {
        ok: true,
        touchedBlockId: 'theme',
        summary: `Logo de la landing: ${imageLabel}`,
      };
    }

    const target = block!;
    if (spec.kind === 'url') {
      target.props = { ...target.props, [targetProp]: stableUrl };
      return {
        ok: true,
        touchedBlockId: target.id,
        summary: `${landingBlockLabel(target.type)}: ${imageLabel}`,
      };
    }

    // Listas: `hero.images` (list de { url }) y `store_gallery.images` (list de { url, title }), como las guarda el editor.
    const isUrlList = spec.kind === 'url_list';
    const max = spec.kind === 'url_list' || spec.kind === 'list' ? spec.max : 0;
    const current: unknown[] = Array.isArray(target.props[targetProp])
      ? [...(target.props[targetProp] as unknown[])]
      : [];
    const entry = isUrlList ? stableUrl : { url: stableUrl };
    if (op.item_index !== undefined) {
      if (
        typeof op.item_index !== 'number' ||
        !Number.isInteger(op.item_index) ||
        op.item_index < 0 ||
        op.item_index >= current.length
      ) {
        return {
          ok: false,
          error: `El índice ${String(op.item_index)} no existe en "${target.id}.${targetProp}".`,
        };
      }
      const previous = current[op.item_index];
      current[op.item_index] = isUrlList
        ? stableUrl
        : { ...(isPlainObject(previous) ? previous : {}), url: stableUrl };
    } else {
      if (current.length >= max) {
        return {
          ok: false,
          error: `La lista "${targetProp}" ya alcanzó el máximo de ${max} imágenes.`,
        };
      }
      current.push(entry);
    }
    target.props = { ...target.props, [targetProp]: current };
    return {
      ok: true,
      touchedBlockId: target.id,
      summary: `${landingBlockLabel(target.type)}: ${imageLabel}`,
    };
  }

  private landingAddBlock(
    draft: CrmLandingDocument,
    op: VexDesignAddBlockOp,
  ):
    | { ok: true; summary: string; touchedBlockId: string }
    | { ok: false; error: string } {
    const blockType =
      typeof op.block_type === 'string' ? op.block_type.trim() : '';
    const registry = appSections('landing');
    if (!blockType || !registry.sections.includes(blockType)) {
      return {
        ok: false,
        error: `El tipo de bloque "${blockType}" no está disponible en landing. Disponibles: ${registry.sections.join(', ')}.`,
      };
    }
    if (draft.blocks.length >= registry.maxSections) {
      return {
        ok: false,
        error: `La landing ya tiene el máximo permitido de ${registry.maxSections} secciones.`,
      };
    }
    if (
      registry.singleSections.includes(blockType) &&
      draft.blocks.some((b) => b.type === blockType)
    ) {
      return {
        ok: false,
        error: `La sección "${landingBlockLabel(blockType)}" solo puede aparecer una vez en esta app.`,
      };
    }

    const props = isPlainObject(op.props) ? { ...op.props } : {};
    const spec = LANDING_BLOCK_FIELDS[blockType] ?? {};
    for (const [key, val] of Object.entries(props)) {
      const fieldSpec = spec[key];
      if (!fieldSpec) {
        return {
          ok: false,
          error: `La propiedad "${key}" no existe en el catálogo del bloque "${blockType}".`,
        };
      }
      const error =
        validateLandingFieldValue(key, fieldSpec, val) ??
        findLandingUrlViolation(key, fieldSpec, val, undefined);
      if (error) {
        return {
          ok: false,
          error: error.includes('set_block_media')
            ? `Para agregar imágenes en "${key}" usa "set_block_media" después de crear el bloque.`
            : error,
        };
      }
    }

    const id = this.generateBlockId(
      draft.blocks,
      blockType,
      op.id,
      LANDING_RESERVED_BLOCK_IDS,
    );
    if (!id) {
      return {
        ok: false,
        error: `El identificador "${String(op.id)}" no es válido o ya existe.`,
      };
    }

    const newBlock: CrmBlock = {
      id,
      type: blockType as CrmBlock['type'],
      props,
      ...(op.enabled === false ? { hidden: true } : {}),
    };
    const position =
      typeof op.position === 'number' && Number.isInteger(op.position)
        ? Math.max(0, Math.min(draft.blocks.length, op.position))
        : draft.blocks.length;
    draft.blocks.splice(position, 0, newBlock);
    return {
      ok: true,
      touchedBlockId: id,
      summary: `Sección agregada: ${landingBlockLabel(blockType)}`,
    };
  }

  private landingRemoveBlock(
    draft: CrmLandingDocument,
    op: VexDesignRemoveBlockOp,
  ):
    | { ok: true; summary: string; touchedBlockId: null }
    | { ok: false; error: string } {
    const blockId = typeof op.block_id === 'string' ? op.block_id.trim() : '';
    if (!blockId) {
      return { ok: false, error: 'Debes indicar el "block_id" a eliminar.' };
    }
    const index = draft.blocks.findIndex((b) => b.id === blockId);
    if (index < 0) {
      return {
        ok: false,
        error: `No existe ningún bloque con id "${blockId}" en el borrador.`,
      };
    }
    const [removed] = draft.blocks.splice(index, 1);
    return {
      ok: true,
      touchedBlockId: null,
      summary: `Sección eliminada: ${landingBlockLabel(removed.type)}`,
    };
  }

  private landingReorderBlocks(
    draft: CrmLandingDocument,
    op: VexDesignReorderBlocksOp,
  ):
    | { ok: true; summary: string; touchedBlockId: string | null }
    | { ok: false; error: string } {
    if (!Array.isArray(op.block_ids) || op.block_ids.length === 0) {
      return {
        ok: false,
        error: 'Debes indicar el nuevo orden completo en "block_ids".',
      };
    }
    const byId = new Map(draft.blocks.map((b) => [b.id, b]));
    const requested = op.block_ids.filter(
      (id): id is string => typeof id === 'string',
    );
    if (
      new Set(requested).size !== draft.blocks.length ||
      requested.length !== draft.blocks.length ||
      requested.some((id) => !byId.has(id))
    ) {
      return {
        ok: false,
        error:
          'El nuevo orden debe incluir exactamente los mismos ids de bloques actuales sin duplicados ni faltantes.',
      };
    }
    draft.blocks = requested.map((id) => byId.get(id)!);
    return {
      ok: true,
      touchedBlockId: draft.blocks[0]?.id ?? null,
      summary: `Secciones reordenadas (${draft.blocks.map((b) => landingBlockLabel(b.type)).join(' → ')})`,
    };
  }

  // ---------------------------------------------------------------------------
  // Helpers privados
  // ---------------------------------------------------------------------------

  /**
   * Valida que una propiedad del catálogo no inyecte URLs externas ni en
   * campos de primer nivel (`url`/`url_list`) ni en subcampos `url` dentro de
   * `kind: 'list'` (por ejemplo `highlights.items[].image_url` o
   * `team.items[].photo_url`).
   */
  private rejectExternalUrlValue(
    prop: string,
    fieldSpec: FieldSpec,
    value: unknown,
    context: 'set_block_prop' | 'add_block',
  ): string | null {
    const isEmptyValue = (candidate: unknown): boolean =>
      candidate === undefined ||
      candidate === null ||
      candidate === '' ||
      (typeof candidate === 'string' && candidate.trim() === '') ||
      (Array.isArray(candidate) && candidate.length === 0);

    if (URL_PROP_KINDS.has(fieldSpec.kind)) {
      // Enlaces (video, publicación): no son imágenes, se aceptan como https.
      if (LINK_URL_PROPS.has(prop)) {
        return isEmptyValue(value) ||
          (typeof value === 'string' && /^https:\/\//i.test(value.trim()))
          ? null
          : `"${prop}" debe ser un enlace que empiece por https://.`;
      }
      if (!isEmptyValue(value)) {
        return context === 'add_block'
          ? `Para agregar imágenes en "${prop}" usa "set_block_media" después de crear el bloque.`
          : `Para asignar imágenes en "${prop}" usa la operación "set_block_media" con un media_id de la galería de la tienda, nunca una URL directa.`;
      }
      return null;
    }

    if (fieldSpec.kind === 'list' && Array.isArray(value)) {
      const urlKeys = Object.entries(fieldSpec.item)
        .filter(
          ([k, sub]) => URL_PROP_KINDS.has(sub.kind) && !LINK_URL_PROPS.has(k),
        )
        .map(([k]) => k);
      if (urlKeys.length > 0) {
        for (const item of value) {
          if (!isPlainObject(item)) continue;
          for (const key of urlKeys) {
            if (!isEmptyValue(item[key])) {
              return context === 'add_block'
                ? `Las imágenes de "${prop}.${key}" no pueden enviarse al crear el bloque; usa "set_block_media" después de crearlo.`
                : `Las imágenes de "${prop}.${key}" solo pueden asignarse desde la galería con "set_block_media".`;
            }
          }
        }
      }
    }

    return null;
  }

  /**
   * Reconcilia la pila de `history` cuando el editor sincroniza un borrador
   * distinto al `current_document` de Redis:
   * - Si coincide con el actual, mantiene intacta la pila.
   * - Si coincide con una entrada anterior de la pila (p. ej. una propuesta
   *   pendiente nunca aplicada), trunca solo los pasos posteriores.
   * - Si el borrador divergió por una edición manual en el editor, trunca la
   *   pila a `[]` para marcar un punto base limpio y evitar restaurar snapshots
   *   obsoletos al descartar.
   */
  private reconcileHistoryForDraft(
    existing: VexDesignSession,
    incomingDraft: AppPageDocument,
  ): VexDesignChangeEntry[] {
    const incomingKey = canonicalDoc(incomingDraft);
    if (incomingKey === canonicalDoc(existing.current_document)) {
      return existing.history;
    }
    for (let i = existing.history.length - 1; i >= 0; i--) {
      if (canonicalDoc(existing.history[i].document) === incomingKey) {
        return existing.history.slice(0, i + 1);
      }
    }
    return [];
  }

  private async resolveValidatedDraft(
    storeId: number,
    appKind: DesignChatAppKind,
    draft?: unknown,
  ): Promise<AppPageDocument> {
    if (appKind === 'landing') {
      return fromLanding(await this.resolveLandingDraft(storeId, draft));
    }
    if (draft !== undefined && draft !== null) {
      const check = validateAppPage(appKind, draft);
      if (!check.valid || !check.value) {
        throw new Error(
          `El borrador inicial no es válido: ${check.errors.slice(0, 4).join(' ')}`,
        );
      }
      return check.value;
    }

    const row = await this.prisma.store_apps.findFirst({
      where: { store_id: storeId, kind: appKind },
      select: { config: true },
    });
    return readAppPage(appKind, row?.config) ?? emptyDraft();
  }

  /**
   * Landing draft: the editor's draft when it sends one, otherwise the store's
   * saved `crm_landing_pages.content_json` (draft column, never the published
   * one). `crm_landing_pages` is store-scoped in `StorePrismaService`; the
   * explicit `store_id` filter mirrors the CRM services.
   */
  private async resolveLandingDraft(
    storeId: number,
    draft?: unknown,
  ): Promise<CrmLandingDocument> {
    if (draft !== undefined && draft !== null) {
      const check = validateCrmLandingDocument(draft);
      if (!check.valid) {
        throw new Error(
          `El borrador inicial no es válido: ${check.errors.slice(0, 4).join(' ')}`,
        );
      }
      return cloneLanding(draft as CrmLandingDocument);
    }
    const row = await this.prisma.crm_landing_pages.findFirst({
      where: { store_id: storeId },
      select: { content_json: true },
    });
    const stored = row?.content_json;
    if (stored !== undefined && stored !== null) {
      const check = validateCrmLandingDocument(stored);
      if (check.valid) return cloneLanding(stored as unknown as CrmLandingDocument);
    }
    return emptyLandingDraft();
  }

  private async listStoreGalleryImages(
    storeId: number,
    includeIds: number[] = [],
  ): Promise<VexDesignGalleryMediaSummary[]> {
    try {
      const rows = await this.prisma.store_app_media.findMany({
        where: {
          store_id: storeId,
          kind: 'image',
          deleted_at: null,
        },
        orderBy: { id: 'desc' },
        take: 20,
        select: { id: true, alt: true, app_kind: true },
      });
      let all = rows;
      // Las fotos recién subidas siempre aparecen aunque no entren en las 20 últimas.
      const missing = includeIds.filter((id) => !rows.some((r) => r.id === id));
      if (missing.length > 0) {
        const extra = await this.prisma.store_app_media.findMany({
          where: {
            id: { in: missing },
            store_id: storeId,
            kind: 'image',
            deleted_at: null,
          },
          select: { id: true, alt: true, app_kind: true },
        });
        all = [...extra, ...rows];
      }
      return all.map((row) => ({
        id: row.id,
        alt: row.alt,
        app_kind: row.app_kind,
      }));
    } catch {
      return [];
    }
  }

  private buildStableMediaUrl(publicToken: string, baseUrl?: string): string {
    const cleanBase =
      (baseUrl && baseUrl.startsWith('https://')
        ? baseUrl
        : process.env.PUBLIC_API_URL ||
          `https://api.${DomainConfigService.getBaseDomain()}/api`
      ).replace(/\/+$/, '');
    return `${cleanBase}/public/apps/media/${publicToken}`;
  }

  private generateBlockId(
    existing: readonly { id: string }[],
    blockType: string,
    requestedId?: string,
    reserved: ReadonlySet<string> = new Set(['hero']),
  ): string | null {
    const existingIds = new Set(existing.map((b) => b.id));
    if (requestedId !== undefined) {
      const clean = requestedId.trim().toLowerCase();
      if (
        !BLOCK_ID_SAFE_RE.test(clean) ||
        reserved.has(clean) ||
        existingIds.has(clean)
      ) {
        return null;
      }
      return clean;
    }
    const base = blockType.replace(/_/g, '-');
    if (!existingIds.has(base)) return base;
    for (let i = 2; i <= 50; i++) {
      const candidate = `${base}-${i}`;
      if (!existingIds.has(candidate)) return candidate;
    }
    return null;
  }

  private describePropChange(prop: string, value: unknown): string {
    if (value === null || value === '') return `${prop} limpiado`;
    if (prop === 'background_color') return `fondo ${String(value)}`;
    if (prop === 'variant') return `diseño ${String(value)}`;
    if (prop === 'title') return `título «${String(value).slice(0, 40)}»`;
    if (prop === 'subtitle') return `subtítulo actualizado`;
    if (prop === 'overlay_opacity') return `velo ${String(value)} %`;
    return `${prop} actualizado`;
  }

  private sessionKey(storeId: number, conversationId: number): string {
    return `vex:design-session:${storeId}:${conversationId}`;
  }

  private async loadSession(
    storeId: number,
    conversationId: number,
  ): Promise<VexDesignSession | null> {
    const key = this.sessionKey(storeId, conversationId);
    if (this.redis) {
      try {
        const raw = await this.redis.get(key);
        if (raw) {
          const parsed = JSON.parse(raw) as VexDesignSession;
          if (parsed.store_id !== storeId) {
            this.memorySessions.delete(key);
            return null;
          }
          this.memorySessions.set(key, parsed);
          return parsed;
        }
        // Redis es la fuente de verdad: si la clave venció (TTL de la sesión),
        // la copia en memoria también se descarta. Sin esto la sesión revivía
        // para siempre y el mapa crecía sin tope.
        this.memorySessions.delete(key);
        return null;
      } catch (err) {
        this.logger.warn(
          `Redis read fallback for ${key}: ${(err as Error).message}`,
        );
      }
    }
    const cached = this.memorySessions.get(key) ?? null;
    return cached && cached.store_id === storeId ? cached : null;
  }

  private async saveSession(session: VexDesignSession): Promise<void> {
    const key = this.sessionKey(session.store_id, session.conversation_id);
    this.memorySessions.set(key, session);
    // Tope defensivo: el respaldo en memoria es solo para cuando Redis falla,
    // así que se descartan las sesiones más viejas si crece demasiado.
    if (this.memorySessions.size > MAX_MEMORY_SESSIONS) {
      const oldest = this.memorySessions.keys().next().value;
      if (oldest !== undefined) this.memorySessions.delete(oldest);
    }
    if (this.redis) {
      try {
        await this.redis.set(
          key,
          JSON.stringify(session),
          'EX',
          SESSION_TTL_SECONDS,
        );
      } catch (err) {
        this.logger.warn(
          `Redis write fallback for ${key}: ${(err as Error).message}`,
        );
      }
    }
  }
}
