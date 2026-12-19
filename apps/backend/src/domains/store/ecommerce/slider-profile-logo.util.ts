import { EcommerceSliderProfileLogo } from '../settings/interfaces/store-settings.interface';

/**
 * QUI-1310 — normaliza la configuración del logo del slider antes de
 * guardarla. `PATCH /store/ecommerce/settings` no valida el objeto anidado
 * `ecommerce` (solo `@IsObject`), así que aquí se garantiza la forma:
 * apagado salvo `true` explícito, forma `circle` por defecto y posición
 * `left` por defecto. Sin objeto ⇒ `undefined` (no se escribe nada).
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
