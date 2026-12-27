import type { invoice_resolutions } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import {
  type DianConfigurationType,
  defaultDocumentTypeFor,
  requirementsFor,
} from '../../fiscal-document-requirements';
import type { DianTestSetExecutor } from './dian-test-set-executor.interface';
import { invoiceTestSetExecutor } from './invoice-test-set.executor';

/**
 * Un ejecutor por tipo de configuración. Sin ejecutor, el set está bloqueado.
 * La nómina no va aquí: no usa resolución y tiene su propio envío
 * (`payroll/dian-test-set/payroll-test-set.service.ts`).
 */
export const DIAN_TEST_SET_EXECUTORS: Partial<
  Record<DianConfigurationType, DianTestSetExecutor>
> = {
  invoicing: invoiceTestSetExecutor,
};

type TestSetConfig = {
  id: number;
  configuration_type: DianConfigurationType;
};

/** Ejecutor del tipo de la configuración, o `DIAN_TEST_SET_011` si no existe. */
export function resolveTestSetExecutor(
  config: TestSetConfig,
): DianTestSetExecutor {
  const executor = DIAN_TEST_SET_EXECUTORS[config.configuration_type];
  if (executor) return executor;
  throw unavailable(config);
}

/** Notas crédito y débito retenidas: solo existen en el set de facturación. */
export function assertInvoiceTestSetConfig(config: TestSetConfig): void {
  if (config.configuration_type !== 'invoicing') throw unavailable(config);
}

/**
 * La numeración tiene que ser del documento del set Y de pruebas, aunque no se
 * haya usado nunca: un consecutivo real gastado no se recupera.
 */
export function assertTestSetNumbering(
  executor: DianTestSetExecutor,
  config_id: number,
  resolution: Pick<
    invoice_resolutions,
    | 'id'
    | 'document_type'
    | 'resolution_number'
    | 'prefix'
    | 'range_from'
    | 'range_to'
  >,
): void {
  const label = requirementsFor(executor.numbering_document_type).label;
  const wrong_type =
    resolution.document_type !== executor.numbering_document_type;
  if (!wrong_type && executor.isTestNumbering(resolution)) return;

  const reason = wrong_type
    ? `no es de «${label}»`
    : 'es numeración real, no de pruebas';
  throw new VendixHttpException(
    ErrorCodes.DIAN_TEST_SET_012,
    `La numeración ${resolution.prefix} (${resolution.range_from} a ${resolution.range_to}) ${reason}. ` +
      `Elige la numeración de pruebas de «${label}» que muestra el portal de la DIAN. ` +
      'No se envió nada a la DIAN ni se gastó numeración.',
    {
      dian_configuration_id: config_id,
      resolution_id: resolution.id,
      reason: wrong_type ? 'document_type' : 'not_test_numbering',
      expected_document_type: executor.numbering_document_type,
    },
  );
}

function unavailable(config: TestSetConfig): VendixHttpException {
  const { label } = requirementsFor(
    defaultDocumentTypeFor(config.configuration_type),
  );
  return new VendixHttpException(
    ErrorCodes.DIAN_TEST_SET_011,
    (config.configuration_type === 'payroll'
      ? // Own flow, without a resolution: `PayrollTestSetService`.
        `El set de pruebas de «${label}» se envía desde su propia guía, no desde aquí. `
      : `Vendix todavía no puede enviar el set de pruebas de «${label}». `) +
      'No se envió nada a la DIAN ni se gastó numeración.',
    {
      dian_configuration_id: config.id,
      configuration_type: config.configuration_type,
    },
  );
}
