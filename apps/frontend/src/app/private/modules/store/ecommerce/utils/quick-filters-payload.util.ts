import type { EcommerceSettings } from '../interfaces';

/**
 * `enable_quick_filters` viaja solo si cambió: una API que aún no lo conoce
 * (ventana de despliegue) rechazaría el guardado completo. Si ya está guardado
 * encendido sí viaja siempre, porque el servidor reemplaza `catalog` entero y
 * omitirlo lo apagaría.
 */
export function catalogPayload(
  catalog: EcommerceSettings['catalog'],
  savedQuickFilters: boolean,
): EcommerceSettings['catalog'] {
  if (!catalog || savedQuickFilters || catalog.enable_quick_filters === true) {
    return catalog;
  }
  const { enable_quick_filters: _unchanged, ...rest } = catalog;
  return rest;
}
