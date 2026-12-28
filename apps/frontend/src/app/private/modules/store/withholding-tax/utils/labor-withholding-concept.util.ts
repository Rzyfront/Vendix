/**
 * El concepto de salarios es solo de nómina: el motor nunca lo usa en compras ni
 * en ventas. Espejo de `isLaborWithholdingConcept` del servidor, que es quien manda.
 */
const LABOR_CODE = 'RTE_SALARIOS';
const LABOR_NAME = 'salarios y pagos laborales';

export function isLaborWithholdingConcept(concept: {
  code: string;
  name?: string | null;
}): boolean {
  const name = (concept.name ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
  return concept.code === LABOR_CODE || name === LABOR_NAME;
}
