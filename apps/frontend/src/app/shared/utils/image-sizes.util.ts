/**
 * Tamaños livianos de una imagen. La API los agrega junto al enlace de siempre
 * (`image_url` → `image_url_sizes`) solo si existen.
 */
export interface ImageSizes {
  /** Enlace de cada tamaño: `base + ancho + '.webp'`. */
  base: string;
  /** Anchos disponibles, de menor a mayor. */
  widths: number[];
  /** Medidas de la imagen original, para reservar el espacio. */
  width: number;
  height: number;
}

/**
 * Cuánto ocupa la imagen en pantalla (atributo `sizes`). En celulares de mucha
 * densidad se pide 2,7 puntos por píxel: más no se nota y pesa el doble.
 */
export const IMAGE_DISPLAY = {
  /** Tarjetas de carta y catálogo: 2 columnas en celular, 3 a 5 en pantallas grandes. */
  card: '(max-width: 767px) and (min-resolution: 2.5dppx) 36vw, (max-width: 767px) 46vw, (max-width: 1099px) 32vw, 300px',
  /** Foto principal del producto: todo el ancho en celular, media página en computador. */
  detail: '(max-width: 800px) 94vw, 620px',
  /** Miniaturas de listas, carrito y galería. */
  thumb: '112px',
} as const;

/** Ancho que se pide para un logo; suficiente para cualquier encabezado. */
export const LOGO_WIDTH = 480;

export const imageSizeUrl = (sizes: ImageSizes, width: number): string =>
  `${sizes.base}${width}.webp`;

/** El menor tamaño que cubre `wanted` píxeles, o el mayor que haya. */
export const pickImageWidth = (sizes: ImageSizes, wanted: number): number =>
  sizes.widths.find((width) => width >= wanted) ?? sizes.widths[sizes.widths.length - 1];

/**
 * `sizes` de una imagen que llena un marco de alto fijo recortando lo que sobra
 * (`object-fit: cover`): si la foto es más ancha que el marco, manda el alto.
 */
export function coverDisplay(
  sizes: ImageSizes | null | undefined,
  frames: { media?: string; height: number }[],
): string {
  const ratio = sizes && sizes.height > 0 ? sizes.width / sizes.height : 1;
  return frames
    .map(({ media, height }) => `${media ? `${media} ` : ''}max(100vw, ${Math.ceil(height * ratio)}px)`)
    .join(', ');
}

/**
 * `display` para un marco que recorta (`object-fit: cover`) y mide `frameRatio`
 * (ancho ÷ alto). Una foto más ancha que el marco lo llena por el alto: sus
 * lados quedan fuera y necesita un archivo más ancho para verse igual de nítida.
 */
export function coverWidth(
  display: string,
  sizes: ImageSizes | null | undefined,
  frameRatio: number,
): string {
  const ratio = sizes && sizes.height > 0 ? sizes.width / sizes.height : 0;
  const scale = ratio / frameRatio;
  if (scale <= 1) return display;
  // Solo los anchos: las medidas de `(max-width: …)` van seguidas de `)`.
  return display.replace(
    /(\d+(?:\.\d+)?)(vw|px)(?=\s*(?:,|$))/g,
    (_match, value: string, unit: string) => `${Math.ceil(Number(value) * scale)}${unit}`,
  );
}

interface WithImage {
  image_url?: string | null;
  image_url_sizes?: ImageSizes | null;
}

/** Tamaños de la foto `url` dentro de un producto (principal, galería o variante). */
export function productImageSizes(
  product: (WithImage & { images?: WithImage[]; variants?: WithImage[] }) | null | undefined,
  url: string | null | undefined,
): ImageSizes | null {
  if (!product || !url) return null;
  const match = [product, ...(product.images ?? []), ...(product.variants ?? [])].find(
    (image) => image.image_url === url && image.image_url_sizes,
  );
  return match?.image_url_sizes ?? null;
}

/** Tamaños del logo `url` entre los lugares donde puede venir en la configuración. */
export function logoSizes(
  url: string | null | undefined,
  sources: ({ url?: string | null; sizes?: ImageSizes | null } | null | undefined)[],
): ImageSizes | null {
  return sources.find((source) => !!url && source?.url === url && source.sizes)?.sizes ?? null;
}

/**
 * Tamaños de las fotos que ya llegaron de la API, por enlace sin firma. Lo llena
 * `imageSizesInterceptor`; así ninguna pantalla carga con un campo más ni lo
 * reenvía al guardar.
 */
const KNOWN_SIZES = new Map<string, ImageSizes>();
const KNOWN_LIMIT = 3000;

/** La firma del enlace cambia en cada respuesta; la foto es la misma. */
export const withoutSignature = (url: string): string => url.split('?')[0];

export function rememberImageSizes(index: Record<string, ImageSizes>): void {
  for (const [url, sizes] of Object.entries(index)) {
    if (!sizes?.base || !sizes.widths?.length) continue;
    // Al final de la fila: si se llena, salen primero las más viejas.
    KNOWN_SIZES.delete(url);
    KNOWN_SIZES.set(url, sizes);
  }
  for (const url of KNOWN_SIZES.keys()) {
    if (KNOWN_SIZES.size <= KNOWN_LIMIT) break;
    KNOWN_SIZES.delete(url);
  }
}

export const knownImageSizes = (url: string | null | undefined): ImageSizes | null =>
  // `?thumb=1` es otra imagen: una miniatura recortada.
  url && !/[?&]thumb=1\b/.test(url) ? (KNOWN_SIZES.get(withoutSignature(url)) ?? null) : null;
