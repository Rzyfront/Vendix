import { NO_ERRORS_SCHEMA } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { ActivatedRoute, Router } from '@angular/router';
import { Observable, of, throwError } from 'rxjs';

import { PopComponent } from './pop.component';
import { PopCartService } from './services/pop-cart.service';
import { PurchaseOrdersService } from '../services';
import { ProductsService } from '../../products/services/products.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { DispatchNotesService } from '../../dispatch-notes/services/dispatch-notes.service';
import { VexiUiHostRegistry } from '../../../../../core/services/vexi-ui-host.registry';
import { BulkUploadLogService } from '../../bulk-uploads/services/bulk-upload-log.service';
import { UomService } from '../services/uom.service';
import { documentLinesToPopBulkRows } from './components/pop-bulk-data-modal.component';
import {
  DOCUMENT_LINES_COPY,
  DocumentLinesApi,
  ImportDocumentLine,
  ImportDocumentLines,
} from '../../settings/imports/services/document-lines.api';
import type { AddToPopCartRequest } from './interfaces/pop-cart.interface';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';

const PUBLIC_ID = '3f2b8c1e-9a4d-4c2e-8f1a-0b6d7e5c4a21';
const HANDOFF = { public_id: PUBLIC_ID, table_id: '42' };

/** 30 rows of the Importador: 28 matched, 2 without product (u3-16). */
function importView(): ImportDocumentLines {
  const lines: ImportDocumentLine[] = Array.from({ length: 28 }, (_, i) => ({
    product_id: 100 + i,
    sku: `SKU-${i + 1}`,
    name: `Producto ${i + 1}`,
    quantity: i + 1,
    unit_cost: 1000 + i,
  }));
  return {
    lines,
    unmatched: [
      { row_ref: 'S1!A30', label: 'Tornillo sin catálogo' },
      { row_ref: 'S1!A31', label: 'REF-999' },
    ],
  };
}

/**
 * u5-20 — POP receives the lines of «Llevar a la orden de compra» with
 * `?import_run&table` (API simulated). The template is not mounted: the
 * component's entry points run with the cart, the backend and the toast
 * replaced, like `pop.component.spec.ts`.
 */
