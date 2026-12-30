import type { IconName } from '../../../../../shared/components/icon/icons.registry';
import { INDUSTRY_METADATA } from '../../../../../shared/constants/industry-modules.constant';
import {
  LEARNING_CONTENT_VERSION,
  LEARNING_LIMITS,
  LEARNING_ROLES,
  learningScriptText,
  readLearningContent,
  type LearningAudioState,
  type LearningBlock,
  type LearningBlockType,
  type LearningExam,
  type LearningIndustry,
  type LearningRole,
  type LearningRouteDraft,
  type LearningRouteDraftInput,
  type LearningSlideInput,
  type LearningTextColor,
  type LearningTheme,
  type LearningVideo,
} from '../../../../../shared/learning-routes/learning-routes.contract';

/**
 * Lo que se edita: solo datos del contrato, sin enlaces ni estados del servidor.
 * Es inmutable, así «Deshacer» guarda referencias y no copias.
 */
export type RouteDoc = Omit<LearningRouteDraftInput, 'revision'>;
export type TextBlock = Extract<LearningBlock, { type: 'eyebrow' | 'title' | 'text' }>;
export type StyledBlock = Extract<LearningBlock, { type: 'eyebrow' | 'title' | 'text' | 'list' }>;

/** La voz que tiene el servidor y el guion con el que la comparó. */
export interface SlideAudio {
  script: string;
  state: LearningAudioState;
  url: string | null;
  seconds: number | null;
  voice: string | null;
}

/** Enlaces firmados y voces, aparte del documento: cambian sin que nadie edite. */
export interface RouteMedia {
  images: ReadonlyMap<string, string>;
  /** Solo videos publicados. */
  videos: ReadonlyMap<number, LearningVideo>;
  audio: ReadonlyMap<string, SlideAudio>;
}

export const EMPTY_MEDIA: RouteMedia = { images: new Map(), videos: new Map(), audio: new Map() };
export const NO_AUDIO: SlideAudio = { script: '', state: 'none', url: null, seconds: null, voice: null };

export const LEARNING_ROUTES_URL = '/super-admin/learning-routes';

/** Pixeles en el lienzo de 1280 de ancho cuando el bloque no trae tamaño. */
export const DEFAULT_TEXT_SIZE: Readonly<Record<StyledBlock['type'] | 'button', number>> = {
  eyebrow: 20,
  title: 54,
  text: 28,
  list: 26,
  button: 24,
};

export const THEME_LABELS: Readonly<Record<LearningTheme, string>> = {
  brand_dark: 'Oscuro',
  brand: 'Marca',
  surface: 'Claro',
  accent: 'Suave',
};

/** «inverse» existe en el contrato, pero no se ofrece: sobre su propio fondo no se lee. */
export const TEXT_COLOR_OPTIONS: ReadonlyArray<{ key: LearningTextColor; label: string }> = [
  { key: 'default', label: 'Normal' },
  { key: 'muted', label: 'Tenue' },
  { key: 'brand', label: 'Color de marca' },
];

export const BLOCK_PALETTE: ReadonlyArray<{ type: LearningBlockType; label: string; icon: IconName }> = [
  { type: 'title', label: 'Título', icon: 'type' },
  { type: 'text', label: 'Texto', icon: 'align-left' },
  { type: 'image', label: 'Imagen', icon: 'image' },
  { type: 'video', label: 'Video', icon: 'video' },
  { type: 'list', label: 'Lista', icon: 'list' },
  { type: 'button', label: 'Botón', icon: 'mouse-pointer-click' },
];

export const BLOCK_LABELS: Readonly<Record<LearningBlockType, string>> = {
  eyebrow: 'Antetítulo',
  title: 'Título',
  text: 'Texto',
  list: 'Lista',
  image: 'Imagen',
  video: 'Video',
  button: 'Botón',
};

export function industryLabel(industry: LearningIndustry): string {
  return INDUSTRY_METADATA[industry].label;
}

export function roleLabel(role: LearningRole): string {
  return LEARNING_ROLES.find((item) => item.key === role)?.label ?? role;
}

