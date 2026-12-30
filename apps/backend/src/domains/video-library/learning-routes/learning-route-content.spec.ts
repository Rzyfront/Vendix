import { learningScriptHash } from '../../../common/learning-routes/script-hash';
import { ALIAS_WORDS, randomAlias } from './learner-alias';
import {
  audioState,
  gradeExam,
  readProgress,
  slideSeconds,
  type OutlineItem,
} from './learning-route-content';

const outline: OutlineItem[] = [
  { key: 'a', title: 'Uno', seconds: 10 },
  { key: 'b', title: 'Dos', seconds: 60 },
  { key: 'c', title: 'Tres', seconds: 30 },
];
const row = (over = {}) => ({
  slide_key: 'b',
  position: 2,
  seconds: 20,
  finished_at: null,
  updated_at: new Date('2026-12-29T00:00:00Z'),
  ...over,
});
const content = { version: 1 as const, theme: 'brand' as const, blocks: [] };

describe('Avance y voz de una ruta (QUI-1503)', () => {
  it('sin avance falta toda la ruta', () => {
    expect(readProgress(outline, null)).toMatchObject({
      status: 'not_started',
      resume: null,
      remaining_seconds: 100,
    });
  });

  it('quien quedó en la 2 continúa en la 2 y ve cuánto le falta', () => {
    expect(readProgress(outline, row())).toMatchObject({
      status: 'in_progress',
      resume: { slide_key: 'b', position: 2, title: 'Dos', seconds: 20 },
      remaining_seconds: 70,
    });
  });

  it('si la diapositiva se movió, la sigue; si ya no está, cae cerca y desde el comienzo', () => {
    const moved = [outline[0], outline[2], outline[1]];
    expect(readProgress(moved, row()).resume).toMatchObject({ slide_key: 'b', position: 3, seconds: 20 });
    expect(readProgress([outline[0]], row()).resume).toMatchObject({ slide_key: 'a', position: 1, seconds: 0 });
  });

  it('una ruta terminada sigue terminada', () => {
    const done = readProgress(outline, row({ finished_at: new Date() }));
    expect(done).toMatchObject({ status: 'finished', remaining_seconds: 0 });
  });

  it('cambiar el guion deja la voz desactualizada; devolverlo la recupera', () => {
    const voice = { audio_key: 'k', audio_script_hash: learningScriptHash('Hola') };
    expect(audioState({ ...voice, script: 'Hola' })).toBe('current');
    expect(audioState({ ...voice, script: 'Hola a todos' })).toBe('outdated');
    expect(audioState({ audio_key: null, audio_script_hash: null, script: 'Hola' })).toBe('none');
  });

  it('la duración suma la voz vigente, o lo que toma leer, y todos los videos', () => {
    const videos = new Map([[7, 200], [8, 30]]);
    const none = { audio_key: null, audio_script_hash: null, audio_seconds: null };
    const voice = { audio_key: 'k', audio_script_hash: learningScriptHash('Hola'), audio_seconds: 9 };
    const text = { kind: 'text' as const, content, video_id: null, script: 'Hola' };
    const video = { ...text, kind: 'video' as const, video_id: 7 };
    const block = (id: number) => ({
      ...content,
      blocks: [{ id: 'v', type: 'video' as const, video_id: id }],
    });
    expect(slideSeconds({ ...text, ...voice }, videos)).toBe(9);
    expect(slideSeconds({ ...text, ...voice, script: 'uno '.repeat(50) }, videos)).toBe(20);
    expect(slideSeconds({ ...text, ...none, content: block(7) }, videos)).toBe(205);
    expect(slideSeconds({ ...text, ...voice, content: block(7) }, videos)).toBe(209);
    expect(slideSeconds({ ...video, ...none }, videos)).toBe(200);
    expect(slideSeconds({ ...video, ...voice }, videos)).toBe(209);
    expect(slideSeconds({ ...video, ...none, content: block(8) }, videos)).toBe(230);
    // El mismo video escogido y puesto como bloque se cuenta una vez.
    expect(slideSeconds({ ...video, ...none, content: block(7) }, videos)).toBe(200);
    // Un video escogido que quedó guardado en una diapositiva de texto no se muestra.
    expect(slideSeconds({ ...text, ...none, video_id: 7 }, videos)).toBe(5);
    expect(slideSeconds({ ...video, ...none }, new Map())).toBe(5);
  });

  it('califica solo lo contestado y rechaza lo que no es del examen', () => {
    const exam = {
      enabled: true,
      questions: ['a', 'b'].map((id) => ({
        id,
        question: id,
        options: ['Sí', 'No'],
        correct: 1,
        explanation: `Porque ${id}`,
      })),
    };
    expect(gradeExam(exam, [{ question_id: 'b', option: 0 }])).toEqual([
      { question_id: 'b', is_correct: false, correct_option: 1, explanation: 'Porque b' },
    ]);
    expect(gradeExam(exam, [{ question_id: 'a', option: 1 }])?.[0].is_correct).toBe(true);
    expect(gradeExam(exam, [{ question_id: 'x', option: 0 }])).toBeNull();
    expect(gradeExam(exam, [{ question_id: 'a', option: 2 }])).toBeNull();
  });

  it('el alias es una palabra de la lista y un número', () => {
    for (let i = 0; i < 50; i += 1) {
      const [word, digits] = randomAlias().split(' ');
      expect(ALIAS_WORDS).toContain(word);
      expect(digits).toMatch(/^[1-9]\d{2}$/);
    }
    expect(new Set(ALIAS_WORDS).size).toBe(ALIAS_WORDS.length);
  });
});
