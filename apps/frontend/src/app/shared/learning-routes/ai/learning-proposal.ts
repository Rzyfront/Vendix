import type {
  LearningAiProposal,
  LearningRouteDraftInput,
  LearningSlideInput,
} from '../learning-routes.contract';

/** Una propuesta junto con lo que había en pantalla cuando se pidió. */
export interface OpenProposal {
  proposal: LearningAiProposal;
  base: LearningRouteDraftInput;
  /** Vacío = toda la ruta. */
  slideKey: string | null;
}

/**
 * Pedir un cambio sobre una propuesta sin aplicar la reemplaza: la nueva trae también
 * lo que ya proponía la anterior, comparado con lo que hay en pantalla.
 */
export function refineProposal(
  open: OpenProposal | null,
  next: LearningAiProposal,
  base: LearningRouteDraftInput,
  slideKey: string | null,
): OpenProposal {
  if (!open) return { proposal: next, base, slideKey };
  const { proposal: old } = open;
  // La misma regla del servidor: sin sitio para la imagen no se crea ni se paga.
  const drawable = new Set(
    next.draft.slides
      .filter((slide) => slide.kind === 'text' && slide.layout !== 'text_only')
      .map((slide) => slide.key),
  );
  const redrawn = new Set(next.image_prompts.map((image) => image.slide_key));
  const changed = new Set([...old.changed_slides, ...next.changed_slides]);
  const video_ids = [
    ...new Set(next.draft.slides.filter((slide) => changed.has(slide.key)).flatMap(videosOf)),
  ];
  const videos = new Map([...old.videos, ...next.videos].map((video) => [video.id, video]));
  return {
    base: open.base,
    slideKey: open.slideKey === slideKey ? slideKey : null,
    proposal: {
      ...next,
      changed_slides: next.draft.slides.map((s) => s.key).filter((key) => changed.has(key)),
      video_ids,
      videos: video_ids.flatMap((id) => videos.get(id) ?? []),
      image_prompts: [
        ...old.image_prompts.filter(({ slide_key }) => drawable.has(slide_key) && !redrawn.has(slide_key)),
        ...next.image_prompts,
      ],
    },
  };
}

/** Alguien cambió en pantalla lo mismo que la propuesta va a reemplazar. */
export function isStale({ base, slideKey }: OpenProposal, current: LearningRouteDraftInput): boolean {
  if (slideKey) return flat(slideOf(base, slideKey)) !== flat(slideOf(current, slideKey));
  return flat(base) !== flat(current);
}

/**
 * El borrador que queda al aplicar, o `null` si la diapositiva ya no existe. Las
 * imágenes son las de la pantalla: pudieron llegar mientras Vex pensaba.
 */
export function mergeProposal(
  { proposal, base, slideKey }: OpenProposal,
  current: LearningRouteDraftInput,
): LearningRouteDraftInput | null {
  const adopt = (slide: LearningSlideInput): LearningSlideInput => {
    const now = slideOf(current, slide.key);
    if (!now) return slide;
    const alt = slide.image_alt === slideOf(base, slide.key)?.image_alt ? now.image_alt : slide.image_alt;
    return { ...slide, image_key: now.image_key, image_alt: alt };
  };
  if (!slideKey) {
    return {
      ...proposal.draft,
      revision: current.revision,
      thumbnail_key: current.thumbnail_key,
      slides: proposal.draft.slides.map(adopt),
    };
  }
  const slide = slideOf(proposal.draft, slideKey);
  if (!slide || !slideOf(current, slideKey)) return null;
  return { ...current, slides: current.slides.map((s) => (s.key === slideKey ? adopt(slide) : s)) };
}

export function videosOf(slide: LearningSlideInput): number[] {
  const own = slide.kind === 'video' && slide.video_id ? [slide.video_id] : [];
  return [...own, ...slide.content.blocks.flatMap((b) => (b.type === 'video' ? [b.video_id] : []))];
}

const slideOf = (draft: LearningRouteDraftInput, key: string) =>
  draft.slides.find((slide) => slide.key === key);

/** Lo que no escribe la persona no cuenta como cambio suyo. */
const NOT_EDITS = new Set(['revision', 'thumbnail_key', 'copy_audio_from', 'image_url', 'video']);
/** La imagen principal puede llegar sola; la de un bloque siempre la pone una persona. */
const SLIDE_IMAGE = new Set(['image_key', 'image_alt']);

function flat(value: unknown): string {
  return JSON.stringify(value ?? null, function (this: object, key: string, item: unknown) {
    if (NOT_EDITS.has(key) || (SLIDE_IMAGE.has(key) && 'content' in this)) return undefined;
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((name) => [name, record[name]]));
  });
}
