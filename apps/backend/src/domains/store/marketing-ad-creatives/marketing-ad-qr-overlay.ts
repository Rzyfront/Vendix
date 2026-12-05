/**
 * Single source of truth for the real QR overlay that is pasted (with sharp)
 * on top of an AI-generated ad, and for the instructions the AIs receive about
 * it. The image AI never draws the QR: it only has to keep the overlay corner
 * clean, so the text it receives is derived from the same geometry the overlay
 * uses (QUI-458).
 */
export const QR_OVERLAY_LAYOUT = {
  /** QR side as a ratio of the image's shorter side, clamped to min/max px. */
  sizeRatio: 0.18,
  minSize: 128,
  maxSize: 280,
  /** White panel padding around the QR, as a ratio of the QR side. */
  paddingRatio: 0.12,
  /** Distance from the panel to the image edges. */
  marginRatio: 0.045,
  minMargin: 28,
} as const;

export interface QrOverlayGeometry {
  qrSize: number;
  padding: number;
  boxSize: number;
  margin: number;
  /** Top-left corner of the white panel inside the base image. */
  left: number;
  top: number;
  /** Width/height reserved from the bottom-right corner (panel + margin). */
  reservedWidth: number;
  reservedHeight: number;
}

export function computeQrOverlayGeometry(
  width: number,
  height: number,
): QrOverlayGeometry {
  const layout = QR_OVERLAY_LAYOUT;
  const shorterSide = Math.min(width, height);
  const qrSize = Math.round(
    Math.max(
      layout.minSize,
      Math.min(shorterSide * layout.sizeRatio, layout.maxSize),
    ),
  );
  const padding = Math.round(qrSize * layout.paddingRatio);
  const boxSize = qrSize + padding * 2;
  const margin = Math.round(
    Math.max(layout.minMargin, shorterSide * layout.marginRatio),
  );
  const left = Math.max(margin, width - boxSize - margin);
  const top = Math.max(margin, height - boxSize - margin);

  return {
    qrSize,
    padding,
    boxSize,
    margin,
    left,
    top,
    reservedWidth: width - left,
    reservedHeight: height - top,
  };
}

/** Parses a "WIDTHxHEIGHT" size; falls back to the square ad canvas. */
function parseSize(size: string): { width: number; height: number } {
  const match = /^(\d+)x(\d+)$/.exec((size || '').trim());
  if (!match) return { width: 1024, height: 1024 };
  return { width: Number(match[1]), height: Number(match[2]) };
}

/** Human description of the overlay corner for a canvas size ("1024x1536"). */
export function describeQrOverlayZone(size: string): string {
  const { width, height } = parseSize(size);
  const geometry = computeQrOverlayGeometry(width, height);
  const widthPct = Math.ceil((geometry.reservedWidth / width) * 100);
  const heightPct = Math.ceil((geometry.reservedHeight / height) * 100);
  return (
    `la ESQUINA INFERIOR DERECHA del lienzo: un panel blanco cuadrado de ` +
    `~${geometry.boxSize} px de lado separado ~${geometry.margin} px de los bordes, ` +
    `que ocupa aprox. el ${widthPct}% del ancho y el ${heightPct}% del alto ` +
    `contados desde esa esquina`
  );
}

const NO_DRAWN_QR_RULE =
  'NO dibujes ningun codigo QR, codigo de barras ni simulacion de QR, y NO escribas ' +
  'rotulos que apunten a un QR ("escanea aqui", "obtenlo aqui", flechas o iconos ' +
  'senalando un codigo).';

/** Instruction for the image AI when a QR was selected (overlay will be pasted). */
export function buildSelectedQrImageInstruction(size: string): string {
  return [
    `QR REAL (overlay): despues de generar la imagen se pegara el QR real en ${describeQrOverlayZone(size)}.`,
    'Esa zona (mas un pequeno respiro alrededor) debe quedar como fondo limpio y sencillo: ' +
      'PROHIBIDO poner ahi texto, precio, logo, CTA, flechas, iconos o el producto. ' +
      'Ubica titulo, precio, CTA y producto fuera de esa esquina.',
    `${NO_DRAWN_QR_RULE} El unico QR valido es el overlay real.`,
  ].join('\n');
}

/** Instruction for the image AI when no QR overlay will be pasted. */
export function buildNoQrImageInstruction(): string {
  return `SIN QR EN ESTA PIEZA: no se compone ningun QR. ${NO_DRAWN_QR_RULE} Si las instrucciones mencionan un QR, ignora esa parte.`;
}

/** True when free text (prompt, title, description) asks for a QR or scanning. */
export function mentionsQr(
  ...texts: Array<string | null | undefined>
): boolean {
  return texts.some((text) =>
    /\bqr\b|escane|c[oó]digo de barras/i.test(text || ''),
  );
}

/** qr_context for the prompt specialist (its output becomes the image prompt). */
export function buildPromptSuggestionQrContext(
  qrSelected: boolean,
  qrAvailable: boolean,
  size: string,
): string {
  if (qrSelected) {
    return (
      `Hay un QR seleccionado: se pegara despues como overlay real en ${describeQrOverlayZone(size)}. ` +
      'El prompt sugerido debe pedir que esa esquina quede como fondo limpio, sin texto, precio, logo, CTA ni producto, ' +
      'y que la IA de imagen NO dibuje ningun QR ni rotulos tipo "escanea aqui" o flechas hacia el QR.'
    );
  }
  if (qrAvailable) {
    return (
      'La tienda tiene QR configurado, pero NO esta seleccionado para esta pieza: no se pegara ningun QR en la imagen. ' +
      'El prompt sugerido NO debe pedir un QR dentro de la imagen, ni reservar zona para QR, ni rotulos de "escanea aqui". ' +
      'Si se quiere el QR en el anuncio, el usuario debe seleccionarlo.'
    );
  }
  return 'No hay QR disponible ni seleccionado';
}
