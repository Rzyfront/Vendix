/** Concepto de retefuente laboral sembrado por withholding-tax.seed.ts */
export const LABOR_WITHHOLDING_CONCEPT_CODE = 'RTE_SALARIOS';
/** Name the payroll notices ask for; a concept created by hand is recognized by it. */
export const LABOR_WITHHOLDING_CONCEPT_NAME = 'Salarios y pagos laborales';

const normalizeConceptName = (name: string | null | undefined) =>
  (name ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();

const EXPECTED_NAME = normalizeConceptName(LABOR_WITHHOLDING_CONCEPT_NAME);

export const hasLaborConceptName = (name: string | null | undefined) =>
  normalizeConceptName(name) === EXPECTED_NAME;

/** QUI-1417: the concept payroll books with (seeded, or created by hand). */
export const isLaborWithholdingConcept = (concept: {
  code: string;
  name?: string | null;
}) =>
  concept.code === LABOR_WITHHOLDING_CONCEPT_CODE ||
  hasLaborConceptName(concept.name);
