import { isWithinHabilitationRange } from '../habilitation-numbering.util';
import type { DianTestSetExecutor } from './dian-test-set-executor.interface';
import { assertOwnTestSetId } from './test-set-id.guard';

/** Set de facturación: facturas de venta, notas crédito y notas débito. */
export const invoiceTestSetExecutor: DianTestSetExecutor = {
  configuration_type: 'invoicing',
  numbering_document_type: 'sales_invoice',
  // Decide el RANGO y no el número de resolución: lo que se gasta son los
  // consecutivos, y un número de pruebas tecleado sobre un rango real no lo
  // convierte en rango de pruebas.
  isTestNumbering: isWithinHabilitationRange,
  assertConfig: assertOwnTestSetId,
  run: (run, tools) => tools.runInvoiceTestSet(run),
};
