import type {
  FiscalReadinessAxis,
  FiscalReadinessResolution,
  FiscalReadinessResponse,
} from '../../../../../../shared/components/dian/fiscal-readiness.interface';
import type { DianConfig } from '../../interfaces/invoice.interface';
import type { ActivationSnapshot } from './activation-wizard.model';
import {
  activationOverallState,
  activationStepPending,
  isStepPending,
  canEnterStep,
  hasValidCertificate,
  isStepCompleted,
  nextActivationStep,
  selectSalesInvoiceAxis,
  stepForReadinessCheck,
} from './activation-step.util';

const NOW = new Date('2026-06-01T12:00:00Z');

function config(over: Partial<DianConfig> = {}): DianConfig {
  return {
    id: 1,
    software_id: 'sw-1',
    software_pin_encrypted: '****',
    test_set_id: 'ts-1',
    certificate_s3_key: 'k.p12',
    certificate_expiry: '2027-01-01T00:00:00Z',
    environment: 'test',
    enablement_status: 'testing',
    ...over,
  } as DianConfig;
}

function resolution(
  over: Partial<FiscalReadinessResolution> = {},
): FiscalReadinessResolution {
  return {
    id: 1,
    document_type: 'sales_invoice',
    prefix: 'FE',
    range_from: 1,
    range_to: 5000,
    current_number: 1,
    valid_from: '2026-01-01',
    valid_to: '2028-01-01',
    is_active: true,
    technical_key_set: true,
    resolution_number: '18764000000001',
    ...over,
  };
}

const SETP = resolution({
  id: 2,
  prefix: 'SETP',
  range_from: 990000000,
  range_to: 995000000,
  resolution_number: '18760000001',
});

function axis(over: Partial<FiscalReadinessAxis> = {}): FiscalReadinessAxis {
  return {
    configuration_type: 'invoicing',
    label: 'Factura',
    config_id: 1,
    environment: 'test',
    enablement_status: 'testing',
    readiness: null,
    resolutions: [],
    ...over,
  };
}

function snap(over: Partial<ActivationSnapshot> = {}): ActivationSnapshot {
  return {
    legalDataComplete: true,
    axis: axis(),
    config: config(),
    ...over,
  };
}

