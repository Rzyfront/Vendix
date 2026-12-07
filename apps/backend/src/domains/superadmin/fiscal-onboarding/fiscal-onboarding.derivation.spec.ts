import {
  OnboardingConfigSnapshot,
  OnboardingResolutionSnapshot,
  daysSince,
  deriveFiscalOnboarding,
} from './fiscal-onboarding.derivation';

const NOW = new Date('2026-12-06T12:00:00Z');

function config(
  overrides: Partial<OnboardingConfigSnapshot> = {},
): OnboardingConfigSnapshot {
  return {
    configuration_type: 'invoicing',
    environment: 'test',
    enablement_status: 'not_started',
    has_certificate: false,
    certificate_expiry: null,
    created_at: new Date('2026-11-01T00:00:00Z'),
    ...overrides,
  };
}

function resolution(
  overrides: Partial<OnboardingResolutionSnapshot> = {},
): OnboardingResolutionSnapshot {
  return {
    prefix: 'FE',
    document_type: 'sales_invoice',
    is_active: true,
    valid_to: new Date('2027-12-31T00:00:00Z'),
    ...overrides,
  };
}

const VALID_CERT = {
  has_certificate: true,
  certificate_expiry: new Date('2027-06-01T00:00:00Z'),
};

describe('deriveFiscalOnboarding (QUI-1082)', () => {
  it('returns null when the tenant has no DIAN configuration', () => {
    expect(deriveFiscalOnboarding([], [], NOW)).toBeNull();
  });

  it('started: configuration without certificate', () => {
    const result = deriveFiscalOnboarding([config()], [], NOW);
    expect(result?.state).toBe('started');
    expect(result?.environment).toBe('test');
    expect(result?.started_at?.toISOString()).toBe('2026-11-01T00:00:00.000Z');
  });

  it('certificate_loaded: certificate in force, enablement not started', () => {
    expect(deriveFiscalOnboarding([config(VALID_CERT)], [], NOW)?.state).toBe(
      'certificate_loaded',
    );
  });

  it('testing and test_set_passed follow the DIAN enablement', () => {
    expect(
      deriveFiscalOnboarding(
        [config({ ...VALID_CERT, enablement_status: 'testing' })],
        [],
        NOW,
      )?.state,
    ).toBe('testing');
    expect(
      deriveFiscalOnboarding(
        [config({ ...VALID_CERT, enablement_status: 'test_set_passed' })],
        [],
        NOW,
      )?.state,
    ).toBe('test_set_passed');
  });

  it('enabled without a production resolution; the SETP test-set one does not count', () => {
    const result = deriveFiscalOnboarding(
      [
        config({
          ...VALID_CERT,
          enablement_status: 'enabled',
          environment: 'production',
        }),
      ],
      [resolution({ prefix: 'SETP' })],
      NOW,
    );
    expect(result?.state).toBe('enabled');
    expect(result?.environment).toBe('production');
    expect(result?.has_production_resolution).toBe(false);
  });

  it('operating: enabled with an active, in-force production resolution', () => {
    const result = deriveFiscalOnboarding(
      [
        config({
          ...VALID_CERT,
          enablement_status: 'enabled',
          environment: 'production',
        }),
      ],
      [resolution()],
      NOW,
    );
    expect(result?.state).toBe('operating');
    expect(result?.has_production_resolution).toBe(true);
  });

  it('an expired production resolution does not make it operating', () => {
    const result = deriveFiscalOnboarding(
      [config({ ...VALID_CERT, enablement_status: 'enabled' })],
      [resolution({ valid_to: new Date('2026-01-01T00:00:00Z') })],
      NOW,
    );
    expect(result?.state).toBe('enabled');
  });

  it('attention: expired certificate, suspended or expired enablement', () => {
    const expiredCert = deriveFiscalOnboarding(
      [
        config({
          has_certificate: true,
          certificate_expiry: new Date('2026-12-01T00:00:00Z'),
          enablement_status: 'enabled',
        }),
      ],
      [resolution()],
      NOW,
    );
    expect(expiredCert?.state).toBe('attention');
    expect(expiredCert?.attention_reason).toBe('Certificado de firma vencido');

    expect(
      deriveFiscalOnboarding(
        [config({ ...VALID_CERT, enablement_status: 'suspended' })],
        [],
        NOW,
      )?.attention_reason,
    ).toBe('Habilitación DIAN suspendida');
    expect(
      deriveFiscalOnboarding(
        [config({ ...VALID_CERT, enablement_status: 'expired' })],
        [],
        NOW,
      )?.state,
    ).toBe('attention');
  });

  it('the invoicing configuration furthest along leads; other types only date the start', () => {
    const result = deriveFiscalOnboarding(
      [
        config({
          configuration_type: 'payroll',
          enablement_status: 'enabled',
          created_at: new Date('2026-09-01T00:00:00Z'),
        }),
        config({ ...VALID_CERT, enablement_status: 'testing' }),
        config(),
      ],
      [],
      NOW,
    );
    expect(result?.state).toBe('testing');
    expect(result?.started_at?.toISOString()).toBe('2026-09-01T00:00:00.000Z');
  });
});

describe('daysSince', () => {
  it('counts whole days and never goes negative', () => {
    expect(daysSince(new Date('2026-11-06T12:00:00Z'), NOW)).toBe(30);
    expect(daysSince(new Date('2027-01-01T00:00:00Z'), NOW)).toBe(0);
    expect(daysSince(null, NOW)).toBe(0);
  });
});
