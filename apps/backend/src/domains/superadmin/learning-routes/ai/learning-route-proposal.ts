import { randomUUID } from 'crypto';
import type { ExtractionSchema } from '../../../../common/ai-ingest/extraction/ai-extraction.service';
import {
  LEARNING_CONTENT_VERSION,
  LEARNING_EFFECTS,
  LEARNING_INDUSTRIES,
  LEARNING_LAYOUTS,
  LEARNING_LIMITS,
  LEARNING_ROLES,
  LEARNING_TEXT_COLORS,
  LEARNING_THEMES,
  learningPublishIssues,
  readLearningContent,
  readLearningExam,
  type LearningAiProposal,
  type LearningBlock,
  type LearningEffect,
  type LearningIndustry,
  type LearningLayout,
  type LearningRole,
  type LearningRouteDraftInput,
  type LearningSlideContent,
  type LearningSlideInput,
  type LearningSlideKind,
  type LearningTheme,
} from '../../../../common/learning-routes/learning-routes.contract';
import { slideSeconds } from '../../../video-library/learning-routes/learning-route-content';

/** Lo que responde el modelo. Un campo ausente significa «déjalo como está». */
export interface DesignerAnswer {
  message: string;
  title?: string;
  summary?: string;
  description?: string;
  industries?: LearningIndustry[];
  roles?: LearningRole[];
  slides: DesignerSlide[];
  exam?: {
    questions: { question: string; options: string[]; correct: number; explanation: string }[];
  };
}

interface DesignerSlide {
  ref?: string;
  kind?: LearningSlideKind;
  title?: string;
  layout?: LearningLayout;
  effect?: LearningEffect;
  theme?: LearningTheme;
  advance?: 'auto' | 'manual';
  blocks?: DesignerBlock[];
  script?: string;
  video_id?: number;
  image_prompt?: string;
  image_alt?: string;
}

type DesignerBlock = { id?: string; type: LearningBlock['type']; style?: object } & Record<
  string,
  unknown
>;

const text = { type: 'string' };
const oneOf = (values: readonly string[]) => ({ type: 'string', enum: [...values] });
const listOf = (items: object) => ({ type: 'array', items });

export const DESIGNER_SCHEMA: ExtractionSchema = {
  name: 'learning_route_proposal',
  schema: {
    type: 'object',
    required: ['message', 'slides'],
    properties: {
      message: text,
      title: text,
      summary: text,
      description: text,
      industries: listOf(oneOf(LEARNING_INDUSTRIES)),
      roles: listOf(oneOf(LEARNING_ROLES.map((role) => role.key))),
      slides: listOf({
        type: 'object',
        required: [],
        properties: {
          ref: text,
          kind: oneOf(['text', 'video']),
          title: text,
          layout: oneOf(LEARNING_LAYOUTS.map((layout) => layout.key)),
          effect: oneOf(LEARNING_EFFECTS.map((effect) => effect.key)),
          theme: oneOf(LEARNING_THEMES),
          advance: oneOf(['auto', 'manual']),
          blocks: listOf({
            type: 'object',
            required: ['type'],
            properties: {
              id: text,
              type: oneOf(['eyebrow', 'title', 'text', 'list', 'image', 'video', 'button']),
              text,
              items: listOf(text),
              ordered: { type: 'boolean' },
              video_id: { type: 'integer' },
              label: text,
              action: oneOf(['next', 'link']),
              href: text,
              style: {
                type: 'object',
                required: [],
                properties: {
                  bold: { type: 'boolean' },
                  italic: { type: 'boolean' },
                  size: { type: 'number' },
                  align: oneOf(['left', 'center', 'right']),
                  color: oneOf(LEARNING_TEXT_COLORS),
                },
              },
            },
          }),
          script: text,
          video_id: { type: 'integer' },
          image_prompt: text,
          image_alt: text,
        },
      }),
      exam: {
        type: 'object',
        required: ['questions'],
        properties: {
          questions: listOf({
            type: 'object',
            required: ['question', 'options', 'correct', 'explanation'],
            properties: {
              question: text,
              options: listOf(text),
              correct: { type: 'integer' },
              explanation: text,
            },
          }),
        },
      },
    },
  },
};

