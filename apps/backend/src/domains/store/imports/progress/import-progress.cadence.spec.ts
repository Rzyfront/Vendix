import type { StageProgress } from '../contracts/imports-contract';
import { ImportProgressCadence } from './import-progress.cadence';
import { IMPORT_PROGRESS_TUNING } from './import-progress.constants';

/**
 * u2-09 · S6 (§13.1 «Persistencia»): el avance se guarda como mucho cada 5 s
 * (al instante si cambia la etapa, la tabla o la fuente), para que quien
 * reabre la pestaña o consulta por polling vea dónde va sin escribir la fila
 * en cada página.
 */

const T0 = Date.parse('2026-12-14T10:00:00.000Z');
const EVERY = IMPORT_PROGRESS_TUNING.persistMinIntervalMs;

const apply = (over: Partial<StageProgress> = {}): StageProgress => ({
  stage: 'apply',
  phase: 'apply',
  status: 'running',
  unit: 'rows',
  done: 0,
  total: 1000,
  target: 'products',
  ...over,
});

describe('ImportProgressCadence', () => {
  it('guarda el primer reporte y luego como mucho cada 5 s dentro de la misma etapa', () => {
    let now = T0;
    const cadence = new ImportProgressCadence(() => now);

    expect(cadence.step([apply({ done: 0 })]).persist).toBe(true);
    now += 1_000;
    expect(cadence.step([apply({ done: 100 })]).persist).toBe(false);
    now += EVERY - 1_001;
    expect(cadence.step([apply({ done: 400 })]).persist).toBe(false);
    now += 1;
    expect(cadence.step([apply({ done: 500 })]).persist).toBe(true);
    now += 1;
    expect(cadence.step([apply({ done: 501 })]).persist).toBe(false);
  });

  it('entre escrituras pide revisar la cancelación como mucho cada segundo', () => {
    let now = T0;
    const cadence = new ImportProgressCadence(() => now);
    const CHECK = IMPORT_PROGRESS_TUNING.cancelCheckMinIntervalMs;

    expect(cadence.step([apply({ done: 0 })])).toMatchObject({ persist: true, checkCancelled: false });
    now += CHECK - 1;
    expect(cadence.step([apply({ done: 10 })])).toMatchObject({ persist: false, checkCancelled: false });
    now += 1;
    expect(cadence.step([apply({ done: 20 })])).toMatchObject({ persist: false, checkCancelled: true });
    now += 1;
    expect(cadence.step([apply({ done: 21 })])).toMatchObject({ persist: false, checkCancelled: false });
    now += CHECK;
    expect(cadence.step([apply({ done: 30 })])).toMatchObject({ persist: false, checkCancelled: true });
  });

  it('una tabla, fuente, etapa o estado de etapa nuevos se guardan al instante', () => {
    const cadence = new ImportProgressCadence(() => T0);
    cadence.step([apply()]);

    expect(cadence.step([apply({ target: 'customers' })]).persist).toBe(true);
    expect(cadence.step([apply({ target: 'customers', source_id: 3 })]).persist).toBe(true);
    expect(cadence.step([apply({ target: 'customers', source_id: 3, status: 'done' })]).persist).toBe(true);
    expect(
      cadence.step([
        { stage: 'reading', phase: 'analysis', status: 'running', unit: 'pages', done: 1, total: 12, source_id: 3 },
      ]).persist,
    ).toBe(true);
  });

  it('cada reporte sale con su estimado, aunque no se guarde', () => {
    let now = T0;
    const cadence = new ImportProgressCadence(() => now);
    cadence.step([apply({ done: 0 })]);
    now += IMPORT_PROGRESS_TUNING.recalibrateEveryMs;
    const step = cadence.step([apply({ done: 100 })]);

    expect(step.persist).toBe(false);
    expect(step.progress[0].eta_seconds).toEqual(expect.any(Number));
    expect(step.progress[0].slow).toBe(false);
  });

  it('pending devuelve el último reporte retenido hasta que se escribe', () => {
    let now = T0;
    const cadence = new ImportProgressCadence(() => now);
    cadence.step([apply({ done: 1 })]);
    expect(cadence.pending()).toBeNull();
    now += 1;
    cadence.step([apply({ done: 2 })]);
    expect(cadence.pending()?.[0].done).toBe(2);
    cadence.flushed();
    expect(cadence.pending()).toBeNull();
    now += IMPORT_PROGRESS_TUNING.persistMinIntervalMs;
    cadence.step([apply({ done: 3 })]);
    expect(cadence.pending()).toBeNull();
  });

  it('estimate no mueve el reloj de guardado', () => {
    let now = T0;
    const cadence = new ImportProgressCadence(() => now);
    cadence.step([apply()]);
    now += 1_000;
    cadence.estimate([apply({ status: 'done', done: 1000 })]);
    expect(cadence.step([apply({ done: 10 })]).persist).toBe(false);
  });
});
