import { EcommerceSliderProfileLogo } from '../settings/interfaces/store-settings.interface';

/**
 * QUI-1310 — normaliza la configuración del logo del slider antes de
 * guardarla. `PATCH /store/ecommerce/settings` no valida el objeto anidado
 * `ecommerce` (solo `@IsObject`), así que aquí se garantiza la forma:
 * apagado salvo `true` explícito, forma `circle` por defecto y posición
 * `left` por defecto. Sin objeto ⇒ `undefined`.
 */
export function normalizeSliderProfileLogo(
  value: unknown,
): EcommerceSliderProfileLogo | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  return {
    enabled: raw.enabled === true,
    shape: raw.shape === 'rounded' ? 'rounded' : 'circle',
    position: raw.position === 'right' ? 'right' : 'left',
  };
}

/**
 * Deja `slider.profile_logo` listo para guardar: un objeto se normaliza y un
 * valor que no es objeto (`"on"`, `[true]`, `1`, `null`) se quita, para no
 * guardarlo crudo; sin el campo el logo queda apagado. Si el campo no viene,
 * no se toca nada.
 */
export function sanitizeSliderProfileLogo(slider: {
  profile_logo?: unknown;
}): void {
  if (!('profile_logo' in slider)) return;
  const profileLogo = normalizeSliderProfileLogo(slider.profile_logo);
  if (profileLogo) {
    slider.profile_logo = profileLogo;
  } else {
    delete slider.profile_logo;
  }
}
