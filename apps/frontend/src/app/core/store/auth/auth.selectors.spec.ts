// Spec para el spec del backend: apps/backend/src/common/helpers/vat-responsibility.helper.spec.ts.
// Si este spec pasa y el backend no, hay divergencia.

import {
  resolveIsVatResponsible,
  selectFiscalStatus,
  selectIsModuleVisible,
  selectUserName,
  selectVisibleModules,
} from './auth.selectors';
import { resolveFiscalScope } from '../../models/fiscal-status.model';

describe('resolveIsVatResponsible (mirror del helper backend)', () => {
  describe('responsabilidad explícita (RUT casilla 53)', () => {
    it('O-48 ⇒ true', () => {
      expect(resolveIsVatResponsible({ tax_responsibilities: ['O-48'] })).toBe(true);
    });
    it('O-49 sin O-48 ⇒ false', () => {
      expect(resolveIsVatResponsible({ tax_responsibilities: ['O-49'] })).toBe(false);
    });
    it('O-48 coexiste con O-49 ⇒ O-48 gana', () => {
      expect(resolveIsVatResponsible({ tax_responsibilities: ['O-48', 'O-49'] })).toBe(true);
    });
  });
  describe('fallback por tax_regime', () => {
    it('COMUN + responsabilidades vacías ⇒ true', () => {
      expect(resolveIsVatResponsible({ tax_responsibilities: [], tax_regime: 'COMUN' })).toBe(true);
    });
    it('SIMPLIFICADO + responsabilidades vacías ⇒ false', () => {
      expect(resolveIsVatResponsible({ tax_responsibilities: [], tax_regime: 'SIMPLIFICADO' })).toBe(false);
    });
  });
  describe('rama indeterminada (fail-closed post-F4)', () => {
    it('sin responsabilidades y sin régimen ⇒ false', () => {
      expect(resolveIsVatResponsible({ tax_responsibilities: [] })).toBe(false);
    });
    it('fiscalData null ⇒ false', () => {
      expect(resolveIsVatResponsible(null)).toBe(false);
    });
    it('fiscalData undefined ⇒ false', () => {
      expect(resolveIsVatResponsible(undefined)).toBe(false);
    });
  });
});

// Regresión «Usuario #id» en Nueva tarea / Nueva oportunidad: el login trae
// snake_case y el selector solo leía camelCase, así que siempre daba null.
describe('selectUserName', () => {
  const name = (user: unknown) => selectUserName.projector(user);

  it('arma el nombre con first_name/last_name del login', () => {
    expect(name({ first_name: 'Rafael', last_name: 'Martínez' })).toBe('Rafael Martínez');
  });

  it('sigue leyendo camelCase de sesiones viejas', () => {
    expect(name({ firstName: 'Ana', lastName: null })).toBe('Ana');
  });

  it('sin nombres cae en name y luego en null', () => {
    expect(name({ name: 'Caja 1' })).toBe('Caja 1');
    expect(name({ first_name: '', last_name: null })).toBeNull();
    expect(name(null)).toBeNull();
  });
});

describe('resolveFiscalScope (DT-17, F3-R9)', () => {
  it('usa fiscal_scope cuando viene', () => {
    expect(resolveFiscalScope({ fiscal_scope: 'ORGANIZATION', operating_scope: 'STORE' })).toBe('ORGANIZATION');
    expect(resolveFiscalScope({ fiscal_scope: 'STORE', operating_scope: 'ORGANIZATION' })).toBe('STORE');
  });
  it('sin fiscal_scope cae a operating_scope', () => {
    expect(resolveFiscalScope({ operating_scope: 'ORGANIZATION' })).toBe('ORGANIZATION');
  });
  it('sin ninguno, MULTI_STORE_ORG es ORGANIZATION', () => {
    expect(resolveFiscalScope({ account_type: 'MULTI_STORE_ORG' })).toBe('ORGANIZATION');
  });
  it('sin ninguno ni cuenta multitienda (o sin organización) es STORE', () => {
    expect(resolveFiscalScope({ account_type: 'SINGLE_STORE' })).toBe('STORE');
    expect(resolveFiscalScope(null)).toBe('STORE');
  });
});

describe('selectVisibleModules / selectIsModuleVisible (F3-R1)', () => {
  const inactive = {
    invoicing: { state: 'INACTIVE' },
    accounting: { state: 'INACTIVE' },
    payroll: { state: 'INACTIVE' },
  };
  const state = (fiscalScope: 'STORE' | 'ORGANIZATION') =>
    ({
      auth: {
        user: {
          organizations: {
            fiscal_scope: fiscalScope,
            operating_scope: fiscalScope,
            organization_settings: { settings: { fiscal_status: inactive } },
          },
        },
        user_settings: {
          app_type: 'STORE_ADMIN',
          config: {
            panel_ui: {
              STORE_ADMIN: { pos: true, invoicing: true, accounting: true, payroll: true, taxes: true, reports: false },
            },
          },
        },
        store_settings: { fiscal_status: inactive },
      },
    }) as never;

  it('tienda STORE con las tres áreas INACTIVE: conserva las keys fiscales de su panel', () => {
    const keys = selectVisibleModules(state('STORE'));
    expect(keys).toEqual(['pos', 'invoicing', 'accounting', 'payroll', 'taxes']);
  });

  it('T3.6: «Ver Contabilidad» y «Ver nómina» de Reportes leen la key visible con áreas INACTIVE', () => {
    expect(selectIsModuleVisible('accounting')(state('STORE'))).toBe(true);
    expect(selectIsModuleVisible('payroll')(state('STORE'))).toBe(true);
    // panel_ui sigue mandando.
    expect(selectIsModuleVisible('reports')(state('STORE'))).toBe(false);
  });

  it('tienda bajo ORGANIZATION: el estado fiscal de la organización sigue restando (temporal hasta F3b)', () => {
    expect(selectFiscalStatus(state('ORGANIZATION'))).toEqual(inactive as never);
    expect(selectVisibleModules(state('ORGANIZATION'))).toEqual(['pos', 'taxes']);
    expect(selectIsModuleVisible('accounting')(state('ORGANIZATION'))).toBe(false);
  });
});
