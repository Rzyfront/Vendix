import {
  colombiaToday,
  describeFile,
  describeTaxRate,
  describeValidity,
  formatFraction,
  percentToFraction,
} from './official-fiscal.model';

describe('tabla oficial fiscal: textos y unidades (QUI-1208)', () => {
  it('exento y excluido se leen distinto', () => {
    const base = { tax_type: 'iva' as const, detail: null };
    expect(describeTaxRate({ ...base, treatment: 'exento', rate: 0 })).toBe('Exento (IVA 0 %)');
    expect(describeTaxRate({ ...base, treatment: 'excluido', rate: null })).toBe('Excluido de IVA');
    expect(describeTaxRate({ ...base, treatment: 'gravado', rate: 0.05 })).toBe('IVA 5 %');
    expect(
      describeTaxRate({ tax_type: 'inc', detail: null, treatment: 'gravado', rate: 0.08 }),
    ).toBe('Consumo 8 %');
  });

  it('3,5 % viaja como 0.035 exacto y vuelve igual', () => {
    expect(percentToFraction(3.5)).toBe(0.035);
    expect(formatFraction(0.035)).toBe('3,5 %');
    expect(formatFraction(0.001)).toBe('0,1 %');
  });

  it('el año cambia a medianoche de Colombia', () => {
    expect(colombiaToday(new Date('2027-01-01T04:59:59Z'))).toBe('2026-12-31');
    expect(colombiaToday(new Date('2027-01-01T05:00:00Z'))).toBe('2027-01-01');
  });

  it('describe la vigencia y el archivo de un documento', () => {
    expect(describeValidity({ valid_from: '2026-01-01T00:00:00.000Z', valid_until: null })).toBe(
      'Desde 1/1/2026',
    );
    expect(describeValidity({ valid_from: null, valid_until: null })).toBe('Sin fecha límite');
    expect(describeFile({ file_name: 'tabla.pdf', size_bytes: 1.5 * 1024 * 1024 })).toBe('PDF · 1,5 MB');
  });
});
