import {
  learningContentText,
  learningReadingSeconds,
  type LearningAdvance,
  type LearningAudioState,
  type LearningEffect,
  type LearningExam,
  type LearningLayout,
  type LearningProgress,
  type LearningSlideContent,
  type LearningSlideKind,
} from '../../../common/learning-routes/learning-routes.contract';
import { learningScriptHash } from '../../../common/learning-routes/script-hash';

/** Diapositiva tal como se congela al publicar. */
export interface FrozenSlide {
  key: string;
  kind: LearningSlideKind;
  title: string;
  content: LearningSlideContent;
  layout: LearningLayout;
  effect: LearningEffect;
  advance: LearningAdvance;
  image_key: string | null;
  image_alt: string;
  video_id: number | null;
  script: string;
  audio_key: string | null;
  audio_script_hash: string | null;
  audio_seconds: number | null;
  audio_voice: string | null;
  duration_seconds: number;
}

export interface FrozenContent {
  slides: FrozenSlide[];
  exam: LearningExam;
}

/** Lo mínimo de cada diapositiva para la lista y el avance. */
export interface OutlineItem {
  key: string;
  title: string;
  seconds: number;
}

type AudioFields = Pick<FrozenSlide, 'script' | 'audio_key' | 'audio_script_hash'>;

export function audioState(slide: AudioFields): LearningAudioState {
  if (!slide.audio_key) return 'none';
  return slide.audio_script_hash === learningScriptHash(slide.script) ? 'current' : 'outdated';
}

export function slideSeconds(
  slide: AudioFields & Pick<FrozenSlide, 'kind' | 'content' | 'audio_seconds'>,
  videoSeconds: number | null | undefined,
): number {
  if (slide.kind === 'video' && videoSeconds) return videoSeconds;
  if (audioState(slide) === 'current' && slide.audio_seconds) return slide.audio_seconds;
  return learningReadingSeconds(slide.script || learningContentText(slide.content));
}

export const totalSeconds = (outline: OutlineItem[]): number =>
  outline.reduce((sum, item) => sum + item.seconds, 0);

export interface ProgressRow {
  slide_key: string;
  position: number;
  seconds: number;
  finished_at: Date | null;
  updated_at: Date;
}

/**
 * Dónde continuar. Si la diapositiva guardada ya no está en la versión publicada,
 * cae en la que hoy ocupa ese lugar (o en la última), desde su comienzo.
 */
export function readProgress(outline: OutlineItem[], row: ProgressRow | null): LearningProgress {
  if (!row || !outline.length) {
    return {
      status: 'not_started',
      resume: null,
      remaining_seconds: totalSeconds(outline),
      finished_at: null,
      updated_at: null,
    };
  }
  const found = outline.findIndex((item) => item.key === row.slide_key);
  const index = found >= 0 ? found : Math.min(Math.max(row.position, 1), outline.length) - 1;
  const seconds = found >= 0 ? row.seconds : 0;
  const slide = outline[index];
  const ahead = totalSeconds(outline.slice(index + 1)) + Math.max(0, slide.seconds - seconds);
  return {
    status: row.finished_at ? 'finished' : 'in_progress',
    resume: { slide_key: slide.key, position: index + 1, title: slide.title, seconds },
    remaining_seconds: row.finished_at ? 0 : ahead,
    finished_at: row.finished_at?.toISOString() ?? null,
    updated_at: row.updated_at.toISOString(),
  };
}
