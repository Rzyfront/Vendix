import { VENDIX_BRAND_COLORS } from '../constants/vendix-brand-colors';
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

  it('sin marca cargada, los tokens de styles.scss son la paleta por defecto y se leen', () => {
    root.removeAttribute('style');
    root.removeAttribute('data-theme');
    root.removeAttribute('data-theme-preset');
    const tokens: Array<[string, string]> = [
      ['--color-primary', VENDIX_BRAND_COLORS.primary],
      ['--color-secondary', VENDIX_BRAND_COLORS.secondary],
      ['--color-accent', VENDIX_BRAND_COLORS.accent],
      ['--color-background', VENDIX_BRAND_COLORS.background],
      ['--color-border', VENDIX_BRAND_COLORS.border],
      ['--color-text-primary', VENDIX_BRAND_COLORS.text],
    ];
    for (const [token, color] of tokens) {
      expect(computed(token).toUpperCase()).withContext(token).toBe(color);
    }
    expect(
      ColorUtils.contrastRatio(computed('--color-text-on-primary'), computed('--color-primary')),
    ).toBeGreaterThanOrEqual(4.5);

    // El navegador resuelve la mezcla del token: `color(srgb r g b)`.
    const probe = document.body.appendChild(document.createElement('span'));
    probe.style.color = 'var(--color-primary-on-tint)';
    const onTint =
      '#' +
      getComputedStyle(probe)
        .color.match(/[\d.]+/g)!
        .slice(0, 3)
        .map((channel) => Math.round(Number(channel) * 255).toString(16).padStart(2, '0'))
        .join('');
    probe.remove();
    const tint = ColorUtils.mixColors(VENDIX_BRAND_COLORS.surface, VENDIX_BRAND_COLORS.primary, 0.16);
    for (const background of [VENDIX_BRAND_COLORS.surface, VENDIX_BRAND_COLORS.background, tint]) {
      expect(ColorUtils.contrastRatio(onTint, background))
        .withContext(`${onTint} sobre ${background}`)
        .toBeGreaterThanOrEqual(4.5);
    }
  });

  for (const mode of ['light', 'dark'] as const) {
    for (const brand of ['#29EC71', '#2ECC71', '#7ED7A5', '#FACC15', '#3B82F6', '#1E1B4B']) {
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

  for (const brand of ['#29EC71', '#2F6F4E', '#1E1B4B']) {
    it(`página comercial: la letra sobre ${brand} se lee`, async () => {
      document.documentElement.setAttribute('data-ui-marketing', '');
      service.applyMode('light', false);
      await service.applyBranding(branding(brand));

      expect(
        ColorUtils.contrastRatio(computed('--color-text-on-primary'), computed('--color-primary')),
      ).toBeGreaterThanOrEqual(4.5);
    });
  }

  it('recalcula al cambiar de marca, sin arrastrar el tono anterior', async () => {
    service.applyMode('light', false);
    await service.applyBranding(branding('#FACC15'));
    const yellow = inline('--readable-primary-text');
    await service.applyBranding(branding('#3B82F6'));

    expect(inline('--readable-primary-text')).not.toBe(yellow);
  });

  describe('hoja de volumen', () => {
    let host: HTMLElement;
    const tokenOf = (element: Element, name: string) =>
      getComputedStyle(element).getPropertyValue(name).trim();

    // El lienzo resuelve `color-mix()`, que el estilo computado deja como `color(srgb …)`.
    const hex = (color: string) => {
      const canvas = document.createElement('canvas').getContext('2d') as CanvasRenderingContext2D;
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      const [r, g, b] = Array.from(canvas.getImageData(0, 0, 1, 1).data);
      return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
    };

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

    for (const preset of ['default', 'monocromo'] as const) {
      it(`${preset} oscuro: correos, logo, QR y botón de ingreso conservan su fondo blanco`, async () => {
        service.applyMode('dark', false);
        await service.applyStylePreset(preset);
        host.innerHTML =
          '<iframe class="bg-white"></iframe><img class="bg-white" alt="">' +
          '<a class="vx-keep-white bg-white"></a><div class="bg-white"></div>';
        const fills = Array.from(host.children).map((e) => getComputedStyle(e).backgroundColor);

        expect(fills.slice(0, 3)).toEqual(Array(3).fill('rgb(255, 255, 255)'));
        expect(fills[3]).not.toBe('rgb(255, 255, 255)');
      });
    }

    it('en oscuro los tiradores de recorte siguen blancos', () => {
      service.applyMode('dark', false);
      host.innerHTML = ['nwse', 'nesw', 'ns', 'ew']
        .map((axis) => `<div class="bg-white cursor-${axis}-resize"></div>`)
        .join('');

      Array.from(host.children).forEach((handle) => {
        expect(getComputedStyle(handle).backgroundColor).toBe('rgb(255, 255, 255)');
      });
    });

    it('en oscuro la marca de los interruptores de perilla blanca va en tinta oscura', () => {
      service.applyMode('dark', false);
      host.innerHTML =
        '<span class="vx-track-before after:bg-white"></span>' +
        '<span class="vx-track vx-track--knob bg-white rounded-full"></span>' +
        '<span class="vx-track"></span>';
      const [before, knob, themed] = Array.from(host.children);
      const ink = (element: Element, pseudo: string) =>
        getComputedStyle(element, pseudo).borderBottomColor;

      expect(ink(before, '::before')).toBe('rgb(15, 23, 42)');
      expect(ink(knob, '::after')).toBe('rgb(15, 23, 42)');
      expect(ink(themed, '::after')).not.toBe('rgb(15, 23, 42)');
    });

    for (const mode of ['light', 'dark'] as const) {
      it(`${mode}: un campo deshabilitado o de solo lectura se distingue del fondo, sin borde`, () => {
        service.applyMode(mode, false);
        const field = 'class="vx-field border border-border bg-[var(--color-background)]"';
        host.innerHTML =
          `<div class="bg-[var(--color-background)]"></div><div class="bg-[var(--color-surface)]"></div>` +
          `<input ${field}><input ${field} disabled><input ${field} readonly>`;
        const styles = Array.from(host.children).map((e) => getComputedStyle(e));
        const [page, card, editable, ...locked] = styles;

        locked.forEach((style) => {
          for (const other of [page, card, editable]) {
            expect(style.backgroundColor).not.toBe(other.backgroundColor);
          }
          expect(style.borderBottomColor).toBe('rgba(0, 0, 0, 0)');
        });
      });
    }

    for (const mode of ['light', 'dark'] as const) {
      it(`${mode}: con «Más contraste» los campos muestran su borde (QUI-1395)`, () => {
        service.applyMode(mode, false);
        host.innerHTML =
          '<input class="vx-field border border-border"><select class="border border-gray-300"></select>' +
          '<div class="inputsearch-wrapper border border-border"></div>' +
          '<input class="vx-field border border-red-500">';
        const borders = () =>
          Array.from(host.children).map((e) => getComputedStyle(e).borderBottomColor);
        const root = document.documentElement;
        const [, , , error] = borders();
        expect(borders().slice(0, 3)).toEqual(Array(3).fill('rgba(0, 0, 0, 0)'));
        root.setAttribute('data-contrast', 'more');
        try {
          const [field, gray, search, stillError] = borders();
          for (const border of [field, gray, search]) {
            expect(border).not.toBe('rgba(0, 0, 0, 0)');
          }
          expect(stillError).toBe(error);
        } finally {
          root.removeAttribute('data-contrast');
        }
      });
    }

    for (const mode of ['light', 'dark'] as const) {
      it(`${mode}: con «Más contraste» encabezados y pies muestran su línea (QUI-1395)`, () => {
        service.applyMode(mode, false);
        host.innerHTML =
          '<div class="border-b border-border">a</div><div class="border-t border-gray-200">b</div>' +
          '<div class="modal-header" style="border-bottom: 1px solid var(--color-border)">c</div>' +
          '<div class="modal-footer" style="border-top: 1px solid var(--color-border)">d</div>';
        const lines = () =>
          Array.from(host.children).map((e, i) => {
            const { borderBottomColor, borderTopColor } = getComputedStyle(e);
            return i % 2 ? borderTopColor : borderBottomColor;
          });
        const root = document.documentElement;
        expect(lines()).toEqual(Array(4).fill('rgba(0, 0, 0, 0)'));
        root.setAttribute('data-contrast', 'more');
        try {
          const [line, ...others] = lines();
          expect(line).not.toBe('rgba(0, 0, 0, 0)');
          expect(others).toEqual(Array(3).fill(line));
        } finally {
          root.removeAttribute('data-contrast');
        }
      });
    }

    for (const brand of ['#29EC71', '#2ECC71', '#7ED7A5', '#FACC15', '#3B82F6', '#1E1B4B']) {
      it(`monocromo claro: el foco en ${brand} se ve en el menú, el encabezado y el contenido`, async () => {
        service.applyMode('light', false);
        await service.applyBranding(branding(brand));
        await service.applyStylePreset('monocromo');
        host.innerHTML =
          '<app-sidebar><div class="sidebar"><button></button></div></app-sidebar>' +
          '<app-header><header><button></button>' +
          '<div class="dropdown-menu"><button></button></div></header></app-header>' +
          '<main><button></button></main>';
        const [menu, header, panel, content] = Array.from(host.querySelectorAll('button'));
        const canvas = computed('--mono-canvas');
        const surface = computed('--color-surface');

        for (const button of [menu, header]) {
          expect(
            ColorUtils.contrastRatio(tokenOf(button, '--vx-focus'), canvas),
          ).toBeGreaterThanOrEqual(3);
        }
        // En contenido puede haber tarjeta o lienzo detrás: contorno y anillo se reparten.
        for (const button of [panel, content]) {
          expect(
            ColorUtils.contrastRatio(tokenOf(button, '--vx-focus'), surface),
          ).toBeGreaterThanOrEqual(3);
          expect(
            ColorUtils.contrastRatio(tokenOf(button, '--vx-focus-halo'), canvas),
          ).toBeGreaterThanOrEqual(3);
        }
      });
    }

    it('monocromo claro: el foco dibuja contorno y anillo, y la pestaña activa usa su rótulo', async () => {
      service.applyMode('light', false);
      await service.applyBranding(branding('#2ECC71'));
      await service.applyStylePreset('monocromo');
      host.innerHTML =
        '<main><button></button><button class="scrollable-tab" style="color: rgb(1, 2, 3)"></button></main>';
      const [button, tab] = Array.from(host.querySelectorAll('button'));

      button.focus({ focusVisible: true } as FocusOptions);
      expect(button.matches(':focus-visible')).toBeTrue();
      expect(getComputedStyle(button).outlineStyle).toBe('solid');
      expect(getComputedStyle(button).boxShadow).toContain('0px 0px 0px 2px');

      tab.focus({ focusVisible: true } as FocusOptions);
      expect(getComputedStyle(tab).outlineColor).toBe('rgb(1, 2, 3)');
      expect(getComputedStyle(tab).boxShadow).not.toContain('0px 0px 0px 2px');
    });

    for (const mode of ['light', 'dark'] as const) {
      it(`${mode}: ni campos, ni botones, ni tarjetas dibujan un borde sólido`, () => {
        service.applyMode(mode, false);
        const page =
          '<input class="vx-field border border-border"><button class="border border-border"></button>' +
          '<div class="bg-surface border border-border rounded-xl"></div>' +
          '<div class="border-b border-border">x</div><button class="vx-switch"><span></span></button>';
        host.innerHTML = page;
        const shape = () =>
          Array.from(host.children).map((element) => ({
            border: getComputedStyle(element).borderBottomColor,
            size: (element as HTMLElement).offsetHeight,
          }));
        const on = shape();
        const shadows = Array.from(host.children).map((e) => getComputedStyle(e).boxShadow);
        root.setAttribute('data-ui-volume', 'off');
        const off = shape();
        root.removeAttribute('data-ui-volume');

        const clear = 'rgba(0, 0, 0, 0)';
        on.forEach(({ border, size }, index) => {
          expect([off[index].border, clear]).toContain(border);
          expect(size).toBe(off[index].size);
        });
        expect(on[0].border).toBe(clear);
        expect(on[3].border).toBe(clear);
        shadows.forEach((shadow) => {
          expect(shadow).not.toBe('none');
          expect(shadow).not.toMatch(/0px 0px 0px [1-9]/);
        });
      });
    }

    for (const mode of ['light', 'dark'] as const) {
      it(`${mode}: un separador vacío conserva la línea fina de producción`, () => {
        service.applyMode(mode, false);
        host.innerHTML =
          '<div role="separator" class="my-1 border-t border-border"></div>' +
          '<div class="border-b border-border"><!-- nada --></div>';
        const lines = () =>
          Array.from(host.children).map((e) => {
            const style = getComputedStyle(e);
            return [style.borderTopColor, style.borderTopWidth, style.borderBottomColor, style.borderBottomWidth];
          });
        const on = lines();
        root.setAttribute('data-ui-volume', 'off');

        expect(on).toEqual(lines());
        expect(on[0][0]).not.toBe('rgba(0, 0, 0, 0)');
        expect(on[0][1]).toBe('1px');
      });

      it(`${mode}: la primera o última fila sin línea tampoco lleva sombra de división`, () => {
        service.applyMode(mode, false);
        const list = (row: string) => `<section>${`<div class="${row} border-border">x</div>`.repeat(3)}</section>`;
        host.innerHTML =
          ['border-b last:border-b-0', 'border-b last:border-0', 'border-t first:border-t-0', 'border-t first:border-0', 'border-b']
            .map(list)
            .join('');
        const plain = Array.from(host.children).map((section) =>
          Array.from(section.children).map((row) => getComputedStyle(row).boxShadow === 'none'),
        );

        expect(plain).toEqual([
          [false, false, true],
          [false, false, true],
          [true, false, false],
          [true, false, false],
          [false, false, false],
        ]);
      });

      for (const secondary of ['#94A3B8', '#CBD5E1', '#475569']) {
        it(`${mode}: la ayuda ${secondary} de un campo de solo lectura se lee`, async () => {
          service.applyMode(mode, false);
          const brand = branding('#2ECC71');
          (brand.colors as unknown as { text: { secondary: string } }).text.secondary = secondary;
          await service.applyBranding(brand);
          host.innerHTML =
            '<input class="vx-field border border-border bg-[var(--color-background)]" placeholder="Ayuda" readonly>';
          const input = host.firstElementChild as Element;

          expect(
            ColorUtils.contrastRatio(
              hex(getComputedStyle(input, '::placeholder').color),
              hex(getComputedStyle(input).backgroundColor),
            ),
          ).toBeGreaterThanOrEqual(4.5);
        });
      }
    }

    for (const secondary of ['#94A3B8', '#CBD5E1', '#475569']) {
      it(`al pasar de claro a oscuro sin recargar, la ayuda ${secondary} de un campo bloqueado se lee`, async () => {
        service.applyMode('light', false);
        const brand = branding('#2ECC71');
        (brand.colors as unknown as { text: { secondary: string } }).text.secondary = secondary;
        await service.applyBranding(brand);
        const field = 'class="vx-field border border-border bg-[var(--color-background)]" placeholder="Ayuda"';
        host.innerHTML = `<input ${field} readonly><input ${field} disabled>`;

        for (const mode of ['dark', 'light'] as const) {
          await service.applyThemePreferences(mode, 'default');
          for (const input of Array.from(host.children)) {
            expect(
              ColorUtils.contrastRatio(
                hex(getComputedStyle(input, '::placeholder').color),
                hex(getComputedStyle(input).backgroundColor),
              ),
            )
              .withContext(mode)
              .toBeGreaterThanOrEqual(4.5);
          }
        }
      });
    }

    for (const mode of ['light', 'dark'] as const) {
      it(`${mode}: el rótulo de los botones de éxito y peligro se lee al pasar el mouse`, () => {
        service.applyMode(mode, false);
        const brightness = Number(computed('--vx-semantic-hover'));
        expect(brightness).toBeGreaterThan(0);

        for (const fill of ['--vx-success-fill', '--vx-danger-fill']) {
          const { r, g, b } = ColorUtils.hexToRgb(hex(computed(fill)))!;
          const [hr, hg, hb] = [r, g, b].map((v) => Math.min(255, Math.round(v * brightness)));
          expect(
            ColorUtils.contrastRatio(hex(`rgb(${hr}, ${hg}, ${hb})`), hex(computed('--vx-on-semantic'))),
          )
            .withContext(fill)
            .toBeGreaterThanOrEqual(4.5);
        }
      });

      for (const brand of ['#29EC71', '#2ECC71', '#7ED7A5', '#FACC15', '#3B82F6', '#1E1B4B']) {
        it(`${mode}: la inicial del cliente en ${brand} se lee sobre el lienzo teñido`, async () => {
          service.applyMode(mode, false);
          await service.applyBranding(branding(brand));
          host.innerHTML = '<span class="text-primary vx-primary-strong">A</span>';
          const tint = ColorUtils.mixColors(
            hex(computed('--color-background')),
            hex(computed('--color-primary')),
            0.12,
          );

          expect(
            ColorUtils.contrastRatio(hex(getComputedStyle(host.children[0]).color), tint),
          ).toBeGreaterThanOrEqual(4.5);
        });
      }
    }

    it('el interruptor hecho con casilla lleva raya apagado y visto encendido', () => {
      host.innerHTML =
        '<label><input type="checkbox"><span class="vx-track" style="position:relative;display:block"></span></label>';
      const box = host.querySelector('input') as HTMLInputElement;
      const mark = () =>
        getComputedStyle(host.querySelector('.vx-track') as Element, '::after').borderRightWidth;

      expect(mark()).toBe('0px');
      box.checked = true;
      expect(mark()).toBe('2px');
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
