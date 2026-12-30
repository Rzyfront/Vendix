import {
  learningContentText,
  learningReadingSeconds,
  type LearningExamResult,
  type LearningExamView,
  type LearningRouteView,
  type LearningSlideView,
  type LearningVideo,
} from '../../../../../../shared/learning-routes/learning-routes.contract';
import type { LearningPathDetail } from '../../learning-paths/models/learning-path.model';

/** `slides`: ruta por diapositivas. `videos`: serie anterior, de solo video. */
export type PlayerSource = 'slides' | 'videos';

/** Un tramo de la diapositiva: primero la voz (o el tiempo de lectura) y después cada video. */
export type PlayerSegment =
  | { kind: 'voice'; seconds: number; url: string }
  | { kind: 'read'; seconds: number }
  | { kind: 'video'; seconds: number; video: LearningVideo };

export interface PlayerPoint {
  index: number;
  seconds: number;
}

/** Lo que reproduce el visor, venga de una ruta nueva o de una serie anterior. */
export interface PlayerRoute {
  source: PlayerSource;
  id: number;
  title: string;
  summary: string;
  thumbnail_url: string | null;
  duration_seconds: number;
  slides: LearningSlideView[];
  /** Dónde iba; `null` si se abre desde el comienzo sin preguntar. */
  resume: PlayerPoint | null;
  version: number;
  exam: LearningExamView | null;
  exam_result: LearningExamResult | null;
  /** Solo series: diapositivas cuyo video ya se vio completo. */
  watched: string[];
}

export function playerFromRoute(route: LearningRouteView): PlayerRoute {
  const at = route.progress.resume;
  const index = at ? route.slides.findIndex((slide) => slide.key === at.slide_key) : -1;
  // Terminada y parada en la última: es volver a verla, no continuarla.
  const reviewing = route.progress.status === 'finished' && index === route.slides.length - 1;
  const resume =
    at && index >= 0 && !reviewing && (index > 0 || at.seconds > 0)
      ? { index, seconds: at.seconds }
      : null;
  return {
    source: 'slides',
    id: route.id,
    title: route.title,
    summary: route.summary,
    thumbnail_url: route.thumbnail_url,
    duration_seconds: route.duration_seconds,
    slides: route.slides,
    resume,
    version: route.version,
    exam: route.exam,
    exam_result: route.exam_result,
    watched: [],
  };
}

const videoSlideKey = (videoId: number): string => `video-${videoId}`;

/** Una serie anterior: cada video es una diapositiva y su avance sigue siendo el de siempre. */
export function playerFromSeries(series: LearningPathDetail): PlayerRoute {
  const slides = series.items.map((item, index): LearningSlideView => {
    const { video, article } = item;
    return {
      key: videoSlideKey(video.id),
      position: index + 1,
      kind: 'video',
      title: video.title,
      content: {
        version: 1,
        theme: 'brand_dark',
        blocks: article
          ? [
              {
                id: 'article',
                type: 'button',
                label: `Leer: ${article.title}`,
                action: 'link',
                href: `/admin/help/center/${encodeURIComponent(article.slug)}`,
              },
            ]
          : [],
      },
      layout: 'image_top',
      effect: 'none',
      advance: 'auto',
      image_url: null,
      image_alt: '',
      video,
      script: '',
      audio_url: null,
      audio_seconds: null,
      duration_seconds: video.duration_seconds,
    };
  });
  const pending = series.items.findIndex((item) => !item.progress?.completed);
  const seconds = pending >= 0 ? (series.items[pending].progress?.seconds_watched ?? 0) : 0;
  return {
    source: 'videos',
    id: series.id,
    title: series.title,
    summary: series.summary ?? '',
    thumbnail_url: series.items[0]?.video.thumbnail_url ?? null,
    duration_seconds: slides.reduce((sum, slide) => sum + slide.duration_seconds, 0),
    slides,
    resume: pending > 0 || seconds > 0 ? { index: Math.max(0, pending), seconds } : null,
    version: 0,
    exam: null,
    exam_result: null,
    watched: series.items
      .filter((item) => item.progress?.completed)
      .map((item) => videoSlideKey(item.video.id)),
  };
}

/** Los videos que se reproducen, sin repetir: el propio y los puestos como bloque. */
export function slideVideos(slide: LearningSlideView): LearningVideo[] {
  const videos = slide.kind === 'video' && slide.video ? [slide.video] : [];
  for (const block of slide.content.blocks)
    if (block.type === 'video' && block.video) videos.push(block.video);
  return videos.filter((video, at) => videos.findIndex((other) => other.id === video.id) === at);
}

/** Mismo criterio con el que el servidor cuenta la duración (`slideSeconds`). */
export function slideSegments(slide: LearningSlideView): PlayerSegment[] {
  const videos = slideVideos(slide).map(
    (video): PlayerSegment => ({ kind: 'video', seconds: video.duration_seconds, video }),
  );
  if (slide.audio_url)
    return [
      { kind: 'voice', url: slide.audio_url, seconds: slide.audio_seconds ?? 0 },
      ...videos,
    ];
  if (slide.kind === 'video' && videos.length) return videos;
  return [{ kind: 'read', seconds: readingSeconds(slide) }, ...videos];
}

export function readingSeconds(slide: LearningSlideView): number {
  return learningReadingSeconds(slide.script || learningContentText(slide.content) || slide.title);
}

/** En qué tramo cae un segundo de la diapositiva. */
export function locateSecond(
  segments: readonly PlayerSegment[],
  seconds: number,
): { segment: number; at: number } {
  let left = Math.max(0, seconds);
  for (let index = 0; index < segments.length - 1; index += 1) {
    if (left < segments[index].seconds) return { segment: index, at: left };
    left -= segments[index].seconds;
  }
  const last = Math.max(0, segments.length - 1);
  const length = segments[last]?.seconds ?? 0;
  // Un segundo de más (cambió la voz o el video) cae al comienzo de ese tramo. Sin
  // duración registrada no se sabe si sobra: vale el segundo guardado.
  return { segment: last, at: !length || left < length ? left : 0 };
}

/** El guion en frases cortas, para leerlo como subtítulo. */
export function captionLines(script: string, max = 110): string[] {
  const lines: string[] = [];
  for (const sentence of script.replace(/\s+/g, ' ').trim().match(/[^.!?…]+[.!?…]*\s*/g) ?? []) {
    let line = '';
    for (const word of sentence.trim().split(' ')) {
      if (line && line.length + word.length + 1 > max) {
        lines.push(line);
        line = '';
      }
      line = line ? `${line} ${word}` : word;
    }
    if (line) lines.push(line);
  }
  return lines;
}

/** La frase que va sonando, según cuánto pesa cada una en el total. */
export function captionAt(lines: readonly string[], ratio: number): string {
  const total = lines.reduce((sum, line) => sum + line.length, 0);
  let until = 0;
  for (const line of lines) {
    until += line.length;
    if (ratio * total < until) return line;
  }
  return lines[lines.length - 1] ?? '';
}

export function minutesLabel(seconds: number): string {
  return seconds < 60 ? 'menos de 1 min' : `${Math.round(seconds / 60)} min`;
}
