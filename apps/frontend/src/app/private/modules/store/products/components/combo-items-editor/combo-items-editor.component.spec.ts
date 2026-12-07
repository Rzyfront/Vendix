import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ComboItemsEditorComponent } from './combo-items-editor.component';

/** QUI-432 — products a combo includes, edited from the product form. */
describe('ComboItemsEditorComponent', () => {
  let http: HttpTestingController;

  const create = () => {
    const fixture = TestBed.createComponent(ComboItemsEditorComponent);
    fixture.componentRef.setInput('excludeProductId', 5);
    return fixture;
  };

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [ComboItemsEditorComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('offers only simple active products: no services, no variants, no serials, never the combo itself', () => {
    const fixture = create();
    const req = http.expectOne((r) => r.url.endsWith('/store/products'));
    expect(req.request.params.get('state')).toBe('active');
    req.flush({
        data: [
          { id: 5, name: 'El combo', product_type: 'physical' },
          { id: 201, name: 'Hamburguesa', sku: 'HAM', product_type: 'physical' },
          { id: 202, name: 'Corte', product_type: 'service' },
          { id: 203, name: 'Camiseta', product_type: 'physical', variant_count: 3 },
          { id: 204, name: 'Gaseosa', product_type: 'physical', has_variants: false },
          { id: 205, name: 'Celular', product_type: 'physical', requires_serial_numbers: true },
        ],
      });

    const labels = fixture.componentInstance
      .optionsFor({ product_id: null, quantity: 1 })
      .map((o) => o.label);
    expect(labels).toEqual(['Hamburguesa', 'Gaseosa']);
  });

  it('adds, edits and removes rows through the two-way bound items', () => {
    const fixture = create();
    http
      .expectOne((req) => req.url.endsWith('/store/products'))
      .flush({ data: [{ id: 201, name: 'Hamburguesa', product_type: 'physical' }] });
    const editor = fixture.componentInstance;

    editor.addRow();
    editor.setProduct(0, 201);
    editor.setQuantity(0, '2');
    expect(editor.items()).toEqual([{ product_id: 201, quantity: 2, name: 'Hamburguesa' }]);

    editor.addRow();
    editor.removeRow(0);
    expect(editor.items()).toEqual([{ product_id: null, quantity: 1 }]);
  });

  it('a product chosen in one row is not offered again in another row', () => {
    const fixture = create();
    http
      .expectOne((req) => req.url.endsWith('/store/products'))
      .flush({
        data: [
          { id: 201, name: 'Hamburguesa', product_type: 'physical' },
          { id: 204, name: 'Gaseosa', product_type: 'physical' },
        ],
      });
    const editor = fixture.componentInstance;
    editor.addRow();
    editor.setProduct(0, 201);
    editor.addRow();

    const [first, second] = editor.items();
    expect(editor.optionsFor(second).map((o) => o.label)).toEqual(['Gaseosa']);
    expect(editor.optionsFor(first).map((o) => o.label)).toEqual(['Hamburguesa', 'Gaseosa']);
  });

  it('a saved component outside the loaded page still shows its name', () => {
    const fixture = create();
    http.expectOne((req) => req.url.endsWith('/store/products')).flush({ data: [] });

    const options = fixture.componentInstance.optionsFor({
      product_id: 900,
      quantity: 1,
      name: 'Vaso térmico',
    });
    expect(options).toEqual([{ value: 900, label: 'Vaso térmico' }]);
  });
});
