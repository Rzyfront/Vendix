import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type Redis from 'ioredis';
import type { print_format_type_enum } from '@prisma/client';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { listStoreGalleryImages } from '../../apps/media/store-gallery-images';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import {
  FORMAT_TYPE_METADATA,
  PrintFormatsService,
  type PrintDefinitionIssue,
} from '../services/print-formats.service';
import { FormatAdapterRegistryService } from '../services/format-adapter-registry.service';
import { describeSaveComplianceRules } from '../services/print-fiscal-validator.service';
import { regionKindToSectionType } from '../lib/format-adapter';
import type { PrintGeometryPaperInput } from '../lib/print-geometry';
import { PRINT_LOGO_DEFAULT_SIZE_MM, hasChosenLogoSize, isTicketLogo } from '../lib/print-logo-size';
import { RNT_FIELD_ID, RNT_PRINT_FORMATS } from '../lib/print-rnt';
import { ORDER_SHIPPING_PRINT_FORMATS, isOrderShippingField } from '../lib/order-shipping-address';
import { catalogFieldsForSectionType } from '../lib/section-field-catalog';
import {
  PRINT_IMAGE_DEFAULT_WIDTH_MM,
  PRINT_IMAGE_MAX_OPACITY,
  PRINT_IMAGE_MAX_PER_FORMAT,
  PRINT_IMAGE_MAX_WIDTH_MM,
  PRINT_IMAGE_MIN_OPACITY,
  PRINT_IMAGE_MIN_WIDTH_MM,
  PRINT_IMAGE_SECTION_TYPE,
  PRINT_WATERMARK_DEFAULT_OPACITY,
  PRINT_WATERMARK_MAX_OPACITY,
  collectPrintImageMediaIds,
} from '../lib/print-image';
import {
  PRINT_TEMPLATE_DESIGN_DRAFT_TOO_LARGE,
  PRINT_TEMPLATE_DESIGN_MAX_GALLERY_IMAGES,
  PrintTemplateDesignImagesResult,
  PRINT_TEMPLATE_DESIGN_MAX_DRAFT_CHARS,
  PRINT_TEMPLATE_DESIGN_MAX_HISTORY,
  PRINT_TEMPLATE_DESIGN_MAX_SESSION_CHARS,
  PrintTemplateDesignResult,
  PrintTemplateDesignSession,
  PrintTemplateDesignState,
  PrintTemplateDraftDocument,
} from './print-template-design.types';

/** TTL de la sesión de borrador en Redis (2 horas), igual que los demás editores. */
const SESSION_TTL_SECONDS = 7200;
/** Topes del respaldo en memoria (solo se usa cuando Redis falla): sesiones y caracteres. */
const MAX_MEMORY_SESSIONS = 200;
const MAX_MEMORY_CHARS = 20_000_000;

/**
 * The session as written to Redis, within
 * `PRINT_TEMPLATE_DESIGN_MAX_SESSION_CHARS`: the oldest undo steps are dropped
 * until it fits (the initial and the current draft always stay).
 */
export function boundSession(session: PrintTemplateDesignSession): {
  session: PrintTemplateDesignSession;
  serialized: string;
} {
  let bounded = session;
  let serialized = JSON.stringify(bounded);
  while (serialized.length > PRINT_TEMPLATE_DESIGN_MAX_SESSION_CHARS && bounded.history.length) {
    bounded = { ...bounded, history: bounded.history.slice(1) };
    serialized = JSON.stringify(bounded);
  }
  return { session: bounded, serialized };
}

const NO_SESSION = 'No hay un borrador abierto para esta conversación.';

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** El documento del editor: `{ definition }` con la definición completa. */
export function coercePrintTemplateDocument(raw: unknown): PrintTemplateDraftDocument | null {
  const definition = isObj(raw) ? raw.definition : undefined;
  return isObj(definition) ? { definition: clone(definition) } : null;
}

