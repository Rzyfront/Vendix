import { ValidatorFn, Validators } from '@angular/forms';

/**
 * Formato del slug de una tienda (QUI-1003): minúsculas, números y guiones
 * simples, sin guion al inicio ni al final (ej. `tienda-central`). Es el mismo
 * formato que produce el backend al crear la tienda y el que valida al editarla
 * (`STORE_SLUG_PATTERN` en `store-slug.helper.ts`).
 */
export const STORE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const STORE_SLUG_HELPER_TEXT =
  'Minúsculas, números y guiones (ej. tienda-central)';

/** Validadores del control `slug` al editar una tienda. */
export const storeSlugValidators: ValidatorFn[] = [
  Validators.required,
  Validators.minLength(2),
  Validators.maxLength(255),
  Validators.pattern(STORE_SLUG_PATTERN),
];

/** Sugiere un slug a partir del nombre (lo usa el modal de creación). */
export function generateStoreSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}
