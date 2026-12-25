/**
 * QUI-1310 — logo de la tienda como "foto de perfil" del slider del inicio.
 * Una sola configuración para todo el bloque (`ecommerce.slider.profile_logo`),
 * apagada salvo `enabled === true`.
 */
export type SliderLogoShape = 'circle' | 'rounded';
export type SliderLogoPosition = 'left' | 'right';

export interface SliderProfileLogo {
  url: string;
  shape: SliderLogoShape;
  position: SliderLogoPosition;
}

interface LogoSource {
  logo_url?: string | null;
  logo?: { url?: string | null } | null;
}

/** Lo que se lee de la configuración pública del dominio (forma laxa). */
export interface StorefrontLogoDomainConfig {
  store_logo_url?: string | null;
  customConfig?: {
    ecommerce?: { inicio?: { logo_url?: string | null } | null } | null;
    branding?: LogoSource | null;
  } | null;
}

/**
 * Logo de la tienda con la misma cascada que el encabezado de la tienda en
 * línea (`store-ecommerce-layout`), pero SIN el logo de Vendix de respaldo:
 * si la tienda no tiene logo, el slider no muestra nada.
 */
export function resolveStorefrontLogoUrl(
  domainConfig: StorefrontLogoDomainConfig | null | undefined,
  tenantBranding: LogoSource | null | undefined,
): string | null {
  const custom = domainConfig?.customConfig;
  const candidates = [
    domainConfig?.store_logo_url,
    custom?.ecommerce?.inicio?.logo_url,
    custom?.branding?.logo_url,
    custom?.branding?.logo?.url,
    tenantBranding?.logo_url,
    tenantBranding?.logo?.url,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

/**
 * Logo a pintar sobre el slider, o `null` si está apagado o no hay logo.
 * Valores desconocidos caen a circular / izquierda.
 */
export function resolveSliderProfileLogo(
  config: unknown,
  logoUrl: string | null | undefined,
): SliderProfileLogo | null {
  if (!config || typeof config !== 'object') return null;
  const raw = config as { enabled?: unknown; shape?: unknown; position?: unknown };
  if (raw.enabled !== true || !logoUrl) return null;
  return {
    url: logoUrl,
    shape: raw.shape === 'rounded' ? 'rounded' : 'circle',
    position: raw.position === 'right' ? 'right' : 'left',
  };
}