/**
 * Vex no sube archivos ni elige imágenes externas: el logo de la propuesta es
 * siempre el que la persona ya tiene (posición, tamaño y opacidad sí cambian).
 *
 * QUI-1200 D1: si la propuesta pasa el logo a «Ancho» o cambia `size_mm` en una
 * hoja, el logo pasa al tamaño exacto (`sizing: 'exact'`), igual que en el panel
 * del editor. QUI-1442: en un ticket la medida nueva es la del lado más largo
 * (`sizing: 'fit'`). Si no cambia nada, conserva el modo que ya tenía (un logo
 * exacto nunca vuelve al modo anterior porque la propuesta omita `sizing`).
 */
function keepStoreLogo(
  next: Record<string, unknown>,
  current: Record<string, unknown>,
  formatType: string,
): Record<string, unknown> {
  if (!isObj(next.logo)) return next;
  const currentLogo = isObj(current.logo) ? current.logo : {};
  const currentUrl = currentLogo.url;
  const { url: _ignored, ...logo } = next.logo;
  // r2 N1 — compared with the size the logo prints at today (no `size_mm` =
  // the 14 mm default), so repeating that default never changes the mode.
  const currentSize = typeof currentLogo.size_mm === 'number' ? currentLogo.size_mm : PRINT_LOGO_DEFAULT_SIZE_MM;
  const resized = logo.size_mm !== undefined && logo.size_mm !== currentSize;
  const widened = logo.position === 'full' && currentLogo.position !== 'full';
  const ticket = isTicketLogo(formatType, (isObj(next.paper) ? next.paper : current.paper) as PrintGeometryPaperInput);
  // QUI-1442 — a ticket without a chosen size prints at its own default, not
  // at 14 mm: any size the proposal gives it is a choice.
  const firstChoice = ticket && logo.size_mm !== undefined && !hasChosenLogoSize(currentLogo);
  if (widened || currentLogo.sizing === 'exact') {
    logo.sizing = 'exact';
  } else if (resized || firstChoice || currentLogo.sizing === 'fit') {
    logo.sizing = ticket || currentLogo.sizing === 'fit' ? 'fit' : 'exact';
  }
  return {
    ...next,
    logo: typeof currentUrl === 'string' && currentUrl ? { ...logo, url: currentUrl } : logo,
  };
}

/**
 * QUI-1199 (S9) — borrador efímero de «Diseñar con Vex» en el editor de
 * plantillas de impresión.
 *
 * Fuente de verdad mientras Vex trabaja: Redis (respaldo en memoria si Redis
 * falla), por tienda + conversación. Toda definición que Vex aplica pasa por
 * `PrintFormatsService.reviewTemplateDefinition`, la misma compuerta del
 * guardado; si no la pasa NO se aplica y Vex recibe los problemas para
 * corregir. Este servicio nunca escribe `print_templates` ni la configuración
 * del formato: el editor recibe la propuesta y la persona decide.
 */
@Injectable()
export class PrintTemplateDesignService {
  private readonly logger = new Logger(PrintTemplateDesignService.name);
  private readonly memorySessions = new Map<string, PrintTemplateDesignSession>();
  /** Serialized size of each in-memory session, to bound the fallback by size too. */
  private readonly memorySizes = new Map<string, number>();
  private memoryChars = 0;

  constructor(
    private readonly printFormats: PrintFormatsService,
    private readonly adapters: FormatAdapterRegistryService,
    private readonly prisma: StorePrismaService,
    @Optional() @Inject(REDIS_CLIENT) private readonly redis?: Redis,
  ) {}

