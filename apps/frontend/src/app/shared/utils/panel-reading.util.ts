import { effect, signal, untracked } from '@angular/core';

/**
 * QUI-1395 · «Lectura y listas»: cómo prefiere leer el panel cada persona.
 *
 * El estado vive en el módulo y no en un servicio porque lo leen funciones
 * puras (formatos de hora, tamaño inicial de una lista). Solo lo escribe
 * `ReadingPreferencesService`, y fuera de los paneles internos vale siempre
 * `DEFAULT_READING_PREFERENCES`: tienda en línea y páginas públicas no cambian.
 */
export type PageSizePreference = 10 | 25 | 50 | 100;
export type ListDensity = 'comfortable' | 'compact';
export type TimeFormat = '12h' | '24h';

export interface ReadingPreferences {
  /** `null` = la cantidad propia de cada lista. */
  page_size: PageSizePreference | null;
  density: ListDensity;
  /** `null` = la hora como la muestra cada pantalla. */
  time_format: TimeFormat | null;
  high_contrast: boolean;
  reduced_motion: boolean;
}

export const PAGE_SIZE_OPTIONS: readonly PageSizePreference[] = [10, 25, 50, 100];

export const DEFAULT_READING_PREFERENCES: Readonly<ReadingPreferences> = {
  page_size: null,
  density: 'comfortable',
  time_format: null,
  high_contrast: false,
  reduced_motion: false,
};

/** Lo que vale ahora en pantalla. */
export const panelReading = signal<Readonly<ReadingPreferences>>(DEFAULT_READING_PREFERENCES);

/** La cuenta guarda solo lo distinto de fábrica; lo desconocido vuelve a fábrica. */
export function normalizeReading(value: unknown): ReadingPreferences {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  return {
    page_size: PAGE_SIZE_OPTIONS.find((size) => size === raw['page_size']) ?? null,
    density: raw['density'] === 'compact' ? 'compact' : 'comfortable',
    time_format:
      raw['time_format'] === '12h' || raw['time_format'] === '24h' ? raw['time_format'] : null,
    high_contrast: raw['high_contrast'] === true,
    reduced_motion: raw['reduced_motion'] === true,
  };
}

/**
 * Cantidad con la que ARRANCA una lista: la que eligió la persona, sin pasar
 * del máximo de esa consulta, o la propia de la lista. Lo que traigan el enlace
 * o los filtros guardados se aplica después y manda.
 */
export function initialPageSize(own: number, max = 100): number {
  const chosen = panelReading().page_size;
  return chosen === null ? own : Math.min(chosen, max);
}

/**
 * Recarga la lista abierta cuando la persona cambia la cantidad por página, para
 * las que la leen en cada consulta. Va en el constructor de la pantalla: solo
 * recarga mientras esté abierta.
 */
export function reloadOnPageSizeChange(reload: () => void): void {
  let current = panelReading().page_size;
  effect(() => {
    const next = panelReading().page_size;
    if (next === current) return;
    current = next;
    untracked(reload);
  });
}

/**
 * Opciones de un selector «Por página» propio de una lista: si la cantidad en
 * uso no está entre ellas, se suma en su lugar.
 */
export function pageSizeOptions(own: readonly number[], current: number): number[] {
  return own.includes(current) ? [...own] : [...own, current].sort((a, b) => a - b);
}

/** Menos movimiento, lo pida el equipo o la persona. */
export function prefersReducedMotion(): boolean {
  return (
    panelReading().reduced_motion ||
    (typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true)
  );
}

// ─── Hora de 12 o 24 ─────────────────────────────────────────────────────────
// Solo para lo que se LEE en el panel. Documentos, tiquetes, archivos, mensajes
// y datos que se envían usan los formatos de siempre (`formatStoreDateTime`,
// `DatePipe`).

/** Opciones de `Intl` con la hora elegida; sin elección, o sin hora, las mismas. */
export function panelHour(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormatOptions;
export function panelHour(
  options?: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormatOptions | undefined;
export function panelHour(
  options?: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormatOptions | undefined {
  const format = panelReading().time_format;
  if (!format || (options && !options.hour && !options.timeStyle)) return options;
  // `hour12` le gana a `hourCycle`: no pueden ir juntos.
  const { hour12: _hour12, ...rest } = options ?? {};
  return { ...rest, hourCycle: format === '24h' ? 'h23' : 'h12' };
}

/**
 * Una hora de reloj («14:30», «14:30:00») como se lee en el panel. `own` es el
 * texto propio de esa pantalla: el que sale sin elección, y también con 12
 * horas si ya venía así.
 */
export function panelClock(value: string, own: string = value): string {
  const format = panelReading().time_format;
  const match = format && /^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(value);
  if (!match) return own;
  const hour = Number(match[1]) % 24;
  if (format === '24h') return `${String(hour).padStart(2, '0')}:${match[2]}`;
  if (own !== value) return own;
  return `${hour % 12 || 12}:${match[2]} ${hour < 12 ? 'a. m.' : 'p. m.'}`;
}

/** Formatos con nombre de `DatePipe` que llevan hora (los de `en-US`, el del panel). */
const NAMED_FORMATS: Readonly<Record<string, string>> = {
  short: 'M/d/yy, h:mm a',
  medium: 'MMM d, y, h:mm:ss a',
  shortTime: 'h:mm a',
  mediumTime: 'h:mm:ss a',
};

/** Formato de `DatePipe` con la hora elegida. */
export function panelDateFormat(format: string): string {
  const chosen = panelReading().time_format;
  if (!chosen) return format;
  if (chosen === '24h') {
    const pattern = NAMED_FORMATS[format] ?? format;
    // Solo si lleva hora: `shortDate` también tiene «h» y es un nombre, no un patrón.
    if (!/h:mm/.test(pattern)) return format;
    return pattern.replace(/hh?(?=:mm)/g, 'HH').replace(/\s*\ba\b/g, '');
  }
  // Los formatos con nombre ya salen de 12.
  return format.replace(/HH?(:mm(?::ss)?)/g, 'h$1 a');
}
