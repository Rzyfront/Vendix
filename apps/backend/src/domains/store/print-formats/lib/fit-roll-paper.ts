import { PAPER_DEFINITIONS } from '../print-templates/paper-definitions';
import { PrintFormatDefinition } from '../interfaces/print-format.interface';

/**
 * Vendix Print: la misma plantilla en un rollo más angosto que el suyo (barra
 * de 58 mm con plantilla de 80 mm). Solo achica: una hoja angosta en un rollo
 * ancho sale completa, al revés se corta. El ancho imprimible guardado era del
 * papel anterior, así que se usa el del rollo nuevo. Si la plantilla no es de
 * rollo, ya cabe o el ancho no es un rollo conocido, devuelve la misma.
 */
export function fitRollPaper(
  definition: PrintFormatDefinition,
  rollWidthMm: number | undefined,
): PrintFormatDefinition {
  const { paper } = definition;
  if (!rollWidthMm || !paper.is_roll) return definition;
  const current =
    PAPER_DEFINITIONS[paper.format as keyof typeof PAPER_DEFINITIONS]?.width_mm ?? paper.width_mm;
  const roll = Object.values(PAPER_DEFINITIONS).find(
    (d) => d.is_roll && d.width_mm === rollWidthMm,
  );
  if (!roll || current <= rollWidthMm) return definition;
  const { printable_width_mm: _saved, ...rest } = paper;
  return {
    ...definition,
    paper: { ...rest, format: roll.code, width_mm: roll.width_mm } as PrintFormatDefinition['paper'],
  };
}