export interface ProposalVideo {
  title: string;
  duration_seconds: number;
}

/** Al proponer todavía no hay voz: el tiempo sale de lo que toma leer cada una. */
const NO_AUDIO = {
  audio_key: null,
  audio_script_hash: null,
  audio_seconds: null,
};

const refOf = (index: number) => `s${index + 1}`;

/** Lo que el modelo lee: la ruta de la pantalla, los videos que existen y el pedido. */
export function designerContext(
  draft: LearningRouteDraftInput,
  slideKey: string | null,
  instruction: string,
  videos: { id: number; title: string; summary: string; duration_seconds: number }[],
): string {
  const slides = draft.slides.map((slide, index) => {
    const head = { ref: refOf(index), kind: slide.kind, title: slide.title };
    // Al cambiar una sola, las demás van en resumen: solo dan contexto.
    if (slideKey && slide.key !== slideKey) return { ...head, script: slide.script };
    return {
      ...head,
      layout: slide.layout,
      effect: slide.effect,
      theme: slide.content.theme,
      advance: slide.advance,
      blocks: slide.content.blocks.map((block) =>
        block.type === 'image' ? { id: block.id, type: block.type, alt: block.alt } : block,
      ),
      script: slide.script,
      video_id: slide.video_id,
      tiene_imagen: !!slide.image_key,
      image_alt: slide.image_alt,
    };
  });
  const target = draft.slides.findIndex((slide) => slide.key === slideKey);
  return JSON.stringify({
    alcance: slideKey ? refOf(target) : 'ruta',
    ruta: {
      title: draft.title,
      summary: draft.summary,
      description: draft.description,
      industries: draft.industries,
      roles: draft.roles,
      slides,
      ...(!slideKey && { exam: draft.exam.questions }),
    },
    videos: videos.map((video) => ({
      id: video.id,
      titulo: video.title,
      resumen: video.summary.slice(0, 200),
      segundos: video.duration_seconds,
    })),
    pedido: instruction,
  });
}

const videosOf = (slide: Pick<LearningSlideInput, 'kind' | 'video_id' | 'content'>): number[] => [
  ...(slide.kind === 'video' && slide.video_id ? [slide.video_id] : []),
  ...slide.content.blocks.flatMap((block) => (block.type === 'video' ? [block.video_id] : [])),
];

const NEW_SLIDE: Omit<LearningSlideInput, 'key'> = {
  kind: 'text',
  title: '',
  content: { version: LEARNING_CONTENT_VERSION, theme: 'brand_dark', blocks: [] },
  layout: 'image_right',
  effect: 'fade',
  advance: 'auto',
  image_key: null,
  image_alt: '',
  video_id: null,
  script: '',
};

/**
 * Convierte la respuesta del modelo en una propuesta, o en la lista de problemas para
 * que la corrija. Nada de lo que escribe el modelo pasa sin las mismas reglas del
 * editor, y todo video que agrega tiene que estar en `published`.
 */
