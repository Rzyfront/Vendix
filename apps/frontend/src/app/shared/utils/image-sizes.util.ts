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