describe('PopComponent — líneas del Importador (u5-20)', () => {
  let cart: {
    currentState: { items: unknown[] };
    cartState$: Observable<unknown>;
    addPrebulkItems: jasmine.Spy;
  };
  let toast: { success: jasmine.Spy; warning: jasmine.Spy; error: jasmine.Spy; info: jasmine.Spy };
  let api: { lines: jasmine.Spy; handedOff: jasmine.Spy };
  let router: { navigate: jasmine.Spy };
  let bulkLog: { register: jasmine.Spy };
  let queryParams: Record<string, unknown>;
  let routeId: string | null;

  /**
   * `render: false` runs the entry points without the template (like
   * `pop.component.spec.ts`); `render: true` mounts the real template with
   * its child components ignored (only `app-icon`).
   */
  function createFixture(render = false): ComponentFixture<PopComponent> {
    TestBed.configureTestingModule({
      providers: [
        { provide: PopCartService, useValue: cart },
        { provide: PurchaseOrdersService, useValue: {} },
        { provide: ProductsService, useValue: { getProductById: () => of(null) } },
        {
          provide: ActivatedRoute,
          useValue: {
            paramMap: of({ get: () => routeId }),
            queryParams: of(queryParams),
          },
        },
        { provide: Router, useValue: router },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: {} },
        { provide: AuthFacade, useValue: { getUserId: () => 1, storeSupportsIngredients: () => false } },
        { provide: DispatchNotesService, useValue: {} },
        { provide: VexiUiHostRegistry, useValue: { register: () => undefined, unregister: () => undefined } },
        { provide: BulkUploadLogService, useValue: bulkLog },
        { provide: UomService, useValue: { getCatalog: () => of({ success: true, data: [] }) } },
        { provide: DocumentLinesApi, useValue: api },
      ],
    });
    TestBed.overrideComponent(
      PopComponent,
      render
        ? { set: { imports: [IconComponent], schemas: [NO_ERRORS_SCHEMA] } }
        : { set: { template: '', imports: [] } },
    );
    const fixture = TestBed.createComponent(PopComponent);
    // `loadOrder` (with `/pop/:id`) is not under test here.
    spyOn(fixture.componentInstance as unknown as { loadOrder: (id: number) => void }, 'loadOrder');
    return fixture;
  }

  const create = (): PopComponent => createFixture().componentInstance;

  const addedRequests = (): AddToPopCartRequest[] =>
    cart.addPrebulkItems.calls.mostRecent().args[0] as AddToPopCartRequest[];

  beforeEach(() => {
    cart = {
      currentState: { items: [] },
      cartState$: of({ items: [], summary: {} }),
      addPrebulkItems: jasmine.createSpy('addPrebulkItems').and.returnValue(of({ items: [] })),
    };
    toast = {
      success: jasmine.createSpy('success'),
      warning: jasmine.createSpy('warning'),
      error: jasmine.createSpy('error'),
      info: jasmine.createSpy('info'),
    };
    api = {
      lines: jasmine.createSpy('lines').and.returnValue(of(importView())),
      handedOff: jasmine.createSpy('handedOff').and.returnValue(of({ status: 'completed' })),
    };
    router = { navigate: jasmine.createSpy('navigate').and.resolveTo(true) };
    bulkLog = { register: jasmine.createSpy('register').and.returnValue(of(true)) };
    queryParams = { import_run: PUBLIC_ID, table: '42' };
    routeId = null;
  });

  describe('con ?import_run&table', () => {
    it('carga las 28 líneas emparejadas al carrito por la carga de hoy', async () => {
      const component = create();
      await component.ngOnInit();

      expect(api.lines).toHaveBeenCalledOnceWith(HANDOFF);
      expect(cart.addPrebulkItems).toHaveBeenCalledTimes(1);
      const requests = addedRequests();
      expect(requests.length).toBe(28);
      // Same shape as a matched row of `pop-bulk-data-modal` (prebulk keyed by code).
      expect(requests[0]).toEqual(
        jasmine.objectContaining({
          quantity: 1,
          unit_cost: 1000,
          is_prebulk: true,
          product: jasmine.objectContaining({ id: 0, name: 'Producto 1', code: 'SKU-1', cost: 1000 }),
          prebulk_data: jasmine.objectContaining({ name: 'Producto 1', code: 'SKU-1' }),
        }),
      );
      expect(requests[27].quantity).toBe(28);
      expect(toast.success).toHaveBeenCalledWith('28 líneas de la importación cargadas');
    });

    it('muestra «2 líneas sin producto» con su etiqueta', async () => {
      const component = create();
      await component.ngOnInit();

      const notice = component.importLinesNotice();
      expect(notice.length).toBe(1);
      expect(notice[0].title).toBe('2 líneas sin producto');
      expect(notice[0].labels).toEqual(['Tornillo sin catálogo', 'REF-999']);

      component.dismissImportLinesNotice();
      expect(component.importLinesNotice()).toEqual([]);
    });

    it('al tomarlas cierra la importación (handed-off) y quita los parámetros de la URL', async () => {
      const component = create();
      await component.ngOnInit();

      expect(api.handedOff).toHaveBeenCalledOnceWith(HANDOFF);
      expect(router.navigate).toHaveBeenCalledWith([], jasmine.objectContaining({
        queryParams: { import_run: null, table: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      }));
    });

    it('no las anota en el registro de cargas masivas (su rastro es la importación)', async () => {
      const component = create();
      await component.ngOnInit();
      expect(component['pendingBulkUploads']).toEqual([]);
    });

    it('si el servidor no entrega las líneas: error con su mensaje, sin carrito ni cierre', async () => {
      api.lines.and.returnValue(
        throwError(
          () =>
            new HttpErrorResponse({
              status: 403,
              error: { error_code: 'AUTH_PERM_001', message: 'Necesitas permiso para crear órdenes de compra o remisiones.' },
            }),
        ),
      );
      const component = create();
      await component.ngOnInit();

      expect(toast.error).toHaveBeenCalledWith('Necesitas permiso para crear órdenes de compra o remisiones.');
      expect(cart.addPrebulkItems).not.toHaveBeenCalled();
      expect(api.handedOff).not.toHaveBeenCalled();
      expect(component.importLinesNotice()).toEqual([]);
      expect(router.navigate).toHaveBeenCalledTimes(1);
    });

    it('si el cierre falla, las líneas quedan y avisa', async () => {
      api.handedOff.and.returnValue(
        throwError(() => new HttpErrorResponse({ status: 409, error: { message: 'Esta importación ya no se puede llevar al asistente.' } })),
      );
      const component = create();
      await component.ngOnInit();
      await Promise.resolve();

      expect(cart.addPrebulkItems).toHaveBeenCalledTimes(1);
      expect(toast.warning).toHaveBeenCalledWith(
        `${DOCUMENT_LINES_COPY.handOffError} Esta importación ya no se puede llevar al asistente.`,
      );
    });

    it('una importación sin líneas avisa y no la cierra', async () => {
      api.lines.and.returnValue(of({ lines: [], unmatched: [] }));
      const component = create();
      await component.ngOnInit();

      expect(toast.warning).toHaveBeenCalledWith(DOCUMENT_LINES_COPY.empty);
      expect(cart.addPrebulkItems).not.toHaveBeenCalled();
      expect(api.handedOff).not.toHaveBeenCalled();
    });

    it('en una orden existente (/pop/:id) no toma las líneas', async () => {
      routeId = '15';
      const component = create();
      await component.ngOnInit();

      expect(api.lines).not.toHaveBeenCalled();
      expect(cart.addPrebulkItems).not.toHaveBeenCalled();
    });
  });

  describe('en pantalla', () => {
    async function render(): Promise<ComponentFixture<PopComponent>> {
      const fixture = createFixture(true);
      fixture.detectChanges(); // ngOnInit
      await fixture.whenStable();
      fixture.detectChanges();
      return fixture;
    }

    it('el aviso «2 líneas sin producto» se ve con sus etiquetas y «Cerrar aviso» lo quita', async () => {
      const fixture = await render();
      const host: HTMLElement = fixture.nativeElement;

      expect(host.textContent).toContain('2 líneas sin producto');
      expect(host.textContent).toContain(DOCUMENT_LINES_COPY.unmatchedHint);
      const labels = Array.from(host.querySelectorAll('[role="status"] li')).map((li) => li.textContent?.trim());
      expect(labels).toEqual(['Tornillo sin catálogo', 'REF-999']);

      host.querySelector<HTMLButtonElement>('button[aria-label="Cerrar aviso"]')!.click();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(host.textContent).not.toContain('2 líneas sin producto');
    });

    it('sin ?import_run no hay aviso', async () => {
      queryParams = {};
      const fixture = await render();

      expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('sin producto');
      expect(api.lines).not.toHaveBeenCalled();
    });
  });

  describe('sin ?import_run (igual que hoy, D4)', () => {
    it('no pide líneas, no toca el carrito ni la URL', async () => {
      queryParams = {};
      const component = create();
      await component.ngOnInit();

      expect(api.lines).not.toHaveBeenCalled();
      expect(api.handedOff).not.toHaveBeenCalled();
      expect(cart.addPrebulkItems).not.toHaveBeenCalled();
      expect(router.navigate).not.toHaveBeenCalled();
      expect(component.importLinesNotice()).toEqual([]);
    });

    it('parámetros mal formados se ignoran', async () => {
      queryParams = { import_run: 'no-es-uuid', table: '42' };
      const component = create();
      await component.ngOnInit();

      expect(api.lines).not.toHaveBeenCalled();
      expect(router.navigate).not.toHaveBeenCalled();
    });

    it('la carga masiva de hoy sigue igual: registra el archivo y agrega al carrito', () => {
      const component = create();
      component.onBulkDataReceived({
        items: [
          { name: 'Tornillo', sku: 'T-1', unit_cost: 500, quantity: 4, product_id: 9, will_create: false },
          { name: 'Nuevo', sku: 'N-1', unit_cost: 0, quantity: 1, will_create: true },
          { name: '', sku: '' },
        ],
        summary: { file_name: 'compras.xlsx', file_hash: 'abc', total_rows: 3, failed_rows: 0 },
      });

      expect(addedRequests().length).toBe(2);
      expect(toast.success).toHaveBeenCalledWith('Se importaron 2 productos al carrito');
      expect(component['pendingBulkUploads']).toEqual([
        {
          file_name: 'compras.xlsx',
          file_hash: 'abc',
          total_rows: 3,
          failed_rows: 0,
          valid_rows: 3,
          loaded_rows: 2,
          created_rows: 1,
        },
      ]);
    });
  });
});

