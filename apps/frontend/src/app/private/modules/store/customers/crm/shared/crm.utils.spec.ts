import { adLabel, formatRoas } from './crm.utils';

describe('CRM ads helpers (QUI-1216)', () => {
  it('labels an ad by headline or «Anuncio <source_id>»', () => {
    expect(adLabel({ headline: 'Black Friday', source_id: '123' })).toBe('Black Friday');
    expect(adLabel({ headline: null, source_id: '123' })).toBe('Anuncio 123');
    expect(adLabel({ headline: '  ', source_id: '123' })).toBe('Anuncio 123');
  });

  it('formats roas as «3,25x» and shows a dash for no data, never 0', () => {
    expect(formatRoas('3.25')).toBe('3,25x');
    expect(formatRoas(null)).toBe('—');
    expect(formatRoas(undefined)).toBe('—');
    expect(formatRoas('0')).toBe('0,00x');
  });
});
