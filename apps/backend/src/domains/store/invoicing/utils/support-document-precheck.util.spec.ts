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
    ).toEqual({
      detail:
        'el número final guardado es 5000 y la DIAN tiene 1000; la fecha de vencimiento guardada es 2027-01-01 y la DIAN tiene 2026-12-31',
      fix: 'Corrígela en Resoluciones y vuelve a enviar.',
    });
    expect(
      describeNumberingMismatch(control, [range({ resolution_number: '999' })]),
    ).toMatchObject({
      detail: expect.stringContaining('la DIAN tiene 999'),
      fix: expect.stringContaining('Si no te deja cambiarlo'),
    });
  });

  it('el número inicial ya no se edita: manda a crear otra resolución', () => {
    const mismatch = describeNumberingMismatch(control, [
      range({ range_from: 100, range_to: 1000 }),
    ]);
    expect(mismatch?.detail).toContain('el número inicial guardado es 1');
    expect(mismatch?.fix).toContain('crea la resolución correcta');
    expect(mismatch?.fix).not.toContain('Corrígela');
  });

  it('la misma resolución con otro prefijo es una diferencia (DSAB10b)', () => {
    expect(
      describeNumberingMismatch(control, [range({ prefix: 'DSE' })]),
    ).toEqual({
      detail: 'el prefijo guardado es DS y la DIAN tiene DSE',
      fix: expect.stringContaining('crea la resolución correcta'),
    });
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
