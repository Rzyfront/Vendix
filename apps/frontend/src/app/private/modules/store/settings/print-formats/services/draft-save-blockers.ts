import {
  PrintFormatDefinition,
  PrintFormatType,
} from '../../../../../../core/models/print-formats.model';

/**
 * QUI-1199 (E-P6, E-P8): reglas que el backend exige al guardar un formato y
 * que el editor comprueba antes de enviar, para explicar en español por qué
 * no se puede guardar en lugar de devolver un 422 genérico. Espejo de
 * `PF/schemas/ajv-instance.ts` (columnas suman 100) y de
 * `PF/services/print-fiscal-validator.service.ts#assertSaveCompliance`
 * (leyenda no fiscal del ticket POS).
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
  return blockers;
}
