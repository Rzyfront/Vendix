/**
 * DIAN DSPNE (Documento Soporte de Pago de Nomina Electronica) constants.
 *
 * These codes are defined by DIAN resolution and map internal Vendix
 * domain values to the codes expected in the NominaIndividual XML.
 */

/** Maps internal contract type to DIAN TipoContrato code */
export const CONTRACT_TYPE_MAP: Record<string, string> = {
  indefinite: '2',
  fixed_term: '1',
  service: '3',
  apprentice: '4',
  obra_labor: '3',
};

/** Maps internal document type to DIAN TipoDocumento code */
export const DOCUMENT_TYPE_MAP: Record<string, string> = {
  CC: '13',
  CE: '22',
  NIT: '31',
  TI: '12',
  PP: '41',
  NIT_EXTRANJERIA: '22',
};

/** Maps internal worker type to DIAN TipoTrabajador code */
export const WORKER_TYPE_MAP: Record<string, string> = {
  employee: '01',
  domestic: '02',
  apprentice: '12',
};

/** Maps `payroll_runs.frequency` to the DIAN PeriodoNomina code */
export const PAYROLL_PERIOD_MAP: Record<string, string> = {
  weekly: '1',
  // «Quincenal» on screen: twice a month, not every fourteen days ('3').
  biweekly: '4',
  monthly: '5',
};

/** Maps internal payment method to DIAN Metodo code */
export const PAYMENT_METHOD_MAP: Record<string, string> = {
  cash: '10',
  bank_transfer: '47',
  check: '20',
};

/**
 * `InformacionGeneral/@Version`: literals of the annex (NIE022 / NIAE022).
 * The accent is part of the literal; the DIAN rejects the document without it.
 */
export const DSPNE_VERSION =
  'V1.0: Documento Soporte de Pago de Nómina Electrónica';
export const DSPNE_ADJUSTMENT_VERSION =
  'V1.0: Nota de Ajuste de Documento Soporte de Pago de Nómina Electrónica';

/** `InformacionGeneral/@EncripCUNE` (table 5.1.2.1). */
export const CUNE_ALGORITHM = 'CUNE-SHA384';

/** XML namespaces of the two payroll documents. */
export const NOMINA_NAMESPACE =
  'dian:gov:co:facturaelectronica:NominaIndividual';
export const NOMINA_ADJUSTMENT_NAMESPACE =
  'dian:gov:co:facturaelectronica:NominaIndividualDeAjuste';

/**
 * Prefixes of the payroll the store really pays. The DIAN test set may never
 * use them (nor `NEA`, the public API's), so a test number is recognizable.
 *
 * `NEVS` is Vendix's own, like `NCVS` in the notes: a payroll always keeps its
 * number, so with the common `NE` it could meet one that another program had
 * already sent for the same NIT, and that payment could never be declared.
 */
export const REAL_PAYROLL_PREFIX = 'NEVS';
export const REAL_ADJUSTMENT_PREFIX = 'NA';

/** TipoXML values */
export const TIPO_XML = {
  NOMINA_INDIVIDUAL: 102,
  NOMINA_INDIVIDUAL_AJUSTE: 103,
} as const;

/** Default country code for Colombia */
export const DEFAULT_COUNTRY_CODE = 'CO';

/** Default language code */
export const DEFAULT_LANGUAGE = 'es';

/** Default currency */
export const DEFAULT_CURRENCY = 'COP';
