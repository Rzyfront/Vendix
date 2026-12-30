/**
 * LEARNING_ROUTES — contrato de las rutas de aprendizaje por diapositivas
 * (QUI-1503, odd/tasks/rutas-aprendizaje.md).
 *
 * Fuente única. Como `ai-attachments.ts`, vive en `libs/shared-types` y se copia
 * BYTE POR BYTE a los dos programas, porque Nest y Angular no comparten paquete:
 *
 *   - apps/backend/src/common/learning-routes/learning-routes.contract.ts
 *   - apps/frontend/src/app/shared/learning-routes/learning-routes.contract.ts
 *
 * `learning-routes.contract.spec.ts` (backend) falla si una copia cambia sola.
 * Edita este archivo y cópialo sobre los dos espejos.
 *
 * Solo tipos, datos y funciones puras: sin imports.
 */

// ── Listas cerradas ─────────────────────────────────────────────────────────

/** Mismas claves que `industry_enum` en la base. */
export const LEARNING_INDUSTRIES = [
  'retail',
  'restaurant',
  'manufacturing',
  'service',
  'gym',
  'construction',
  'hospitality',
  'administration',
] as const;
export type LearningIndustry = (typeof LEARNING_INDUSTRIES)[number];

/** Roles base de Vendix que trabajan en una tienda. Los propios de una tienda no están. */
export const LEARNING_ROLES = [
  { key: 'owner', label: 'Dueño' },
  { key: 'admin', label: 'Administrador' },
  { key: 'manager', label: 'Gerente' },
  { key: 'supervisor', label: 'Supervisor' },
  { key: 'employee', label: 'Empleado' },
  { key: 'cashier', label: 'Cajero' },
  { key: 'waiter', label: 'Mesero' },
  { key: 'kitchen', label: 'Cocina' },
  { key: 'receptionist', label: 'Recepcionista' },
  { key: 'housekeeper', label: 'Camarera' },
  { key: 'carrier', label: 'Repartidor' },
  { key: 'accountant', label: 'Contador' },
  { key: 'fiscal_supervisor', label: 'Supervisor fiscal' },
  { key: 'plant_manager', label: 'Jefe de planta' },
  { key: 'production_planner', label: 'Planeador de producción' },
  { key: 'production_operator', label: 'Operario de producción' },
] as const;
export type LearningRole = (typeof LEARNING_ROLES)[number]['key'];

/** Diseños de una diapositiva de texto. En celular todos pasan a una columna. */
export const LEARNING_LAYOUTS = [
  { key: 'image_right', label: 'Imagen a la derecha' },
  { key: 'image_left', label: 'Imagen a la izquierda' },
  { key: 'image_top', label: 'Imagen arriba' },
  { key: 'image_full', label: 'Imagen de fondo' },
  { key: 'text_only', label: 'Solo texto' },
] as const;
export type LearningLayout = (typeof LEARNING_LAYOUTS)[number]['key'];

/** Efectos de entrada. Con «reducir movimiento» el visor los trata como `none`. */
export const LEARNING_EFFECTS = [
  { key: 'none', label: 'Sin efecto' },
  { key: 'fade', label: 'Aparecer' },
  { key: 'slide_left', label: 'Suave desde la izquierda' },
  { key: 'slide_right', label: 'Suave desde la derecha' },
  { key: 'slide_up', label: 'Suave desde abajo' },
  { key: 'zoom', label: 'Acercar' },
] as const;
export type LearningEffect = (typeof LEARNING_EFFECTS)[number]['key'];

/** Fondos: son claves, nunca colores sueltos. Cada pantalla las pinta con sus tokens. */
export const LEARNING_THEMES = ['brand_dark', 'brand', 'surface', 'accent'] as const;
export type LearningTheme = (typeof LEARNING_THEMES)[number];

export const LEARNING_TEXT_COLORS = ['default', 'muted', 'brand', 'inverse'] as const;
export type LearningTextColor = (typeof LEARNING_TEXT_COLORS)[number];

export type LearningSlideKind = 'text' | 'video';
/** `auto`: sigue sola al terminar la voz o el video. `manual`: espera un toque. */
export type LearningAdvance = 'auto' | 'manual';

