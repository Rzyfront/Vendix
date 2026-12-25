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
  retry: 'Reintentar',
} as const;