export function buildProposal(
  draft: LearningRouteDraftInput,
  slideKey: string | null,
  answer: DesignerAnswer,
  published: ReadonlyMap<number, ProposalVideo>,
): { ok: true; proposal: LearningAiProposal } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const byRef = new Map(draft.slides.map((slide, index) => [refOf(index), slide]));
  const used = new Set<string>();
  const changed = new Set<string>();
  const known = new Set(draft.slides.flatMap(videosOf));
  const image_prompts: LearningAiProposal['image_prompts'] = [];

  if (slideKey && answer.slides.length !== 1)
    errors.push('"slides" debe traer solo la diapositiva pedida.');
  if (!slideKey && !answer.slides.length) errors.push('La ruta no puede quedar sin diapositivas.');
  if (answer.slides.length > LEARNING_LIMITS.slides)
    errors.push(`La ruta admite hasta ${LEARNING_LIMITS.slides} diapositivas.`);

  const readSlide = (patch: DesignerSlide, index: number): LearningSlideInput | null => {
    const at = `slides[${index}]`;
    const fail = (message: string) => {
      errors.push(`${at}: ${message}`);
      return null;
    };
    const base = slideKey
      ? draft.slides.find((slide) => slide.key === slideKey)
      : patch.ref
        ? byRef.get(patch.ref)
        : undefined;
    if (patch.ref && !base) return fail(`no existe la ref "${patch.ref}".`);
    if (base && used.has(base.key)) return fail(`la ref "${patch.ref}" está repetida.`);
    const from: LearningSlideInput = base ?? { key: randomUUID(), ...NEW_SLIDE };
    used.add(from.key);

    const content = patch.blocks
      ? mergeBlocks(from.content, patch.blocks, patch.theme)
      : { ...from.content, theme: patch.theme ?? from.content.theme };
    if (typeof content === 'string') return fail(content);
    const read = readLearningContent(content);
    if (!read.ok) return fail(read.message);

    const kind = patch.kind ?? (base || !patch.video_id ? from.kind : 'video');
    const slide: LearningSlideInput = {
      ...from,
      kind,
      title: (patch.title ?? from.title).trim(),
      content: read.content,
      layout: patch.layout ?? from.layout,
      effect: patch.effect ?? from.effect,
      advance: patch.advance ?? from.advance,
      image_alt: (patch.image_alt ?? from.image_alt).slice(0, LEARNING_LIMITS.image_alt),
      video_id: kind === 'video' ? (patch.video_id ?? from.video_id) : null,
      script: (patch.script ?? from.script).trim(),
    };
    if (slide.title.length > LEARNING_LIMITS.slide_title) return fail('"title" es muy largo.');
    if (slide.script.length > LEARNING_LIMITS.script)
      return fail(`"script" pasa de ${LEARNING_LIMITS.script} caracteres.`);
    const missing = videosOf(slide).filter((id) => !published.has(id) && !known.has(id));
    if (missing.length)
      return fail(`el video ${missing.join(', ')} no existe. Usa solo ids de "videos".`);

    const prompt = patch.image_prompt?.trim();
    if (prompt && prompt.length > LEARNING_LIMITS.image_prompt)
      return fail(`"image_prompt" pasa de ${LEARNING_LIMITS.image_prompt} caracteres.`);
    // Descartarla callado haría que Vex diga que puso una imagen que no se va a crear.
    if (prompt && (kind !== 'text' || slide.layout === 'text_only'))
      return fail(
        '"image_prompt" necesita "kind":"text" y un "layout" con imagen: image_right, image_left, image_top o image_full.',
      );
    const wantsImage = !!prompt;
    // Un diseño con imagen y sin imagen dejaría un hueco.
    const hasImage = !!slide.image_key || slide.content.blocks.some((b) => b.type === 'image');
    if (!base && kind === 'text' && !wantsImage && !hasImage) slide.layout = 'text_only';
    if (wantsImage) image_prompts.push({ slide_key: slide.key, prompt });

    if (!base || wantsImage || !sameSlide(from, slide)) changed.add(slide.key);
    return slide;
  };

  const slides = answer.slides.map(readSlide).filter((slide) => slide !== null);
  if (errors.length) return { ok: false, errors };

  const next: LearningRouteDraftInput = slideKey
    ? { ...draft, slides: draft.slides.map((s) => (s.key === slideKey ? slides[0] : s)) }
    : {
        ...draft,
        title: (answer.title ?? draft.title).trim(),
        summary: (answer.summary ?? draft.summary).trim(),
        description: (answer.description ?? draft.description).trim(),
        industries: [...new Set(answer.industries ?? draft.industries)],
        roles: [...new Set(answer.roles ?? draft.roles)],
        slides,
      };
  for (const field of ['title', 'summary', 'description'] as const)
    if (next[field].length > LEARNING_LIMITS[field])
      errors.push(`"${field}" pasa de ${LEARNING_LIMITS[field]} caracteres.`);

  const examChanged = !slideKey && !!answer.exam;
  if (examChanged && !answer.exam!.questions.length) {
    // Lista vacía: pidieron quitarlo.
    next.exam = { enabled: false, questions: [] };
  } else if (examChanged) {
    const exam = readLearningExam({
      enabled: true,
      questions: answer.exam!.questions.map((question, index) => ({
        ...question,
        id: `q${index + 1}`,
      })),
    });
    if (exam.ok) next.exam = exam.exam;
    else errors.push(`exam: ${exam.message}`);
  }

  // Lo que la IA tocó tiene que quedar listo para publicar; lo que ya estaba así, no es suyo.
  const touched = { ...next, exam: examChanged ? next.exam : { enabled: false, questions: [] } };
  for (const issue of learningPublishIssues(touched, new Set([...published.keys(), ...known])))
    if (issue.slide_key ? changed.has(issue.slide_key) : !slideKey) errors.push(issue.message);
  if (errors.length) return { ok: false, errors };

  const video_ids = [
    ...new Set(next.slides.filter((slide) => changed.has(slide.key)).flatMap(videosOf)),
  ];
  const seconds = new Map([...published].map(([id, video]) => [id, video.duration_seconds]));
  return {
    ok: true,
    proposal: {
      message: answer.message.trim().slice(0, 1000),
      draft: next,
      changed_slides: next.slides.map((s) => s.key).filter((key) => changed.has(key)),
      video_ids,
      videos: video_ids.flatMap((id) => {
        const video = published.get(id);
        return video ? [{ id, title: video.title }] : [];
      }),
      duration_seconds: next.slides.reduce(
        (sum, slide) => sum + slideSeconds({ ...slide, ...NO_AUDIO }, seconds),
        0,
      ),
      image_prompts,
    },
  };
}

