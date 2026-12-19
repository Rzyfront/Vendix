import {
  normalizeSliderProfileLogo,
  sanitizeSliderProfileLogo,
} from './slider-profile-logo.util';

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

describe('sanitizeSliderProfileLogo (QUI-1310)', () => {
  it('normalizes an object before saving', () => {
    const slider: Record<string, unknown> = {
      enable: true,
      profile_logo: { enabled: true, shape: 'square', extra: 1 },
    };
    sanitizeSliderProfileLogo(slider);
    expect(slider).toEqual({
      enable: true,
      profile_logo: { enabled: true, shape: 'circle', position: 'left' },
    });
  });

  it.each(['on', [true], 1, true, null, undefined])(
    'removes a profile_logo that is not an object (%p) instead of saving it raw',
    (value) => {
      const slider: Record<string, unknown> = {
        enable: true,
        profile_logo: value,
      };
      sanitizeSliderProfileLogo(slider);
      expect('profile_logo' in slider).toBe(false);
      expect(slider).toEqual({ enable: true });
    },
  );

  it('leaves the slider untouched when profile_logo is not sent', () => {
    const slider: Record<string, unknown> = { enable: false, photos: [] };
    sanitizeSliderProfileLogo(slider);
    expect(slider).toEqual({ enable: false, photos: [] });
  });
});