export const LEARNING_LIMITS = {
  title: 160,
  summary: 500,
  description: 4000,
  slides: 60,
  blocks: 20,
  slide_title: 160,
  script: 3000,
  block_text: 1200,
  list_items: 12,
  list_item: 240,
  button_label: 60,
  href: 500,
  image_alt: 240,
  image_prompt: 1200,
  ai_instruction: 2000,
  note: 160,
  exam_min_questions: 3,
  exam_max_questions: 5,
  exam_min_options: 2,
  exam_max_options: 4,
  exam_text: 300,
  comment: 600,
  question: 600,
  answer: 2000,
} as const;

// ── Contenido por bloques ───────────────────────────────────────────────────

/** Súbela solo si un contenido guardado deja de poder leerse como antes. */
export const LEARNING_CONTENT_VERSION = 1;

export interface LearningTextStyle {
  bold?: boolean;
  italic?: boolean;
  /** Pixeles en un lienzo de 1280 de ancho; el visor lo escala. */
  size?: number;
  align?: 'left' | 'center' | 'right';
  color?: LearningTextColor;
}

/** Todo texto es texto: nunca HTML ni markdown. */
export type LearningBlock =
  | { id: string; type: 'eyebrow' | 'title' | 'text'; text: string; style?: LearningTextStyle }
  | { id: string; type: 'list'; items: string[]; ordered?: boolean; style?: LearningTextStyle }
  | {
      id: string;
      type: 'image';
      image_key: string;
      alt: string;
      /** Lo llena el servidor al leer; al guardar se ignora. */
      image_url?: string | null;
    }
  | {
      id: string;
      type: 'video';
      video_id: number;
      /** Lo llena el servidor al leer; al guardar se ignora. */
      video?: LearningVideo | null;
    }
  | {
      id: string;
      type: 'button';
      label: string;
      /** `next` pasa a la siguiente; `link` abre una pantalla de Vendix o una página https. */
      action: 'next' | 'link';
      href?: string;
    };
export type LearningBlockType = LearningBlock['type'];

export interface LearningSlideContent {
  version: typeof LEARNING_CONTENT_VERSION;
  theme: LearningTheme;
  blocks: LearningBlock[];
}

// ── Examen (opcional) ───────────────────────────────────────────────────────

export interface LearningExamQuestion {
  id: string;
  question: string;
  options: string[];
  /** Posición de la respuesta correcta en `options`. */
  correct: number;
  explanation: string;
}

/**
 * SOLO Súper Admin e IA: trae las respuestas. A la tienda le llega `LearningExamView`.
 * Hacerlo, saltarlo o fallarlo no cambia el avance.
 */
export interface LearningExam {
  enabled: boolean;
  questions: LearningExamQuestion[];
}

// ── Súper Admin: borrador ───────────────────────────────────────────────────

/** Lo que se manda al guardar. El orden del arreglo es el orden de la ruta. */
export interface LearningSlideInput {
  /** UUID que pone quien la crea. No cambia nunca: de él cuelgan voz, avance y preguntas. */
  key: string;
  kind: LearningSlideKind;
  title: string;
  content: LearningSlideContent;
  layout: LearningLayout;
  effect: LearningEffect;
  advance: LearningAdvance;
  image_key: string | null;
  image_alt: string;
  /** Obligatorio al publicar una diapositiva de video. */
  video_id: number | null;
  /** Lo que dice la voz. También es el subtítulo. */
  script: string;
  /** Al duplicar una diapositiva: llave de la original, para no volver a pagar la voz. */
  copy_audio_from?: string;
}

export interface LearningRouteDraftInput {
  /** Revisión que se leyó. Si alguien guardó después, responde 409 y no pisa nada. */
  revision: number;
  title: string;
  summary: string;
  description: string;
  thumbnail_key: string | null;
  /** Vacía = sirve para todas. */
  industries: LearningIndustry[];
  /** Vacía = no es de un rol en especial. */
  roles: LearningRole[];
  slides: LearningSlideInput[];
  exam: LearningExam;
}

/** `outdated`: el guion cambió después de generar la voz. */
export type LearningAudioState = 'none' | 'current' | 'outdated';

