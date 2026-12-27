import { Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { BreadcrumbService } from '../../../../../../core/services/breadcrumb.service';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { TaxSetupPageComponent } from './tax-setup-page.component';
import { TAX_SETUP_ROUTE, TAX_SETUP_ROUTES, TAX_SETUP_TABS, taxSetupTabGuard } from './tax-setup.routes';

@Component({ standalone: true, template: 'pantalla' })
class ScreenStub {}

describe('Facturación · Impuestos y numeración', () => {
  const openWith = async (url: string, closed: string[] = []) => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([
          {
            path: 'admin/invoicing/resolutions',
            component: TaxSetupPageComponent,
            children: TAX_SETUP_TABS.map(({ id }) =>
              id === 'numeraciones'
                ? { path: '', pathMatch: 'full' as const, component: ScreenStub }
                : { path: id, component: ScreenStub, canActivate: [taxSetupTabGuard] },
            ),
          },
        ]),
        { provide: MenuFilterService, useValue: { canOpenFiscalRoute: (route: string) => !closed.includes(route) } },
      ],
    });
    const harness = await RouterTestingHarness.create();
    await harness.navigateByUrl(url);
    await harness.fixture.whenStable();
    const root = harness.fixture.nativeElement as HTMLElement;
    const tabs = () => Array.from(root.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    return { harness, tabs };
  };

  it('cada pestaña tiene su pantalla', () => {
    const paths = TAX_SETUP_ROUTES.map((route) => route.path);
    for (const tab of TAX_SETUP_TABS) expect(paths).toContain(tab.route.slice(TAX_SETUP_ROUTE.length + 1));
  });

  it('la dirección de siempre abre Numeraciones y desde ahí se pasa a Retenciones', async () => {
    const { harness, tabs } = await openWith(TAX_SETUP_ROUTE);
    const active = () => tabs().find((tab) => tab.getAttribute('aria-selected') === 'true')?.textContent?.trim();
    expect(tabs().map((tab) => tab.textContent?.trim())).toEqual([
      'Numeraciones', 'Impuestos', 'Retenciones', 'ICA',
    ]);
    expect(active()).toBe('Numeraciones');
    tabs()[2].click();
    await harness.fixture.whenStable();
    expect(TestBed.inject(Router).url).toBe(`${TAX_SETUP_ROUTE}/retenciones`);
    expect(active()).toBe('Retenciones');
  });

  it('la cabecera nombra la pestaña abierta', async () => {
    const { harness } = await openWith(TAX_SETUP_ROUTE);
    const crumbs = TestBed.inject(BreadcrumbService);
    for (const tab of TAX_SETUP_TABS.slice(1)) {
      await harness.navigateByUrl(tab.route);
      expect(crumbs.breadcrumb().title).toBe(tab.label);
      expect(crumbs.breadcrumb().parent?.label).toBe('Impuestos y numeración');
    }
  });

  it('quien no abre Impuestos en su módulo tampoco lo abre aquí, ni con la dirección', async () => {
    const { tabs } = await openWith(`${TAX_SETUP_ROUTE}/impuestos`, ['/admin/taxes']);
    expect(TestBed.inject(Router).url).toBe(TAX_SETUP_ROUTE);
    expect(tabs().map((tab) => tab.textContent?.trim())).not.toContain('Impuestos');
  });
});
