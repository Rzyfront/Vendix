import { InjectionToken } from '@angular/core';

/**
 * `true` where a whole page is shown inside another screen that already has
 * its own header (Configuración, «Impuestos y numeración»): the page's
 * `app-sticky-header` keeps only its tabs and actions. The host component provides it and
 * wraps the page in `.embedded-frame` (see `styles.scss`).
 */
export const EMBEDDED_FRAME = new InjectionToken<boolean>('EMBEDDED_FRAME');