describe('activation-step.util', () => {
  it('sin datos legales -> company', () => {
    expect(nextActivationStep(snap({ legalDataComplete: false }), NOW)).toBe('company');
  });

  it('sin config -> software', () => {
    expect(nextActivationStep(snap({ config: null }), NOW)).toBe('software');
  });

  it('config sin software_id -> software', () => {
    expect(nextActivationStep(snap({ config: config({ software_id: '' }) }), NOW)).toBe('software');
  });

  it('sin certificado -> certificate', () => {
    const c = config({ certificate_s3_key: null, certificate_present: false });
    expect(nextActivationStep(snap({ config: c }), NOW)).toBe('certificate');
  });

  it('certificado vencido -> certificate', () => {
    const c = config({ certificate_expiry: '2026-05-01T00:00:00Z' });
    expect(hasValidCertificate(c, NOW)).toBeFalse();
    expect(nextActivationStep(snap({ config: c }), NOW)).toBe('certificate');
  });

  it('not_started y testing -> testing', () => {
    for (const status of ['not_started', 'testing']) {
      expect(
        nextActivationStep(snap({ axis: axis({ enablement_status: status }) }), NOW),
      ).toBe('testing');
    }
  });

  it('test_set_passed solo con SETP -> production_ranges', () => {
    const s = snap({ axis: axis({ enablement_status: 'test_set_passed', resolutions: [SETP] }) });
    expect(nextActivationStep(s, NOW)).toBe('production_ranges');
  });

  it('resolución de producción vencida -> production_ranges', () => {
    const s = snap({
      axis: axis({
        enablement_status: 'test_set_passed',
        resolutions: [resolution({ valid_to: '2026-03-01' })],
      }),
    });
    expect(nextActivationStep(s, NOW)).toBe('production_ranges');
  });

  it('con resolución de producción -> promote', () => {
    const s = snap({
      axis: axis({ enablement_status: 'test_set_passed', resolutions: [SETP, resolution()] }),
    });
    expect(nextActivationStep(s, NOW)).toBe('promote');
    expect(activationOverallState(s)).toBe('in_progress');
  });

  it('production + enabled -> completed', () => {
    const s = snap({
      axis: axis({ environment: 'production', enablement_status: 'enabled', resolutions: [resolution()] }),
    });
    expect(activationOverallState(s)).toBe('completed');
    expect(isStepCompleted('promote', s, NOW)).toBeTrue();
  });

  it('F5-R14: canEnterStep deja entrar a cualquier paso, también hacia adelante', () => {
    const s = snap(); // paso actual: testing
    for (const step of ['company', 'software', 'certificate', 'testing', 'production_ranges', 'promote'] as const) {
      expect(canEnterStep(step, s, NOW)).withContext(step).toBeTrue();
    }
    // El progreso sigue derivado: lo anterior a «testing» está hecho, lo demás no.
    expect(isStepCompleted('certificate', s, NOW)).toBeTrue();
    expect(isStepCompleted('testing', s, NOW)).toBeFalse();
  });

  describe('F5-R14: pasos «Con pendientes»', () => {
    const UUID = '0b3e1b6a-8c1d-4f6e-9a3b-2f6f4c1d7e90';

    it('Software ID que no es UUID y PIN vacío son pendientes visibles', () => {
      const c = config({ software_id: 'sw-1', software_pin_encrypted: '', test_set_id: UUID });
      const pending = activationStepPending('software', snap({ config: c }), NOW);
      expect(pending).toContain('Software ID: no tiene formato válido');
      expect(pending).toContain('Falta el PIN');
      expect(isStepPending('software', snap({ config: c }), NOW)).toBeTrue();
    });

    it('software completo y con formato válido: sin pendientes', () => {
      const c = config({ software_id: UUID, software_pin_encrypted: '****', test_set_id: UUID });
      expect(activationStepPending('software', snap({ config: c }), NOW)).toEqual([]);
    });

    it('sin configuración: falta Software ID, PIN y Test Set ID', () => {
      expect(activationStepPending('software', snap({ config: null }), NOW)).toEqual([
        'Falta el Software ID',
        'Falta el PIN',
        'Falta el Test Set ID',
      ]);
    });

    it('certificado ausente o vencido y set sin aprobar son pendientes de su paso', () => {
      const none = config({ certificate_s3_key: null, certificate_present: false });
      expect(activationStepPending('certificate', snap({ config: none }), NOW)).toEqual([
        'Falta el certificado digital',
      ]);
      const expired = config({ certificate_expiry: '2026-05-01T00:00:00Z' });
      expect(activationStepPending('certificate', snap({ config: expired }), NOW)).toEqual([
        'El certificado digital está vencido',
      ]);
      expect(isStepPending('testing', snap(), NOW)).toBeTrue();
      expect(isStepPending('promote', snap(), NOW)).toBeTrue();
    });

    it('con todo en producción ningún paso queda pendiente', () => {
      const done = snap({
        config: config({ software_id: UUID, test_set_id: UUID }),
        axis: axis({ environment: 'production', enablement_status: 'enabled', resolutions: [resolution()] }),
      });
      for (const step of ['company', 'software', 'certificate', 'testing', 'production_ranges', 'promote'] as const) {
        expect(isStepPending(step, done, NOW)).withContext(step).toBeFalse();
      }
    });
  });

  it('selectSalesInvoiceAxis elige el eje invoicing', () => {
    const resp = {
      fiscal_scope: 'STORE',
      axes: [axis({ configuration_type: 'payroll' }), axis()],
    } as FiscalReadinessResponse;
    expect(selectSalesInvoiceAxis(resp)?.configuration_type).toBe('invoicing');
    expect(selectSalesInvoiceAxis(null)).toBeNull();
  });

  it('stepForReadinessCheck mapea cada check a su paso', () => {
    expect(stepForReadinessCheck('software_id')).toBe('software');
    expect(stepForReadinessCheck('software_pin')).toBe('software');
    expect(stepForReadinessCheck('test_set_id')).toBe('software');
    expect(stepForReadinessCheck('certificate_s3_key')).toBe('certificate');
    expect(stepForReadinessCheck('certificate_expiry')).toBe('certificate');
    expect(stepForReadinessCheck('test_set_evidence')).toBe('testing');
    expect(stepForReadinessCheck('enablement_evidence')).toBe('testing');
    expect(stepForReadinessCheck('test_set_other')).toBe('testing');
    expect(stepForReadinessCheck('production_resolution')).toBe('production_ranges');
    expect(stepForReadinessCheck('environment')).toBe('promote');
    expect(stepForReadinessCheck('enablement_status')).toBe('promote');
    expect(stepForReadinessCheck('accounting_entity_id')).toBeNull();
    expect(stepForReadinessCheck('')).toBeNull();
  });
});
