import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';

import { IMPORTS_BASE_ROUTE, IMPORTS_ROUTES, IMPORTS_TABS } from './imports.routes';
import { BULK_UPLOADS_LEGACY_REDIRECT } from './imports-legacy-redirect';
import { ImportsShellComponent } from './pages/imports-shell/imports-shell.component';
import { RunShellComponent } from './pages/run/run-shell/run-shell.component';
import { ImportArchivePageComponent } from './pages/archive/archive-page.component';
import { ReconciliationPageComponent } from './pages/run/reconciliation/reconciliation-page.component';
import { ImportHistoryPageComponent } from './pages/history/history-page.component';

@Component({ standalone: true, template: '' })
class StubComponent {}

const child = (path: string) => IMPORTS_ROUTES[0].children!.find((route) => route.path === path)!;
const load = (path: string) => (child(path).loadComponent as () => Promise<unknown>)();

describe('Importación inteligente — rutas (u5-01, §14.11)', () => {
  it('cuelga del shell propio con new, history, archive y :public_id perezosas', () => {
    expect(IMPORTS_ROUTES[0].component).toBe(ImportsShellComponent);
    expect(IMPORTS_ROUTES[0].children!.map((route) => route.path)).toEqual(['', 'new', 'history', 'archive', ':public_id/reconciliation', ':public_id']);
    expect(child('').redirectTo).toBe('new');
    for (const path of ['new', 'history', 'archive', ':public_id/reconciliation', ':public_id']) {
      expect(child(path).loadComponent).withContext(path).toEqual(jasmine.any(Function));
      expect(child(path).component).withContext(path).toBeUndefined();
    }
  });

  it('new y :public_id cargan el run-shell; history y archive su página', async () => {
    expect(await load('new')).toBe(RunShellComponent);
    expect(await load(':public_id')).toBe(RunShellComponent);
    expect(await load('history')).toBe(ImportHistoryPageComponent);
    expect(await load('archive')).toBe(ImportArchivePageComponent);
    expect(await load(':public_id/reconciliation')).toBe(ReconciliationPageComponent);
  });

  it('pestañas «Nueva importación», «Historial» y «Datos del sistema anterior», en ese orden', () => {
    expect(IMPORTS_TABS.map((tab) => [tab.id, tab.label, tab.route])).toEqual([
      ['new', 'Nueva importación', `${IMPORTS_BASE_ROUTE}/new`],
      ['history', 'Historial', `${IMPORTS_BASE_ROUTE}/history`],
      ['archive', 'Datos del sistema anterior', `${IMPORTS_BASE_ROUTE}/archive`],
    ]);
  });

  it('/admin/settings/bulk-uploads sigue redirigiendo al historial', async () => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          {
            path: 'admin/settings',
            children: [
              { path: 'imports', component: StubComponent, children: [{ path: 'history', component: StubComponent }] },
              BULK_UPLOADS_LEGACY_REDIRECT,
            ],
          },
        ]),
      ],
    });
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/admin/settings/bulk-uploads');
    expect(router.url).toBe('/admin/settings/imports/history');
  });
});
