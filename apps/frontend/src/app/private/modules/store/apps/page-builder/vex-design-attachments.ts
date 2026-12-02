/** Límites de las fotos que se adjuntan al chat de diseño con Vex (S8). */
export const DESIGN_CHAT_MAX_PHOTOS = 6;
export const DESIGN_CHAT_MAX_PHOTO_BYTES = 8 * 1024 * 1024;
export const DESIGN_CHAT_DEFAULT_PHOTO_PROMPT = 'Usa estas fotos en la página';

export interface DesignChatPhotoSelection {
  /** Archivos aceptados, sin superar el máximo de fotos. */
  accepted: File[];
  /** Mensaje legible para el usuario cuando algo se rechazó; `null` si todo entró. */
  error: string | null;
}

/**
 * Suma `incoming` a `current` respetando imagen/* , ≤ 8 MB por archivo y un
 * máximo de 6 fotos. Función pura: no toca el DOM ni el estado del panel.
 */
export function mergeDesignChatPhotos(
  current: readonly File[],
  incoming: readonly File[],
): DesignChatPhotoSelection {
  const accepted = [...current];
  const problems = new Set<string>();

  for (const file of incoming) {
    if (!file.type.startsWith('image/')) {
      problems.add(`«${file.name}» no es una imagen.`);
      continue;
    }
    if (file.size > DESIGN_CHAT_MAX_PHOTO_BYTES) {
      problems.add(`«${file.name}» pesa más de 8 MB.`);
      continue;
    }
    if (accepted.length >= DESIGN_CHAT_MAX_PHOTOS) {
      problems.add(`Puedes adjuntar hasta ${DESIGN_CHAT_MAX_PHOTOS} fotos por mensaje.`);
      continue;
    }
    accepted.push(file);
  }

  return { accepted, error: problems.size ? [...problems].join(' ') : null };
}
