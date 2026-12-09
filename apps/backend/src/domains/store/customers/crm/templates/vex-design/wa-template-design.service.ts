import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import {
  WA_TEMPLATE_CATEGORY_LABEL,
  WA_TEMPLATE_EDITABLE_CATEGORIES,
  WA_TEMPLATE_HEADER_FORMAT_LABEL,
  WA_TEMPLATE_LANGUAGES,
  WA_TEMPLATE_LIMITS,
  WA_TEMPLATE_MEDIA_RULES,
  WA_TEMPLATE_SPECIAL_LIMITS,
  WA_TEMPLATE_TOKENS,
  WA_TEMPLATE_TOKEN_GROUP_LABEL,
  WaTemplateBindings,
  WaTemplateButton,
  WaTemplateCardButton,
  WaTemplateCarouselCard,
  WaTemplateDesign,
  WaTemplateHeader,
  normalizeWaTemplateBindings,
  validateWaTemplate,
  waTemplateBodyVariableCount,
  waTemplateFormat,
  waTemplateHeaderFormat,
  waTemplateRejectionLabel,
  waTemplateToken,
  waTemplateVariables,
} from '../whatsapp-templates';
import {
  WA_TEMPLATE_DESIGN_MAX_HISTORY,
  WaTemplateDesignIssue,
  WaTemplateDesignResult,
  WaTemplateDesignSession,
  WaTemplateDesignState,
  WaTemplateDraftDocument,
} from './wa-template-design.types';

/** TTL de la sesión de borrador en Redis (2 horas), igual que los demás editores. */
const SESSION_TTL_SECONDS = 7200;
/** Tope del respaldo en memoria (solo se usa cuando Redis falla). */
const MAX_MEMORY_SESSIONS = 200;
const MAX_ISSUES = 25;

/** Códigos de rechazo de Meta que más aparecen; el texto sale del contrato. */
const FREQUENT_REJECTION_CODES = [
  'INCORRECT_CATEGORY',
  'TAG_CONTENT_MISMATCH',
  'INVALID_FORMAT',
  'PROMOTIONAL',
  'SCAM',
  'ABUSIVE_CONTENT',
] as const;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * Lleva un valor suelto (lo que manda el editor o Vex) a un diseño que los
 * helpers del contrato pueden leer. No decide si es válido: eso es
 * `validateWaTemplate`.
 */
function coerceButtons(raw: unknown): WaTemplateButton[] {
  return (Array.isArray(raw) ? raw : [])
    .filter(isObj)
    .map((b): WaTemplateButton | null => {
      switch (b.type) {
        case 'QUICK_REPLY':
          return { type: 'QUICK_REPLY', text: str(b.text) };
        case 'URL':
          return {
            type: 'URL',
            text: str(b.text),
            url: str(b.url),
            ...(b.example !== undefined ? { example: str(b.example) } : {}),
          };
        case 'PHONE_NUMBER':
          return {
            type: 'PHONE_NUMBER',
            text: str(b.text),
            phone_number: str(b.phone_number),
          };
        case 'COPY_CODE':
          return { type: 'COPY_CODE', example: str(b.example) };
        default:
          return null;
      }
    })
    .filter((b): b is WaTemplateButton => b !== null);
}

/** Header without the signed preview URL (the API adds it on read; never stored). */
function coerceHeader(raw: unknown): WaTemplateHeader | null {
  if (!isObj(raw)) return null;
  const header = clone(raw) as WaTemplateHeader;
  delete header.media_url;
  return header;
}

function coerceCard(raw: Record<string, unknown>): WaTemplateCarouselCard {
  const body = isObj(raw.body) ? raw.body : {};
  return {
    header: coerceHeader(raw.header) ?? { format: 'IMAGE' },
    body: {
      text: str(body.text),
      examples: (Array.isArray(body.examples) ? body.examples : []).map((e) =>
        typeof e === 'string' ? e : String(e ?? ''),
      ),
    },
    buttons: coerceButtons(raw.buttons).filter(
      (b): b is WaTemplateCardButton => b.type !== 'COPY_CODE',
    ),
  };
}

