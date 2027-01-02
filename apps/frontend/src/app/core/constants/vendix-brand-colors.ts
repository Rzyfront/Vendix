/**
 * Paleta de marca de Vendix: los colores con los que nace un dominio, una tienda
 * o una organización que no ha elegido los suyos.
 * Copia en el servidor: `apps/backend/src/common/constants/vendix-brand-colors.ts`.
 * Los tokens de `styles.scss` repiten estos valores.
 */
export const VENDIX_BRAND_COLORS: Readonly<
  Record<
    | 'primary'
    | 'secondary'
    | 'accent'
    | 'background'
    | 'surface'
    | 'text'
    | 'textSecondary'
    | 'textMuted'
    | 'border',
    string
  >
> = {
  /** Verde Vendix. Color claro: la letra encima va oscura, nunca blanca. */
  primary: '#29EC71',
  /** Verde ejecutivo. */
  secondary: '#092D20',
  /** Menta. */
  accent: '#97FFC6',
  /** Blanco humo. */
  background: '#F7F9FC',
  surface: '#FFFFFF',
  /** Grafito. */
  text: '#182334',
  textSecondary: '#4A5A70',
  /** Plata suave. */
  textMuted: '#A8B4C5',
  border: '#DCE4EE',
};