export interface LearningSlideDraft extends Omit<LearningSlideInput, 'copy_audio_from'> {
  image_url: string | null;
  video: LearningVideo | null;
  audio_state: LearningAudioState;
  audio_url: string | null;
  audio_seconds: number | null;
  audio_voice: string | null;
  duration_seconds: number;
}

export type LearningRouteStatus = 'draft' | 'published';

export interface LearningRouteListItem {
  id: number;
  slug: string;
  title: string;
  summary: string;
  thumbnail_url: string | null;
  status: LearningRouteStatus;
  /** Publicada y con cambios que las tiendas todavía no ven. */
  has_unpublished_changes: boolean;
  published_version: number | null;
  published_at: string | null;
  industries: LearningIndustry[];
  roles: LearningRole[];
  slide_count: number;
  duration_seconds: number;
  rating: LearningRatingSummary;
  updated_at: string;
}

export interface LearningRouteDraft
  extends Omit<LearningRouteListItem, 'slide_count' | 'rating'> {
  revision: number;
  description: string;
  thumbnail_key: string | null;
  slides: LearningSlideDraft[];
  exam: LearningExam;
}

export interface LearningRouteVersion {
  version: number;
  title: string;
  slide_count: number;
  duration_seconds: number;
  note: string | null;
  /** Persona del equipo de Vendix que publicó. */
  created_by: string | null;
  created_at: string;
  is_current: boolean;
}

/** Al publicar: diapositivas cuya voz quedó por fuera por no decir lo mismo que el guion. */
export interface LearningPublishResult {
  route: LearningRouteDraft;
  silenced_slides: string[];
}

/** Un problema del borrador, señalando dónde. */
export interface LearningIssue {
  slide_key: string | null;
  message: string;
}

// ── Tienda ──────────────────────────────────────────────────────────────────

export interface LearningVideo {
  id: number;
  title: string;
  video_url: string;
  video_source: string;
  external_id: string | null;
  duration_seconds: number;
  thumbnail_url: string | null;
}

export interface LearningRatingSummary {
  /** De 1 a 5 con un decimal; `null` sin calificaciones. */
  average: number | null;
  count: number;
}

export interface LearningProgress {
  status: 'not_started' | 'in_progress' | 'finished';
  /** Dónde continuar, ya ajustado si la ruta cambió. `null` si no ha empezado. */
  resume: {
    slide_key: string;
    /** Desde 1. */
    position: number;
    title: string;
    seconds: number;
  } | null;
  remaining_seconds: number;
  finished_at: string | null;
  updated_at: string | null;
}

export interface LearningRouteCard {
  id: number;
  slug: string;
  title: string;
  summary: string;
  thumbnail_url: string | null;
  industries: LearningIndustry[];
  roles: LearningRole[];
  slide_count: number;
  duration_seconds: number;
  has_exam: boolean;
  published_at: string;
  rating: LearningRatingSummary;
  progress: LearningProgress;
}

/** Cada ruta sale en un solo grupo. «Todas» son los tres juntos. */
export interface LearningRouteList {
  /** De mi industria y de mi rol. */
  for_you: LearningRouteCard[];
  /** Las demás de mi industria. */
  your_industry: LearningRouteCard[];
  /** El resto: solo se muestran en «Ver todas». */
  others: LearningRouteCard[];
}

export interface LearningSlideView {
  key: string;
  position: number;
  kind: LearningSlideKind;
  title: string;
  content: LearningSlideContent;
  layout: LearningLayout;
  effect: LearningEffect;
  advance: LearningAdvance;
  image_url: string | null;
  image_alt: string;
  /** `null` si el video dejó de estar publicado: el visor muestra el texto y sigue. */
  video: LearningVideo | null;
  script: string;
  audio_url: string | null;
  audio_seconds: number | null;
  duration_seconds: number;
}

export interface LearningRouteView extends LearningRouteCard {
  description: string;
  version: number;
  slides: LearningSlideView[];
  /** `null` si la ruta no tiene examen. */
  exam: LearningExamView | null;
  /** `null` si no lo ha completado. */
  exam_result: LearningExamResult | null;
}

/** Lo que la tienda ve antes de contestar: sin la respuesta ni la explicación. */
export interface LearningExamView {
  questions: Pick<LearningExamQuestion, 'id' | 'question' | 'options'>[];
}