/**
 * Lleva un valor suelto (lo que manda el editor o Vex) a un diseño que los
 * helpers del contrato pueden leer. No decide si es válido: eso es
 * `validateWaTemplate`. Conserva el formato (carrusel u oferta por tiempo
 * limitado) con sus tarjetas y su oferta: perderlos convertiría la plantilla
 * en estándar al aplicar una propuesta de Vex.
 */
export function coerceWaTemplateDesign(raw: unknown): WaTemplateDesign {
  const d = (isObj(raw) ? raw : {}) as Record<string, any>;
  const body = isObj(d.body) ? d.body : {};
  const footerRaw = isObj(d.footer) ? d.footer : null;

  const design: WaTemplateDesign = {
    name: str(d.name),
    language: str(d.language) || 'es',
    category: (str(d.category) || 'MARKETING') as WaTemplateDesign['category'],
    header: coerceHeader(d.header),
    body: {
      text: str(body.text),
      examples: (Array.isArray(body.examples) ? body.examples : []).map((e) =>
        typeof e === 'string' ? e : String(e ?? ''),
      ),
    },
    footer: footerRaw ? { text: str(footerRaw.text) } : null,
    buttons: coerceButtons(d.buttons),
  };
  if (isObj(d.authentication)) {
    const a = d.authentication;
    design.authentication = {
      security_recommendation: a.security_recommendation === true,
      code_expiration_minutes:
        typeof a.code_expiration_minutes === 'number'
          ? a.code_expiration_minutes
          : null,
      button_text: str(a.button_text),
    };
  }
  const format = waTemplateFormat(d);
  if (format === 'CAROUSEL') {
    design.format = format;
    const cards = isObj(d.carousel) && Array.isArray(d.carousel.cards) ? d.carousel.cards : [];
    design.carousel = { cards: cards.filter(isObj).map(coerceCard) };
  } else if (format === 'LIMITED_TIME_OFFER') {
    design.format = format;
    const offer = isObj(d.limited_time_offer) ? d.limited_time_offer : {};
    design.limited_time_offer = {
      text: str(offer.text),
      has_expiration: offer.has_expiration === true,
    };
  }
  return design;
}

export function coerceWaTemplateDocument(raw: unknown): WaTemplateDraftDocument {
  const value = (isObj(raw) ? raw : {}) as Record<string, unknown>;
  return {
    design: coerceWaTemplateDesign(value.design),
    variable_bindings: normalizeWaTemplateBindings(value.variable_bindings),
  };
}

/** Reglas de las variables ligadas a datos del negocio (más allá de Meta). */
export function validateWaTemplateBindings(
  design: WaTemplateDesign,
  bindings: WaTemplateBindings,
  /**
   * Invalid data the STORED template already had (read server-side): like
   * Guardar, only a new invalid datum blocks.
   */
  legacyTokens?: readonly string[],
): WaTemplateDesignIssue[] {
  const issues: WaTemplateDesignIssue[] = [];
  const legacy = new Set(legacyTokens ?? []);
  const check = (token: string, field: string) => {
    if (token && !waTemplateToken(token) && !legacy.has(token)) {
      issues.push({
        field,
        message: `«${token}» no es un dato del negocio válido. Usa solo los datos del catálogo o deja el texto fijo (cadena vacía).`,
      });
    }
  };
  bindings.body.forEach((t, i) => check(t, `variable_bindings.body.${i}`));
  check(bindings.header, 'variable_bindings.header');
  bindings.buttons.forEach((t, i) => check(t, `variable_bindings.buttons.${i}`));
  (bindings.cards ?? []).forEach((card, c) => {
    card.body.forEach((t, i) => check(t, `variable_bindings.cards.${c}.body.${i}`));
    card.buttons.forEach((t, i) => check(t, `variable_bindings.cards.${c}.buttons.${i}`));
  });

  const bodyVars = waTemplateBodyVariableCount(design.body?.text ?? '');
  if (bindings.body.length > bodyVars) {
    issues.push({
      field: 'variable_bindings.body',
      message: `El cuerpo tiene ${bodyVars} variable(s) pero enviaste ${bindings.body.length} dato(s). Envía un dato por variable, en orden ({{1}}, {{2}}...).`,
    });
  }
  const headerHasVar =
    waTemplateHeaderFormat(design.header) === 'TEXT' &&
    waTemplateVariables(design.header?.text ?? '').length > 0;
  if (bindings.header && !headerHasVar) {
    issues.push({
      field: 'variable_bindings.header',
      message: 'El encabezado no tiene variable: deja ese dato vacío.',
    });
  }
  if (bindings.buttons.length > (design.buttons?.length ?? 0)) {
    issues.push({
      field: 'variable_bindings.buttons',
      message: 'Hay más datos de botones que botones. Envía un dato por botón, en orden.',
    });
  }
  return issues;
}

