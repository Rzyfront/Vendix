import {
  describeNumberingMismatch,
  isResidentSupportSeller,
} from './support-document-precheck.util';

describe('comprobaciones previas del documento soporte (QUI-1549)', () => {
  const control = {
    invoice_authorization: '18764000001234',
    authorization_start_date: '2026-01-01',
    authorization_end_date: '2027-01-01',
    prefix: 'DS',
    range_from: '1',
    range_to: '5000',
  };
  const range = (over = {}) => ({
    resolution_number: '18764000001234',
    prefix: 'DS',
    range_from: 1,
    range_to: 5000,
    valid_from: '2026-01-01T00:00:00.000Z',
    valid_to: '2027-01-01T00:00:00.000Z',
    resolution_date: null,
    technical_key: null,
    ...over,
  });

  it('coincide, aunque haya otra autorización vieja con el mismo prefijo', () => {
    expect(describeNumberingMismatch(control, [range()])).toBeNull();
    expect(
      describeNumberingMismatch(control, [
        range({ resolution_number: '1', range_to: 10 }),
        range(),
      ]),
    ).toBeNull();
  });

  it('dice cada dato distinto', () => {
    expect(
      describeNumberingMismatch(control, [
        range({ range_to: 1000, valid_to: '2026-12-31T00:00:00.000Z' }),
      ]),
    ).toBe(
      'el número final guardado es 5000 y la DIAN tiene 1000; la fecha de vencimiento guardada es 2027-01-01 y la DIAN tiene 2026-12-31',
    );
    expect(
      describeNumberingMismatch(control, [range({ resolution_number: '999' })]),
    ).toContain('la DIAN tiene 999');
  });

  it('la misma resolución con otro prefijo es una diferencia (DSAB10b)', () => {
    expect(describeNumberingMismatch(control, [range({ prefix: 'DSE' })])).toBe(
      'el prefijo guardado es DS y la DIAN tiene DSE',
    );
  });

  it('sin datos de la DIAN que lo contradigan no bloquea', () => {
    expect(describeNumberingMismatch(control, [])).toBeNull();
    expect(
      describeNumberingMismatch(control, [
        range({ prefix: 'FE', resolution_number: '999' }),
      ]),
    ).toBeNull();
    expect(
      describeNumberingMismatch(control, [range({ range_to: null })]),
    ).toBeNull();
  });

  it('distingue al residente por su documento', () => {
    expect(isResidentSupportSeller({ document_type: 'NIT' })).toBe(true);
    expect(isResidentSupportSeller({ document_type: '31' })).toBe(true);
    expect(isResidentSupportSeller({ document_type: '41' })).toBe(false);
    expect(isResidentSupportSeller({ document_type: 'CE' })).toBe(false);
  });
});
