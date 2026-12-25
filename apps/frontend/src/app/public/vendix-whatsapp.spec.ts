import { Type, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { TenantFacade } from '../core/store/tenant/tenant.facade';
import { ComparisonPageComponent } from './comparisons/comparison-page.component';
import { ImplementationPageComponent } from './implementation/implementation-page.component';
import { SectorGuideComponent } from './landing/guides/sector-guide.component';
import { VendixLandingComponent } from './landing/vendix-landing/vendix-landing.component';
import { PricingComponent } from './pricing/pricing.component';
import { PublicPlansService } from './pricing/services/public-plans.service';
import { SectorPageComponent } from './sectors/sector-page.component';
import { vendixDemoMessage, vendixDemoUrl } from './vendix-whatsapp';

const DEMO = 'https://wa.me/573234668500?text=Hola%2C%20quiero%20una%20demo%20de%20Vendix.';
const DEMO_RESTAURANT =
  'https://wa.me/573234668500?text=Hola%2C%20quiero%20una%20demo%20de%20Vendix%20para%20mi%20restaurante.';
const DEMO_SHOP =
  'https://wa.me/573234668500?text=Hola%2C%20quiero%20una%20demo%20de%20Vendix%20para%20mi%20comercio.';

describe('«Pedir una demo» abre WhatsApp con el mensaje listo', () => {
  async function render<T>(component: Type<T>, data?: Record<string, string>) {
    await TestBed.configureTestingModule({
      imports: [component],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([{ path: '**', children: [] }]),
        { provide: TenantFacade, useValue: { tenantConfig$: of(null) } },
        { provide: PublicPlansService, useValue: { list$: of({ success: true, data: [] }) } },
        ...(data
          ? [
              {
                provide: ActivatedRoute,
                useValue: { data: of(data), fragment: of(null), snapshot: { data, fragment: null } },
              },
            ]
          : []),
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(component);
    fixture.detectChanges();
    await fixture.whenStable();
    return fixture;
  }

  function demoLinks(host: HTMLElement): HTMLAnchorElement[] {
    return Array.from(host.querySelectorAll('a')).filter((a) => a.textContent?.trim() === 'Pedir una demo');
  }

  function expectDemo(host: HTMLElement, url: string, count: number): void {
    const links = demoLinks(host);
    expect(links.map((a) => a.getAttribute('href'))).toEqual(Array(count).fill(url));
    expect(links.every((a) => a.target === '_blank' && a.rel === 'noopener')).toBeTrue();
  }

  it('arma el mensaje general y el de un sector', () => {
    expect(vendixDemoMessage()).toBe('Hola, quiero una demo de Vendix.');
    expect(vendixDemoMessage('para mi restaurante')).toBe('Hola, quiero una demo de Vendix para mi restaurante.');
    expect(vendixDemoUrl()).toBe(DEMO);
  });

  it('portada: el botón va junto a la prueba gratis, que se conserva', async () => {
    const fixture = await render(VendixLandingComponent);
    const host = fixture.nativeElement as HTMLElement;
    expectDemo(host, DEMO, 1);
    const trial = demoLinks(host)[0].previousElementSibling;
    expect(trial?.textContent).toContain('Comenzar Prueba Gratis 14 Días');
    expect(trial?.getAttribute('href')).toBe('/auth/register?intent=trial');
  });

  it('portada: «Demo personalizada» usa el mismo mensaje y la propuesta de Vexi conserva el suyo', async () => {
    const landing = (await render(VendixLandingComponent)).componentInstance;
    const open = spyOn(window, 'open');
    landing.openWhatsApp();
    expect(open).toHaveBeenCalledWith(DEMO, '_blank', 'noopener,noreferrer');
    landing.openWhatsApp('Hola, autorizo');
    expect(open).toHaveBeenCalledWith(
      'https://wa.me/573234668500?text=Hola%2C%20autorizo',
      '_blank',
      'noopener,noreferrer',
    );
  });

  it('precios', async () => {
    expectDemo((await render(PricingComponent)).nativeElement, DEMO, 1);
  });

  it('comparativa', async () => {
    expectDemo((await render(ComparisonPageComponent)).nativeElement, DEMO, 1);
  });

  it('implementación', async () => {
    expectDemo((await render(ImplementationPageComponent)).nativeElement, DEMO, 1);
  });

  it('sector restaurantes: lo dice en el mensaje', async () => {
    const fixture = await render(SectorPageComponent, { sectorPath: 'sectores/restaurantes' });
    expectDemo(fixture.nativeElement, DEMO_RESTAURANT, 2);
  });

  it('punto de venta: lo dice en el mensaje', async () => {
    const fixture = await render(SectorPageComponent, { sectorPath: 'soluciones/software-pos' });
    expectDemo(fixture.nativeElement, DEMO_SHOP, 2);
  });

  it('guía de restaurantes: mensaje del sector', async () => {
    const fixture = await render(SectorGuideComponent, { guideKey: 'comandas-restaurantes' });
    expectDemo(fixture.nativeElement, DEMO_RESTAURANT, 1);
  });

  it('las demás guías: mensaje general', async () => {
    const fixture = await render(SectorGuideComponent, { guideKey: 'cierre-de-caja' });
    expectDemo(fixture.nativeElement, DEMO, 1);
  });
});