describe('documentLinesToPopBulkRows (u5-20)', () => {
  it('cada línea emparejada queda como una fila emparejada de la carga de hoy', () => {
    const rows = documentLinesToPopBulkRows([
      { product_id: 5, product_variant_id: 8, sku: ' V-1 ', name: 'Camisa M', quantity: 2, unit_cost: 9000 },
      { product_id: 6, sku: 'P-2', name: null, quantity: 1 },
    ]);
    expect(rows.items).toEqual([
      {
        name: 'Camisa M',
        sku: 'V-1',
        unit_cost: 9000,
        cost_price: 9000,
        quantity: 2,
        stock_quantity: 2,
        product_id: 5,
        product_variant_id: 8,
        will_create: false,
      },
      {
        name: 'P-2',
        sku: 'P-2',
        unit_cost: 0,
        cost_price: 0,
        quantity: 1,
        stock_quantity: 1,
        product_id: 6,
        product_variant_id: null,
        will_create: false,
      },
    ]);
    expect(rows.without_code).toEqual([]);
  });

  it('un producto sin SKU en el catálogo no entra (el carrito lo identifica por código) y se nombra', () => {
    const rows = documentLinesToPopBulkRows([
      { product_id: 7, sku: null, name: 'Arandela', quantity: 3 },
      { product_id: 8, sku: '  ', name: null, quantity: 1 },
    ]);
    expect(rows.items).toEqual([]);
    expect(rows.without_code).toEqual(['Arandela', 'Producto 8']);
  });
});
