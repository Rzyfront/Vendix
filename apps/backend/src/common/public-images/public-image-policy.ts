import { ORIGINAL_IMAGE_PREFIX } from '../helpers/s3-path.helper';
import { isSafeS3Key } from '../helpers/s3-url.helper';

/** `logo` = calidad alta y transparencia intacta; `banner` admite 1600 px. */
export type PublicImageKind = 'photo' | 'banner' | 'logo';

export interface PublicImageClass {
  kind: PublicImageKind;
  /** Tienda dueña según la ruta; `null` en imágenes de la organización. */
  store_id: number | null;
}

/** Única carpeta del bucket que el dominio público de imágenes puede leer. */
export const PUBLIC_IMAGE_PREFIX = 'public/img/';

/**
 * LISTA PERMITIDA. Solo estas carpetas pueden tener una copia pública; lo que
 * no esté aquí (comprobantes, documentos, firmas, chats, adjuntos, avatares,
 * anuncios…) sigue privado con enlace temporal. Agregar una
 * carpeta la publica en internet: hazlo solo con aprobación y con su prueba.
 */
const STORE_FOLDERS: ReadonlyArray<readonly [string, PublicImageKind]> = [
  ['products/', 'photo'],
  ['categories/', 'photo'],
  ['ecommerce/slider/', 'banner'],
  ['brands/', 'logo'],
  ['logos/', 'logo'],
  // Fotos de habitaciones que muestra la página de reservas.
  ['lodging/', 'photo'],
];
const ORG_FOLDERS: ReadonlyArray<readonly [string, PublicImageKind]> = [
  ['brands/', 'logo'],
  ['logos/', 'logo'],
];

const STORE_PATH = /^organizations\/[^/]+-\d+\/stores\/[^/]+-(\d+)\/(.+)$/;
const ORG_PATH = /^organizations\/[^/]+-\d+\/(.+)$/;
const GENERATED_PATH = /^vexi-generated\/stores\/(\d+)\/(.+)$/;
/**
 * Fotos de las páginas públicas (landing, citas, servicios…), que esas páginas ya
 * entregan sin sesión. `shared` queda fuera: ahí se guardan las firmas y sellos
 * de impresión.
 */
const APP_MEDIA_PATH = /^stores\/(\d+)\/apps\/(?!shared\/)[a-z_]+\/[^/]+$/;
const IMAGE_FILE = /\.(webp|jpe?g|png|avif)$/i;

const kindOf = (
  path: string,
  folders: ReadonlyArray<readonly [string, PublicImageKind]>,
): PublicImageKind | null =>
  folders.find(([folder]) => path.startsWith(folder))?.[1] ?? null;

/**
 * Dice si una ruta de S3 puede tener copia pública. `null` = no se publica.
 *
 * `usedByProduct`: la imagen ya es foto de un producto. Solo entonces se acepta
 * una generada por Vex, porque esa carpeta también guarda pruebas del chat.
 */
export function classifyPublicImage(
  key: string | null | undefined,
  { usedByProduct = false }: { usedByProduct?: boolean } = {},
): PublicImageClass | null {
  if (!key || !isSafeS3Key(key) || !IMAGE_FILE.test(key)) return null;
  const file = key.split('/').pop()!;
  if (file.startsWith('thumb_') || file.startsWith(ORIGINAL_IMAGE_PREFIX)) return null;

  const store = STORE_PATH.exec(key);
  if (store) {
    const kind = kindOf(store[2], STORE_FOLDERS);
    return kind && { kind, store_id: Number(store[1]) };
  }
  const org = ORG_PATH.exec(key);
  if (org) {
    const kind = kindOf(org[1], ORG_FOLDERS);
    return kind && { kind, store_id: null };
  }
  const media = APP_MEDIA_PATH.exec(key);
  if (media) return { kind: 'banner', store_id: Number(media[1]) };
  const generated = usedByProduct ? GENERATED_PATH.exec(key) : null;
  return generated && { kind: 'photo', store_id: Number(generated[1]) };
}
