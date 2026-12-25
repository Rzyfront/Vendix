/** Texts of «Analizando» (ODD §14.4, §14.9). */
import { importThousands } from './common';

/** Steps of the analysis in the order the server walks them (§13.1). */
export const IMPORT_ANALYZE_STAGES = ['reading', 'detecting', 'classifying', 'relating', 'validating'] as const;

/** The same steps when some pages are read with AI. */
export const IMPORT_ANALYZE_AI_STAGES = [
  'reading',
  'reading_ai',
  'detecting',
  'classifying',
  'relating',
  'validating',
] as const;

export type ImportAnalyzeStage = (typeof IMPORT_ANALYZE_AI_STAGES)[number];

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
    reading_ai: 'Leer con IA',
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
  /** Next to «Leer con IA». */
  page: (page: number, total: number): string => `página ${page} de ${total}`,
  waitingTurn: 'esperando turno',
  /** What recognizing the columns uses, next to the chip. */
  columnsEstimate: (percent: number): string =>
    percent < 1
      ? 'Reconocer tus columnas usa menos del 1 % más'
      : `Reconocer tus columnas usa ≈ ${Math.round(percent)} % más`,
  addFile: 'Agregar archivo',
  addedFiles: 'Archivos agregados',
  addedPending: 'Falta analizarlo',
  /** Next to «Agregar archivo» while the reading waits for the balance. */
  addCancelsSchedule:
    'Si agregas un archivo, se cancela la lectura programada y te pediremos permiso otra vez para lo que falta',
} as const;

const pages = (n: number): string => `${importThousands(n)} ${n === 1 ? 'página' : 'páginas'}`;

