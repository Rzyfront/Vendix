import type { StageProgress } from '../contracts/imports-contract';
import {
  ImportEtaEstimator,
  ImportProgressEtaTracker,
  importBaseEstimateSeconds,
  roundImportEtaSeconds,
} from './import-eta-estimator';
import { IMPORT_PROGRESS_TUNING } from './import-progress.constants';

/**
 * T0.5 · S6 (odd/tasks/importador-universal.md §5).
 *
 * Como dueño de una tienda que importa un archivo, quiero ver un tiempo
 * estimado que se ajuste a la velocidad real (sin saltos al segundo) y un
 * aviso «Está tardando más de lo normal» cuando una etapa dure el doble de lo
 * estimado, para saber que puedo salir y que me avisarán.
 */

const T0 = 1_000_000;
const RECAL = IMPORT_PROGRESS_TUNING.recalibrateEveryMs;

describe('roundImportEtaSeconds', () => {
  it('redondea a rangos legibles, nunca al segundo', () => {
    expect(roundImportEtaSeconds(0)).toBe(0);
    expect(roundImportEtaSeconds(-3)).toBe(0);
    expect(roundImportEtaSeconds(1)).toBe(10);
    expect(roundImportEtaSeconds(43)).toBe(50);
    expect(roundImportEtaSeconds(100)).toBe(90);
    expect(roundImportEtaSeconds(110)).toBe(120);
    expect(roundImportEtaSeconds(15 * 60 + 20)).toBe(15 * 60);
    expect(roundImportEtaSeconds(Number.NaN)).toBe(0);
  });
});

describe('importBaseEstimateSeconds', () => {
  it('suma el costo base por tipo (hoja, página PDF, imagen, tabla, fila)', () => {
    const c = IMPORT_PROGRESS_TUNING.baseSecondsPerUnit;
    expect(
      importBaseEstimateSeconds({ sheet_mb: 2, pdf_pages: 4, images: 1, tables: 3, rows: 1000 }),
    ).toBeCloseTo(2 * c.sheet_mb + 4 * c.pdf_page + c.image + 3 * c.table + 1000 * c.row);
  });

  it('sin unidades no hay estimación base', () => {
    expect(importBaseEstimateSeconds({})).toBeNull();
    expect(importBaseEstimateSeconds({ rows: 0 })).toBeNull();
  });
});

