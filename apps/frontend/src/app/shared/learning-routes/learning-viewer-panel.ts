import { InjectionToken, type Type } from '@angular/core';

/**
 * El espacio lateral del visor (hoja inferior en celular) para comentarios y
 * preguntas (QUI-1503). `rutas-comunidad` entrega UN componente con estas entradas:
 *
 * - `routeId: number`
 * - `slideKey: string | null`: la diapositiva que se está viendo.
 * - `slideTitle: string | null`
 *
 * Se registra con `LEARNING_VIEWER_PANEL` en los `providers` de la ruta
 * `help/learning-routes` (`store_admin.routes.ts`). Sin proveedor, el visor no
 * muestra ni el botón ni el espacio. Las series anteriores de solo video no lo usan.
 */
export interface LearningViewerPanelInputs extends Record<string, unknown> {
  routeId: number;
  slideKey: string | null;
  slideTitle: string | null;
}

export const LEARNING_VIEWER_PANEL = new InjectionToken<Type<unknown>>('LEARNING_VIEWER_PANEL');
