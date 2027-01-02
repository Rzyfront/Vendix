import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { provideMockStore } from '@ngrx/store/testing';
import { NEVER, of } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { initialAuthState } from '../../../../../../core/store/auth/auth.reducer';
import { initialConfigState } from '../../../../../../core/store/config/config.reducer';
import { initialTenantState } from '../../../../../../core/store/tenant/tenant.reducer';
import { ProductCreatePageComponent } from './product-create-page.component';

/**
 * Como encargado del catálogo, al abrir un producto para editarlo, quiero ver
 * qué importación lo creó (e2-11, ODD §16.5).
 */
describe('ProductCreatePageComponent · insignia de importación (e2-11)', () => {
  function badge(params: Record<string, string>) {
    // The page asks the session for many things; none of them matters here.
    const session = new Proxy({} as Record<string | symbol, unknown>, {
      get: (_target, key) => (String(key).endsWith('$') ? NEVER : () => false),
    });
    TestBed.configureTestingModule({
      imports: [ProductCreatePageComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { auth: initialAuthState, config: initialConfigState, tenant: initialTenantState } }),
        { provide: AuthFacade, useValue: session },
        {
          provide: ActivatedRoute,
          useValue: {
            params: of(params),
            queryParamMap: of(convertToParamMap({})),
            snapshot: { params, queryParams: {}, queryParamMap: convertToParamMap({}), paramMap: convertToParamMap(params) },
          },
        },
      ],
    }).overrideComponent(ProductCreatePageComponent, { set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] } });
    const page = TestBed.createComponent(ProductCreatePageComponent);
    // The product never answers: only the head of the page is painted.
    page.detectChanges();
    return (page.nativeElement as HTMLElement).querySelector('app-import-created-badge') as (HTMLElement & { entityId: unknown }) | null;
  }

  it('al editar pregunta por el producto de la URL, sin esperar a que cargue', () => {
    const el = badge({ id: '501' })!;
    expect(el.getAttribute('entity')).toBe('products');
    expect(el.entityId).toBe(501);
  });
});
