import { Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { of } from 'rxjs';

import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { ProductCreatePageComponent } from '../../../products/pages/product-create-page/product-create-page.component';
import {
  readProductListParams,
  readProductListReturnParams,
  toProductListReturnParams,
} from '../../../products/utils/product-list-url.util';
import { DataCollectionTemplatesService } from '../../services/data-collection-templates.service';
import { MetadataFieldsService } from '../../services/metadata-fields.service';
import { isPanelReturnUrl } from '../../utils/template-editor.util';
import { TemplateEditorComponent } from './template-editor.component';

@Component({ template: '' })
class ProductStubComponent {}

/**
 * QUI-1331 — Como administrador de una tienda de servicios, quiero volver al
 * producto al terminar de «Diseñar» su formulario, aunque haya llegado desde una
 * lista filtrada, para no perder lo que llevaba sin guardar.
 */
describe('TemplateEditorComponent · regreso al producto (QUI-1331)', () => {
  let harness: RouterTestingHarness;
  let router: Router;

  beforeEach(async () => {
    const template = { id: 9, name: 'Recepción', entity_type: 'service_session', status: 'active', sections: [] };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([
          { path: 'admin/products/edit/:id', component: ProductStubComponent },
          { path: 'admin/data-collection/templates/:id/edit', component: TemplateEditorComponent },
        ]),
        {
          provide: DataCollectionTemplatesService,
          useValue: { getOne: () => of(template), update: () => of(template), assignProducts: () => of({}) },
        },
        { provide: MetadataFieldsService, useValue: { getFields: () => of([]) } },
        { provide: HttpClient, useValue: { get: () => of({ data: [] }) } },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning', 'info']),
        },
      ],
    }).overrideComponent(TemplateEditorComponent, { set: { template: '', imports: [] } });
    harness = await RouterTestingHarness.create();
    router = TestBed.inject(Router);
  });

  /** «Diseñar» real de la pantalla de producto, con el router real. */
  const design = async () => {
    const page = Object.create(ProductCreatePageComponent.prototype) as ProductCreatePageComponent;
    Object.assign(page, { router, intakeTemplateId: () => 9, saveIntakeDraft: () => undefined });
    page.openTemplateManager();
    await harness.fixture.whenStable();
    return harness.routeDebugElement!.componentInstance as TemplateEditorComponent;
  };

  const lists: Record<string, Record<string, string>> = {
    'sin filtros': {},
    'con categoría': { category_id: '7' },
    'en la pestaña Todos': { usage_nature: 'all' },
    'con una búsqueda con tildes, espacios y símbolos': {
      search: "pan & café + 100% = ¿1.5? *(d'oro)~ #1",
    },
  };

  for (const [name, params] of Object.entries(lists)) {
    it(`desde una lista ${name}, volver y guardar regresan al producto con sus filtros`, async () => {
      const state = readProductListParams({ ...params, page: '2' });
      await router.navigate(['/admin/products/edit', 5], {
        queryParams: toProductListReturnParams(state),
      });
      const productParams = router.parseUrl(router.url).queryParams;

      const editor = await design();
      expect(router.url).toContain('/admin/data-collection/templates/9/edit');

      // Flecha de volver.
      expect(editor.returnPath()).toBe('/admin/products/edit/5');
      expect(editor.returnQuery()).toEqual({ ...productParams, restoreDraft: '1' });

      editor.save();
      await harness.fixture.whenStable();

      const back = router.parseUrl(router.url);
      expect(router.url.split('?')[0]).toBe('/admin/products/edit/5');
      expect(back.queryParams['restoreDraft']).toBe('1');
      expect(readProductListParams(readProductListReturnParams(back.queryParams)!)).toEqual(state);
    });
  }

  it('sigue rechazando destinos fuera del panel o mal codificados', () => {
    expect(isPanelReturnUrl('/admin/services/stations')).toBeTrue();
    for (const url of [
      null,
      '',
      'https://evil.example',
      '//evil.example',
      '/admin/..//evil.example',
      '/admin/%2F%2Fevil.example',
      '/admin/x?a=https://evil.example',
      '/admin/x?a=%ZZ',
      '/pos',
    ]) {
      expect(isPanelReturnUrl(url)).withContext(String(url)).toBeFalse();
    }
  });
});
