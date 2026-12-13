import { adLabel, formatRoas, isInvalidAmount, parseInvestmentInput, safeAdUrl } from './crm.utils';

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

  it('links an ad only through an http(s) URL', () => {
    expect(safeAdUrl('https://fb.me/x')).toBe('https://fb.me/x');
    expect(safeAdUrl('http://fb.me/x')).toBe('http://fb.me/x');
    expect(safeAdUrl('javascript:alert(1)')).toBeNull();
    expect(safeAdUrl('data:text/html,hola')).toBeNull();
    expect(safeAdUrl('fb.me/x')).toBeNull();
    expect(safeAdUrl(null)).toBeNull();
  });

  it('tells an empty investment (no investment) from an invalid one (never saved)', () => {
    expect(parseInvestmentInput('')).toBeNull();
    expect(parseInvestmentInput(null)).toBeNull();
    expect(parseInvestmentInput('250000')).toBe(250000);
    expect(parseInvestmentInput(0)).toBe(0);
    expect(isInvalidAmount(parseInvestmentInput(-5))).toBeTrue();
    expect(isInvalidAmount(parseInvestmentInput('abc'))).toBeTrue();
    expect(isInvalidAmount(parseInvestmentInput(''))).toBeFalse();
  });
});
