import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';

import { IMPORTS_BASE_ROUTE, IMPORTS_ROUTES, IMPORTS_TABS } from './imports.routes';
import { BULK_UPLOADS_LEGACY_REDIRECT } from './imports-legacy-redirect';
import { ModuleTabsShellComponent } from '../../../../../shared/components/module-tabs-shell/module-tabs-shell.component';

@Component({ standalone: true, template: '' })
class StubComponent {}

describe('Importador — rutas (T0.2)', () => {
  it('cuelga del shell con pestañas Nueva importación e Historial, en ese orden', () => {
    const shell = IMPORTS_ROUTES[0];
    expect(shell.component).toBe(ModuleTabsShellComponent);
    expect(shell.data?.['moduleTitle']).toBe('Importador');
    expect(IMPORTS_TABS.map((tab) => [tab.label, tab.route])).toEqual([
      ['Nueva importación', `${IMPORTS_BASE_ROUTE}/new`],
      ['Historial', `${IMPORTS_BASE_ROUTE}/history`],
    ]);
    expect(shell.children?.map((child) => child.path)).toEqual(['', 'new', 'history']);
    expect(shell.children?.[0].redirectTo).toBe('new');
  });

  it('Historial reutiliza la página actual de cargas, sin su propia cabecera', async () => {
    const history = IMPORTS_ROUTES[0].children!.find((child) => child.path === 'history')!;
    expect(history.data?.['embedded']).toBeTrue();
    const loaded = await (history.loadComponent as () => Promise<unknown>)();
    const { BulkUploadHistoryPageComponent } = await import(
      '../../bulk-uploads/pages/bulk-upload-history-page.component'
    );
    expect(loaded).toBe(BulkUploadHistoryPageComponent);
  });

  it('/admin/settings/bulk-uploads redirige a /admin/settings/imports/history', async () => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          {
            path: 'admin/settings',
            children: [
              {
                path: 'imports',
                component: StubComponent,
                children: [{ path: 'history', component: StubComponent }],
              },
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