/** «45 s», «9 min». */
export function durationLabel(seconds: number): string {
  return seconds < 60 ? `${Math.round(seconds)} s` : `${Math.round(seconds / 60)} min`;
}

/** «0:09». */
export function clockLabel(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export const newKey = (): string => crypto.randomUUID();
const newId = (): string => crypto.randomUUID().slice(0, 13);

export function isStyled(block: LearningBlock | null | undefined): block is StyledBlock {
  return (
    !!block && (block.type === 'eyebrow' || block.type === 'title' || block.type === 'text' || block.type === 'list')
  );
}

/** Imagen y video necesitan elegir algo antes de existir: no salen de aquí. */
export function newBlock(type: Exclude<LearningBlockType, 'image' | 'video'>): LearningBlock {
  switch (type) {
    case 'list':
      return { id: newId(), type, items: ['Primer punto', 'Segundo punto'] };
    case 'button':
      return { id: newId(), type, label: 'Continuar', action: 'next' };
    case 'title':
      return { id: newId(), type, text: 'Escribe un título' };
    case 'eyebrow':
      return { id: newId(), type, text: 'Antetítulo' };
    default:
      return { id: newId(), type, text: 'Escribe el texto' };
  }
}

export const imageBlock = (image_key: string, alt: string): LearningBlock => ({
  id: newId(),
  type: 'image',
  image_key,
  alt,
});

export const videoBlock = (video_id: number): LearningBlock => ({ id: newId(), type: 'video', video_id });

export function newTextSlide(patch: Partial<LearningSlideInput> = {}): LearningSlideInput {
  return {
    key: newKey(),
    kind: 'text',
    title: 'Nueva diapositiva',
    content: {
      version: LEARNING_CONTENT_VERSION,
      theme: 'brand_dark',
      blocks: [newBlock('title'), newBlock('text')],
    },
    layout: 'image_right',
    effect: 'fade',
    advance: 'auto',
    image_key: null,
    image_alt: '',
    video_id: null,
    script: '',
    ...patch,
  };
}

export function newVideoSlide(video: Pick<LearningVideo, 'id' | 'title'>): LearningSlideInput {
  const title = video.title.slice(0, LEARNING_LIMITS.slide_title);
  return newTextSlide({
    kind: 'video',
    title,
    video_id: video.id,
    layout: 'image_top',
    content: {
      version: LEARNING_CONTENT_VERSION,
      theme: 'brand_dark',
      blocks: [{ id: newId(), type: 'title', text: title, style: { size: 36 } }],
    },
  });
}

/** Copia con llave propia; `copy_audio_from` evita pagar otra vez la misma voz. */
export function duplicateSlide(slide: LearningSlideInput): LearningSlideInput {
  return { ...slide, key: newKey(), copy_audio_from: slide.key };
}

export const duplicateBlock = (block: LearningBlock): LearningBlock => ({ ...block, id: newId() });

export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items];
  if (from < 0 || from >= next.length) return next;
  const [item] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(to, next.length)), 0, item);
  return next;
}

export function insertAt<T>(items: readonly T[], index: number, item: T): T[] {
  return [...items.slice(0, index), item, ...items.slice(index)];
}

/** Separa lo que se edita de lo que solo sirve para mostrarlo. */
export function splitDraft(draft: LearningRouteDraft): { doc: RouteDoc; media: RouteMedia } {
  const images = new Map<string, string>();
  const videos = new Map<number, LearningVideo>();
  const audio = new Map<string, SlideAudio>();
  if (draft.thumbnail_key && draft.thumbnail_url) images.set(draft.thumbnail_key, draft.thumbnail_url);
  const slides = draft.slides.map((slide): LearningSlideInput => {
    if (slide.image_key && slide.image_url) images.set(slide.image_key, slide.image_url);
    if (slide.video) videos.set(slide.video.id, slide.video);
    for (const block of slide.content.blocks) {
      if (block.type === 'image' && block.image_url) images.set(block.image_key, block.image_url);
      if (block.type === 'video' && block.video) videos.set(block.video.id, block.video);
    }
    audio.set(slide.key, {
      script: slide.script,
      state: slide.audio_state,
      url: slide.audio_url,
      seconds: slide.audio_seconds,
      voice: slide.audio_voice,
    });
    const read = readLearningContent(slide.content);
    return {
      key: slide.key,
      kind: slide.kind,
      title: slide.title,
      content: read.ok
        ? read.content
        : { version: LEARNING_CONTENT_VERSION, theme: slide.content.theme, blocks: [] },
      layout: slide.layout,
      effect: slide.effect,
      advance: slide.advance,
      image_key: slide.image_key,
      image_alt: slide.image_alt,
      video_id: slide.video_id,
      script: slide.script,
    };
  });
  return {
    doc: {
      title: draft.title,
      summary: draft.summary,
      description: draft.description,
      thumbnail_key: draft.thumbnail_key,
      industries: draft.industries,
      roles: draft.roles,
      slides,
      exam: draft.exam,
    },
    media: { images, videos, audio },
  };
}