/**
 * Vex no sube archivos: cada tarjeta de la propuesta conserva el archivo que
 * la persona ya subió a la tarjeta de la misma posición, si el formato (imagen
 * o video) sigue igual.
 */
function keepCardFiles(next: WaTemplateDesign, current: WaTemplateDesign): void {
  if (waTemplateFormat(next) !== 'CAROUSEL' || waTemplateFormat(current) !== 'CAROUSEL') return;
  const before = current.carousel?.cards ?? [];
  next.carousel?.cards.forEach((card, i) => {
    const prev = before[i]?.header;
    if (!prev || waTemplateHeaderFormat(prev) !== waTemplateHeaderFormat(card.header)) return;
    card.header = {
      ...card.header,
      media_handle: card.header.media_handle || prev.media_handle,
      media_key: card.header.media_key || prev.media_key,
      filename: card.header.filename || prev.filename,
    };
  });
}

function limitIssues(issues: WaTemplateDesignIssue[]): WaTemplateDesignIssue[] {
  return issues.slice(0, MAX_ISSUES);
}

/**
 * QUI-1132 (S4) — borrador efímero de «Diseñar con Vex» en el editor de
 * plantillas de WhatsApp.
 *
 * Fuente de verdad mientras Vex trabaja: Redis (respaldo en memoria si Redis
 * falla), por tienda + conversación. Todo documento que Vex aplica pasa por
 * `validateWaTemplate` (el validador del contrato compartido) y por las reglas
 * de las variables ligadas; si tiene errores NO se aplica y Vex recibe la lista
 * en español para corregir antes de proponer. Este servicio nunca escribe
 * `whatsapp_templates` ni habla con Meta: el editor recibe el documento y la
 * persona decide aplicarlo, guardarlo y enviarlo a revisión.
 */
@Injectable()
export class WaTemplateDesignService {
  private readonly logger = new Logger(WaTemplateDesignService.name);
  private readonly memorySessions = new Map<string, WaTemplateDesignSession>();

  constructor(@Optional() @Inject(REDIS_CLIENT) private readonly redis?: Redis) {}

  /**
   * Crea o sincroniza la sesión con el documento que el editor tiene en
   * pantalla. El borrador del editor manda: si la persona editó a mano entre
   * turnos, Vex parte de lo que ella ve y la pila de deshacer se vacía.
   */
  async initOrSyncSession(params: {
    storeId: number;
    userId: number;
    conversationId: number;
    templateRef: string;
    draft?: unknown;
    /**
     * Invalid data the stored template this session is for already has,
     * resolved server-side (never from the draft). `undefined` = new template.
     */
    baselineInvalidBindings?: string[];
  }): Promise<WaTemplateDesignSession> {
    const incoming = coerceWaTemplateDocument(params.draft);
    const existing = await this.loadSession(params.storeId, params.conversationId);
    if (existing) {
      if (existing.template_ref !== params.templateRef) {
        throw new Error('Esta conversación pertenece a otra plantilla.');
      }
      if (existing.user_id !== params.userId) {
        throw new Error('Esta conversación pertenece a otro usuario de la tienda.');
      }
      const unchanged =
        JSON.stringify(existing.current_document) === JSON.stringify(incoming);
      const next: WaTemplateDesignSession = {
        ...existing,
        ...(existing.baseline_invalid_bindings === undefined && params.baselineInvalidBindings
          ? { baseline_invalid_bindings: params.baselineInvalidBindings }
          : {}),
        current_document: incoming,
        history: unchanged ? existing.history : [],
        updated_at: new Date().toISOString(),
      };
      await this.saveSession(next);
      return next;
    }
    const created: WaTemplateDesignSession = {
      store_id: params.storeId,
      user_id: params.userId,
      conversation_id: params.conversationId,
      template_ref: params.templateRef,
      ...(params.baselineInvalidBindings
        ? { baseline_invalid_bindings: params.baselineInvalidBindings }
        : {}),
      initial_document: clone(incoming),
      current_document: incoming,
      history: [],
      last_summary: null,
      updated_at: new Date().toISOString(),
    };
    await this.saveSession(created);
    return created;
  }