  /**
   * What does not depend on the conversation: the draft is readable and within
   * its cap, and the open template is one THIS store may change (the rule of
   * Guardar, not just visible) and of this format. The controller runs it
   * before opening a thread (r9 H14), so a refused attempt leaves no empty
   * conversation behind and spends no AI balance.
   */
  async assertCanDesign(params: {
    storeId: number;
    organizationId: number;
    formatType: print_format_type_enum;
    draft?: unknown;
    templateId?: number | null;
  }): Promise<{
    incoming: NonNullable<ReturnType<typeof coercePrintTemplateDocument>>;
    storedTemplate: { format_type: print_format_type_enum; definition: unknown; store_id: number | null } | null;
  }> {
    const incoming = coercePrintTemplateDocument(params.draft);
    if (!incoming) {
      throw new Error('Falta la definición de la plantilla que tienes en el editor.');
    }
    if (JSON.stringify(incoming.definition).length > PRINT_TEMPLATE_DESIGN_MAX_DRAFT_CHARS) {
      throw new Error(PRINT_TEMPLATE_DESIGN_DRAFT_TOO_LARGE);
    }
    const templateId = params.templateId ?? null;
    let storedTemplate: { format_type: print_format_type_enum; definition: unknown; store_id: number | null } | null =
      null;
    if (templateId) {
      try {
        storedTemplate = await this.printFormats.getEditableLibraryTemplate(
          params.storeId,
          params.organizationId,
          templateId,
        );
      } catch (error) {
        const code = error instanceof VendixHttpException ? error.errorCode : null;
        throw new Error(
          code === 'PRINT_TEMPLATE_SYSTEM_PROTECTED_001' || code === 'PRINT_TEMPLATE_NOT_EDITABLE_001'
            ? 'Esta plantilla no se puede cambiar desde la tienda: duplícala para diseñar sobre tu copia.'
            : 'La plantilla que tienes abierta no existe o no está disponible para esta tienda.',
        );
      }
      if (storedTemplate.format_type !== params.formatType) {
        throw new Error('La plantilla que tienes abierta es de otro formato de impresión.');
      }
    }
    return { incoming, storedTemplate };
  }

  /**
   * Crea o sincroniza la sesión con la definición que el editor tiene en
   * pantalla. El borrador del editor manda: si la persona editó a mano entre
   * turnos, Vex parte de lo que ella ve y la pila de deshacer se vacía.
   */
  async initOrSyncSession(params: {
    storeId: number;
    organizationId: number;
    userId: number;
    conversationId: number;
    formatType: print_format_type_enum;
    draft?: unknown;
    /**
     * Library or store template the editor has open. Absent = the draft is the
     * overrides of the STORE format, which print merged over their base (D101).
     */
    templateId?: number | null;
  }): Promise<PrintTemplateDesignSession> {
    const { incoming, storedTemplate } = await this.assertCanDesign(params);
    const templateId = params.templateId ?? null;
    const existing = await this.loadSession(params.storeId, params.conversationId);
    if (existing) {
      if (existing.format_type !== params.formatType) {
        throw new Error('Esta conversación pertenece a otro formato de impresión.');
      }
      if (existing.user_id !== params.userId) {
        throw new Error('Esta conversación pertenece a otro usuario de la tienda.');
      }
      // The thread is bound to what it was opened on: the review rule and its
      // baseline come from that target, so another template needs another thread.
      if ((existing.template_id ?? null) !== templateId) {
        throw new Error('Esta conversación pertenece a otra plantilla. Abre «Diseñar con Vex» de nuevo.');
      }
    }
    if (existing) {
      const unchanged =
        JSON.stringify(existing.current_document) === JSON.stringify(incoming);
      const next: PrintTemplateDesignSession = {
        ...existing,
        current_document: incoming,
        history: unchanged ? existing.history : [],
        updated_at: new Date().toISOString(),
      };
      await this.saveSession(next);
      return next;
    }
    const created: PrintTemplateDesignSession = {
      store_id: params.storeId,
      user_id: params.userId,
      conversation_id: params.conversationId,
      format_type: params.formatType,
      template_id: templateId,
      // The baseline is what is stored, as Guardar uses it, never the
      // draft the client sent: a proposal Vex calls valid must save.
      baseline_definition: storedTemplate
        ? ((storedTemplate.definition ?? null) as Record<string, unknown> | null)
        : await this.printFormats.storedFormatBaseline(params.storeId, params.formatType),
      ...(storedTemplate && storedTemplate.store_id === null ? { organization_template: true } : {}),
      initial_document: clone(incoming),
      current_document: incoming,
      history: [],
      last_summary: null,
      updated_at: new Date().toISOString(),
    };
    await this.saveSession(created);
    return created;
  }

