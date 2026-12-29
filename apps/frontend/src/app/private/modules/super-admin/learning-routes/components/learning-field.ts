/** Campos nativos del editor: `app-textarea` no limita el largo y aquí el servidor sí. */
export const FIELD_CLASS =
  'vx-field block w-full rounded-xl border border-border bg-surface px-3 py-2 text-sm text-text-primary placeholder:text-text-secondary focus:border-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/20';
export const LABEL_CLASS = 'mb-1 block text-xs font-semibold text-text-primary';
export const ICON_BUTTON_CLASS =
  'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-transparent text-text-primary transition-colors hover:bg-text-secondary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-50';
const ACTION =
  'inline-flex min-h-10 items-center justify-center gap-1.5 rounded-xl border px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 disabled:cursor-not-allowed disabled:opacity-50';
export const SECONDARY_BUTTON = `${ACTION} border-border bg-surface text-text-primary hover:bg-text-secondary/10`;
export const DANGER_BUTTON = `${ACTION} border-error/25 bg-error/10 text-error hover:bg-error/15`;
const CHIP = 'inline-flex min-h-8 items-center rounded-full border px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20';
export const CHIP_ON = `${CHIP} border-primary/25 bg-primary/10 text-primary-on-tint hover:bg-primary/15`;
export const CHIP_OFF = `${CHIP} border-border bg-surface text-text-primary hover:bg-text-secondary/10`;

export const valueOf = (event: Event): string => (event.target as HTMLInputElement | HTMLTextAreaElement).value;
