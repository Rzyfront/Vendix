/** Texts of «Analizando» (ODD §14.4, §14.9). */

/** Steps of the analysis in the order the server walks them (§13.1). */
export const IMPORT_ANALYZE_STAGES = ['reading', 'detecting', 'classifying', 'relating', 'validating'] as const;

export type ImportAnalyzeStage = (typeof IMPORT_ANALYZE_STAGES)[number];

/** A server estimate in the unit the person reads: «20–40 s», «1–2 min». */
interface TimeSpan {
  from: number;
  to: number;
  minutes: boolean;
}

const timeSpan = ([low, high]: readonly [number, number]): TimeSpan => {
  if (high < 60) return { from: low, to: high, minutes: false };
  const from = Math.max(1, Math.floor(low / 60));
  return { from, to: Math.max(from, Math.ceil(high / 60)), minutes: true };
};

export const IMPORT_ANALYZE_COPY = {
  title: 'Analizando tus archivos',
  progressLabel: 'Avance del análisis',
  stagesLabel: 'Etapas del análisis',
  stages: {
    reading: 'Leer archivos',
    detecting: 'Reconocer tablas y columnas',
    classifying: 'Decidir a qué módulo va cada tabla',
    relating: 'Relacionar tablas',
    validating: 'Revisar los datos de cada fila',
  } satisfies Record<ImportAnalyzeStage, string>,
  /** Read after the name of the stage by screen readers (the icon says it to the rest). */
  stageState: { done: 'lista', current: 'en curso', pending: 'pendiente' },
  /** One sentence per change of stage. */
  stageAnnouncement: (stage: string, position: number, total: number): string =>
    `Etapa ${position} de ${total}: ${stage}`,
  percent: (value: number): string => `${value} %`,
  /** «Faltan 1–2 min». */
  timeLeft: (range: readonly [number, number]): string => {
    const { from, to, minutes } = timeSpan(range);
    const unit = minutes ? 'min' : 's';
    return from === to ? `${from === 1 ? 'Falta' : 'Faltan'} ${from} ${unit}` : `Faltan ${from}–${to} ${unit}`;
  },
  /** «faltan 1 a 2 minutos», for the bar. */
  timeLeftSpoken: (range: readonly [number, number]): string => {
    const { from, to, minutes } = timeSpan(range);
    const unit = `${minutes ? 'minuto' : 'segundo'}${to === 1 ? '' : 's'}`;
    return from === to ? `${from === 1 ? 'falta' : 'faltan'} ${from} ${unit}` : `faltan ${from} a ${to} ${unit}`;
  },
  timeUnknown: 'Calculando el tiempo…',
  slow: 'Está tardando más de lo normal; puedes salir, te avisamos en la campana',
  /** For someone else's import: the bell only tells its author. */
  slowForeign: 'Está tardando más de lo normal',
  slowSpoken: 'está tardando más de lo normal',
  canLeave: 'Puedes salir: te avisamos en la campana cuando esté lista para revisar.',
} as const;
