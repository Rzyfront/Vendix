import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { TenantFacade } from '../../core/store';
import { ColorUtils } from '../../core/utils/color.utils';
import type { DomainConfig } from '../../core/models/domain-config.interface';
import { StoreHomeComponent } from './store-home.component';
import { StoreHomeViewComponent } from './store-home-view.component';
import { StoreHomePublic, StoreHomeService } from './store-home.service';

const home = (over: Partial<StoreHomePublic> = {}): StoreHomePublic => ({
  store_name: 'Roku',
  branding: {
    name: 'Roku',
    logo_url: 'https://cdn/roku.png',
    primary_color: '#112233',
    secondary_color: null,
    accent_color: null,
  },
  footer: { text: 'Hecho con Vendix', site_url: 'https://vendix.online' },
  ...over,
});

/** Color ya resuelto: el lienzo convierte `color-mix()`, que el estilo computado deja como `color(srgb …)`. */
const hexOf = (color: string): string => {
  const canvas = document.createElement('canvas').getContext('2d') as CanvasRenderingContext2D;
  canvas.fillStyle = color;
  canvas.fillRect(0, 0, 1, 1);
  const [r, g, b] = Array.from(canvas.getImageData(0, 0, 1, 1).data);
  return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
};

describe('StoreHomeComponent (apps-module Fase 5)', () => {
  let fixture: ComponentFixture<StoreHomeComponent>;

  const render = async (page: StoreHomePublic | null, domain: Partial<DomainConfig> = {}) => {
    TestBed.configureTestingModule({
      imports: [StoreHomeComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: StoreHomeService, useValue: { load: () => of(page) } },
        {
          provide: TenantFacade,
          useValue: { domainConfig: signal(domain as DomainConfig) },
        },
      ],
    });
    fixture = TestBed.createComponent(StoreHomeComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  };

  it('muestra la marca de la tienda, el botón de ingreso y el pie de Vendix', async () => {
    const el = await render(home());

    expect(el.querySelector('[data-testid="store-home-name"]')?.textContent?.trim()).toBe('Roku');
    expect(el.querySelector<HTMLImageElement>('[data-testid="store-home-logo"]')?.src).toBe(
      'https://cdn/roku.png',
    );
    const login = el.querySelector<HTMLAnchorElement>('[data-testid="store-home-login"]');
    expect(login?.textContent?.trim()).toBe('Ingresar a la plataforma');
    expect(login?.getAttribute('href')).toBe('/auth/login');
    const footer = el.querySelector('[data-testid="store-home-footer"]');
    expect(footer?.textContent).toContain('Vendix');
    expect(footer?.textContent).toContain('Hecho con Vendix');
    expect(footer?.querySelector('a')?.getAttribute('href')).toBe('https://vendix.online');
  });

  it('no muestra catálogo, carrito, productos ni precios', async () => {
    const el = await render(home());

    expect(el.querySelector('a[href="/cart"]')).toBeNull();
    expect(el.querySelector('a[href^="/products"]')).toBeNull();
    expect(el.textContent).not.toContain('$');
    expect(el.querySelectorAll('a').length).toBe(2);
  });

  it('sin branding de tienda ni de organización aplica el de Vendix', async () => {
    const el = await render(
      home({
        store_name: null,
        branding: { name: null, logo_url: null, primary_color: null, secondary_color: null, accent_color: null },
      }),
      { store_slug: 'roku' },
    );

    expect(el.querySelector('[data-testid="store-home-name"]')?.textContent?.trim()).toBe('roku');
    expect(el.querySelector<HTMLImageElement>('[data-testid="store-home-logo"]')?.getAttribute('src')).toBe(
      'vlogomono.png',
    );
    expect((fixture.debugElement.query(By.directive(StoreHomeViewComponent)).componentInstance as StoreHomeViewComponent).heroBackground()).toBe(
      'color-mix(in srgb, var(--color-primary) var(--dark-fill-share, 100%), #0f172a)',
    );
  });

  it('si la portada no se puede leer usa la marca que trae el dominio', async () => {
    const el = await render(null, {
      store_name: 'Roku Centro',
      store_logo_url: 'https://cdn/centro.png',
    });

    expect(el.querySelector('[data-testid="store-home-name"]')?.textContent?.trim()).toBe('Roku Centro');
    expect(el.querySelector<HTMLImageElement>('[data-testid="store-home-logo"]')?.src).toBe(
      'https://cdn/centro.png',
    );
    expect(el.querySelector('[data-testid="store-home-footer"]')?.textContent).toContain('Latinoamérica');
  });

  it('con color secundario el hero usa el degradado de la marca', async () => {
    await render(
      home({
        branding: { name: 'Roku', logo_url: null, primary_color: '#112233', secondary_color: '#445566', accent_color: null },
      }),
    );

    expect((fixture.debugElement.query(By.directive(StoreHomeViewComponent)).componentInstance as StoreHomeViewComponent).heroBackground()).toBe(
      'linear-gradient(135deg, color-mix(in srgb, #112233 var(--dark-fill-share, 100%), #0f172a), color-mix(in srgb, #445566 var(--dark-fill-share, 100%), #0f172a))',
    );
  });

  describe('letra de «Ingresar a la plataforma» sobre la marca guardada (QUI-1414)', () => {
    const root = document.documentElement;
    let mode: string | null;
    beforeEach(() => (mode = root.getAttribute('data-theme')));
    afterEach(() => (mode === null ? root.removeAttribute('data-theme') : root.setAttribute('data-theme', mode)));

    for (const brand of ['#1E3A8A', '#7F1D1D', '#111827', '#7C3AED', '#2563EB', '#DC2626', '#2ECC71']) {
      it(`se lee en oscuro y sigue blanca en claro: ${brand}`, async () => {
        const el = await render(
          home({
            branding: { name: 'Roku', logo_url: null, primary_color: brand, secondary_color: null, accent_color: null },
            page: { schema_version: 1, hero: { title: 'Bienvenido' }, blocks: [] },
          }),
        );
        const button = el.querySelector('[data-testid="store-home-login"]') as HTMLElement;
        // El estilo se lee en el mismo turno en que cambia el tema.
        button.style.transition = 'none';

        root.setAttribute('data-theme', 'dark');
        const style = getComputedStyle(button);
        expect(hexOf(style.backgroundColor)).toBe(brand.toLowerCase());
        expect(ColorUtils.contrastRatio(hexOf(style.color), brand)).toBeGreaterThanOrEqual(4.5);

        root.setAttribute('data-theme', 'light');
        expect(hexOf(getComputedStyle(button).color)).toBe('#ffffff');
      });
    }
  });

  it('sin página propia no hay portada propia ni tarjetas de apps (DOM de siempre)', async () => {
    const el = await render(home({ apps: [{ kind: 'booking', name: 'Reservas', url: 'https://r.example' }] }));
    expect(el.querySelector('app-app-page-view')).toBeNull();
    expect(el.querySelector('[data-testid="store-home-apps"]')).toBeNull();
    expect(el.querySelector('[data-testid="store-home-name"]')?.textContent?.trim()).toBe('Roku');
  });

  it('con página propia muestra portada, tarjetas de apps, destacados y contacto', async () => {
    const el = await render(
      home({
        page: {
          schema_version: 1,
          hero: { title: 'Bienvenido a Roku' },
          blocks: [
            { id: 'apps', type: 'apps', enabled: true, props: { title: 'Nuestras apps', subtitle: 'Entra a la que necesites' } },
            { id: 'highlights', type: 'highlights', enabled: true, props: { items: [{ title: 'Rápido', text: 'Hoy' }] } },
            { id: 'contact', type: 'contact', enabled: true, props: { phone: '3001112233' } },
          ],
        },
        apps: [{ kind: 'booking', name: 'Reservas', url: 'https://r.example' }],
      }),
    );
    expect(el.querySelector('[data-testid="hero-title"]')?.textContent).toContain('Bienvenido a Roku');
    const apps = el.querySelector('[data-testid="store-home-apps"]');
    expect(apps?.textContent).toContain('Nuestras apps');
    expect(apps?.textContent).toContain('Entra a la que necesites');
    expect(apps?.querySelector('a')?.getAttribute('href')).toBe('https://r.example');
    expect(el.querySelector('[data-block="highlights"]')).not.toBeNull();
    expect(el.querySelector('[data-block="contact"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="store-home-login"]')?.getAttribute('href')).toBe('/auth/login');
  });
});
