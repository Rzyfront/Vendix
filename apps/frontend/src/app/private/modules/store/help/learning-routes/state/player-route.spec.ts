import type {
  LearningRouteView,
  LearningSlideView,
  LearningVideo,
} from '../../../../../../shared/learning-routes/learning-routes.contract';
import type { LearningPathDetail } from '../../learning-paths/models/learning-path.model';
import {
  captionAt,
  captionLines,
  locateSecond,
  playerFromRoute,
  playerFromSeries,
  slideSegments,
} from './player-route';

const video = (id: number, seconds = 100): LearningVideo => ({
  id,
  title: `Video ${id}`,
  video_url: `https://media.example.test/${id}.mp4`,
  video_source: 'DIRECT_S3',
  external_id: null,
  duration_seconds: seconds,
  thumbnail_url: null,
});

const slide = (key: string, extra: Partial<LearningSlideView> = {}): LearningSlideView => ({
  key,
  position: 1,
  kind: 'text',
  title: key,
  content: { version: 1, theme: 'surface', blocks: [] },
  layout: 'text_only',
  effect: 'fade',
  advance: 'auto',
  image_url: null,
  image_alt: '',
  video: null,
  script: '',
  audio_url: null,
  audio_seconds: null,
  duration_seconds: 5,
  ...extra,
});

const route = (progress: Partial<LearningRouteView['progress']>): LearningRouteView => ({
  id: 7,
  slug: 'ejemplo',
  title: 'Ejemplo',
  summary: '',
  description: '',
  version: 2,
  thumbnail_url: null,
  industries: [],
  roles: [],
  slide_count: 3,
  duration_seconds: 15,
  has_exam: false,
  published_at: '2026-12-29T00:00:00.000Z',
  rating: { average: null, count: 0 },
  progress: {
    status: 'not_started',
    resume: null,
    remaining_seconds: 15,
    finished_at: null,
    updated_at: null,
    ...progress,
  },
  slides: [slide('a'), slide('b'), slide('c')],
  exam: null,
  exam_result: null,
});

const at = (slide_key: string, position: number, seconds: number) => ({
  slide_key,
  position,
  seconds,
  title: slide_key,
});

describe('Dónde se abre una ruta (QUI-1503)', () => {
  it('pregunta si continúa cuando se dejó en la segunda', () => {
    const player = playerFromRoute(route({ status: 'in_progress', resume: at('b', 2, 4) }));
    expect(player.resume).toEqual({ index: 1, seconds: 4 });
  });

  it('no pregunta si apenas se abrió', () => {
    expect(playerFromRoute(route({})).resume).toBeNull();
    expect(
      playerFromRoute(route({ status: 'in_progress', resume: at('a', 1, 0) })).resume,
    ).toBeNull();
  });

  it('una terminada se vuelve a ver desde el comienzo, salvo que se deje a medias otra vez', () => {
    expect(playerFromRoute(route({ status: 'finished', resume: at('c', 3, 5) })).resume).toBeNull();
    expect(playerFromRoute(route({ status: 'finished', resume: at('b', 2, 1) })).resume).toEqual({
      index: 1,
      seconds: 1,
    });
  });
});

describe('Series anteriores en el mismo visor (QUI-1503)', () => {
  const series = (items: Array<{ seconds: number; completed: boolean } | null>): LearningPathDetail => ({
    id: 3,
    title: 'Serie',
    slug: 'serie',
    summary: null,
    items: items.map((progress, index) => ({
      position: index + 1,
      video: { ...video(index + 1), slug: `v${index + 1}`, summary: null, video_source: 'DIRECT_S3' },
      article: index === 0 ? { id: 1, title: 'Guía', slug: 'guia', summary: null } : null,
      progress: progress && { seconds_watched: progress.seconds, completed: progress.completed },
    })),
  });

  it('conserva los videos vistos y continúa en el primero sin terminar', () => {
    const player = playerFromSeries(
      series([{ seconds: 100, completed: true }, { seconds: 40, completed: false }, null]),
    );
    expect(player.source).toBe('videos');
    expect(player.watched).toEqual(['video-1']);
    expect(player.resume).toEqual({ index: 1, seconds: 40 });
    expect(player.duration_seconds).toBe(300);
  });

  it('sin avance empieza de una, y con todo visto también', () => {
    expect(playerFromSeries(series([null, null])).resume).toBeNull();
    expect(playerFromSeries(series([{ seconds: 100, completed: true }])).resume).toBeNull();
  });

  it('el artículo enlazado sigue a la mano', () => {
    expect(playerFromSeries(series([null])).slides[0].content.blocks).toEqual([
      jasmine.objectContaining({ type: 'button', href: '/admin/help/center/guia' }),
    ]);
  });
});

describe('Tramos de una diapositiva (QUI-1503)', () => {
  it('primero la voz, después el video propio y los puestos como bloque, sin repetir', () => {
    const segments = slideSegments(
      slide('a', {
        kind: 'video',
        video: video(1, 60),
        audio_url: 'https://media.example.test/voz.mp3',
        audio_seconds: 9,
        content: {
          version: 1,
          theme: 'surface',
          blocks: [
            { id: 'x', type: 'video', video_id: 1, video: video(1, 60) },
            { id: 'y', type: 'video', video_id: 2, video: video(2, 30) },
            { id: 'z', type: 'video', video_id: 3, video: null },
          ],
        },
      }),
    );
    expect(segments.map(({ kind, seconds }) => [kind, seconds])).toEqual([
      ['voice', 9],
      ['video', 60],
      ['video', 30],
    ]);
    expect(locateSecond(segments, 4)).toEqual({ segment: 0, at: 4 });
    expect(locateSecond(segments, 70)).toEqual({ segment: 2, at: 1 });
    expect(locateSecond(segments, 500)).toEqual({ segment: 2, at: 0 });
  });

  it('un video sin duración registrada conserva el segundo guardado', () => {
    const segments = slideSegments(slide('a', { kind: 'video', video: video(1, 0) }));
    expect(locateSecond(segments, 42)).toEqual({ segment: 0, at: 42 });
  });

  it('sin voz da tiempo de leer; un video que ya no está publicado no la deja sin tiempo', () => {
    expect(slideSegments(slide('a'))[0]).toEqual({ kind: 'read', seconds: 5 });
    expect(slideSegments(slide('a', { kind: 'video', video: null }))[0].kind).toBe('read');
  });
});

describe('Subtítulo con el guion (QUI-1503)', () => {
  it('parte el guion en frases cortas y sigue a la voz sin perder palabras', () => {
    const script = `Hola.  Bienvenido a Vendix. ${'palabra '.repeat(40)}fin.`;
    const lines = captionLines(script);
    expect(lines.slice(0, 2)).toEqual(['Hola.', 'Bienvenido a Vendix.']);
    expect(lines.every((line) => line.length <= 110)).toBeTrue();
    expect(lines.join(' ')).toBe(script.replace(/\s+/g, ' '));
    expect(captionAt(lines, 0)).toBe('Hola.');
    expect(captionAt(lines, 1)).toBe(lines[lines.length - 1]);
    expect(captionAt([], 0.5)).toBe('');
  });
});
