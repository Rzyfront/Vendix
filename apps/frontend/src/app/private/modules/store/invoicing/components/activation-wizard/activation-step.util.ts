import type {
  FiscalReadinessAxis,
  FiscalReadinessResponse,
} from '../../../../../../shared/components/dian/fiscal-readiness.interface';
import { isHabilitationNumbering } from '../../../../../../shared/utils/habilitation-numbering.util';
import type { DianConfig } from '../../interfaces/invoice.interface';
import {
  ACTIVATION_STEPS,
  type ActivationOverallState,
  type ActivationSnapshot,
  type ActivationStepId,
} from './activation-wizard.model';

/** Certificado presente y, si se conoce el vencimiento, todavía vigente. */
export function hasValidCertificate(
  config: DianConfig | null,
  now: Date = new Date(),
): boolean {
  if (!config) return false;
  const present =
    config.certificate_present ?? Boolean(config.certificate_s3_key);
  if (!present) return false;
  if (config.certificate_expiry) {
    const expiry = new Date(config.certificate_expiry).getTime();
    if (Number.isFinite(expiry) && expiry <= now.getTime()) return false;
  }
  return true;
}

/**
 * software_id + PIN + test_set_id. El backend nunca devuelve el PIN: lo
 * enmascara como '****' cuando existe y `null` cuando no
 * (`dian-config.service.ts`), por eso `software_pin_encrypted` truthy basta
 * como señal de presencia.
 */
export function hasSoftwareCredentials(config: DianConfig | null): boolean {
  if (!config) return false;
  return (
    Boolean(config.software_id?.trim()) &&
    Boolean(config.software_pin_encrypted) &&
    Boolean(config.test_set_id?.trim())
  );
}

export function testSetPassed(axis: FiscalReadinessAxis | null): boolean {
  const status = axis?.enablement_status;
  return status === 'test_set_passed' || status === 'enabled';
}

/** Resolución de factura de venta activa, vigente y que no sea de habilitación. */
export function hasProductionResolution(
  axis: FiscalReadinessAxis | null,
  now: Date = new Date(),
): boolean {
  if (!axis) return false;
  return axis.resolutions.some((r) => {
    if (r.document_type !== 'sales_invoice' || !r.is_active) return false;
    const validTo = new Date(r.valid_to).getTime();
    if (!Number.isFinite(validTo) || validTo <= now.getTime()) return false;
    return !isHabilitationNumbering({
      resolution_number: r.resolution_number,
      range_from: r.range_from,
      range_to: r.range_to,
    });
  });
}

export function isProductionActive(axis: FiscalReadinessAxis | null): boolean {
  return (
    axis?.environment === 'production' && axis?.enablement_status === 'enabled'
  );
}

export function nextActivationStep(
  snapshot: ActivationSnapshot,
  now: Date = new Date(),
): ActivationStepId {
  if (!snapshot.legalDataComplete) return 'company';
  if (!snapshot.config || !hasSoftwareCredentials(snapshot.config)) {
    return 'software';
  }
  if (!hasValidCertificate(snapshot.config, now)) return 'certificate';
  if (!testSetPassed(snapshot.axis)) return 'testing';
  if (!hasProductionResolution(snapshot.axis, now)) return 'production_ranges';
  return 'promote';
}

export function activationOverallState(
  snapshot: ActivationSnapshot,
): ActivationOverallState {
  return isProductionActive(snapshot.axis) ? 'completed' : 'in_progress';
}

function stepIndex(step: ActivationStepId): number {
  return ACTIVATION_STEPS.findIndex((s) => s.id === step);
}

export function isStepCompleted(
  step: ActivationStepId,
  snapshot: ActivationSnapshot,
  now: Date = new Date(),
): boolean {
  if (activationOverallState(snapshot) === 'completed') return true;
  return stepIndex(step) < stepIndex(nextActivationStep(snapshot, now));
}

/**
 * F5-R14: cualquier paso es accesible. Nada de lo que falta frena la
 * navegación: lo incompleto se marca «Con pendientes» y se lista.
 */
export function canEnterStep(
  step: ActivationStepId,
  _snapshot?: ActivationSnapshot,
  _now: Date = new Date(),
): boolean {
  return stepIndex(step) >= 0;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * F5-R14: lo que falta en un paso, en palabras de la persona. Se DERIVA del
 * estado del backend (Regla 7: ningún progreso paralelo ni persistido); no
 * bloquea nada. Vacío = el paso no tiene pendientes.
 */
export function activationStepPending(
  step: ActivationStepId,
  snapshot: ActivationSnapshot,
  now: Date = new Date(),
): string[] {
  const { config, axis } = snapshot;
  switch (step) {
    case 'company':
      return snapshot.legalDataComplete
        ? []
        : ['Faltan los datos de la empresa que factura'];
    case 'software': {
      const pending: string[] = [];
      const softwareId = config?.software_id?.trim() ?? '';
      if (!softwareId) pending.push('Falta el Software ID');
      else if (!UUID_PATTERN.test(softwareId)) {
        pending.push('Software ID: no tiene formato válido');
      }
      if (!config?.software_pin_encrypted) pending.push('Falta el PIN');
      const testSetId = config?.test_set_id?.trim() ?? '';
      if (!testSetId) pending.push('Falta el Test Set ID');
      else if (!UUID_PATTERN.test(testSetId)) {
        pending.push('Test Set ID: no tiene formato válido');
      }
      return pending;
    }
    case 'certificate': {
      if (!hasValidCertificate(config, now)) {
        const present =
          config?.certificate_present ?? Boolean(config?.certificate_s3_key);
        return [
          present
            ? 'El certificado digital está vencido'
            : 'Falta el certificado digital',
        ];
      }
      return [];
    }
    case 'testing':
      return testSetPassed(axis) ? [] : ['El set de pruebas aún no está aprobado'];
    case 'production_ranges':
      return hasProductionResolution(axis, now)
        ? []
        : ['Falta una resolución de facturación vigente para producción'];
    case 'promote':
      return isProductionActive(axis)
        ? []
        : ['La facturación electrónica aún no está en producción'];
  }
}

export function isStepPending(
  step: ActivationStepId,
  snapshot: ActivationSnapshot,
  now: Date = new Date(),
): boolean {
  return activationStepPending(step, snapshot, now).length > 0;
}

/** El eje de factura de venta es la habilitación invoicing. */
export function selectSalesInvoiceAxis(
  response: FiscalReadinessResponse | null,
): FiscalReadinessAxis | null {
  return (
    response?.axes.find((a) => a.configuration_type === 'invoicing') ?? null
  );
}

/**
 * Paso del asistente que resuelve un check del checklist de producción.
 * `null` cuando el check no tiene un paso propio.
 */
export function stepForReadinessCheck(key: string): ActivationStepId | null {
  if (key === 'software_id' || key === 'software_pin' || key === 'test_set_id') {
    return 'software';
  }
  if (key.startsWith('certificate_')) return 'certificate';
  if (
    key === 'test_set_evidence' ||
    key === 'enablement_evidence' ||
    key.startsWith('test_set_')
  ) {
    return 'testing';
  }
  if (key === 'production_resolution') return 'production_ranges';
  if (key === 'environment' || key === 'enablement_status') return 'promote';
  return null;
}
