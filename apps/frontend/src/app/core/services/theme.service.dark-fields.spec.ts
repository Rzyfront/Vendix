import { TestBed } from '@angular/core/testing';
import { BrandingConfig, ThemePreset } from '../models/tenant-config.interface';
import { ColorUtils } from '../utils/color.utils';
import { ThemeService } from './theme.service';

/**
 * QUI-1414: en oscuro todo campo se lee, aunque su pantalla no le dé colores.
 * La hoja global (styles.scss) está cargada en Karma.
 */
describe('ThemeService · campos legibles en oscuro (QUI-1414)', () => {
  const root = document.documentElement;
  const PRESETS: ThemePreset[] = ['default', 'aura', 'monocromo', 'glass'];
  const BRANDS = ['#2ECC71', '#FACC15', '#1E1B4B'];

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
  let host: HTMLElement;
  let saved: Array<[HTMLElement, string, string | null]>;
  let authState: string | null;

  beforeEach(() => {
    saved = [
      ...['data-theme', 'data-theme-preset', 'data-ui-volume', 'data-ui-marketing', 'style'].map(
        (name): [HTMLElement, string, string | null] => [root, name, root.getAttribute(name)],
      ),
      [document.body, 'style', document.body.getAttribute('style')],
    ];
    authState = localStorage.getItem('vendix_auth_state');
    localStorage.removeItem('vendix_auth_state');
    root.removeAttribute('data-ui-volume');
    root.removeAttribute('data-ui-marketing');
    service = TestBed.inject(ThemeService);
    host = document.createElement('div');
    host.className = 'bg-surface';
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
    saved.forEach(([element, name, value]) =>
      value === null ? element.removeAttribute(name) : element.setAttribute(name, value),
    );
    if (authState !== null) localStorage.setItem('vendix_auth_state', authState);
  });

  /** Color final de una pila de capas (la última, encima), ya sin transparencias. */
  const flat = (...layers: string[]) => {
    const canvas = document.createElement('canvas').getContext('2d') as CanvasRenderingContext2D;
    for (const layer of layers) {
      canvas.fillStyle = layer;
      canvas.fillRect(0, 0, 1, 1);
    }
    const [r, g, b] = Array.from(canvas.getImageData(0, 0, 1, 1).data);
    return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
  };
  const surface = () => getComputedStyle(root).getPropertyValue('--color-surface').trim();
  const contrast = (element: Element, pseudo?: string) => {
    const background = [surface(), getComputedStyle(element).backgroundColor];
    const color = getComputedStyle(element, pseudo).color;
    return ColorUtils.contrastRatio(flat(...background, color), flat(...background));
  };

  const PLAIN = 'w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm resize-none';
  const CLASSES = [
    '',
    PLAIN,
    'border border-red-500',
    'border border-border bg-surface',
    'border border-border bg-background',
    'border border-border bg-white',
    'border border-border bg-gray-50 focus:bg-white',
    'bg-transparent',
    'border border-border bg-surface placeholder:text-neutral-500',
    'border border-border bg-surface placeholder:text-neutral-600',
    'border border-border bg-surface placeholder:text-gray-400',
    'border border-border bg-surface placeholder:text-text-secondary/50',
  ];
  const STATES = ['', 'disabled', 'readonly'];
  const fields = () =>
    CLASSES.flatMap((name) =>
      STATES.flatMap((state) => [
        `<textarea class="${name}" placeholder="Motivo" ${state}></textarea>`,
        `<input class="${name}" placeholder="Buscar" ${state}>`,
        `<input type="date" class="${name}" ${state}>`,
        `<select class="${name}" ${state === 'readonly' ? '' : state}><option>Uno</option></select>`,
      ]),
    ).join('');

  for (const preset of PRESETS) {
    for (const brand of BRANDS) {
      it(`${preset} oscuro, marca ${brand}: letra, sugerencia y opciones se leen`, async () => {
        service.applyMode('dark', false);
        await service.applyBranding(branding(brand));
        await service.applyStylePreset(preset);
        host.innerHTML = fields();

        for (const field of Array.from(host.children) as HTMLElement[]) {
          const where = field.outerHTML;
          expect(contrast(field)).withContext(where).toBeGreaterThanOrEqual(4.5);
          expect(
            ColorUtils.relativeLuminance(flat(surface(), getComputedStyle(field).backgroundColor)),
          )
            .withContext(where)
            .toBeLessThan(0.18);
          if (field.hasAttribute('placeholder')) {
            expect(contrast(field, '::placeholder'))
              .withContext(`sugerencia ${where}`)
              .toBeGreaterThanOrEqual(4.5);
          }
          const option = field.querySelector('option');
          if (option) {
            expect(contrast(option)).withContext(`opción ${where}`).toBeGreaterThanOrEqual(4.5);
          }
        }
      });
    }
  }

  it('oscuro: al escribir, un campo que se ponía blanco sigue legible', () => {
    service.applyMode('dark', false);
    host.innerHTML = '<textarea class="bg-gray-50 focus:bg-white"></textarea>';
    const field = host.firstElementChild as HTMLElement;
    field.focus();

    expect(field.matches(':focus')).toBeTrue();
    expect(contrast(field)).toBeGreaterThanOrEqual(4.5);
  });

  it('claro: el campo sin colores propios sigue blanco y hereda la letra', () => {
    service.applyMode('light', false);
    host.style.color = 'rgb(1, 2, 3)';
    host.innerHTML = `<textarea class="${PLAIN}"></textarea><input class="${PLAIN}">`;

    for (const field of Array.from(host.children)) {
      expect(getComputedStyle(field).backgroundColor).toBe('rgb(255, 255, 255)');
      expect(getComputedStyle(field).color).toBe('rgb(1, 2, 3)');
      expect(getComputedStyle(field).colorScheme).not.toBe('dark');
    }
  });

  it('las páginas comerciales conservan sus campos claros aunque el tema sea oscuro', () => {
    service.applyMode('dark', false);
    root.setAttribute('data-ui-marketing', '');
    host.innerHTML = '<input>';
    const style = getComputedStyle(host.children[0]);

    expect(style.colorScheme).toBe('light');
    expect(style.backgroundColor).toBe('rgb(255, 255, 255)');
  });

  it('oscuro: los marcos de documentos, la firma y el QR siguen en claro', () => {
    service.applyMode('dark', false);
    host.innerHTML =
      '<iframe></iframe><app-signature-pad></app-signature-pad><div class="vx-keep-white bg-white"></div>';

    for (const paper of Array.from(host.children)) {
      expect(getComputedStyle(paper).colorScheme).toBe('light');
    }
  });

  // Pares que ya usan las pantallas: Tailwind solo genera las clases que encuentra.
  const NOTICES = [
    'bg-purple-50 text-purple-700', 'bg-purple-100 text-purple-600', 'bg-violet-50 text-violet-900',
    'bg-indigo-50 text-indigo-700', 'bg-indigo-100 text-indigo-600', 'bg-pink-100 text-pink-600',
    'bg-rose-50 text-rose-700', 'bg-orange-50 text-orange-800', 'bg-orange-100 text-orange-600',
    'bg-teal-50 text-teal-700', 'bg-cyan-50 text-cyan-600', 'bg-sky-50 text-sky-900',
    'bg-sky-100 text-sky-700', 'bg-yellow-50 text-yellow-800', 'bg-yellow-100 text-yellow-600',
    'bg-purple-50 text-gray-900', 'bg-orange-50 text-text-primary', 'bg-sky-50 text-slate-700',
    'bg-white/80 text-slate-700', 'bg-white/90 text-gray-700',
  ];
  for (const [preset, brand] of PRESETS.flatMap((p) => BRANDS.map((b) => [p, b] as const))) {
    it(`${preset} oscuro, marca ${brand}: avisos y tarjetas de color no quedan blancos y se leen`, async () => {
      service.applyMode('dark', false);
      await service.applyBranding(branding(brand));
      await service.applyStylePreset(preset);
      host.innerHTML = NOTICES.map((name) => `<div class="${name}">x</div>`).join('');

      for (const notice of Array.from(host.children)) {
        const fill = flat(surface(), getComputedStyle(notice).backgroundColor);
        expect(ColorUtils.relativeLuminance(fill)).withContext(notice.className).toBeLessThan(0.25);
        expect(contrast(notice)).withContext(notice.className).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  // Etiquetas y avisos de hojas de componente: fondo del tema + letra `--dark-ink-*`.
  const LABELS = [
    ['var(--color-warning-100, #fef3c7)', 'var(--dark-ink-warning, #92400e)'],
    ['var(--color-info-100, #dbeafe)', 'var(--dark-ink-info, #1e40af)'],
    ['var(--color-error-100, #fee2e2)', 'var(--dark-ink-error, #991b1b)'],
    ['var(--color-error-200, #fecaca)', 'var(--dark-ink-error, #991b1b)'],
    ['var(--color-success-100, #dcfce7)', 'var(--dark-ink-success, #14532d)'],
    ['var(--color-neutral-200)', 'var(--dark-ink, #374151)'],
    ['var(--color-violet-100, #ede9fe)', 'var(--dark-ink-tint, #5b21b6)'],
    ['var(--color-orange-200, #fed7aa)', 'var(--dark-ink-tint, #9a3412)'],
    ['var(--color-indigo-50, #eef2ff)', 'var(--dark-ink-tint, #4338ca)'],
    ['var(--dark-tint-error, #fff6f5)', 'var(--color-text-primary)'],
    ['var(--dark-tint-success, #f0faf3)', 'var(--dark-ink-success, #14532d)'],
    // Respuesta de la tienda a una PQR, Vexi y tarifas de envío.
    ['var(--dark-paper-soft, var(--color-sky-50, #f0f9ff))', 'var(--dark-ink, #334155)'],
    ['var(--dark-paper-soft, var(--color-surface-2, #f1f3f5))', 'var(--dark-ink-soft, #475569)'],
    ['var(--dark-paper-soft, var(--color-bg-hover, #f9fafb))', 'var(--color-text-primary)'],
    // Mis reservas y planillas de ruta.
    ['var(--color-success-100, #dcfce7)', 'var(--dark-ink-success, #166534)'],
    ['var(--color-info-100, #dbeafe)', 'var(--dark-ink-info, #1d4ed8)'],
    ['var(--color-error-100, #fee2e2)', 'var(--dark-ink-error, #b91c1c)'],
    ['var(--color-purple-100, #f3e8ff)', 'var(--dark-ink-tint, #7e22ce)'],
    // Velos sobre la superficie: avisos de dirección y envío, y horarios de la agenda.
    ['rgba(245, 158, 11, 0.1)', 'var(--dark-ink-warning, #92400e)'],
    ['rgba(234, 179, 8, 0.12)', 'var(--dark-ink-warning, #92400e)'],
    ['rgba(34, 197, 94, 0.32)', 'var(--dark-ink-success, #166534)'],
    ['rgba(59, 130, 246, 0.12)', 'var(--dark-ink-info, #1d4ed8)'],
  ];
  for (const mode of ['dark', 'light'] as const) {
    for (const [preset, brand] of PRESETS.flatMap((p) => BRANDS.map((b) => [p, b] as const))) {
      // En claro, Monocromo tiñe los fondos con la marca y conserva su letra de siempre.
      if (mode === 'light' && preset === 'monocromo') continue;
      it(`${preset} ${mode}, marca ${brand}: estados y avisos de las pantallas se leen`, async () => {
        service.applyMode(mode, false);
        await service.applyBranding(branding(brand));
        await service.applyStylePreset(preset);
        host.innerHTML = LABELS.map(
          ([fill, ink]) => `<span style="background: ${fill}; color: ${ink}">x</span>`,
        ).join('');

        for (const label of Array.from(host.children)) {
          expect(contrast(label)).withContext(label.outerHTML).toBeGreaterThanOrEqual(4.5);
        }
      });
    }
  }

  it('oscuro: la píldora blanca sobre un fondo de color conserva letra oscura', () => {
    service.applyMode('dark', false);
    host.innerHTML = '<a class="rounded-full bg-white text-slate-900">Ver</a>';

    expect(contrast(host.children[0])).toBeGreaterThanOrEqual(4.5);
  });
});