/** Permission to read with AI, page picker and pause (ODD §14.4, §14.9). */
export const IMPORT_AI_COPY = {
  needPages: (n: number): string =>
    n === 1
      ? '1 página escaneada necesita IA para leerse'
      : `${importThousands(n)} páginas escaneadas necesitan IA para leerse`,
  needPhotos: (n: number): string =>
    n === 1 ? '1 foto necesita IA para leerse' : `${importThousands(n)} fotos necesitan IA para leerse`,
  needText: 'Tu texto necesita IA para leerse',
  filePages: (name: string, n: number): string => `${name} (${n} ${n === 1 ? 'pág.' : 'págs.'})`,
  filePhoto: (name: string): string => `${name} (1)`,
  uses: (percent: number): string => `Leerlas usa ≈ ${percent} % de tu saldo de IA.`,
  enough: 'Te alcanza',
  notEnough: (n: number): string =>
    n === 1
      ? 'No te alcanza para todas: puedes leer la primera página'
      : `No te alcanza para todas: puedes leer las primeras ${n} páginas`,
  notEnoughForAny: 'No te alcanza para leer estas páginas',
  exhausted: (when: string | null): string =>
    when ? `Tu saldo de IA se acabó por ahora; vuelve ${when}` : 'Tu saldo de IA se acabó por ahora',
  balanceUnknown:
    'No pudimos consultar tu saldo de IA ahora; si no alcanza, la lectura se pausará y te avisaremos',
  estimateUnknown:
    'No pudimos calcular cuánto saldo de IA usará; si no alcanza, la lectura se pausará y te avisaremos',
  /** The per-import limit applies to what will be read when the balance is back. */
  firstOnly: (n: number): string => `Leeremos las primeras ${pages(n)}`,
  withoutAi: 'Si sigues sin IA, podrás escribir a mano los datos de esas páginas.',
  readPages: (n: number): string => `Leer ${pages(n)}`,
  maxPages: (n: number): string => `Elige hasta ${n} páginas`,
  maxPhotos: (n: number): string => `Elige hasta ${n} fotos`,

  // Elegir páginas
  pickerTitle: 'Elegir páginas',
  from: 'Desde',
  to: 'Hasta',
  all: 'Todas',
  none: 'Ninguna',
  allOf: (name: string): string => `Todas las páginas de ${name}`,
  noneOf: (name: string): string => `Ninguna página de ${name}`,
  onlyScanned: 'Las demás páginas ya se leyeron sin IA',
  total: (n: number, percent: number | null): string =>
    percent === null ? pages(n) : `${pages(n)} · ≈ ${percent} % de tu saldo`,
  pagesInFile: (n: number): string => `El PDF tiene ${pages(n)}`,
  writePage: 'Escribe el número de la página',
  rangeOrder: 'Debe ser igual o mayor que «Desde»',
  noAiPages: 'Esas páginas ya se leyeron sin IA',
  pickOne: 'Elige al menos una página',
  back: 'Volver',

  // Pausa
  paused: 'La IA se pausó porque se acabó tu saldo de IA por ahora.',
  pausedRead: (done: number, total: number): string =>
    `Leímos ${importThousands(done)} de ${pages(total)}.`,
  pausedBack: (when: string): string => `Vuelve a estar disponible ${when}.`,
  pausedDraftEnds: 'El borrador vence antes de que vuelva tu saldo de IA.',
  pausedSourceGone: 'Ya no podemos leer el resto de este documento.',
  pausedNoPlan: 'Tu plan no incluye saldo de IA',
  resumeAt: (when: string): string => `Reanudar ${when}`,
  scheduled: (when: string | null): string =>
    when ? `Listo: seguiremos leyendo ${when}.` : 'Listo: seguiremos leyendo cuando vuelva tu saldo de IA.',
  resumeErrors: {
    source_deleted: 'Ya no podemos leer el resto de este documento.',
    draft_expired: 'Este borrador ya venció: sube el archivo de nuevo para leerlo con IA.',
    nothing_pending: 'No quedan páginas por leer con IA.',
    no_consent: 'No encontramos tu permiso para leer con IA. Intenta de nuevo.',
  } as Readonly<Record<string, string>>,
  resumeErrorOther: 'No pudimos seguir leyendo con IA; intenta de nuevo.',

  // Cuando la respuesta no se pudo guardar
  answerChanged: 'La importación cambió mientras decidías. Ya ves lo último: elige otra vez',
  answerPages: 'Las páginas por leer cambiaron. Ya ves lo último: elige otra vez',
  answerNoBalance: 'Tu saldo de IA todavía no alcanza para leer',
  answerError: 'No pudimos guardar tu respuesta; intenta de nuevo',

  /** «a las 15:40» today; «el 4 dic. a las 15:40» another day. */
  when: (time: string, date: string | null): string => {
    const at = `${time.startsWith('01:') ? 'a la' : 'a las'} ${time}`;
    return date ? `el ${date} ${at}` : at;
  },
} as const;

/** Texts of the AI chip and its dialog (ODD §14.4 «Chip de IA», §14.9). */
export const IMPORT_AI_CHIP_COPY = {
  /** «4 %» · «menos del 1 %». */
  percent: (value: number): string => (value > 0 && value < 1 ? 'menos del 1 %' : `${Math.round(value)} %`),
  chip: (percent: string): string => `IA · ${percent}`,
  chipLabel: (percent: string): string => `IA usada: ${percent} de tu saldo`,
  chipUnavailable: 'IA · no disponible',
  chipUnavailableLabel: 'IA no disponible',
  /** The balance could not be read yet: no invented percentage. */
  chipUnknown: 'IA',
  chipUnknownLabel: 'Ver tu saldo de IA',
  title: 'Tu saldo de IA',
  used: (percent: string): string => `Esta importación usó ${percent} de tu saldo`,
  noAiPlan: 'Tu plan no incluye saldo de IA',
  subscriptionState: 'Tu suscripción no está activa: no podemos usar IA ni cargar datos',
  loading: 'Cargando tu saldo de IA',
  loadError: 'No pudimos cargar tu saldo de IA; intenta de nuevo',
  /** The balance was asked for and the store has none (no subscription). */
  noBalance: 'Tu tienda no tiene un saldo de IA para mostrar',
  retry: 'Reintentar',
} as const;
