import { IMPORT_ANALYZE_COPY as COPY } from '../../../constants/copy/analyze';
import { analyzeOverallPercent, analyzePosition, recallStagePercent, rememberStagePercent } from './analyze-progress';

describe('Avance del análisis (u5-02a, §13.1)', () => {
  afterEach(() => sessionStorage.clear());

  it('lee la etapa y la demora de message_key; una clave ajena es la primera etapa', () => {
    expect(analyzePosition('imports.progress.relating')).toEqual({ index: 3, stage: 'relating', slow: false });
    expect(analyzePosition('imports.progress.validating.slow')).toEqual({ index: 4, stage: 'validating', slow: true });
    for (const key of ['', 'imports.status.uploaded', 'imports.progress.nope']) {
      expect(analyzePosition(key).stage).withContext(key).toBe('reading');
    }
  });

  it('«Leer con IA» solo es una etapa cuando hay páginas para la IA; en cola también lo es', () => {
    expect(analyzePosition('imports.progress.reading_ai', true)).toEqual({ index: 1, stage: 'reading_ai', slow: false });
    expect(analyzePosition('imports.progress.queued', true).stage).toBe('reading_ai');
    expect(analyzePosition('imports.progress.queued').stage).toBe('reading');
    expect(analyzePosition('imports.progress.validating', true).index).toBe(5);
    expect(analyzeOverallPercent(1, 50, 6)).toBe(25);
  });

  it('el avance total nunca baja al cambiar de etapa', () => {
    expect(analyzeOverallPercent(0, 0)).toBe(0);
    expect(analyzeOverallPercent(1, 100)).toBe(analyzeOverallPercent(2, 0));
    expect(analyzeOverallPercent(4, 50)).toBe(90);
    expect(analyzeOverallPercent(4, 100)).toBe(100);
  });

  it('el tiempo sale en segundos o minutos, sin rangos vacíos', () => {
    expect(COPY.timeLeft([20, 40])).toBe('Faltan 20–40 s');
    expect(COPY.timeLeft([60, 120])).toBe('Faltan 1–2 min');
    expect(COPY.timeLeft([90, 150])).toBe('Faltan 1–3 min');
    expect(COPY.timeLeft([50, 60])).toBe('Falta 1 min');
    expect(COPY.timeLeftSpoken([60, 120])).toBe('faltan 1 a 2 minutos');
    expect(COPY.timeLeftSpoken([50, 60])).toBe('falta 1 minuto');
    expect(COPY.timeLeftSpoken([20, 40])).toBe('faltan 20 a 40 segundos');
  });

  it('solo recuerda el avance del mismo análisis y descarta lo dañado', () => {
    const saved = { public_id: 'a', revision: 2, stage: 'validating', percent: 40 };
    rememberStagePercent(saved);
    expect(recallStagePercent({ public_id: 'a', revision: 2 })).toEqual(saved);
    expect(recallStagePercent({ public_id: 'a', revision: 3 })).toBeNull();
    expect(recallStagePercent({ public_id: 'b', revision: 2 })).toBeNull();
    sessionStorage.setItem('vendix.imports.analyze-progress', '{no');
    expect(recallStagePercent({ public_id: 'a', revision: 2 })).toBeNull();
  });
});
