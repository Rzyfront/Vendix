import {
  deriveCounterpartyType,
  isSimpleRegime,
} from './withholding-classification.util';

describe('withholding-classification.util (RQ5.10)', () => {
  it('SIMPLIFICADO (not VAT responsible) is NOT the SIMPLE regime: income withholding applies (art. 437 par. 3 ET)', () => {
    expect(deriveCounterpartyType('SIMPLIFICADO', 'JURIDICA')).toBe('any');
    expect(deriveCounterpartyType('SIMPLIFICADO', 'NATURAL')).toBe(
      'persona_natural',
    );
    expect(isSimpleRegime('SIMPLIFICADO')).toBe(false);
  });

  it('SIMPLE / RST taxpayers stay classified as regimen_simple (art. 911 ET)', () => {
    for (const regime of ['SIMPLE', 'rst', 'Régimen Simple', 'REGIMEN_SIMPLE']) {
      expect(deriveCounterpartyType(regime, 'JURIDICA')).toBe(
        'regimen_simple',
      );
      expect(isSimpleRegime(regime)).toBe(true);
    }
  });

  it('gran contribuyente is unchanged and keeps precedence', () => {
    expect(deriveCounterpartyType('GRAN_CONTRIBUYENTE', 'NATURAL')).toBe(
      'gran_contribuyente',
    );
    expect(deriveCounterpartyType('Gran Contribuyente', null)).toBe(
      'gran_contribuyente',
    );
  });
});
