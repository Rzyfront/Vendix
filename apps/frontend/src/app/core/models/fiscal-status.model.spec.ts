import {
  FISCAL_STEP_LABELS,
  isFiscalSetupComplete,
  type FiscalArea,
  type FiscalAreaStatus,
  type FiscalDetectorSignals,
  type FiscalStatusBlock,
  type FiscalStatusState,
} from './fiscal-status.model';

function area(state: FiscalStatusState, signals: FiscalDetectorSignals = {}): FiscalAreaStatus {
  return {
    state,
    wizard: {
      selected_areas: [],
      step_sequence: [],
      current_step: null,
      completed_steps: [],
      step_refs: {},
      step_data: {},
      started_at: null,
      updated_at: null,
    },
    detector_signals: signals,
    locked_reasons: [],
    activated_at: null,
    locked_at: null,
    updated_at: null,
  };
}

function block(seed: Partial<Record<FiscalArea, FiscalAreaStatus>>): FiscalStatusBlock {
  return {
    invoicing: seed.invoicing ?? area('INACTIVE'),
    accounting: seed.accounting ?? area('INACTIVE'),
    payroll: seed.payroll ?? area('INACTIVE'),
  };
}

describe('isFiscalSetupComplete (C6)', () => {
  it('null o sin cargar: no está completa', () => {
    expect(isFiscalSetupComplete(null)).toBeFalse();
    expect(isFiscalSetupComplete(undefined)).toBeFalse();
  });

  it('todo INACTIVE sin señales: no está completa (no hay área activa)', () => {
    expect(isFiscalSetupComplete(block({}))).toBeFalse();
  });

  it('un área ACTIVE y el resto INACTIVE sin señales: completa', () => {
    expect(isFiscalSetupComplete(block({ invoicing: area('ACTIVE') }))).toBeTrue();
  });

  it('LOCKED cuenta como activa', () => {
    expect(isFiscalSetupComplete(block({ accounting: area('LOCKED') }))).toBeTrue();
  });

  it('cualquier área WIP: no está completa', () => {
    expect(
      isFiscalSetupComplete(block({ invoicing: area('ACTIVE'), accounting: area('WIP') })),
    ).toBeFalse();
  });

  it('un área INACTIVE con señal pendiente: no está completa', () => {
    expect(
      isFiscalSetupComplete(
        block({ invoicing: area('ACTIVE'), payroll: area('INACTIVE', { active_employees: true }) }),
      ),
    ).toBeFalse();
    expect(
      isFiscalSetupComplete(
        block({ accounting: area('ACTIVE'), invoicing: area('INACTIVE', { legal_person: true }) }),
      ),
    ).toBeFalse();
  });

  it('todo activo: completa', () => {
    expect(
      isFiscalSetupComplete(
        block({ invoicing: area('ACTIVE'), accounting: area('LOCKED'), payroll: area('ACTIVE') }),
      ),
    ).toBeTrue();
  });
});

describe('FISCAL_STEP_LABELS (C4 fila 21)', () => {
  it('pasos sin jerga', () => {
    expect(FISCAL_STEP_LABELS.puc).toBe('Catálogo de cuentas');
    expect(FISCAL_STEP_LABELS.accounting_mappings).toBe('Cuentas automáticas');
    expect(FISCAL_STEP_LABELS.default_taxes).toBe('Impuestos de venta');
    expect(FISCAL_STEP_LABELS.dian_config).toBe('Facturación electrónica');
    expect(FISCAL_STEP_LABELS.validation).toBe('Revisión final');
  });
});
