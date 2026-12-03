import { ErrorCodes, VendixHttpException } from '../errors';

/**
 * Formato del slug de una tienda: el mismo que produce `slugify(name, { lower:
 * true, strict: true })` al crearla — minúsculas, números y guiones simples,
 * sin guion al principio ni al final (ej. `tienda-central`).
 */
export const STORE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Mismo límite que la columna `stores.slug` (`VARCHAR(255)`) y el DTO. */
export const STORE_SLUG_MIN_LENGTH = 2;
export const STORE_SLUG_MAX_LENGTH = 255;

/** Lo único que necesita la comprobación: un `findFirst` sobre `stores`. */
export interface StoreSlugLookup {
  findFirst(args: {
    where: Record<string, unknown>;
    select: { id: true };
  }): Promise<{ id: number } | null>;
}

/**
 * Valida el formato del slug y que ninguna OTRA tienda de la misma
 * organización lo use (`@@unique([organization_id, slug])`). Devuelve el slug
 * recortado, listo para guardar.
 *
 * Lanza `STORE_SLUG_INVALID` (400) o `STORE_SLUG_TAKEN` (409) antes de que se
 * escriba nada, para que el panel muestre un error claro en vez de un P2002.
 */
export async function assertStoreSlugAvailable(
  stores: StoreSlugLookup,
  params: { organization_id: number; store_id: number; slug: unknown },
): Promise<string> {
  const slug = typeof params.slug === 'string' ? params.slug.trim() : '';

  if (
    slug.length < STORE_SLUG_MIN_LENGTH ||
    slug.length > STORE_SLUG_MAX_LENGTH ||
    !STORE_SLUG_PATTERN.test(slug)
  ) {
    throw new VendixHttpException(ErrorCodes.STORE_SLUG_INVALID);
  }

  const taken = await stores.findFirst({
    where: {
      organization_id: params.organization_id,
      slug,
      id: { not: params.store_id },
    },
    select: { id: true },
  });
  if (taken) {
    throw new VendixHttpException(ErrorCodes.STORE_SLUG_TAKEN);
  }

  return slug;
}

/**
 * Red de seguridad para la carrera entre la comprobación y la escritura: un
 * P2002 al guardar un slug nuevo se traduce a `STORE_SLUG_TAKEN`. Con el
 * adaptador de pg `meta.target` puede no venir; si viene y no menciona `slug`,
 * el conflicto es de otra columna y se deja pasar tal cual.
 */
export function isStoreSlugUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; meta?: { target?: unknown } } | null;
  if (e?.code !== 'P2002') return false;
  const target = e.meta?.target;
  if (target === undefined || target === null) return true;
  const fields = Array.isArray(target) ? target.map(String) : [String(target)];
  return fields.some((field) => field.includes('slug'));
}
