import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';

import { ImportLauncher } from './import-launcher.service';
import {
  buildImportReturn,
  isValidImportReturn,
  parseImportReturn,
} from '../../private/modules/store/settings/imports/constants/import-return';

@Component({ standalone: true, template: '' })
class StubComponent {}

describe('ImportLauncher (u5-01, §14.2)', () => {
  let router: Router;
  let launcher: ImportLauncher;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          { path: 'admin/products', component: StubComponent },
          { path: 'admin/customers', component: StubComponent },
          { path: 'admin/settings/imports/new', component: StubComponent },
        ]),
      ],
    });
    router = TestBed.inject(Router);
    launcher = TestBed.inject(ImportLauncher);
  });

  it('desde /admin/products?status=draft&search=ana navega a new con context y return sin search', async () => {
    await router.navigateByUrl('/admin/products?status=draft&search=ana');
    await launcher.open({ target: 'products' });
    expect(router.url).toBe(
      '/admin/settings/imports/new?context=products&return=%2Fadmin%2Fproducts%3Fstatus%3Ddraft',
    );
  });

  it('desde /admin/products?search=juan el return guardado no lleva search', async () => {
    await router.navigateByUrl('/admin/products?search=juan');
    await launcher.open({ target: 'products' });
    const params = router.parseUrl(router.url).queryParams;
    expect(params['return']).toBe('/admin/products');
    expect(router.url).not.toContain('juan');
  });

  it('conserva solo status, type, tab y page; descarta el resto (category_id, q, email…)', async () => {
    await router.navigateByUrl('/admin/customers?tab=active&page=2&type=b2b&q=ana&email=a@b.co&category_id=3');
    await launcher.open({ target: 'customers', movement: 'create' });
    const params = router.parseUrl(router.url).queryParams;
    expect(params['context']).toBe('customers');
    expect(params['movement']).toBe('create');
    const back = router.parseUrl(params['return']);
    expect(back.queryParams).toEqual({ tab: 'active', page: '2', type: 'b2b' });
  });

  it('desde la organización no guarda camino de vuelta: su lista no es una pantalla de la tienda (u5-19)', async () => {
    await router.navigateByUrl('/admin/products');
    await launcher.open({ target: 'products', fromOrganization: true });
    expect(router.url).toBe('/admin/settings/imports/new?context=products');
  });

  it('un módulo sin botón en esta fase no abre el importador', async () => {
    await router.navigateByUrl('/admin/products');
    expect(launcher.canOpen('products')).toBeTrue();
    expect(launcher.canOpen('customers')).toBeTrue();
    expect(launcher.canOpen('inventory_adjustments')).toBeTrue();
    for (const target of ['suppliers', 'purchase_orders', 'employees', 'org_inventory_adjustments'] as const) {
      expect(launcher.canOpen(target)).withContext(target).toBeFalse();
      expect(await launcher.open({ target })).withContext(target).toBeFalse();
    }
    expect(router.url).toBe('/admin/products');
  });
});

describe('return del importador: validación (u5-01, §2.4)', () => {
  const parse = (url: string) => TestBed.inject(Router).parseUrl(url);

  beforeEach(() => TestBed.configureTestingModule({ providers: [provideRouter([])] }));

  it('acepta solo rutas internas del panel', () => {
    expect(isValidImportReturn('/admin/products?status=draft')).toBeTrue();
    for (const bad of ['//evil.com', 'https://evil.com', 'javascript:alert(1)', '/\\evil.com', '/admin//evil.com', '/login', '', 42, null]) {
      expect(isValidImportReturn(bad)).withContext(String(bad)).toBeFalse();
    }
  });

  it('parte el return en ruta y query params para router.navigate', () => {
    expect(parseImportReturn('/admin/products?status=draft', parse)).toEqual({
      route: '/admin/products',
      queryParams: { status: 'draft' },
    });
    expect(parseImportReturn('/admin/products?status=draft&search=juan', parse)).toEqual({
      route: '/admin/products',
      queryParams: { status: 'draft' },
    });
    expect(parseImportReturn('javascript:alert(1)', parse)).toBeNull();
  });

  it('buildImportReturn arma path + params permitidos', () => {
    expect(buildImportReturn(parse('/admin/products?status=draft&search=ana'))).toBe('/admin/products?status=draft');
    expect(buildImportReturn(parse('/pos'))).toBeNull();
  });

  it('un segmento con ? codificado no parte el return', () => {
    const value = buildImportReturn(parse('/admin/catalog/a%3Fb?status=draft'));
    expect(value).toBe('/admin/catalog/a%3Fb?status=draft');
    expect(parseImportReturn(value, parse)).toEqual({ route: '/admin/catalog/a?b', queryParams: { status: 'draft' } });
  });
});