export interface LearningExamAnswer {
  question_id: string;
  /** Posición de la respuesta escogida en `options`. */
  option: number;
}

/**
 * Las respuestas que lleva la persona, no solo la última: con todas se guarda el
 * resultado. La persona y la tienda NUNCA van aquí: salen de la sesión.
 */
export interface LearningExamInput {
  /** `version` de la ruta que se está viendo: con esa se califica. */
  version: number;
  answers: LearningExamAnswer[];
}

/** El último examen completo de esta persona en esta tienda. Repetirlo lo reemplaza. */
export interface LearningExamResult {
  /** Versión de la ruta que contestó. */
  version: number;
  correct: number;
  total: number;
  completed_at: string;
}

export interface LearningExamReply {
  /** Una por cada respuesta enviada, en el mismo orden. */
  answers: {
    question_id: string;
    is_correct: boolean;
    correct_option: number;
    explanation: string;
  }[];
  /** `null` mientras falten preguntas por contestar. */
  result: LearningExamResult | null;
}

/** La persona y la tienda NUNCA van aquí: salen de la sesión. */
export interface LearningProgressInput {
  slide_key: string;
  /** Segundo dentro de esa diapositiva. */
  seconds: number;
  /** Solo se manda al terminar. Una ruta terminada no deja de estarlo. */
  finished?: true;
}

// ── Comunidad (la implementa rutas-comunidad) ───────────────────────────────

/** Lo único que una tienda sabe de otra persona. */
export interface LearningAuthor {
  alias: string;
}

export interface LearningComment {
  /** UUID público. */
  id: string;
  author: LearningAuthor;
  body: string;
  /** Estrellas que esa persona le puso a la ruta, si la calificó. */
  stars: number | null;
  created_at: string;
  /** Es mío: puedo borrarlo. */
  mine: boolean;
}

/** SOLO Súper Admin: el que borró su autor no se lista. */
export interface LearningCommentAdminItem extends Omit<LearningComment, 'mine'> {
  status: 'visible' | 'hidden';
  route_id: number;
  route_title: string;
}

export interface LearningQuestion {
  /** UUID público. */
  id: string;
  author: LearningAuthor;
  slide_key: string | null;
  slide_title: string | null;
  body: string;
  /** Las de otras personas solo llegan respondidas. */
  answer: string | null;
  created_at: string;
  answered_at: string | null;
  mine: boolean;
}

export interface LearningCommunity {
  /** Con qué alias aparece quien está mirando. */
  me: LearningAuthor;
  my_stars: number | null;
  rating: LearningRatingSummary;
  comments: LearningComment[];
  questions: LearningQuestion[];
  /** Para pedir más comentarios; `null` si no hay más. */
  next_cursor: string | null;
}

/** SOLO Súper Admin. Ningún endpoint, aviso ni evento de tienda usa este tipo. */
export interface LearningQuestionInboxItem {
  id: string;
  route_id: number;
  route_title: string;
  /** Si no está publicada, nadie puede leer la respuesta en la ruta. */
  route_published: boolean;
  slide_key: string | null;
  slide_title: string | null;
  body: string;
  status: 'pending' | 'answered' | 'hidden';
  answer: string | null;
  created_at: string;
  answered_at: string | null;
  alias: string;
  industries: LearningIndustry[];
  roles: LearningRole[];
  person_name: string | null;
  store_name: string | null;
}

/** SOLO Súper Admin: contador del menú y filtro por ruta. */
export interface LearningCommunitySummary {
  pending: number;
  answered: number;
  hidden: number;
  /** Rutas con preguntas o comentarios. */
  routes: { id: number; title: string; pending: number }[];
}

/** Borrador que propone la IA. No guarda ni envía nada: lo hace una persona. */
export interface LearningAnswerDraft {
  answer: string;
}

// ── IA (la implementa rutas-ia) ─────────────────────────────────────────────

export interface LearningAiRequest {
  /** Lo que pide la persona del equipo de Vendix. */
  instruction: string;
  /** Vacío = toda la ruta. */
  slide_key: string | null;
  /** Borrador que se ve en pantalla, guardado o no. */
  draft: LearningRouteDraftInput;
  history: { role: 'user' | 'assistant'; text: string }[];
}

