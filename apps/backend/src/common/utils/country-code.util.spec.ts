import { countryCodeOf } from './country-code.util';

describe('countryCodeOf', () => {
  it.each([
    ['Colombia', 'CO'],
    [' COLOMBIA ', 'CO'],
    ['México', 'MX'],
    ['mexico', 'MX'],
    ['Ecuador', 'EC'],
    ['Estados Unidos', 'US'],
    ['EE. UU.', 'US'],
    ['Alemania', 'DE'],
    ['Birmania', 'MM'],
    ['Reino Unido', 'GB'],
    ['Francia', 'FR'],
    ['co', 'CO'],
    ['COL', 'COL'],
  ])('«%s» → %s', (written, code) => expect(countryCodeOf(written)).toBe(code));

  it.each(['', '  ', 'Macondo', '57', null, undefined])('«%s» no es un país', (written) => expect(countryCodeOf(written)).toBeNull());
});
