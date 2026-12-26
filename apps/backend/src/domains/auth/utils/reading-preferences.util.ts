/**
 * QUI-1395 · «Lectura y listas»: cómo prefiere leer el panel cada persona
 * (`user_settings.config.reading`). Solo se guarda lo que se aparta de fábrica:
 * sin la llave, Vendix se ve como siempre.
 */
export const READING_CONFIG_KEY = 'reading';

/** `null` = la cantidad propia de cada lista. */
export const READING_PAGE_SIZES = [10, 25, 50, 100] as const;
export const READING_DENSITIES = ['comfortable', 'compact'] as const;
/** `null` = la hora como la muestra cada pantalla. */
export const READING_TIME_FORMATS = ['12h', '24h'] as const;

export interface ReadingPreferences {
  page_size: (typeof READING_PAGE_SIZES)[number] | null;
  density: (typeof READING_DENSITIES)[number];
  time_format: (typeof READING_TIME_FORMATS)[number] | null;
  high_contrast: boolean;
  reduced_motion: boolean;
}

export const DEFAULT_READING_PREFERENCES: Readonly<ReadingPreferences> = {
  page_size: null,
  density: 'comfortable',
  time_format: null,
  high_contrast: false,
  reduced_motion: false,
};

/** Aplica los cambios sobre lo guardado; un valor desconocido vuelve a fábrica. */
export function mergeReadingPreferences(
  stored: unknown,
  changes: Partial<ReadingPreferences>,
): ReadingPreferences {
  const saved =
    stored && typeof stored === 'object' && !Array.isArray(stored)
      ? (stored as Partial<ReadingPreferences>)
      : {};
  const sent = Object.fromEntries(
    Object.entries(changes).filter(([, value]) => value !== undefined),
  ) as Partial<ReadingPreferences>;
  const next = { ...saved, ...sent };
  const known = <T>(allowed: readonly T[], value: unknown): T | undefined =>
    allowed.find((option) => option === value);

  return {
    page_size: known(READING_PAGE_SIZES, next.page_size) ?? null,
    density: known(READING_DENSITIES, next.density) ?? 'comfortable',
    time_format: known(READING_TIME_FORMATS, next.time_format) ?? null,
    high_contrast: next.high_contrast === true,
    reduced_motion: next.reduced_motion === true,
  };
}

/** Lo que se guarda: solo lo distinto de fábrica; `null` si no queda nada. */
export function toStoredReading(
  preferences: ReadingPreferences,
): Partial<ReadingPreferences> | null {
  const changed = Object.entries(preferences).filter(
    ([key, value]) =>
      value !== DEFAULT_READING_PREFERENCES[key as keyof ReadingPreferences],
  );
  return changed.length
    ? (Object.fromEntries(changed) as Partial<ReadingPreferences>)
    : null;
}
