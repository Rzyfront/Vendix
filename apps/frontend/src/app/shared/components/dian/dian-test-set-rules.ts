import { isWithinHabilitationRange } from '../../utils/habilitation-numbering.util';
import {
  defaultDocumentTypeFor,
  requirementsFor,
  type DianConfigurationType,
  type FiscalDocumentType,
} from './fiscal-document-requirements';

/** Lo mínimo para saber si una numeración sirve para el set de pruebas. */
export interface TestSetNumberingRow {
  id: number;
  document_type?: string | null;
  prefix?: string | null;
  resolution_number?: string | null;
  range_from: number;
  range_to: number;
  is_test_numbering?: boolean;
}

interface DianTestSetRule {
  numberingDocumentType: FiscalDocumentType;
  isTestNumbering(row: TestSetNumberingRow): boolean;
}

/**
 * Tipos de configuración cuyo set de pruebas ya existe en Vendix. Espejo de
 * `DIAN_TEST_SET_EXECUTORS` del backend, que es quien manda: agregar aquí un
 * tipo sin su ejecutor solo cambia la pantalla, el servidor lo sigue rechazando.
 */
const DIAN_TEST_SET_RULES: Partial<
  Record<DianConfigurationType, DianTestSetRule>
> = {
  invoicing: {
    numberingDocumentType: 'sales_invoice',
    isTestNumbering: isWithinHabilitationRange,
  },
  support_document: {
    numberingDocumentType: 'support_document',
    // Cada empresa recibe su rango de pruebas en el portal: decide la marca.
    isTestNumbering: (row) => row.is_test_numbering === true,
  },
};

/** Por qué no se puede enviar el set de este tipo; `null` si sí se puede. */
export function testSetBlockedReason(
  type: DianConfigurationType,
): string | null {
  if (DIAN_TEST_SET_RULES[type]) return null;
  const { label } = requirementsFor(defaultDocumentTypeFor(type));
  // La nómina no usa resolución: su set vive en `app-dian-payroll-enablement`.
  if (type === 'payroll') {
    return `El set de pruebas de «${label}» se envía desde su propia guía, en la configuración DIAN de la nómina. Desde aquí no se envía nada.`;
  }
  return `Vendix todavía no puede enviar el set de pruebas de «${label}». Mientras tanto no se envía nada a la DIAN ni se gasta tu numeración.`;
}

/** Solo numeraciones de pruebas del documento de este set. */
export function testSetNumberings<T extends TestSetNumberingRow>(
  type: DianConfigurationType,
  rows: readonly T[],
): T[] {
  const rule = DIAN_TEST_SET_RULES[type];
  if (!rule) return [];
  return rows.filter(
    (row) =>
      // Las filas viejas sin tipo son facturas de venta.
      (row.document_type ?? 'sales_invoice') === rule.numberingDocumentType &&
      rule.isTestNumbering(row),
  );
}

export function testSetNumberingMissingMessage(
  type: DianConfigurationType,
): string {
  const { label } = requirementsFor(defaultDocumentTypeFor(type));
  return `No hay numeración de pruebas de «${label}». Regístrala con los datos de prueba que muestra el portal de la DIAN: el set nunca usa tu numeración real.`;
}