  /** Borrador actual + veredicto del validador. */
  async read(
    storeId: number,
    conversationId: number,
  ): Promise<
    | {
        ok: true;
        template_ref: string;
        document: WaTemplateDraftDocument;
        valid: boolean;
        issues: WaTemplateDesignIssue[];
      }
    | { ok: false; error: string }
  > {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return { ok: false, error: 'No hay un borrador abierto para esta conversación.' };
    const { design, variable_bindings } = session.current_document;
    // `valid` is the save gate (what the stored template already had never
    // blocks); `issues` still lists every problem so Vex can mention them.
    const gate = [
      ...validateWaTemplate(design),
      ...validateWaTemplateBindings(design, variable_bindings, session.baseline_invalid_bindings),
    ];
    const issues = session.baseline_invalid_bindings?.length
      ? [...validateWaTemplate(design), ...validateWaTemplateBindings(design, variable_bindings)]
      : gate;
    return {
      ok: true,
      template_ref: session.template_ref,
      document: session.current_document,
      valid: gate.length === 0,
      issues: limitIssues(issues),
    };
  }

  /**
   * Reemplaza el borrador por el documento completo `{design, variable_bindings}`
   * solo si el validador lo acepta. Conserva el archivo del encabezado
   * multimedia que la persona ya subió (Vex no puede subir archivos).
   */
  async apply(
    storeId: number,
    conversationId: number,
    input: { design?: unknown; variable_bindings?: unknown },
    summary: string,
  ): Promise<WaTemplateDesignResult> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return { ok: false, error: 'No hay un borrador abierto para esta conversación.' };
    if (!isObj(input?.design)) {
      return {
        ok: false,
        error: 'Envía la plantilla completa en «design» (name, language, category, header, body, footer, buttons y, si es carrusel u oferta, format con carousel o limited_time_offer).',
      };
    }
    const next = coerceWaTemplateDocument({
      design: input.design,
      variable_bindings: input.variable_bindings ?? [],
    });
    const current = session.current_document.design;
    // Mantiene el archivo ya subido si el encabezado multimedia sigue igual.
    const nextFormat = waTemplateHeaderFormat(next.design.header);
    if (
      next.design.header &&
      nextFormat !== 'TEXT' &&
      waTemplateHeaderFormat(current.header) === nextFormat
    ) {
      next.design.header = {
        ...next.design.header,
        media_handle: next.design.header.media_handle || current.header?.media_handle,
        media_key: next.design.header.media_key || current.header?.media_key,
        filename: next.design.header.filename || current.header?.filename,
      };
    }
    // Igual con el archivo de cada tarjeta del carrusel (por posición).
    keepCardFiles(next.design, current);
    // La oferta sin horas de Vex conserva las que la persona eligió.
    if (
      waTemplateFormat(next.design) === 'LIMITED_TIME_OFFER' &&
      next.design.limited_time_offer?.has_expiration &&
      next.variable_bindings.offer_expiration_hours === undefined &&
      session.current_document.variable_bindings.offer_expiration_hours !== undefined
    ) {
      next.variable_bindings.offer_expiration_hours =
        session.current_document.variable_bindings.offer_expiration_hours;
    }

    const issues = [
      ...validateWaTemplate(next.design),
      ...validateWaTemplateBindings(
        next.design,
        next.variable_bindings,
        session.baseline_invalid_bindings,
      ),
    ];
    if (issues.length) {
      return {
        ok: false,
        error:
          'El validador de plantillas rechazó el diseño; no se aplicó ningún cambio. Corrige los problemas y vuelve a enviarlo completo.',
        issues: limitIssues(issues),
      };
    }

