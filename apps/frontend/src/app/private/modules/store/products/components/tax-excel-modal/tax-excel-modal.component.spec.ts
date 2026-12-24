import {
  provideHttpClient,
} from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components';
import type {
  TaxExcelChange,
  TaxExcelPreview,
  TaxHistoryBatch,
} from '../../services/product-taxes.service';
import { TaxExcelModalComponent } from './tax-excel-modal.component';

/** QUI-1209, vía B: descargar, editar, subir, revisar el resumen y aprobar. */
describe('TaxExcelModalComponent (QUI-1209)', () => {
  let fixture: ComponentFixture<TaxExcelModalComponent>;
  let http: HttpTestingController;
  let toast: { success: jasmine.Spy };
  let changed: number;
  let owner: boolean;
  let permissions: string[];

  const change = (id: number, over: Partial<TaxExcelChange> = {}): TaxExcelChange => ({
    product_id: id,
    name: `Producto ${id}`,
    sku: null,
    from: 'IVA 19 %',
    to: 'Exento',
    price: 'El precio final no cambia.',
    price_changes: false,
    tax_category_id: 10,
    excluded: false,
    fingerprint: `f${id}`,
    ...over,
  });
  const plan = (over: Partial<TaxExcelPreview> = {}): TaxExcelPreview => ({
    batch_id: 'lote',
    rows: 3,
    unchanged: 1,
    changes: [change(1), change(2)],
    issues: [],
    ...over,
  });
  const entry = (over: Partial<TaxHistoryBatch> = {}): TaxHistoryBatch => ({
    batch_id: 'viejo',
    via: 'vex',
    approved_by: 'Ana Prueba',
    created_at: '2026-12-24T10:00:00Z',
    reason: null,
    products: 1,
    reverted: false,
    items: [{ product_id: 1, name: 'Queso', from: 'IVA 19 %', to: 'Exento' }],
    ...over,
  });

  beforeEach(() => {
    owner = false;
    permissions = ['store:products:taxes:approve'];
    toast = { success: jasmine.createSpy('success') };
    TestBed.configureTestingModule({
      imports: [TaxExcelModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ToastService, useValue: toast },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => owner,
            hasPermission: (p: string) => permissions.includes(p),
          },
        },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(TaxExcelModalComponent);
    changed = 0;
    fixture.componentInstance.changed.subscribe(() => changed++);
  });
  afterEach(() => {
    fixture.destroy();
    http.verify();
  });

  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const post = (end: string) =>
    http.expectOne((r) => r.method === 'POST' && r.url.endsWith(end));
  const text = () => document.body.textContent?.replace(/\s+/g, ' ') ?? '';
  const click = async (label: string) => {
    const button = [...document.querySelectorAll('button')].find((b) =>
      b.textContent?.trim().startsWith(label),
    );
    expect(button).withContext(label).toBeDefined();
    button?.click();
    await settle();
  };
  const open = async (history: TaxHistoryBatch[] = []) => {
    fixture.componentRef.setInput('isOpen', true);
    await settle();
    http.expectOne((r) => r.url.endsWith('/taxes/changes')).flush({ data: history });
    await settle();
  };
  const upload = async (result: TaxExcelPreview) => {
    const input = document.querySelector<HTMLInputElement>('input[type=file]');
    const files = new DataTransfer();
    files.items.add(new File(['x'], 'impuestos.xlsx'));
    if (input) input.files = files.files;
    input?.dispatchEvent(new Event('change'));
    await settle();
    post('/excel/preview').flush({ data: result });
    await settle();
  };

  it('subir muestra el resumen y no aplica nada por su cuenta', async () => {
    await open();
    await upload(
      plan({
        changes: [
          change(1),
          change(2, { price_changes: true, price: 'De $11.900 a $10.000.' }),
        ],
        issues: [{ row: 4, name: 'Pan', message: 'Ese impuesto no existe.' }],
      }),
    );
    expect(text()).toContain('2 productos por cambiar');
    expect(text()).toContain('El precio final al cliente cambia en 1 producto.');
    expect(text()).toContain('Las facturas ya emitidas no cambian.');
    expect(text()).toContain('1 fila no se puede aplicar');
    expect(text()).toContain('Fila 4, Pan:');
    expect(changed).toBe(0);
  });

  it('dice cuando el precio final no cambia, y sin cambios no deja aplicar', async () => {
    await open();
    await upload(plan());
    expect(text()).toContain('El precio final al cliente no cambia.');
    await click('Volver');
    http.expectOne((r) => r.url.endsWith('/taxes/changes')).flush({ data: [] });
    await settle();
    await upload(plan({ changes: [] }));
    expect(text()).toContain('El archivo no trae cambios');
    expect(text()).not.toContain('Aplicar a');
  });

  it('aplica en tandas de 100 con el mismo lote y muestra lo que no se pudo', async () => {
    await open();
    await upload(
      plan({ changes: Array.from({ length: 150 }, (_, i) => change(i + 1)) }),
    );
    await click('Aplicar a 150 productos');
    const first = post('/excel/apply');
    expect(first.request.body.batch_id).toBe('lote');
    expect(first.request.body.items).toHaveSize(100);
    expect(Object.keys(first.request.body.items[0]).sort()).toEqual([
      'excluded',
      'fingerprint',
      'product_id',
      'tax_category_id',
    ]);
    first.flush({ data: { batch_id: 'lote', applied: 100, results: [] } });
    const second = post('/excel/apply');
    expect(second.request.body.batch_id).toBe('lote');
    expect(second.request.body.items).toHaveSize(50);
    second.flush({
      data: {
        batch_id: 'lote',
        applied: 49,
        results: [
          { product_id: 150, name: 'Producto 150', status: 'error', message: 'Cambió después.' },
        ],
      },
    });
    await settle();
    expect(text()).toContain('149 productos con impuesto nuevo.');
    expect(text()).toContain('1 producto sin cambiar');
    expect(text()).toContain('Cambió después.');
    expect(changed).toBe(1);
  });

  it('si una tanda falla, informa lo que sí se aplicó', async () => {
    await open();
    await upload(
      plan({ changes: Array.from({ length: 150 }, (_, i) => change(i + 1)) }),
    );
    await click('Aplicar a 150 productos');
    post('/excel/apply').flush({
      data: { batch_id: 'lote', applied: 100, results: [] },
    });
    post('/excel/apply').flush({}, { status: 500, statusText: 'Error' });
    http.expectOne((r) => r.url.endsWith('/taxes/changes')).flush({ data: [] });
    await settle();
    expect(text()).toContain('100 productos con impuesto nuevo.');
    expect(document.querySelector('[role=alert]')).not.toBeNull();
    expect(changed).toBe(1);
  });

  it('si se corta en la primera tanda, refresca la lista y el historial', async () => {
    await open();
    await upload(plan());
    await click('Aplicar a 2 productos');
    post('/excel/apply').error(new ProgressEvent('error'));
    http.expectOne((r) => r.url.endsWith('/taxes/changes')).flush({ data: [] });
    await settle();
    expect(document.querySelector('[role=alert]')).not.toBeNull();
    expect(changed).toBe(1);
  });

  it('el historial dice quién, por qué vía y el antes y después; se deshace completo', async () => {
    await open([entry(), entry({ batch_id: 'otro', via: 'excel', reverted: true })]);
    expect(text()).toContain('1 producto · Vex');
    expect(text()).toContain('Ana Prueba');
    expect(text()).toContain('IVA 19 % → Exento');
    await click('Deshacer');
    post('/changes/viejo/revert').flush({
      data: { applied: 100, failed: 0, remaining: 5, results: [] },
    });
    post('/changes/viejo/revert').flush({
      data: { applied: 5, failed: 0, remaining: 0, results: [] },
    });
    http.expectOne((r) => r.url.endsWith('/taxes/changes')).flush({ data: [] });
    await settle();
    expect(toast.success).toHaveBeenCalledOnceWith(
      '105 productos con el impuesto anterior.',
    );
    expect(changed).toBe(1);
  });

  it('al deshacer por tandas cuenta cada producto fallido una sola vez', async () => {
    const row = (product_id: number, status: string, message = '') => ({
      product_id,
      name: `P${product_id}`,
      status,
      message,
    });
    await open([entry()]);
    await click('Deshacer');
    // El 2 falla y luego sí se devuelve; el 3 falla siempre; el 4, en la segunda.
    post('/changes/viejo/revert').flush({
      data: {
        applied: 1,
        failed: 2,
        remaining: 2,
        results: [row(1, 'applied'), row(2, 'error'), row(3, 'skipped')],
      },
    });
    post('/changes/viejo/revert').flush({
      data: {
        applied: 1,
        failed: 2,
        remaining: 0,
        results: [
          row(2, 'applied'),
          row(4, 'error'),
          row(1, 'unchanged'),
          row(3, 'skipped'),
        ],
      },
    });
    http.expectOne((r) => r.url.endsWith('/taxes/changes')).flush({ data: [] });
    await settle();
    expect(toast.success).toHaveBeenCalledOnceWith(
      '2 productos con el impuesto anterior. 2 productos sin tocar.',
    );
  });

  it('T37.5 · sin aprobar impuestos prepara y revisa, pero no aplica ni deshace', async () => {
    permissions = ['store:products:bulk_update'];
    await open([entry()]);
    expect(text()).toContain('1 producto · Vex');
    expect(text()).not.toContain('Deshacer');
    await upload(plan());
    expect(text()).toContain('2 productos por cambiar');
    expect(text()).toContain(
      'Solo el dueño o el contador pueden aplicar estos cambios.',
    );
    expect(text()).not.toContain('Aplicar a');
  });

  it('T37.5 · el dueño aplica siempre', async () => {
    owner = true;
    permissions = [];
    await open([entry()]);
    expect(text()).toContain('Deshacer');
    await upload(plan());
    expect(text()).toContain('Aplicar a 2 productos');
    expect(text()).not.toContain('Solo el dueño');
  });

  it('si no se deshizo nada, dice por qué', async () => {
    await open([entry()]);
    await click('Deshacer');
    post('/changes/viejo/revert').flush({
      data: {
        applied: 0,
        failed: 1,
        remaining: 0,
        results: [
          { product_id: 1, name: 'P1', status: 'skipped', message: 'Motivo real.' },
        ],
      },
    });
    http.expectOne((r) => r.url.endsWith('/taxes/changes')).flush({ data: [] });
    await settle();
    expect(text()).toContain('Motivo real.');
  });
});