/**
 * Cada respuesta firma los enlaces de nuevo. Si es el mismo archivo se conserva el
 * que ya está en pantalla: si no, cada guardado cortaría la voz y recargaría las fotos.
 */
export function keepUrl<T extends string | null>(current: string | null | undefined, next: T): T | string {
  if (!current || !next) return next;
  return current.split('?')[0] === next.split('?')[0] ? current : next;
}

/** Suma lo que dice el servidor. Un video que cita y ya no devuelve dejó de estar publicado. */
export function mergeMedia(current: RouteMedia, incoming: RouteMedia, cited: ReadonlySet<number>): RouteMedia {
  const images = new Map(current.images);
  for (const [key, url] of incoming.images) images.set(key, keepUrl(current.images.get(key), url));
  const videos = new Map(current.videos);
  for (const id of cited) videos.delete(id);
  for (const [id, video] of incoming.videos) {
    const known = current.videos.get(id);
    videos.set(id, {
      ...video,
      video_url: keepUrl(known?.video_url, video.video_url),
      thumbnail_url: keepUrl(known?.thumbnail_url, video.thumbnail_url),
    });
  }
  const audio = new Map(current.audio);
  for (const [key, voice] of incoming.audio)
    audio.set(key, { ...voice, url: keepUrl(current.audio.get(key)?.url, voice.url) });
  return { images, videos, audio };
}

/** Ids de video que cita el documento, propios y en bloques. */
export function docVideoIds(doc: RouteDoc): Set<number> {
  return new Set(
    doc.slides.flatMap((slide) => [
      ...(slide.video_id ? [slide.video_id] : []),
      ...slide.content.blocks.flatMap((block) => (block.type === 'video' ? [block.video_id] : [])),
    ]),
  );
}

/**
 * La voz de una diapositiva para el guion que se ve ahora. Mientras no se guarde,
 * un guion distinto al que comparó el servidor cuenta como desactualizado.
 */
export function slideAudio(
  slide: Pick<LearningSlideInput, 'key' | 'script' | 'copy_audio_from'>,
  audio: ReadonlyMap<string, SlideAudio>,
): SlideAudio {
  const known = audio.get(slide.key) ?? (slide.copy_audio_from ? audio.get(slide.copy_audio_from) : undefined);
  if (!known || known.state === 'none') return NO_AUDIO;
  return learningScriptText(known.script) === learningScriptText(slide.script)
    ? known
    : { ...known, state: 'outdated' };
}

export const EMPTY_EXAM: LearningExam = { enabled: false, questions: [] };

export function newExamQuestion(): LearningExam['questions'][number] {
  return { id: newId(), question: '', options: ['', ''], correct: 0, explanation: '' };
}

/** Al encenderlo por primera vez deja listas las tres preguntas mínimas. */
export function toggleExam(exam: LearningExam, enabled: boolean): LearningExam {
  return {
    enabled,
    questions:
      enabled && !exam.questions.length
        ? Array.from({ length: LEARNING_LIMITS.exam_min_questions }, newExamQuestion)
        : exam.questions,
  };
}

export function removeExamOption(
  question: LearningExam['questions'][number],
  index: number,
): LearningExam['questions'][number] {
  const options = question.options.filter((_, position) => position !== index);
  const correct =
    question.correct === index ? 0 : question.correct > index ? question.correct - 1 : question.correct;
  return { ...question, options, correct };
}
