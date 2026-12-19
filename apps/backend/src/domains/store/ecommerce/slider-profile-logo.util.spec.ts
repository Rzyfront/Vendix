import { normalizeSliderProfileLogo } from './slider-profile-logo.util';

describe('normalizeSliderProfileLogo (QUI-1310)', () => {
  it('keeps a valid configuration as is', () => {
    expect(
      normalizeSliderProfileLogo({ enabled: true, shape: 'rounded', position: 'right' }),
    ).toEqual({ enabled: true, shape: 'rounded', position: 'right' });
  });

  it('is off unless enabled is exactly true', () => {
    expect(normalizeSliderProfileLogo({})).toEqual({
      enabled: false,
      shape: 'circle',
      position: 'left',
    });
    expect(normalizeSliderProfileLogo({ enabled: 'true' })?.enabled).toBe(false);
    expect(normalizeSliderProfileLogo({ enabled: 1 })?.enabled).toBe(false);
  });

  it('falls back to circle and left for unknown shape or position', () => {
    expect(
      normalizeSliderProfileLogo({ enabled: true, shape: 'square', position: 'center' }),
    ).toEqual({ enabled: true, shape: 'circle', position: 'left' });
  });

  it('drops extra keys', () => {
    expect(
      normalizeSliderProfileLogo({ enabled: true, size: 400, url: 'x' }),
    ).toEqual({ enabled: true, shape: 'circle', position: 'left' });
  });

  it('returns undefined when there is no object to save', () => {
    expect(normalizeSliderProfileLogo(undefined)).toBeUndefined();
    expect(normalizeSliderProfileLogo(null)).toBeUndefined();
    expect(normalizeSliderProfileLogo('on')).toBeUndefined();
    expect(normalizeSliderProfileLogo([true])).toBeUndefined();
  });
});
