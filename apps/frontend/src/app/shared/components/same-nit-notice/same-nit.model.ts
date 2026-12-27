/** Respuesta de `GET .../settings/fiscal-data/nit-check` (QUI-1451). */
export interface SameNitCheck {
  in_use: boolean;
  /** La tienda ya tenía ese NIT en su configuración DIAN: editarla no se rechaza. */
  configured_here: boolean;
  store_name: string | null;
  can_configure_organization: boolean;
  organization_managers: string[];
}

/** Desde dónde se configura el NIT. `storeId` solo cuando es la organización. */
export interface SameNitContext {
  scope: 'store' | 'organization';
  storeId?: number | null;
}

export const FISCAL_SCOPE_ROUTE = '/admin/settings/fiscal-scope';
export const OPERATING_SCOPE_ROUTE = '/admin/settings/operating-scope';
/** Abre la guía de «mismo NIT» en los modos fiscal y operativo. */
export const SAME_NIT_GUIDE_PARAMS = { guia: 'mismo-nit' } as const;