describe('ImportEtaEstimator', () => {
  it('con costo base muestra la estimación desde el inicio, antes de medir', () => {
    const est = new ImportEtaEstimator({ total: 100, baseEstimateSeconds: 40, startedAtMs: T0 });
    expect(est.update(0, T0 + 500)).toEqual({ eta_seconds: 40, slow: false });
  });

  it('sin costo base (carga) no estima hasta la primera medición con avance', () => {
    const est = new ImportEtaEstimator({ total: 1000, startedAtMs: T0 });
    expect(est.update(0, T0 + 1_000).eta_seconds).toBeNull();
    // 2 s sin avance: aún sin velocidad real
    expect(est.update(0, T0 + RECAL).eta_seconds).toBeNull();
    // primera página a los 4 s: la espera sin avance se mide junto con ella
    // (100 filas en 4 s → 25 filas/s → 900 restantes = 36 s)
    expect(est.update(100, T0 + 2 * RECAL).eta_seconds).toBe(roundImportEtaSeconds(900 / 25));
  });

  it('recalibra cada 2 s, no en cada avance', () => {
    const est = new ImportEtaEstimator({ total: 1000, baseEstimateSeconds: 120, startedAtMs: T0 });
    // a los 1,5 s ya avanzó mucho, pero todavía no toca recalibrar
    expect(est.update(500, T0 + 1_500).eta_seconds).toBe(120);
    // a los 2 s: 500 filas / 2 s = 250 filas/s → 500 restantes = 2 s → 10 (rango)
    expect(est.update(500, T0 + RECAL).eta_seconds).toBe(10);
  });

  it('usa la media móvil de filas/s de las últimas ventanas', () => {
    const est = new ImportEtaEstimator({ total: 10_000, startedAtMs: T0 });
    // ventana 1: 200 filas en 2 s (100/s); ventana 2: 600 en 2 s (300/s)
    est.update(200, T0 + RECAL);
    const reading = est.update(800, T0 + 2 * RECAL);
    // media (100 + 300) / 2 = 200/s → 9200 restantes = 46 s → 50
    expect(reading.eta_seconds).toBe(roundImportEtaSeconds(9200 / 200));
  });

  it('la ventana de la media móvil se limita a las últimas N mediciones', () => {
    const n = IMPORT_PROGRESS_TUNING.rateWindowSamples;
    const est = new ImportEtaEstimator({ total: 1_000_000, startedAtMs: T0 });
    let done = 0;
    let now = T0;
    // N ventanas lentas (10/s) y luego N rápidas (1000/s): solo cuentan las rápidas
    for (let i = 0; i < n; i += 1) {
      done += 20;
      now += RECAL;
      est.update(done, now);
    }
    let reading = est.update(done, now);
    for (let i = 0; i < n; i += 1) {
      done += 2000;
      now += RECAL;
      reading = est.update(done, now);
    }
    expect(reading.eta_seconds).toBe(roundImportEtaSeconds((1_000_000 - done) / 1000));
  });

  it('al completar el total la estimación es 0', () => {
    const est = new ImportEtaEstimator({ total: 10, baseEstimateSeconds: 30, startedAtMs: T0 });
    expect(est.update(10, T0 + 100).eta_seconds).toBe(0);
  });

  it('marca «tardando más» al doble de su estimación, y la marca no se apaga', () => {
    const est = new ImportEtaEstimator({ total: 100, baseEstimateSeconds: 10, startedAtMs: T0 });
    expect(est.update(1, T0 + 19_000).slow).toBe(false);
    expect(est.update(2, T0 + 20_500).slow).toBe(true);
    // aunque luego acelere, la etapa ya superó el doble de lo estimado
    expect(est.update(90, T0 + 22_500).slow).toBe(true);
  });

  it('sin costo base, la referencia es la primera proyección medida', () => {
    const est = new ImportEtaEstimator({ total: 100, startedAtMs: T0 });
    // 50 filas en 2 s → 25/s → 2 s restantes → duración estimada 4 s
    est.update(50, T0 + RECAL);
    expect(est.update(50, T0 + 7_500).slow).toBe(false);
    expect(est.update(50, T0 + 8_500).slow).toBe(true);
  });

  it('sin ninguna estimación nunca marca «tardando más»', () => {
    const est = new ImportEtaEstimator({ total: null, startedAtMs: T0 });
    expect(est.update(0, T0 + 3_600_000)).toEqual({ eta_seconds: null, slow: false });
  });

  it('acepta un total que se conoce tarde', () => {
    const est = new ImportEtaEstimator({ total: null, startedAtMs: T0 });
    est.update(100, T0 + RECAL);
    expect(est.update(100, T0 + RECAL + 10, 200).eta_seconds).toBe(roundImportEtaSeconds(100 / 50));
  });
});

