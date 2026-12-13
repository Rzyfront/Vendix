import {
  PrintFormatDefinition,
  PrintFormatType,
} from '../../../../../../core/models/print-formats.model';
import {
  fiscalMisplacedImageSectionIds,
  isFiscalPrintFormat,
  PRINT_FISCAL_IMAGE_BETWEEN_MESSAGE,
  PRINT_FISCAL_WATERMARK_MAX_OPACITY,
  PRINT_IMAGE_SECTION_TYPE,
} from '../../../../../../core/lib/print-image';

/**
 * QUI-1199 (E-P6, E-P8): reglas que el backend exige al guardar un formato y
 * que el editor comprueba antes de enviar, para explicar en español por qué
 * no se puede guardar en lugar de devolver un 422 genérico. Espejo de
 * `PF/schemas/ajv-instance.ts` (columnas suman 100) y de
 * `PF/services/print-fiscal-validator.service.ts#assertSaveCompliance`
 * (leyenda no fiscal del ticket POS). QUI-1200 (D10): también las reglas de
 * imágenes de los formatos fiscales (`fiscalImageViolations`).
 */

export const POS_DISCLAIMER_REQUIRED_MESSAGE =
  'El ticket de venta POS debe mostrar la «Leyenda No Fiscal» en el pie: es obligatoria porque este documento no es una factura electrónica.';

const DISCLAIMER_TOKEN = /\{\{\s*document\.non_fiscal_disclaimer\s*\}\}/;

/** Suma de anchos de las columnas visibles, con la misma regla del backend. */
export function enabledColumnsWidth(definition: PrintFormatDefinition): number | null {
  const columns = definition.columns ?? [];
  if (columns.length === 0) return null;
  return columns
    .filter((c) => c && c.enabled !== false)
    .reduce((sum, c) => sum + (Number(c.width_percent) || 0), 0);
}

function usesCustomTemplate(definition: PrintFormatDefinition): boolean {
  return typeof definition.custom_template === 'string' && definition.custom_template.trim().length > 0;
}

/** ¿El borrador del ticket POS conserva la leyenda no fiscal? */
export function hasPosDisclaimer(definition: PrintFormatDefinition): boolean {
  if (usesCustomTemplate(definition)) {
    return DISCLAIMER_TOKEN.test(definition.custom_template ?? '');
  }
  return (definition.sections ?? []).some(
    (section) =>
      section.type === 'footer' &&
      section.enabled === true &&
      (section.fields ?? []).some((field) => field.id === 'f_disclaimer' && field.enabled === true),
  );
}

/** Motivos (en español) por los que el borrador no se puede guardar. */
export function collectDraftSaveBlockers(
  formatType: PrintFormatType,
  definition: PrintFormatDefinition,
): string[] {
  const blockers: string[] = [];
  const total = enabledColumnsWidth(definition);
  if (total !== null && total !== 100) {
    blockers.push(
      `Los anchos de las columnas visibles deben sumar 100 % (hoy suman ${total} %). Usa «Balancear anchos automáticamente» en Columnas o corrígelos a mano.`,
    );
  }
  if (formatType === 'pos_sale_ticket' && !hasPosDisclaimer(definition)) {
    blockers.push(
      usesCustomTemplate(definition)
        ? `${POS_DISCLAIMER_REQUIRED_MESSAGE} Incluye {{document.non_fiscal_disclaimer}} en tu plantilla personalizada.`
        : POS_DISCLAIMER_REQUIRED_MESSAGE,
    );
  }
  if (isFiscalPrintFormat(formatType)) blockers.push(...fiscalImageBlockers(definition));
  return blockers;
}

/**
 * QUI-1200 (D10, r2 H2) — mirror of the backend `fiscalImageViolations`: an
 * inline image between the mandatory fiscal data (it would move the CUFE or
 * the QR, so it is not printed and the save answers 422) and a watermark above
 * 15 % (Vex or an old definition can bring one; the slider already stops at 15).
 */
function fiscalImageBlockers(definition: PrintFormatDefinition): string[] {
  const blockers: string[] = [];
  const misplaced = new Set(fiscalMisplacedImageSectionIds(definition));
  if (misplaced.size > 0) {
    const names = (definition.sections ?? [])
      .filter((section) => misplaced.has(section.id))
      .map((section) => `«${section.title?.trim() || 'Imagen'}»`)
      .join(', ');
    blockers.push(`${PRINT_FISCAL_IMAGE_BETWEEN_MESSAGE} Mueve ${names} en la pestaña Bloques.`);
  }
  const tooOpaque = (definition.sections ?? []).some(
    (section) =>
      section.enabled &&
      section.type === PRINT_IMAGE_SECTION_TYPE &&
      section.image?.mode === 'watermark' &&
      typeof section.image.opacity === 'number' &&
      section.image.opacity > PRINT_FISCAL_WATERMARK_MAX_OPACITY,
  );
  if (tooOpaque) {
    blockers.push(
      `En documentos fiscales la contramarca va con una opacidad máxima de ${PRINT_FISCAL_WATERMARK_MAX_OPACITY} %, para que el CUFE, el QR y los datos obligatorios se lean.`,
    );
  }
  return blockers;
}
