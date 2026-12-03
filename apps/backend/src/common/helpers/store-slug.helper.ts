import { ErrorCodes, VendixHttpException } from '../errors';
import { HOME_PANEL_EDITOR_ROLES } from '../access/home-panels';

/**
 * Formato del slug de una tienda: el mismo que produce `slugify(name, { lower:
 * true, strict: true })` al crearla — minúsculas, números y guiones simples,
 * sin guion al principio ni al final (ej. `tienda-central`).
 */
export const STORE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Mismo límite que la columna `stores.slug` (`VARCHAR(255)`) y el DTO. */
export const STORE_SLUG_MIN_LENGTH = 2;
export const STORE_SLUG_MAX_LENGTH = 255;

/**
 * Roles que pueden cambiar el slug desde la configuración de la tienda: los
 * mismos que el Panel Principal (dueño o administrador). `store:settings:update`
 * también lo tienen `manager` y `Preventista`, y el slug es la identidad con la
 * que se entra a la tienda.
 */
export const STORE_SLUG_EDITOR_ROLES: readonly string[] = HOME_PANEL_EDITOR_ROLES;

/** Lo único que necesita la comprobación: un `findFirst` sobre `stores`. */
export interface StoreSlugLookup {
  findFirst(args: {
    where: Record<string, unknown>;
    select: { id: true };
  }): Promise<{ id: number } | null>;
}

/** Respuesta de `GET .../slug-availability` (mismo contrato que el username). */
export interface StoreSlugAvailability {
  available: boolean;
  reason?: 'taken' | 'invalid';
}

interface StoreSlugCheckParams {
  organization_id: number;
  /** Tienda que se edita: su propio slug no cuenta como ocupado. */
  store_id?: number;
  slug: unknown;
}

function normalizeStoreSlug(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isStoreSlugFormatValid(slug: string): boolean {
  return (
    slug.length >= STORE_SLUG_MIN_LENGTH &&
    slug.length <= STORE_SLUG_MAX_LENGTH &&
    STORE_SLUG_PATTERN.test(slug)
  );
}

/**
 * Comprueba, sin escribir ni lanzar, si el slug tiene el formato válido y si
 * ninguna OTRA tienda de la misma organización lo usa
 * (`@@unique([organization_id, slug])`). La usan los endpoints de
 * disponibilidad y el guardado (vía `assertStoreSlugAvailable`), para que lo
 * que el formulario anuncia como «Disponible» sea exactamente lo que se acepta.
 */
export async function checkStoreSlugAvailability(
  stores: StoreSlugLookup,
  params: StoreSlugCheckParams,
): Promise<StoreSlugAvailability> {
  const slug = normalizeStoreSlug(params.slug);
  if (!isStoreSlugFormatValid(slug)) {
    return { available: false, reason: 'invalid' };
  }

  const where: Record<string, unknown> = {
    organization_id: params.organization_id,
    slug,
  };
  if (params.store_id !== undefined) {
    where.id = { not: params.store_id };
  }
  const taken = await stores.findFirst({ where, select: { id: true } });
  return taken ? { available: false, reason: 'taken' } : { available: true };
}

/**
 * Valida el formato del slug y que ninguna OTRA tienda de la misma
 * organización lo use. Devuelve el slug recortado, listo para guardar.
 *
 * Lanza `STORE_SLUG_INVALID` (400) o `STORE_SLUG_TAKEN` (409) antes de que se
 * escriba nada, para que el panel muestre un error claro en vez de un P2002.
 */
export async function assertStoreSlugAvailable(
  stores: StoreSlugLookup,
  params: StoreSlugCheckParams,
): Promise<string> {
  const result = await checkStoreSlugAvailability(stores, params);
  if (result.reason === 'invalid') {
    throw new VendixHttpException(ErrorCodes.STORE_SLUG_INVALID);
  }
  if (!result.available) {
    throw new VendixHttpException(ErrorCodes.STORE_SLUG_TAKEN);
  }
  return normalizeStoreSlug(params.slug);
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