    const text = summary.trim().slice(0, 200) || 'Plantilla actualizada';
    const saved: WaTemplateDesignSession = {
      ...session,
      current_document: next,
      history: [
        ...session.history,
        { summary: text, previous: session.current_document, at: new Date().toISOString() },
      ].slice(-WA_TEMPLATE_DESIGN_MAX_HISTORY),
      last_summary: text,
      updated_at: new Date().toISOString(),
    };
    await this.saveSession(saved);
    return { ok: true, ...this.state(saved) };
  }

  /** Deshace el último cambio que aplicó Vex en esta conversación. */
  async discardLast(storeId: number, conversationId: number): Promise<WaTemplateDesignResult> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return { ok: false, error: 'No hay un borrador abierto para esta conversación.' };
    const last = session.history[session.history.length - 1];
    if (!last) return { ok: false, error: 'No hay cambios de Vex para deshacer.' };
    const saved: WaTemplateDesignSession = {
      ...session,
      current_document: last.previous,
      history: session.history.slice(0, -1),
      last_summary: `Deshecho: ${last.summary}`,
      updated_at: new Date().toISOString(),
    };
    await this.saveSession(saved);
    return { ok: true, ...this.state(saved) };
  }

  /** Vuelve al documento previo al inicio de la conversación. */
  async resetToInitial(storeId: number, conversationId: number): Promise<WaTemplateDesignResult> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return { ok: false, error: 'No hay un borrador abierto para esta conversación.' };
    const saved: WaTemplateDesignSession = {
      ...session,
      current_document: clone(session.initial_document),
      history: [],
      last_summary: 'Borrador restaurado al estado previo a la conversación',
      updated_at: new Date().toISOString(),
    };
    await this.saveSession(saved);
    return { ok: true, ...this.state(saved) };
  }

  async getState(storeId: number, conversationId: number): Promise<WaTemplateDesignState | null> {
    const session = await this.loadSession(storeId, conversationId);
    return session ? this.state(session) : null;
  }

  /**
   * Contexto del turno: lo que Meta recibe y exige, armado desde el contrato
   * compartido (`whatsapp-templates.ts`) para que nunca diverja del validador.
   */
  async buildPromptContext(storeId: number, conversationId: number): Promise<string | null> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return null;
    const { design } = session.current_document;
    const L = WA_TEMPLATE_LIMITS;
    const S = WA_TEMPLATE_SPECIAL_LIMITS;
    const layout = waTemplateFormat(design);
    const categories = WA_TEMPLATE_EDITABLE_CATEGORIES.map(
      (c) => `${c} («${WA_TEMPLATE_CATEGORY_LABEL[c]}»)`,
    ).join(', ');
    const headerFormats = (
      Object.keys(WA_TEMPLATE_HEADER_FORMAT_LABEL) as (keyof typeof WA_TEMPLATE_HEADER_FORMAT_LABEL)[]
    )
      .map((f) =>
        f === 'TEXT'
          ? `TEXT (${WA_TEMPLATE_HEADER_FORMAT_LABEL[f]}, hasta ${L.HEADER_TEXT_MAX} caracteres y ${L.HEADER_VARIABLES_MAX} variable)`
          : `${f} (${WA_TEMPLATE_HEADER_FORMAT_LABEL[f]}: ${WA_TEMPLATE_MEDIA_RULES[f].hint})`,
      )
      .join('; ');
    const languages = WA_TEMPLATE_LANGUAGES.map((l) => `${l.code} (${l.label})`).join(', ');
    const tokenLines = (
      Object.keys(WA_TEMPLATE_TOKEN_GROUP_LABEL) as (keyof typeof WA_TEMPLATE_TOKEN_GROUP_LABEL)[]
    )
      .map((group) => {
        const items = WA_TEMPLATE_TOKENS.filter((t) => t.group === group).map(
          (t) => `${t.token} («${t.label}», ej. «${t.sample}»)`,
        );
        return items.length ? `- ${WA_TEMPLATE_TOKEN_GROUP_LABEL[group]}: ${items.join('; ')}` : null;
      })
      .filter((line): line is string => line !== null);
    const rejections = FREQUENT_REJECTION_CODES.map(
      (code) => `${code}: ${waTemplateRejectionLabel(code)}`,
    );

    return [
      'Estás en el chat «Diseñar con Vex» del editor de plantillas de WhatsApp de la tienda. Tu trabajo es proponer plantillas que Meta APRUEBE.',
      `Plantilla abierta: ${session.template_ref === 'new' ? 'una plantilla nueva' : `id ${session.template_ref}`}${design.name ? ` («${design.name}»)` : ''}.`,
      'Solo puedes leer y cambiar ESTE borrador con vex_wa_template_read, vex_wa_template_apply y vex_wa_template_discard. Lee siempre con vex_wa_template_read antes de cambiar.',
      'vex_wa_template_apply recibe la plantilla COMPLETA: { design, variable_bindings }. Si el validador la rechaza no se aplica nada y recibes la lista de problemas en español: corrígelos y vuelve a enviarla. Solo una plantilla válida llega a la persona como propuesta; ella decide aplicarla, guardarla y enviarla a Meta. Tú nunca guardas ni envías a Meta.',
      '',
      'FORMA DE design',
      '{ name, language, category, header: null | { format, text?, example? }, body: { text, examples: [] }, footer: null | { text }, buttons: [] }. Para AUTHENTICATION usa además authentication: { security_recommendation, code_expiration_minutes (1-90 o null), button_text }; cuerpo, pie y botones son el preset de Meta.',
      'variable_bindings: { header: "", body: [token por cada {{n}}], buttons: [token por botón] }. Un token es un dato del negocio del catálogo; "" = enviar el ejemplo como texto fijo.',
      '',
      'FORMATOS (solo MARKETING; sin format = estándar)',
      `- Formato de este borrador: ${layout}. CONSÉRVALO: envía siempre el mismo format con su carousel o su limited_time_offer, salvo que la persona pida cambiarlo. Si lo omites, la plantilla pasa a estándar y pierde las tarjetas o la oferta.`,
      `- CAROUSEL: format: "CAROUSEL", carousel: { cards: [ { header: { format: "IMAGE" | "VIDEO" }, body: { text, examples: [] }, buttons: [] } ] }. De ${S.CAROUSEL_CARDS_MIN} a ${S.CAROUSEL_CARDS_MAX} tarjetas, todas con el mismo formato de archivo; texto de cada tarjeta hasta ${S.CARD_BODY_MAX} caracteres; 1 o ${S.CARD_BUTTONS_MAX} botones (QUICK_REPLY, URL o PHONE_NUMBER), iguales en tipo y orden en todas. El header, footer y buttons generales van vacíos (null, null, []). No puedes subir archivos: cada tarjeta conserva el que la persona ya subió en esa posición; no cambies el orden ni el formato de las tarjetas que ya tienen archivo. variable_bindings.cards: [ { body: [token por {{n}} de la tarjeta], buttons: [token por botón] } ], una entrada por tarjeta.`,
      `- LIMITED_TIME_OFFER: format: "LIMITED_TIME_OFFER", limited_time_offer: { text (título de hasta ${S.OFFER_TEXT_MAX} caracteres, sin variables), has_expiration }. Cuerpo hasta ${S.OFFER_BODY_MAX} caracteres, sin pie; botones: COPY_CODE (obligatorio con cuenta regresiva) y un URL. variable_bindings.offer_expiration_hours: horas entre ${S.OFFER_HOURS_MIN} y ${S.OFFER_HOURS_MAX} (por defecto ${S.OFFER_HOURS_DEFAULT}) tras cada envío.`,
      '',
      'LÍMITES QUE IMPONE META',
      `- name: minúsculas, números y guion bajo; hasta ${L.NAME_MAX} caracteres.`,
      `- Idiomas admitidos: ${languages}. Categorías: ${categories}.`,
      `- Encabezado (opcional): ${headerFormats}. No puedes subir archivos: un encabezado multimedia solo existe si la persona ya subió el archivo (vex_wa_template_read lo muestra); si no lo hay, propón sin encabezado multimedia o pídele que lo suba.`,
      `- Cuerpo: obligatorio, hasta ${L.BODY_MAX} caracteres.`,
      `- Pie (opcional): hasta ${L.FOOTER_MAX} caracteres y sin variables.`,
      `- Botones: hasta ${L.BUTTONS_MAX} en total; texto de hasta ${L.BUTTON_TEXT_MAX} caracteres. Tipos: QUICK_REPLY; URL (hasta ${L.URL_BUTTONS_MAX}, enlace https de hasta ${L.URL_MAX} caracteres, una sola variable {{1}} y al final, con example = enlace completo); PHONE_NUMBER (hasta ${L.PHONE_BUTTONS_MAX}, con indicativo, ej. +573001234567, hasta ${L.PHONE_MAX} caracteres); COPY_CODE (hasta ${L.COPY_CODE_BUTTONS_MAX}, example de hasta ${L.COPY_CODE_MAX} caracteres). Las respuestas rápidas van juntas, antes o después de los demás botones.`,
      '',
      'VARIABLES',
      '- Se escriben {{1}}, {{2}}... numeradas en orden, sin saltos.',
      '- El cuerpo no puede empezar ni terminar con una variable, y dos variables no pueden ir pegadas: separa con texto.',
      '- Cada variable necesita un ejemplo realista en body.examples (examples[0] es el de {{1}}); el encabezado de texto con variable y el botón URL con variable también.',
      '- Meta rechaza cuerpos con muchas variables y poco texto: escribe frases completas alrededor de cada variable.',
      '- Liga cada variable a un dato del negocio de este catálogo cerrado (otra cosa se rechaza):',
      ...tokenLines,
      '',
      'REGLAS POR CATEGORÍA',
      '- MARKETING: promociones, ofertas, novedades, recordatorios para volver a comprar. Es la categoría correcta cuando hay intención comercial.',
      '- UTILITY: mensajes transaccionales sobre algo que la persona ya pidió o contrató (confirmación de pedido, pago, envío, entrega, cita o reserva). Sin ofertas, descuentos ni invitaciones a comprar; si los lleva, Meta la reclasifica o la rechaza.',
      '- AUTHENTICATION: solo códigos de verificación de un solo uso con el preset de Meta; no admite texto libre, enlaces ni multimedia.',
      '',
      'MOTIVOS FRECUENTES DE RECHAZO (evítalos)',
      ...rejections.map((r) => `- ${r}`),
      '- Variables al inicio o al final del cuerpo, adjuntas o sin ejemplo; texto genérico o ambiguo; enlaces acortados; pedir datos sensibles.',
      '',
      'Responde en español, breve, sin emojis salvo que la persona los pida, y cuenta qué propones y por qué Meta debería aprobarla (categoría elegida, variables y ejemplos).',
    ].join('\n');
  }

  private state(session: WaTemplateDesignSession): WaTemplateDesignState {
    return {
      template_ref: session.template_ref,
      document: session.current_document,
      summary: session.last_summary,
      history_depth: session.history.length,
      can_discard: session.history.length > 0,
    };
  }

  private sessionKey(storeId: number, conversationId: number): string {
    return `vex:wa-template-design-session:${storeId}:${conversationId}`;
  }

  private async loadSession(
    storeId: number,
    conversationId: number,
  ): Promise<WaTemplateDesignSession | null> {
    const key = this.sessionKey(storeId, conversationId);
    if (this.redis) {
      try {
        const raw = await this.redis.get(key);
        if (!raw) {
          this.memorySessions.delete(key);
          return null;
        }
        const parsed = JSON.parse(raw) as WaTemplateDesignSession;
        if (parsed.store_id !== storeId) return null;
        this.memorySessions.set(key, parsed);
        return parsed;
      } catch (err) {
        this.logger.warn(`Redis read fallback for ${key}: ${(err as Error).message}`);
      }
    }
    const cached = this.memorySessions.get(key) ?? null;
    return cached && cached.store_id === storeId ? cached : null;
  }

  private async saveSession(session: WaTemplateDesignSession): Promise<void> {
    const key = this.sessionKey(session.store_id, session.conversation_id);
    this.memorySessions.set(key, session);
    if (this.memorySessions.size > MAX_MEMORY_SESSIONS) {
      const oldest = this.memorySessions.keys().next().value;
      if (oldest !== undefined) this.memorySessions.delete(oldest);
    }
    if (this.redis) {
      try {
        await this.redis.set(key, JSON.stringify(session), 'EX', SESSION_TTL_SECONDS);
      } catch (err) {
        this.logger.warn(`Redis write fallback for ${key}: ${(err as Error).message}`);
      }
    }
  }
}