/**
 * Propuesta: no guarda nada. «Aplicar» manda `draft` por el mismo camino del
 * editor, que vuelve a validarlo. La IA nunca publica.
 */
export interface LearningAiProposal {
  message: string;
  draft: LearningRouteDraftInput;
  changed_slides: string[];
  video_ids: number[];
  /** Los de `video_ids`, con lo que hace falta para mostrarlos antes de aplicar. */
  videos: { id: number; title: string }[];
  /** Tiempo aproximado de toda la ruta, con sus videos. */
  duration_seconds: number;
  /** Imágenes por crear después de aplicar. */
  image_prompts: { slide_key: string; prompt: string }[];
}

/** Crear una propuesta tarda más que una petición: corre aparte y se consulta. */
export interface LearningAiJob {
  status: 'pending' | 'ready' | 'failed';
  /** Solo en `ready`. */
  proposal: LearningAiProposal | null;
  /** Frase para la persona, solo si falló. */
  error: string | null;
}

export interface LearningMediaRequest {
  kind: 'audio' | 'image';
  slide_key: string;
  /**
   * Solo imagen: qué se debe ver. Sin ella se repite la última que se pidió para
   * esa diapositiva. La voz siempre lee el guion guardado.
   */
  prompt?: string;
}

/** Lo último que se pidió para una diapositiva. */
export interface LearningMediaJob {
  slide_key: string;
  kind: 'audio' | 'image';
  status: 'pending' | 'ready' | 'failed';
  /** Frase para la persona, solo si falló. */
  error: string | null;
  /** Solo imagen: lo que se pidió ver. */
  prompt?: string;
  /** Solo imagen lista. */
  image?: {
    key: string;
    url: string | null;
    /**
     * La que tenía la diapositiva al pedirla. Solo se pone sola si sigue igual; vacío
     * (`''`) = ya no se espera, porque se deshizo la propuesta que la pidió.
     */
    replaces: string | null;
  };
}

// ── Reglas puras ────────────────────────────────────────────────────────────

/** Texto que de verdad se lee: espacios y saltos de más no cambian la voz. */
export function learningScriptText(script: string): string {
  return script.normalize('NFC').replace(/\s+/g, ' ').trim();
}

/** Cuánto dura una diapositiva sin voz ni video: lo que toma leerla. */
export function learningReadingSeconds(text: string): number {
  const words = learningScriptText(text).split(' ').filter(Boolean).length;
  return Math.max(5, Math.ceil(words / 2.5));
}

