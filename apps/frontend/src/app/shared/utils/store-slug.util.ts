import { AbstractControl, ValidationErrors, ValidatorFn } from '@angular/forms';
import { HOME_PANEL_EDITOR_ROLES } from '../constants/home-panels';

/**
 * Formato del slug de una tienda (QUI-1003): minúsculas, números y guiones
 * simples, sin guion al inicio ni al final (ej. `tienda-central`). Es el mismo
 * formato que produce el backend al crear la tienda y el que valida al editarla
 * (`STORE_SLUG_PATTERN` en `store-slug.helper.ts`).
 */
export const STORE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Mismos límites que `stores.slug` (`VARCHAR(255)`) y el backend. */
export const STORE_SLUG_MIN_LENGTH = 2;
export const STORE_SLUG_MAX_LENGTH = 255;

export const STORE_SLUG_HELPER_TEXT =
  'Minúsculas, números y guiones (ej. tienda-central)';

/**
 * Roles que cambian el slug desde Configuración → General: los mismos que el
 * Panel Principal (dueño o administrador). El backend lo exige igual; al resto
 * el campo se le muestra de solo lectura.
 */
export const STORE_SLUG_EDITOR_ROLES: readonly string[] = HOME_PANEL_EDITOR_ROLES;

export const STORE_SLUG_READONLY_HELPER_TEXT =
  'Solo el propietario o un administrador de la tienda pueden cambiarlo';

/** Slug recortado; `''` si el valor no es texto. */
export function normalizeStoreSlug(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * ¿El slug es el que la tienda ya tiene guardado? La comparación es exacta
 * (igual que el backend): un slug viejo fuera de formato, como `Tienda_Vieja`,
 * sigue contando como «sin cambios» y no se valida ni se envía.
 */
export function isUnchangedStoreSlug(
  value: unknown,
  original: string | null | undefined,
): boolean {
  const current = normalizeStoreSlug(value);
  const persisted = normalizeStoreSlug(original);
  return persisted !== '' && current === persisted;
}

/**
 * Validador síncrono del control `slug` (QUI-1003). Errores: `required` si
 * está vacío y `slugFormat` si no cumple `STORE_SLUG_PATTERN` o los límites.
 *
 * Con `originalValue` (edición), el slug sin cambios es válido aunque sea
 * viejo y esté fuera de formato: así no bloquea el guardado del resto del
 * formulario. Sólo se valida cuando el usuario lo cambia.
 */
export function storeSlugFormatValidator(
  originalValue: () => string | null | undefined = () => null,
): ValidatorFn {
  return (control: AbstractControl): ValidationErrors | null => {
    if (isUnchangedStoreSlug(control.value, originalValue())) return null;

    const slug = normalizeStoreSlug(control.value);
    if (!slug) return { required: true };
    const validFormat =
      slug.length >= STORE_SLUG_MIN_LENGTH &&
      slug.length <= STORE_SLUG_MAX_LENGTH &&
      STORE_SLUG_PATTERN.test(slug);
    return validFormat ? null : { slugFormat: true };
  };
}
