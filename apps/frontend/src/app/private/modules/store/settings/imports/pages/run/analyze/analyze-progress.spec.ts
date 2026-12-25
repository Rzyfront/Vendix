import { IMPORT_ANALYZE_COPY as COPY } from '../../../constants/copy/analyze';
import type { ImportProgressEvent } from '../../../../../../../../shared/constants/imports-contract';
import { importRunViewFixture, importSourceFixture, pagesTo } from '../../../state/import-run.testing';
import { analyzeAiReading, analyzeOverallPercent, analyzePosition, recallStagePercent, rememberStagePercent } from './analyze-progress';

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

  describe('lectura con IA en varios trabajos del servidor', () => {
    const pdf = (id: number, done: number, total: number, failed = 0) =>
      importSourceFixture({
        source_id: id,
        format: 'pdf',
        pages_done: done,
        pages_unread: pagesTo(total).slice(done + failed),
        pages_failed_ai: pagesTo(failed).map((page) => ({ page, code: 'timeout' })) as never,
      });
    const view = (...sources: ReturnType<typeof pdf>[]) =>
      importRunViewFixture({ status: 'analyzing', revision: 2, sources });
    const job = (source_id: number, pages_done: number, pages_total: number, percent = 0) =>
      ({
        public_id: 'imp_test_1',
        status: 'analyzing',
        stage: 'reading',
        message_key: 'imports.progress.reading_ai',
        source_id,
        pages_done,
        pages_total,
        percent,
      }) as ImportProgressEvent;

    it('el trabajo que sigue cuenta desde lo ya leído, con la vista vieja o la nueva', () => {
      for (const seen of [view(pdf(1, 0, 40)), view(pdf(1, 18, 40)), view(pdf(1, 20, 40))]) {
        const reading = analyzeAiReading(seen, job(1, 4, 22, 18));
        expect(reading.files[1]).toEqual({ read: 22, total: 40 });
        expect(reading.percent).toBe(55);
      }
    });

    it('una página que la IA no pudo leer también queda atrás', () => {
      const reading = analyzeAiReading(view(pdf(1, 16, 40, 2)), job(1, 0, 22));
      expect(reading.files[1]).toEqual({ read: 18, total: 40 });
    });

    it('nada baja dentro del mismo análisis; otro análisis empieza de cero', () => {
      const first = analyzeAiReading(view(pdf(1, 0, 10), pdf(2, 0, 10)), job(1, 10, 10, 50));
      const second = analyzeAiReading(view(pdf(1, 0, 10), pdf(2, 0, 10)), job(2, 0, 10, 50), first);
      expect(second.files).toEqual({ 1: { read: 10, total: 10 }, 2: { read: 0, total: 10 } });
      expect(second.percent).toBe(50);
      const other = analyzeAiReading({ ...view(pdf(1, 0, 10)), revision: 3 }, null, second);
      expect(other.percent).toBe(0);
    });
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