const LEARNING_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LEARNING_IMAGE_KEY =
  /^global\/(?:learning-routes|video-library)\/[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;

export function isLearningKey(value: unknown): value is string {
  return typeof value === 'string' && LEARNING_UUID.test(value);
}

/** Solo imágenes globales de Vendix: nunca un archivo de una tienda. */
export function isLearningImageKey(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 500 && LEARNING_IMAGE_KEY.test(value);
}

/** Una pantalla de Vendix (`/admin/...`) o una página https. */
export function isLearningHref(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > LEARNING_LIMITS.href) return false;
  if (/[\s\\\u0000-\u001f]/.test(value)) return false;
  return /^\/admin(?:[/?#]|$)/.test(value) || /^https:\/\/[^/@]+(?:[/?#]|$)/.test(value);
}

type Dict = Record<string, unknown>;
const isDict = (value: unknown): value is Dict =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isOneOf = <T extends string>(list: readonly T[], value: unknown): value is T =>
  typeof value === 'string' && (list as readonly string[]).includes(value);
const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max;

function readStyle(raw: unknown): LearningTextStyle | undefined {
  if (!isDict(raw)) return undefined;
  const style: LearningTextStyle = {};
  if (raw['bold'] === true) style.bold = true;
  if (raw['italic'] === true) style.italic = true;
  const size = raw['size'];
  if (typeof size === 'number' && Number.isFinite(size))
    style.size = Math.min(96, Math.max(12, Math.round(size)));
  if (isOneOf(['left', 'center', 'right'] as const, raw['align'])) style.align = raw['align'];
  if (isOneOf(LEARNING_TEXT_COLORS, raw['color'])) style.color = raw['color'];
  return Object.keys(style).length ? style : undefined;
}

function readBlock(raw: unknown): LearningBlock | string {
  if (!isDict(raw)) return 'Hay un bloque que no se puede leer.';
  const id = raw['id'];
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id))
    return 'Hay un bloque sin identificador.';
  const style = readStyle(raw['style']);
  switch (raw['type']) {
    case 'eyebrow':
    case 'title':
    case 'text':
      if (!isText(raw['text'], LEARNING_LIMITS.block_text)) return 'Un texto es demasiado largo.';
      return { id, type: raw['type'], text: raw['text'], ...(style && { style }) };
    case 'list': {
      const items = raw['items'];
      if (
        !Array.isArray(items) ||
        items.length > LEARNING_LIMITS.list_items ||
        !items.every((item): item is string => isText(item, LEARNING_LIMITS.list_item))
      )
        return 'Una lista tiene demasiados puntos o un punto demasiado largo.';
      return {
        id,
        type: 'list',
        items: [...items],
        ...(raw['ordered'] === true && { ordered: true }),
        ...(style && { style }),
      };
    }
    case 'image':
      if (!isLearningImageKey(raw['image_key'])) return 'Una imagen no es de Vendix.';
      if (!isText(raw['alt'], LEARNING_LIMITS.image_alt))
        return 'La descripción de una imagen es demasiado larga.';
      return { id, type: 'image', image_key: raw['image_key'], alt: raw['alt'] };
    case 'video': {
      const video = raw['video_id'];
      if (typeof video !== 'number' || !Number.isInteger(video) || video < 1 || video > 2147483647)
        return 'Un bloque de video no tiene video.';
      return { id, type: 'video', video_id: video };
    }
    case 'button': {
      const label = raw['label'];
      if (!isText(label, LEARNING_LIMITS.button_label)) return 'Un botón tiene un texto muy largo.';
      if (raw['action'] === 'next') return { id, type: 'button', label, action: 'next' };
      if (raw['action'] !== 'link' || !isLearningHref(raw['href']))
        return 'Un botón tiene un enlace que no se puede abrir.';
      return { id, type: 'button', label, action: 'link', href: raw['href'] };
    }
    default:
      return 'Hay un tipo de bloque desconocido.';
  }
}

/**
 * Lee el contenido de una diapositiva y devuelve SOLO lo que el contrato conoce,
 * o la frase con el problema. Vale para el editor, la IA y el servidor.
 */
export function readLearningContent(
  raw: unknown,
): { ok: true; content: LearningSlideContent } | { ok: false; message: string } {
  const fail = (message: string) => ({ ok: false as const, message });
  if (!isDict(raw) || raw['version'] !== LEARNING_CONTENT_VERSION)
    return fail('El contenido de la diapositiva no se puede leer.');
  if (!isOneOf(LEARNING_THEMES, raw['theme'])) return fail('El fondo no existe.');
  if (!Array.isArray(raw['blocks']) || raw['blocks'].length > LEARNING_LIMITS.blocks)
    return fail(`Una diapositiva admite hasta ${LEARNING_LIMITS.blocks} bloques.`);
  const blocks: LearningBlock[] = [];
  const ids = new Set<string>();
  for (const item of raw['blocks']) {
    const block = readBlock(item);
    if (typeof block === 'string') return fail(block);
    if (ids.has(block.id)) return fail('Hay dos bloques con el mismo identificador.');
    ids.add(block.id);
    blocks.push(block);
  }
  return { ok: true, content: { version: LEARNING_CONTENT_VERSION, theme: raw['theme'], blocks } };
}