  /** Borrador actual + veredicto de la compuerta del guardado. */
  async read(
    storeId: number,
    conversationId: number,
  ): Promise<
    | {
        ok: true;
        format_type: print_format_type_enum;
        document: PrintTemplateDraftDocument;
        valid: boolean;
        issues: PrintDefinitionIssue[];
      }
    | { ok: false; error: string }
  > {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return { ok: false, error: NO_SESSION };
    // `valid` is the save gate (what was there at the start never blocks);
    // `issues` still lists every problem, legacy ones included, so Vex
    // can mention them without having to fix them.
    const definition = session.current_document.definition;
    const review = await this.reviewDraft(session, clone(definition));
    const strict = review.ok ? await this.reviewDraft(session, clone(definition), { strict: true }) : review;
    return {
      ok: true,
      format_type: session.format_type,
      document: session.current_document,
      valid: review.ok,
      issues: strict.ok ? [] : strict.issues,
    };
  }

  /**
   * Reemplaza el borrador por la definición COMPLETA solo si pasa la misma
   * compuerta del guardado. Lo que queda es lo normalizado (lo que se
   * guardaría), con el logo que la tienda ya tiene.
   */
  async apply(
    storeId: number,
    conversationId: number,
    definition: unknown,
    summary: string,
  ): Promise<PrintTemplateDesignResult> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return { ok: false, error: NO_SESSION };
    if (!isObj(definition)) {
      return {
        ok: false,
        error:
          'Envía la definición completa en «definition» (v, paper, logo, company_block, sections, columns, styles o custom_template), partiendo de la que leíste.',
      };
    }

    if (JSON.stringify(definition).length > PRINT_TEMPLATE_DESIGN_MAX_DRAFT_CHARS) {
      return { ok: false, error: `${PRINT_TEMPLATE_DESIGN_DRAFT_TOO_LARGE} No se aplicó ningún cambio.` };
    }
    const candidate = keepStoreLogo(clone(definition), session.current_document.definition, session.format_type);
    // QUI-1506 — una propuesta que no lo menciona no apaga el valor de los productos.
    const { show_item_values } = session.current_document.definition;
    if (show_item_values !== undefined && candidate.show_item_values === undefined) {
      candidate.show_item_values = show_item_values;
    }
    const imageIssues = await this.reviewImages(session, candidate);
    if (imageIssues.length > 0) {
      return {
        ok: false,
        error:
          'La propuesta usa imágenes que no se pueden poner; no se aplicó ningún cambio. Usa solo imágenes de vex_print_template_list_images (por su id) y vuelve a enviar la definición completa.',
        issues: imageIssues,
      };
    }
    const review = await this.reviewDraft(session, candidate);
    if (!review.ok) {
      return {
        ok: false,
        error: `La validación del guardado rechazó la propuesta; no se aplicó ningún cambio. ${review.message} Corrige los problemas y vuelve a enviar la definición completa.`,
        issues: review.issues,
      };
    }

