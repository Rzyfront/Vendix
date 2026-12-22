import { TestBed } from '@angular/core/testing';
import { BrandingConfig } from '../models/tenant-config.interface';
import { ColorUtils } from '../utils/color.utils';
import { ThemeService } from './theme.service';

/**
 * QUI-1340: ThemeService decide el tono de los montos en color de marca y la letra
 * de los botones principales. La hoja global (styles.scss) está cargada en Karma.
 */
describe('ThemeService · tonos legibles (QUI-1340)', () => {
  const root = document.documentElement;
  const inline = (name: string) => root.style.getPropertyValue(name).trim();
  const computed = (name: string) => getComputedStyle(root).getPropertyValue(name).trim();

  const branding = (primary: string) =>
    ({
      logo: { url: '', alt: '' },
      colors: {
        primary,
        secondary: '#2F6F4E',
        accent: '#FFFFFF',
        background: '#F4F4F4',
        surface: '#FFFFFF',
        text: { primary: '#0F172A', secondary: '#94A3B8', muted: '#CBD5E1' },
      },
    }) as unknown as BrandingConfig;

  let service: ThemeService;
  let attributes: Array<[string, string | null]>;
  let style: string | null;
  let bodyStyle: string | null;
  let authState: string | null;

  beforeEach(() => {
    attributes = ['data-theme', 'data-theme-preset', 'data-ui-volume', 'data-ui-marketing'].map(
      (name) => [name, root.getAttribute(name)],
    );
    style = root.getAttribute('style');
    bodyStyle = document.body.getAttribute('style');
    authState = localStorage.getItem('vendix_auth_state');
    localStorage.removeItem('vendix_auth_state');
    root.removeAttribute('data-ui-volume');
    root.removeAttribute('data-ui-marketing');
    service = TestBed.inject(ThemeService);
  });

  afterEach(() => {
    const restore = (element: HTMLElement, name: string, value: string | null) =>
      value === null ? element.removeAttribute(name) : element.setAttribute(name, value);
    attributes.forEach(([name, value]) => restore(root, name, value));
    restore(root, 'style', style);
    restore(document.body, 'style', bodyStyle);
    if (authState !== null) localStorage.setItem('vendix_auth_state', authState);
  });

  for (const mode of ['light', 'dark'] as const) {
    for (const brand of ['#2ECC71', '#7ED7A5', '#FACC15', '#3B82F6', '#1E1B4B']) {
      it(`${mode}: los montos en ${brand} se leen en liso y sobre los tintes del cobro`, async () => {
        service.applyMode(mode, false);
        await service.applyBranding(branding(brand));

        const tone = inline('--readable-primary-text');
        const surface = computed('--color-surface');
        const backgrounds = [
          surface,
          computed('--color-background'),
          ColorUtils.mixColors(surface, computed('--color-primary'), 0.15),
          ColorUtils.mixColors(surface, computed('--color-success'), 0.15),
        ];
        for (const background of backgrounds) {
          expect(ColorUtils.contrastRatio(tone, background)).toBeGreaterThanOrEqual(4.5);
        }
      });

      it(`${mode}: la letra del botón en ${brand} se lee`, async () => {
        service.applyMode(mode, false);
        await service.applyBranding(branding(brand));

        expect(
          ColorUtils.contrastRatio(inline('--readable-on-primary'), computed('--color-primary')),
        ).toBeGreaterThanOrEqual(4.5);
      });
    }
  }

  it('no cambia el color de la tienda y conserva la letra blanca si ya se lee', async () => {
    service.applyMode('light', false);
    await service.applyBranding(branding('#1E1B4B'));

    expect(inline('--color-primary').toUpperCase()).toBe('#1E1B4B');
    expect(inline('--readable-primary-text').toUpperCase()).toBe('#1E1B4B');
    expect(inline('--readable-on-primary').toUpperCase()).toBe('#FFFFFF');
  });

  it('recalcula al cambiar de marca, sin arrastrar el tono anterior', async () => {
    service.applyMode('light', false);
    await service.applyBranding(branding('#FACC15'));
    const yellow = inline('--readable-primary-text');
    await service.applyBranding(branding('#3B82F6'));

    expect(inline('--readable-primary-text')).not.toBe(yellow);
  });

  describe('hoja de volumen', () => {
    let host: HTMLElement;

    beforeEach(() => {
      host = document.createElement('div');
      document.body.appendChild(host);
    });

    afterEach(() => host.remove());

    it('en oscuro el papel de la firma sigue blanco y las demás tarjetas no', () => {
      service.applyMode('dark', false);
      host.innerHTML =
        '<app-signature-pad><div class="bg-white"></div></app-signature-pad><div class="bg-white"></div>';
      const [paper, card] = Array.from(host.querySelectorAll('.bg-white'));

      expect(getComputedStyle(paper).backgroundColor).toBe('rgb(255, 255, 255)');
      expect(getComputedStyle(card).backgroundColor).not.toBe('rgb(255, 255, 255)');
    });

    it('el gris de apoyo cede ante una regla del peso de `hover:text-*`', () => {
      // `.clase:hover` pesa lo mismo que dos clases; el hover real no se puede simular.
      host.innerHTML =
        '<style>.vx-a.vx-b { color: rgb(1, 2, 3); }</style>' +
        '<i class="text-slate-400 vx-a vx-b"></i>' +
        '<div class="bg-gray-900"><i class="text-gray-400 vx-a vx-b"></i></div>';

      host.querySelectorAll('i').forEach((element) => {
        expect(getComputedStyle(element).color).toBe('rgb(1, 2, 3)');
      });
    });
  });
});