/** Lee el examen. Un borrador puede estar a medias; publicar lo exige completo. */
export function readLearningExam(
  raw: unknown,
): { ok: true; exam: LearningExam } | { ok: false; message: string } {
  const fail = (message: string) => ({ ok: false as const, message });
  if (!isDict(raw) || typeof raw['enabled'] !== 'boolean' || !Array.isArray(raw['questions']))
    return fail('El examen no se puede leer.');
  if (raw['questions'].length > LEARNING_LIMITS.exam_max_questions)
    return fail(`El examen admite hasta ${LEARNING_LIMITS.exam_max_questions} preguntas.`);
  const questions: LearningExamQuestion[] = [];
  const ids = new Set<string>();
  for (const item of raw['questions']) {
    if (!isDict(item)) return fail('Hay una pregunta que no se puede leer.');
    const { id, question, options, correct, explanation } = item;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || ids.has(id))
      return fail('Hay una pregunta sin identificador propio.');
    if (!isText(question, LEARNING_LIMITS.exam_text) || !isText(explanation, LEARNING_LIMITS.exam_text))
      return fail('Una pregunta del examen es demasiado larga.');
    if (
      !Array.isArray(options) ||
      options.length > LEARNING_LIMITS.exam_max_options ||
      !options.every((option): option is string => isText(option, LEARNING_LIMITS.exam_text))
    )
      return fail(`Cada pregunta admite hasta ${LEARNING_LIMITS.exam_max_options} respuestas.`);
    if (typeof correct !== 'number' || !Number.isInteger(correct) || correct < 0 ||
      correct >= Math.max(1, options.length))
      return fail('Una pregunta no dice cuál es la respuesta correcta.');
    ids.add(id);
    questions.push({ id, question, options: [...options], correct, explanation });
  }
  return { ok: true, exam: { enabled: raw['enabled'], questions } };
}

/** Lo que una persona alcanza a ver o leer en una diapositiva. */
export function learningContentText(content: LearningSlideContent): string {
  return content.blocks
    .map((block) => {
      if (block.type === 'list') return block.items.join(' ');
      if (block.type === 'eyebrow' || block.type === 'title' || block.type === 'text')
        return block.text;
      return '';
    })
    .join(' ')
    .trim();
}

/**
 * Qué falta para publicar. El editor lo muestra antes y el servidor lo exige.
 * `publishedVideos`: ids de videos publicados de la biblioteca.
 */
export function learningPublishIssues(
  route: Pick<LearningRouteDraftInput, 'title' | 'slides' | 'exam'>,
  publishedVideos: ReadonlySet<number>,
): LearningIssue[] {
  const issues: LearningIssue[] = [];
  if (!route.title.trim()) issues.push({ slide_key: null, message: 'Ponle un nombre a la ruta.' });
  if (!route.slides.length)
    issues.push({ slide_key: null, message: 'Agrega al menos una diapositiva.' });
  route.slides.forEach((slide, index) => {
    const add = (message: string) =>
      issues.push({ slide_key: slide.key, message: `Diapositiva ${index + 1}: ${message}` });
    if (!slide.title.trim()) add('ponle un nombre.');
    if (slide.kind === 'video' && !slide.video_id) add('escoge un video.');
    const videos = slide.content.blocks.flatMap((block) =>
      block.type === 'video' ? [block.video_id] : [],
    );
    if (slide.kind === 'video' && slide.video_id) videos.push(slide.video_id);
    if (videos.some((id) => !publishedVideos.has(id)))
      add('el video ya no está publicado en la biblioteca.');
    if (
      slide.kind === 'text' &&
      !learningContentText(slide.content) &&
      !slide.image_key &&
      !slide.content.blocks.some((block) => block.type === 'image' || block.type === 'video')
    )
      add('está vacía.');
  });
  if (route.exam.enabled) {
    const { questions } = route.exam;
    if (questions.length < LEARNING_LIMITS.exam_min_questions)
      issues.push({
        slide_key: null,
        message: `El examen necesita de ${LEARNING_LIMITS.exam_min_questions} a ${LEARNING_LIMITS.exam_max_questions} preguntas, o apágalo.`,
      });
    questions.forEach((item, index) => {
      const options = item.options.map((option) => option.trim());
      if (
        !item.question.trim() ||
        options.length < LEARNING_LIMITS.exam_min_options ||
        options.some((option) => !option) ||
        new Set(options).size !== options.length
      )
        issues.push({
          slide_key: null,
          message: `Examen, pregunta ${index + 1}: escribe la pregunta y al menos dos respuestas distintas.`,
        });
      else if (!item.explanation.trim())
        issues.push({
          slide_key: null,
          message: `Examen, pregunta ${index + 1}: escribe una explicación corta.`,
        });
    });
  }
  return issues;
}