describe('ImportProgressEtaTracker', () => {
  const stage = (over: Partial<StageProgress>): StageProgress => ({
    stage: 'validating',
    phase: 'analysis',
    status: 'running',
    unit: 'rows',
    done: 0,
    total: 1000,
    eta_seconds: null,
    started_at: new Date(T0).toISOString(),
    ...over,
  });

  it('análisis: estima desde el costo base de la unidad y recalibra con la velocidad real', () => {
    let now = T0;
    const tracker = new ImportProgressEtaTracker(() => now);
    const base = 1000 * IMPORT_PROGRESS_TUNING.baseSecondsPerUnit.row;
    const [first] = tracker.apply([stage({ done: 0 })]);
    expect(first.eta_seconds).toBe(roundImportEtaSeconds(base));
    now = T0 + RECAL;
    const [second] = tracker.apply([stage({ done: 500 })]);
    expect(second.eta_seconds).toBe(roundImportEtaSeconds(500 / 250));
    expect(second.slow).toBe(false);
  });

  it('análisis: respeta el costo base que el pipeline calculó por tipo al arrancar la etapa', () => {
    const tracker = new ImportProgressEtaTracker(() => T0);
    const [s] = tracker.apply([stage({ stage: 'reading', unit: 'pages', eta_seconds: 120 })]);
    expect(s.eta_seconds).toBe(120);
  });

  it('carga: sin costo base, una estimación por módulo a partir de la primera página', () => {
    let now = T0;
    const tracker = new ImportProgressEtaTracker(() => now);
    const apply = (target: 'products' | 'customers', done: number) =>
      stage({ stage: 'apply', phase: 'apply', target, done, total: 400 });
    const first = tracker.apply([apply('products', 0), apply('customers', 0)]);
    expect(first.map((s) => s.eta_seconds)).toEqual([null, null]);
    now = T0 + RECAL;
    const second = tracker.apply([apply('products', 100), apply('customers', 0)]);
    expect(second[0].eta_seconds).toBe(roundImportEtaSeconds(300 / 50));
    expect(second[1].eta_seconds).toBeNull();
  });

  it('carga con una sola barra: cambiar de tabla o de fuente no reinicia la medición', () => {
    let now = T0;
    const tracker = new ImportProgressEtaTracker(() => now);
    const bar = (target: 'products' | 'customers', done: number, source_id?: number) =>
      stage({ stage: 'apply', phase: 'apply', target, done, total: 400, source_id });
    tracker.apply([bar('products', 0, 1)]);
    now = T0 + RECAL;
    expect(tracker.apply([bar('products', 100, 1)])[0].eta_seconds).toBe(roundImportEtaSeconds(300 / 50));
    // nueva tabla y nueva fuente: el estimado medido sigue, no vuelve a null
    expect(tracker.apply([bar('customers', 120, 2)])[0].eta_seconds).toBe(roundImportEtaSeconds(300 / 50));
  });

  it('carga por módulo: si un reporte trae una sola tabla, su medición sigue (la llave no cambia de modo)', () => {
    let now = T0;
    const tracker = new ImportProgressEtaTracker(() => now);
    const apply = (target: 'products' | 'customers', done: number) =>
      stage({ stage: 'apply', phase: 'apply', target, done, total: 400 });
    tracker.apply([apply('products', 0), apply('customers', 0)]);
    now = T0 + RECAL;
    expect(tracker.apply([apply('products', 100), apply('customers', 0)])[0].eta_seconds).toBe(
      roundImportEtaSeconds(300 / 50),
    );
    // solo llega la tabla en curso: sigue con su propio estimador, no vuelve a null
    expect(tracker.apply([apply('products', 120)])[0].eta_seconds).toBe(roundImportEtaSeconds(300 / 50));
  });

  it('marca «tardando más» en la etapa que pasa el doble de su estimación', () => {
    let now = T0;
    const tracker = new ImportProgressEtaTracker(() => now);
    tracker.apply([stage({ done: 0, eta_seconds: 10 })]);
    now = T0 + 25_000;
    const [s] = tracker.apply([stage({ done: 1 })]);
    expect(s.slow).toBe(true);
  });

  it('una etapa terminada queda en 0 y sin aviso; las pendientes no se tocan', () => {
    const tracker = new ImportProgressEtaTracker(() => T0);
    const pending = stage({ status: 'pending', eta_seconds: null });
    const [done, untouched] = tracker.apply([stage({ status: 'done', done: 1000, slow: true }), pending]);
    expect(done).toMatchObject({ eta_seconds: 0, slow: false });
    expect(untouched).toEqual(pending);
  });

  it('no muta el arreglo recibido', () => {
    const tracker = new ImportProgressEtaTracker(() => T0);
    const input = [stage({ done: 0 })];
    const copy = JSON.parse(JSON.stringify(input));
    tracker.apply(input);
    expect(input).toEqual(copy);
  });
});
