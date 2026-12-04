import { toApiErrorView, type ApiErrorView } from '../../../../../core/utils/api-error-view';

/**
 * FQ2 (RQ2.3) · Error de una petición de impuestos.
 *
 * El backend ahora responde 4xx reales con `error_code` (por ejemplo 409
 * `TAX_CATEGORY_IN_USE_001`) en lugar de 200 con `success:false`. El servicio
 * lo entrega por el canal `error` del observable como esta clase, que lleva el
 * mensaje real, su acción sugerida y, en 5xx, el número de soporte.
 */
export class TaxRequestError extends Error {
  constructor(readonly view: ApiErrorView) {
    super(view.message);
    this.name = 'TaxRequestError';
  }
}

/** Convierte cualquier valor recibido por `error:` en la vista a mostrar. */
export function taxErrorView(err: unknown, fallback: string): ApiErrorView {
  return err instanceof TaxRequestError
    ? err.view
    : toApiErrorView(err, fallback);
}