/** Los bloques que siguen conservan lo que el modelo no menciona: estilo e imagen. */
function mergeBlocks(
  content: LearningSlideContent,
  blocks: DesignerBlock[],
  theme: LearningTheme | undefined,
): Record<string, unknown> | string {
  const before = new Map(content.blocks.map((block) => [block.id, block]));
  const ids = new Set(before.keys());
  const merged: Record<string, unknown>[] = [];
  for (const block of blocks) {
    const old = block.id ? before.get(block.id) : undefined;
    if (old?.type === block.type) {
      const style = { ...('style' in old && old.style), ...block.style };
      // La imagen de un bloque la pone una persona: el modelo solo la conserva o la quita.
      merged.push(old.type === 'image' ? { ...old } : { ...old, ...block, style });
      continue;
    }
    if (block.type === 'image')
      return 'un bloque "image" nuevo no se puede crear; usa "image_prompt".';
    let next = merged.length + 1;
    while (ids.has(`b${next}`)) next += 1;
    ids.add(`b${next}`);
    merged.push({ ...block, id: `b${next}` });
  }
  return { version: LEARNING_CONTENT_VERSION, theme: theme ?? content.theme, blocks: merged };
}

function sameSlide(before: LearningSlideInput, after: LearningSlideInput): boolean {
  const read = readLearningContent(before.content);
  const flat = (slide: LearningSlideInput, content: unknown) =>
    JSON.stringify([
      slide.kind,
      slide.title.trim(),
      content,
      slide.layout,
      slide.effect,
      slide.advance,
      slide.image_alt,
      slide.kind === 'video' ? slide.video_id : null,
      slide.script.trim(),
    ]);
  return read.ok && flat(before, read.content) === flat(after, after.content);
}
