/**
 * Interruptores de la entrega pública de imágenes (ver infra/cloudfront/images).
 *
 * - `PUBLIC_IMAGES_BASE_URL`: dominio de CloudFront, por ejemplo
 *   `https://img.example.com`. Vacío = todo funciona como antes.
 * - `PUBLIC_IMAGES_STORES`: tiendas encendidas: `94,34`, `all` o `all,-12`
 *   (todas menos la 12). Vacío = ninguna.
 */
export interface PublicImagesConfig {
  /** Sin `/` final; `null` si no está configurado o no es https. */
  base_url: string | null;
  allows(store_id: number | null): boolean;
}

export function readPublicImagesConfig(
  get: (name: string) => string | undefined,
): PublicImagesConfig {
  const raw = get('PUBLIC_IMAGES_BASE_URL')?.trim().replace(/\/+$/, '') ?? '';
  const base_url = /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(raw) ? raw : null;
  const parts = (get('PUBLIC_IMAGES_STORES') ?? '')
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  const all = parts.includes('all');
  const on = new Set(parts.filter((p) => /^\d+$/.test(p)).map(Number));
  const off = new Set(parts.filter((p) => /^-\d+$/.test(p)).map((p) => Number(p.slice(1))));

  return {
    base_url,
    allows: (store_id) => {
      if (!base_url) return false;
      // Las imágenes de la organización no son de una tienda: van con `all`.
      if (store_id === null) return all;
      return !off.has(store_id) && (all || on.has(store_id));
    },
  };
}
