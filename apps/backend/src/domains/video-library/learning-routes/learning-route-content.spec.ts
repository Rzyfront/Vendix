import { learningScriptHash } from '../../../common/learning-routes/script-hash';
import { ALIAS_WORDS, randomAlias } from './learner-alias';
import { audioState, readProgress, slideSeconds, type OutlineItem } from './learning-route-content';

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

  it('la duración sale del video, de la voz vigente o de lo que toma leer', () => {
    const voice = { audio_key: 'k', audio_script_hash: learningScriptHash('Hola'), audio_seconds: 9, content };
    expect(slideSeconds({ ...voice, script: 'Hola', kind: 'video' }, 200)).toBe(200);
    expect(slideSeconds({ ...voice, script: 'Hola', kind: 'text' }, null)).toBe(9);
    expect(slideSeconds({ ...voice, script: 'uno '.repeat(50), kind: 'text' }, null)).toBe(20);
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
