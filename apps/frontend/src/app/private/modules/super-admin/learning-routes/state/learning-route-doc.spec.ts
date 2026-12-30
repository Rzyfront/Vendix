import {
  learningPublishIssues,
  readLearningContent,
  readLearningExam,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import {
  EMPTY_EXAM,
  duplicateSlide,
  keepUrl,
  mergeMedia,
  moveItem,
  newBlock,
  newTextSlide,
  newVideoSlide,
  removeExamOption,
  slideAudio,
  toggleExam,
  type RouteMedia,
  type SlideAudio,
} from './learning-route-doc';
import { sameDoc } from './learning-route-local-draft';
import { ROUTE_STARTERS } from './learning-route-starters';

const voice = (patch: Partial<SlideAudio> = {}): SlideAudio => ({
  script: 'Hola a todos',
  state: 'current',
  url: 'https://archivos.test/voz.mp3?firma=1',
  seconds: 9,
  voice: 'nova',
  ...patch,
});

describe('Documento del editor de rutas (QUI-1503)', () => {
  it('cada punto de partida cumple el contrato y se puede publicar', () => {
    for (const starter of ROUTE_STARTERS) {
      const built = starter.build();
      expect(built.slides.length).withContext(starter.id).toBeGreaterThan(0);
      for (const slide of built.slides)
        expect(readLearningContent(slide.content).ok).withContext(`${starter.id}: ${slide.title}`).toBeTrue();
      expect(learningPublishIssues({ title: 'Ruta', slides: built.slides, exam: EMPTY_EXAM }, new Set()))
        .withContext(starter.id)
        .toEqual([]);
    }
  });

  it('cada diapositiva nueva tiene su propia llave', () => {
    const starter = ROUTE_STARTERS[1];
    const keys = [...starter.build().slides, ...starter.build().slides].map((slide) => slide.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('los bloques nuevos cumplen el contrato', () => {
    const blocks = (['title', 'text', 'list', 'button', 'eyebrow'] as const).map(newBlock);
    expect(readLearningContent({ version: 1, theme: 'surface', blocks }).ok).toBeTrue();
  });

  it('un título de video largo no pasa el límite de la diapositiva', () => {
    expect(newVideoSlide({ id: 3, title: 'x'.repeat(400) }).title.length).toBe(160);
  });

  it('duplicar una diapositiva conserva la voz sin generarla otra vez', () => {
    const original = newTextSlide({ script: 'Hola a todos' });
    const copy = duplicateSlide(original);
    const audio = new Map([[original.key, voice()]]);
    expect(copy.key).not.toBe(original.key);
    expect(copy.copy_audio_from).toBe(original.key);
    expect(slideAudio(copy, audio).state).toBe('current');
  });

  it('cambiar el guion desactualiza solo esa voz; los espacios no cuentan', () => {
    const one = newTextSlide({ script: 'Hola   a todos ' });
    const two = newTextSlide({ script: 'Hola a todas' });
    const audio = new Map([
      [one.key, voice()],
      [two.key, voice()],
    ]);
    expect(slideAudio(one, audio).state).toBe('current');
    expect(slideAudio(two, audio).state).toBe('outdated');
    expect(slideAudio(newTextSlide({ script: 'Hola' }), audio).state).toBe('none');
  });

  it('una firma nueva del mismo archivo no cambia el enlace que ya se está usando', () => {
    expect(keepUrl('https://a.test/x.webp?f=1', 'https://a.test/x.webp?f=2')).toBe('https://a.test/x.webp?f=1');
    expect(keepUrl('https://a.test/x.webp?f=1', 'https://a.test/y.webp?f=2')).toBe('https://a.test/y.webp?f=2');
    expect(keepUrl('https://a.test/x.webp', null)).toBeNull();
  });

  it('un video que dejó de estar publicado sale; el recién escogido se queda', () => {
    const video = (id: number) => ({
      id,
      title: `Video ${id}`,
      video_url: `https://a.test/${id}`,
      video_source: 'YOUTUBE',
      external_id: null,
      duration_seconds: 60,
      thumbnail_url: null,
    });
    const media = (ids: number[]): RouteMedia => ({
      images: new Map(),
      audio: new Map(),
      videos: new Map(ids.map((id) => [id, video(id)])),
    });
    const merged = mergeMedia(media([1, 2, 3]), media([2]), new Set([1, 2]));
    expect([...merged.videos.keys()].sort()).toEqual([2, 3]);
  });

  it('mueve sin perder ni repetir', () => {
    expect(moveItem(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    expect(moveItem(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    expect(moveItem(['a'], 4, 0)).toEqual(['a']);
  });

  it('el examen arranca con tres preguntas y apagarlo no las borra', () => {
    const on = toggleExam(EMPTY_EXAM, true);
    expect(on.questions.length).toBe(3);
    expect(readLearningExam(on).ok).toBeTrue();
    expect(toggleExam(on, false)).toEqual({ enabled: false, questions: on.questions });
  });

  it('quitar una respuesta no cambia cuál es la correcta', () => {
    const question = { id: 'a', question: '¿?', options: ['uno', 'dos', 'tres'], correct: 2, explanation: '' };
    expect(removeExamOption(question, 0)).toEqual({ ...question, options: ['dos', 'tres'], correct: 1 });
    expect(removeExamOption(question, 2).correct).toBe(0);
  });

  it('compara documentos sin depender del orden de las claves', () => {
    const slide = newTextSlide();
    const doc = { title: 'A', summary: '', description: '', thumbnail_key: null, industries: [], roles: [], slides: [slide], exam: EMPTY_EXAM };
    const other = { exam: EMPTY_EXAM, slides: [{ ...slide, copy_audio_from: 'x' }], roles: [], industries: [], thumbnail_key: null, description: '', summary: '', title: 'A' };
    expect(sameDoc(doc, other)).toBeTrue();
    expect(sameDoc(doc, { ...other, title: 'B' })).toBeFalse();
  });
});
