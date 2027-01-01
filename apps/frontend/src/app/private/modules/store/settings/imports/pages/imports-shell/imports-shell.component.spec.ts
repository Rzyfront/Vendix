import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { NEVER } from 'rxjs';

import { IMPORTS_ROUTES } from '../../imports.routes';
import { ImportProgressSse } from '../../services/import-progress.sse';
import { importRunViewFixture } from '../../state/import-run.testing';
import type { ImportRunView } from '../../../../../../../shared/constants/imports-contract';
import { importReviewProviders } from '../run/review/review.testing';
import { environment } from '../../../../../../../../environments/environment';

@Component({ standalone: true, template: '' })
class ListStubComponent {}

const settle = async (rounds = 6): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** Waits for a navigation (a lazy chunk may load the first time). */
const urlBecomes = async (router: Router, url: string): Promise<string> => {
  for (let i = 0; i < 100 && router.url !== url; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  return router.url;
};

describe('ImportsShell (u5-01, §14.2)', () => {
  let harness: RouterTestingHarness;
  let http: HttpTestingController;
  let router: Router;
  let permissions: string[] = [];

  beforeEach(async () => {
    permissions = ['store:imports:use'];
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          { path: 'admin/settings/imports', children: IMPORTS_ROUTES },
          { path: 'admin/products', component: ListStubComponent },
          { path: 'admin/settings/general', component: ListStubComponent },
        ]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ImportProgressSse, useValue: { watch: () => NEVER } },
        ...importReviewProviders(() => permissions),
      ],
    });
    harness = await RouterTestingHarness.create();
    http = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
  });

  afterEach(() => {
    // La lista del Historial se prueba en su propio spec.
    http.match((req) => req.url.endsWith('/store/imports/history'));
    http.verify({ ignoreCancelled: true });
  });

  const el = (): HTMLElement => harness.routeNativeElement!.closest('app-imports-shell') ?? harness.fixture.nativeElement;
  const header = (): HTMLElement => harness.fixture.nativeElement.querySelector('app-imports-header');
  const activeTab = (): string | null =>
    header().querySelector('[aria-selected="true"]')?.getAttribute('data-tab-id') ?? null;
  // QUI-1374: the real button inside `app-button`, the one that emits `clicked`.
  const backButton = (): HTMLElement =>
    header().querySelector('app-button[ariaLabel="Volver"] button, app-button button')!;

  const openRun = async (view: ImportRunView, query = ''): Promise<void> => {
    await harness.navigateByUrl(`/admin/settings/imports/${view.public_id}${query}`);
    http.expectOne(`${environment.apiUrl}/store/imports/${view.public_id}`).flush({ success: true, data: view });
    await settle();
    harness.detectChanges();
  };

  /** Estado de cada paso del encabezado, en orden. */
  const steps = (): (string | null)[] =>
    Array.from(header().querySelectorAll('[data-step]')).map((step) => step.getAttribute('data-step'));

  it('un solo encabezado: los cuatro pasos, «Subir» como el actual y la pestaña «Nueva importación»', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new');
    harness.detectChanges();
    for (const step of ['Subir', 'Revisar', 'Cargar', 'Listo']) expect(header().querySelector('ol')!.textContent).toContain(step);
    expect(steps()).toEqual(['now', 'next', 'next', 'next']);
    expect(header().querySelector('[data-testid="step-now"]')!.textContent).toContain('Paso 1 de 4 · Subir');
    expect(harness.fixture.nativeElement.querySelector('app-sticky-header, app-steps-line')).toBeNull();
    expect(activeTab()).toBe('new');
    expect(el()).toBeTruthy();
  });

  it('los pasos siguen a la importación; en Historial no hay pasos', async () => {
    await openRun(importRunViewFixture({ public_id: 'imp_a', status: 'ready' }));
    expect(steps()).toEqual(['done', 'now', 'next', 'next']);
    expect(header().querySelector('[aria-current="step"]')!.textContent).toContain('Revisar');
    await openRun(importRunViewFixture({ public_id: 'imp_b', status: 'completed' }));
    expect(steps()).toEqual(['done', 'done', 'done', 'done']);
    await openRun(importRunViewFixture({ public_id: 'imp_c', status: 'partial' }));
    expect(steps()).toEqual(['done', 'done', 'done', 'now']);
    expect(header().querySelector('[data-testid="step-pending"]')).not.toBeNull();
    await harness.navigateByUrl('/admin/settings/imports/history');
    await settle();
    harness.detectChanges();
    expect(steps()).toEqual([]);
  });

  it('return=/admin/products?status=draft: la flecha atrás lleva a /admin/products con status=draft', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new?context=products&return=%2Fadmin%2Fproducts%3Fstatus%3Ddraft');
    harness.detectChanges();
    backButton().click();
    expect(await urlBecomes(router, '/admin/products?status=draft')).toBe('/admin/products?status=draft');
  });

  for (const bad of ['%2F%2Fevil.com', 'https%3A%2F%2Fevil.com', 'javascript%3Aalert(1)']) {
    it(`return=${decodeURIComponent(bad)} se descarta: atrás va al historial`, async () => {
      await harness.navigateByUrl(`/admin/settings/imports/new?return=${bad}`);
      harness.detectChanges();
      backButton().click();
      expect(await urlBecomes(router, '/admin/settings/imports/history')).toBe('/admin/settings/imports/history');
    });
  }

  it('en «Historial» sin return la flecha va a Configuración, no al mismo historial', async () => {
    await harness.navigateByUrl('/admin/settings/imports/history');
    await settle();
    harness.detectChanges();
    expect(activeTab()).toBe('history');
    backButton().click();
    expect(await urlBecomes(router, '/admin/settings/general')).toBe('/admin/settings/general');
  });

  it('en «Historial» la flecha usa el return que guardó la visita', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new?context=products&return=%2Fadmin%2Fproducts%3Fstatus%3Ddraft');
    await settle();
    await harness.navigateByUrl('/admin/settings/imports/history');
    await settle();
    harness.detectChanges();
    backButton().click();
    expect(await urlBecomes(router, '/admin/products?status=draft')).toBe('/admin/products?status=draft');
  });

  it('al abrir otra importación no muestra el estado de la anterior mientras carga', async () => {
    await openRun(importRunViewFixture({ public_id: 'imp_a', status: 'completed' }));
    expect(header().textContent).toContain('Completada');
    await harness.navigateByUrl('/admin/settings/imports/imp_b');
    harness.detectChanges();
    expect(header().textContent).not.toContain('Completada');
    expect(activeTab()).toBe('new');
    http.expectOne(`${environment.apiUrl}/store/imports/imp_b`).flush({
      success: true,
      data: importRunViewFixture({ public_id: 'imp_b', status: 'ready' }),
    });
    await settle();
    harness.detectChanges();
    expect(header().textContent).toContain('Lista para cargar');
  });

  it('«Historial» activo en completed y badge Completada', async () => {
    await openRun(importRunViewFixture({ status: 'completed' }));
    expect(activeTab()).toBe('history');
    expect(header().textContent).toContain('Completada');
  });

  it('«Nueva importación» activa en ready y badge Lista para cargar', async () => {
    await openRun(importRunViewFixture({ status: 'ready' }));
    expect(activeTab()).toBe('new');
    expect(header().textContent).toContain('Lista para cargar');
  });

  it('en una importación, el return de la URL sigue mandando la flecha atrás', async () => {
    await openRun(importRunViewFixture({ status: 'ready' }), '?return=%2Fadmin%2Fproducts%3Fstatus%3Ddraft%26search%3Djuan');
    backButton().click();
    expect(await urlBecomes(router, '/admin/products?status=draft')).toBe('/admin/products?status=draft');
  });

  const tabIds = (): (string | null)[] =>
    Array.from(header().querySelectorAll('[data-tab-id]')).map((tab) => tab.getAttribute('data-tab-id'));

  for (const only of ['store:imports:read', 'store:bulk_uploads:read']) {
    it(`solo con ${only}: sin pestaña «Nueva importación» y /new lleva al Historial`, async () => {
      permissions = [only];
      await harness.navigateByUrl('/admin/settings/imports/new');
      expect(await urlBecomes(router, '/admin/settings/imports/history')).toBe('/admin/settings/imports/history');
      await settle();
      harness.detectChanges();
      expect([...new Set(tabIds())]).toEqual(['history']);
      expect(activeTab()).toBe('history');
    });
  }

  it('con store:imports:use están las dos pestañas y /new se queda en Subir', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new');
    await settle();
    harness.detectChanges();
    expect([...new Set(tabIds())]).toEqual(['new', 'history']);
    expect(router.url).toBe('/admin/settings/imports/new');
  });
});