    const text = summary.trim().slice(0, 200) || 'Plantilla actualizada';
    const saved: PrintTemplateDesignSession = {
      ...session,
      current_document: { definition: review.definition },
      history: [
        ...session.history,
        { summary: text, previous: session.current_document, at: new Date().toISOString() },
      ].slice(-PRINT_TEMPLATE_DESIGN_MAX_HISTORY),
      last_summary: text,
      updated_at: new Date().toISOString(),
    };
    await this.saveSession(saved);
    return { ok: true, ...this.state(saved) };
  }

  /**
   * QUI-1200 (S6) · Images Vex may place: the store gallery (most recent
   * first) plus the ones the draft already places, never a URL nor the file.
   * Read-only; another store's image never shows up (filtered by `store_id`).
   */
  async listImages(storeId: number, conversationId: number): Promise<PrintTemplateDesignImagesResult> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return { ok: false, error: NO_SESSION };
    // D8 (r2 H3): an organization template only takes the store logo.
    if (session.organization_template) return { ok: true, images: [], organization_template: true };
    const placed = collectPrintImageMediaIds(session.current_document.definition);
    const rows = await listStoreGalleryImages(this.prisma, storeId, {
      includeIds: placed,
      take: PRINT_TEMPLATE_DESIGN_MAX_GALLERY_IMAGES,
    });
    return {
      ok: true,
      images: rows.map((row) => ({
        id: row.id,
        alt: row.alt,
        width: row.width,
        height: row.height,
        in_draft: placed.includes(row.id),
      })),
    };
  }

  /**
   * QUI-1200 (S6) · `assertImagesOwned` of a proposal, before the save gate:
   * an `image` block never carries a URL, and every `media_id` is an image of
   * THIS store's gallery that is not deleted. An image the draft or what is
   * stored already places keeps working even if it was deleted later (it still
   * prints), as long as it is this store's. Problems go back to Vex unapplied.
   */
  private async reviewImages(
    session: PrintTemplateDesignSession,
    definition: Record<string, unknown>,
  ): Promise<PrintDefinitionIssue[]> {
    const sections = Array.isArray(definition.sections) ? definition.sections : [];
    const issues: PrintDefinitionIssue[] = [];
    const byId = new Map<number, number[]>();
    sections.forEach((section, index) => {
      if (!isObj(section) || section.type !== PRINT_IMAGE_SECTION_TYPE) return;
      const image = isObj(section.image) ? section.image : null;
      if ('url' in section || (image && ('url' in image || 'src' in image))) {
        issues.push({
          field: `sections[${index}].image`,
          message:
            'Un bloque de imagen no lleva URL: usa source "media" con el media_id de una imagen de la galería de la tienda, o source "store_logo".',
        });
      }
      if (image?.source !== 'media') return;
      if (session.organization_template) {
        issues.push({
          field: `sections[${index}].image.source`,
          message:
            'En plantillas de la organización solo se admite el logo de la tienda: usa source "store_logo" (una imagen de la galería es de una sola tienda).',
        });
        return;
      }
      const mediaId = image.media_id;
      if (typeof mediaId !== 'number' || !Number.isInteger(mediaId) || mediaId < 1) return; // the schema reports it
      byId.set(mediaId, [...(byId.get(mediaId) ?? []), index]);
    });
    if (byId.size === 0) return issues;

    const alreadyPlaced = new Set([
      ...collectPrintImageMediaIds(session.current_document.definition),
      ...collectPrintImageMediaIds(session.initial_document?.definition),
      ...collectPrintImageMediaIds(session.baseline_definition),
    ]);
    const rows = await this.prisma.store_app_media.findMany({
      where: { store_id: session.store_id, id: { in: [...byId.keys()] }, kind: 'image' },
      select: { id: true, deleted_at: true },
    });
    const usable = new Set(
      rows.filter((row) => row.deleted_at === null || alreadyPlaced.has(row.id)).map((row) => row.id),
    );
    for (const [mediaId, indexes] of byId) {
      if (usable.has(mediaId)) continue;
      for (const index of indexes) {
        issues.push({
          field: `sections[${index}].image.media_id`,
          message: `La imagen ${mediaId} no está en la galería de la tienda. Elige una de vex_print_template_list_images.`,
        });
      }
    }
    return issues;
  }

  /**
   * The save gate for this session's target. A template (library or store) is
   * saved whole, so it is reviewed as it is; a store format is saved as
   * overrides over its base, so the draft is completed against that base and
   * the merged result is reviewed (D101).
   *
   * What is stored is the baseline, as the save uses it: a
   * problem it already had (legacy content) never rejects a proposal, so Vex
   * is not pushed to «fix» what nobody asked, and a proposal it calls valid
   * is one Guardar accepts.
   */
  private reviewDraft(
    session: PrintTemplateDesignSession,
    definition: Record<string, unknown>,
    options: { strict?: boolean } = {},
  ) {
    const baselineDefinition = options.strict
      ? null
      : (((session.baseline_definition !== undefined
          ? session.baseline_definition
          : session.initial_document?.definition) ?? null) as Record<string, any> | null);
    return session.template_id
      ? Promise.resolve(this.printFormats.reviewTemplateDefinition(session.format_type, definition, { baselineDefinition }))
      : this.printFormats.reviewStoreFormatDraft(session.store_id, session.format_type, definition, { baselineDefinition });
  }

  /** Deshace el último cambio que aplicó Vex en esta conversación. */
  async discardLast(storeId: number, conversationId: number): Promise<PrintTemplateDesignResult> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return { ok: false, error: NO_SESSION };
    const last = session.history[session.history.length - 1];
    if (!last) return { ok: false, error: 'No hay cambios de Vex para deshacer.' };
    const saved: PrintTemplateDesignSession = {
      ...session,
      current_document: last.previous,
      history: session.history.slice(0, -1),
      last_summary: `Deshecho: ${last.summary}`,
      updated_at: new Date().toISOString(),
    };
    await this.saveSession(saved);
    return { ok: true, ...this.state(saved) };
  }

  /** Vuelve a la definición previa al inicio de la conversación. */
  async resetToInitial(storeId: number, conversationId: number): Promise<PrintTemplateDesignResult> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return { ok: false, error: NO_SESSION };
    const saved: PrintTemplateDesignSession = {
      ...session,
      current_document: clone(session.initial_document),
      history: [],
      last_summary: 'Borrador restaurado al estado previo a la conversación',
      updated_at: new Date().toISOString(),
    };
    await this.saveSession(saved);
    return { ok: true, ...this.state(saved) };
  }

  async getState(storeId: number, conversationId: number): Promise<PrintTemplateDesignState | null> {
    const session = await this.loadSession(storeId, conversationId);
    return session ? this.state(session) : null;
  }

  /**
   * Contexto del turno, acotado al formato abierto: papel, secciones que su
   * adapter admite con sus campos, catálogo de variables del formato y reglas
   * fiscales. Todo sale de las mismas fuentes que valida el guardado.
   */
  async buildPromptContext(storeId: number, conversationId: number): Promise<string | null> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return null;
    const formatType = session.format_type;
    const meta = FORMAT_TYPE_METADATA[formatType];
    const adapter = this.adapters.get(formatType);
    const definition = session.current_document.definition;

    const regionTypes = this.adapters
      .availableRegions(formatType)
      .map(regionKindToSectionType)
      .filter((type) => type !== 'logo');
    const draftTypes = (Array.isArray(definition.sections) ? definition.sections : [])
      .map((section) => (isObj(section) && typeof section.type === 'string' ? section.type : ''))
      .filter(Boolean);
    const idsOf = (items: unknown): string[] =>
      (Array.isArray(items) ? items : [])
        .map((item) => (isObj(item) && typeof item.id === 'string' ? item.id : ''))
        .filter(Boolean);
    const sectionIds = idsOf(definition.sections);
    const columnIds = idsOf(definition.columns);
    const sectionTypes = [...new Set([...draftTypes, ...regionTypes])];
    const sectionLines = sectionTypes.map((type) => {
      const fields = catalogFieldsForSectionType(type)
        .filter((f) => f.id !== RNT_FIELD_ID || RNT_PRINT_FORMATS.has(formatType))
        .filter((f) => !isOrderShippingField(f.id) || ORDER_SHIPPING_PRINT_FORMATS.has(formatType))
        .map((f) => `${f.id} = ${f.key} («${f.label}»)`);
      return `- ${type}: ${fields.length ? fields.join('; ') : 'bloque completo (se enciende o apaga entero, sin fields)'}`;
    });

    const variableLines = this.printFormats.getVariableCatalog(formatType).groups.map((group) => {
      const items = group.variables.map((v) => {
        const how = v.kind === 'list' ? ` (lista: {{#each ${v.key}}}…{{/each}})` : v.collection ? ` (campo de cada fila de ${v.collection})` : '';
        return `${v.key} («${v.label}»${how})`;
      });
      return `- ${group.label}: ${items.join('; ')}`;
    });
    const fiscalRules = describeSaveComplianceRules(formatType);

    return [
      `Estás en el chat «Diseñar con Vex» del editor de plantillas de impresión de la tienda. Formato abierto: ${meta?.name ?? formatType} (${formatType})${adapter ? `, papel por defecto ${adapter.defaultPaper}` : ''}.`,
      'Solo puedes leer y cambiar ESTE borrador con vex_print_template_read, vex_print_template_apply y vex_print_template_discard, y consultar las imágenes de la tienda con vex_print_template_list_images. Lee siempre con vex_print_template_read antes de cambiar.',
      'vex_print_template_apply recibe la definición COMPLETA. Pasa por la misma validación que el botón Guardar (esquema, secciones del formato, variables y reglas fiscales): si la rechaza no se aplica nada y recibes los problemas para corregir y reenviar. Solo una definición válida llega a la persona como propuesta; ella decide aplicarla. Tú nunca guardas ni imprimes.',
      '',
      'FORMA DE LA DEFINICIÓN (v2)',
      '{ v: 2, paper, logo?, company_block?, sections: [], columns?: [], styles?, custom_template? }',
      '- paper: { format: thermal_80 | thermal_58 | a4 | letter | half_letter | custom, margin_mm?, margin_top_mm?, margin_right_mm?, margin_bottom_mm?, margin_left_mm?, copies?, orientation? (solo hojas), printable_width_mm? (solo rollos) }. custom exige width_mm (58-600) y height_mm (50-2000). Conserva el papel salvo que la persona pida cambiarlo.',
      '- logo: { position: left | center | right | full, size_mm (5-80, ancho impreso en mm; sin valor imprime a 28 en rollo de 80 mm, a 20 en rollo de 58 mm y a 14 en hoja), opacity (0-100), sizing? }. No cambies sizing: al cambiar size_mm el sistema lo pone solo. No cambies ni inventes la url: se conserva la imagen que la tienda ya tiene.',
      '- company_block: { fields: [ { key: NIT | DV | regimen | address | phone | email | website, enabled } ] }.',
      '- sections: [ { id, type, title, enabled, order (entero), fields?: [ { id, key, label?, enabled } ], custom_content? } ]. El orden visual sale de order (ascendente). Una sección sin fields imprime todos sus campos.',
      '- IDENTIFICADORES: conserva los `id` existentes de secciones y columnas (los reales son snake_case, como `sec_header`, `sec_items`, `col_qty`); para quitar un bloque usa `enabled:false`, no lo borres ni le cambies el `id`, porque el sistema vuelve a poner los bloques de fábrica que falten. Solo un bloque nuevo lleva un `id` nuevo, único y en snake_case.',
      '- columns (tabla de ítems): [ { id (conserva el existente), key, label, width_percent (5-100), align: left | center | right, enabled } ]; los anchos de las columnas habilitadas deben sumar 100.',
      '- styles: { font_family, font_size_base_pt, primary_color (#rrggbb), header_alignment: left | center | right, show_borders, compact_mode }.',
      '- custom_template: HTML completo con variables; si existe reemplaza a las secciones. Prefiere secciones salvo que la persona pida un diseño libre.',
      '',
      'IMÁGENES (bloque «Imagen»: firma, sello, código de barras fijo, foto, contramarca)',
      `- Es una sección { id, type: "image", title, enabled, order, image: { source, media_id?, width_mm?, align?, opacity?, mode?, watermark_position?, watermark_x_pct?, watermark_y_pct?, alt? } }. Máximo ${PRINT_IMAGE_MAX_PER_FORMAT} por formato. No existe con custom_template.`,
      '- source: "media" (imagen de la galería de la tienda, con su media_id) o "store_logo" (el logo de la tienda). Usa SOLO ids que devuelva vex_print_template_list_images; nunca pongas URL, src ni imágenes externas: se rechazan. Si la tienda no tiene la imagen que pide la persona, dile que la suba desde el panel del bloque Imagen.',
      `- Agregar: una sección nueva con id único en snake_case (ej. img_firma). Mover: cambia su order. Redimensionar: width_mm (${PRINT_IMAGE_MIN_WIDTH_MM}-${PRINT_IMAGE_MAX_WIDTH_MM}, ancho impreso en mm conservando proporción; sin valor ${PRINT_IMAGE_DEFAULT_WIDTH_MM}). Quitar: elimina la sección del arreglo (un bloque Imagen no es de fábrica, no vuelve).`,
      `- En línea (mode "inline" o sin mode): align left | center | right | full (full = todo el ancho), opacity ${PRINT_IMAGE_MIN_OPACITY}-${PRINT_IMAGE_MAX_OPACITY} (sin valor 100).`,
      `- Contramarca (mode "watermark"): va detrás del contenido; una sola por formato; watermark_position center | top | bottom | top_left | top_right | bottom_left | bottom_right | custom (custom usa watermark_x_pct y watermark_y_pct, 0-100); opacity ${PRINT_IMAGE_MIN_OPACITY}-${PRINT_WATERMARK_MAX_OPACITY} (sin valor ${PRINT_WATERMARK_DEFAULT_OPACITY}) para que el texto siga legible.`,
      '- alt: descripción corta de la imagen (máximo 120 caracteres).',
      ...(session.organization_template
        ? [
            '- ESTA ES UNA PLANTILLA DE LA ORGANIZACIÓN (la usan todas sus tiendas): solo admite source "store_logo". No uses source "media" ni ofrezcas imágenes de la galería; si la persona pide una firma o un sello, explícale que se agrega en la plantilla o el formato de su tienda.',
          ]
        : []),
      '',
      'IDS ACTUALES DEL BORRADOR (consérvalos al proponer)',
      `- sections: ${sectionIds.length ? sectionIds.join(', ') : '(ninguna)'}`,
      `- columns: ${columnIds.length ? columnIds.join(', ') : '(ninguna)'}`,
      '',
      'SECCIONES DE ESTE FORMATO Y SUS CAMPOS (id = variable)',
      ...sectionLines,
      '',
      'VARIABLES DE ESTE FORMATO (catálogo cerrado: otra variable se rechaza). Se escriben {{clave}} en custom_template o custom_content; también {{money clave}} y {{date clave}}.',
      ...variableLines,
      'Bloques: {{#each lista}}…{{/each}} y {{#if variable}}…{{else}}…{{/if}}. NO anides un {{#each}} dentro de otro {{#each}} ni un {{#if}} dentro de otro {{#if}} (al imprimir no se anidan y el guardado lo rechaza); un {{#if}} dentro de un {{#each}} sí vale.',
      ...(fiscalRules.length ? ['', 'REGLAS OBLIGATORIAS DEL FORMATO', ...fiscalRules.map((rule) => `- ${rule}`)] : []),
      '',
      'En un rollo térmico piensa en una columna estrecha: textos cortos, alineación centrada en la cabecera y pocas columnas en la tabla.',
      'Responde en español, breve y sin emojis, y cuenta qué cambiaste y por qué.',
    ].join('\n');
  }

  private state(session: PrintTemplateDesignSession): PrintTemplateDesignState {
    return {
      format_type: session.format_type,
      document: session.current_document,
      summary: session.last_summary,
      history_depth: session.history.length,
      can_discard: session.history.length > 0,
    };
  }

  private sessionKey(storeId: number, conversationId: number): string {
    return `vex:print-template-design-session:${storeId}:${conversationId}`;
  }

  private async loadSession(
    storeId: number,
    conversationId: number,
  ): Promise<PrintTemplateDesignSession | null> {
    const key = this.sessionKey(storeId, conversationId);
    if (this.redis) {
      try {
        const raw = await this.redis.get(key);
        if (!raw) {
          this.forgetSession(key);
          return null;
        }
        const parsed = JSON.parse(raw) as PrintTemplateDesignSession;
        if (parsed.store_id !== storeId) return null;
        this.rememberSession(key, parsed, raw.length);
        return parsed;
      } catch (err) {
        this.logger.warn(`Redis read fallback for ${key}: ${(err as Error).message}`);
      }
    }
    const cached = this.memorySessions.get(key) ?? null;
    return cached && cached.store_id === storeId ? cached : null;
  }

  private async saveSession(input: PrintTemplateDesignSession): Promise<void> {
    const key = this.sessionKey(input.store_id, input.conversation_id);
    const { session, serialized } = boundSession(input);
    this.rememberSession(key, session, serialized.length);
    if (this.redis) {
      try {
        await this.redis.set(key, serialized, 'EX', SESSION_TTL_SECONDS);
      } catch (err) {
        this.logger.warn(`Redis write fallback for ${key}: ${(err as Error).message}`);
      }
    }
  }

  /** In-memory fallback bounded by count and by size: the oldest sessions go first. */
  private rememberSession(key: string, session: PrintTemplateDesignSession, chars: number): void {
    this.forgetSession(key);
    this.memorySessions.set(key, session);
    this.memorySizes.set(key, chars);
    this.memoryChars += chars;
    while (this.memorySessions.size > MAX_MEMORY_SESSIONS || this.memoryChars > MAX_MEMORY_CHARS) {
      const oldest = this.memorySessions.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      this.forgetSession(oldest);
    }
  }

  private forgetSession(key: string): void {
    this.memoryChars -= this.memorySizes.get(key) ?? 0;
    this.memorySizes.delete(key);
    this.memorySessions.delete(key);
  }

}
