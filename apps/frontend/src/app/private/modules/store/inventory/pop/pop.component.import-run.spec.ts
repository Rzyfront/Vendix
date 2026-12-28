import { NO_ERRORS_SCHEMA, Provider } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { ActivatedRoute, Router } from '@angular/router';
import { BehaviorSubject, Observable, Subject, of, throwError } from 'rxjs';

import { PopComponent } from './pop.component';
import { PopCartService } from './services/pop-cart.service';
import { PurchaseOrdersService } from '../services';
import { ProductsService } from '../../products/services/products.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { DispatchNotesService } from '../../dispatch-notes/services/dispatch-notes.service';
import { VexiUiHostRegistry } from '../../../../../core/services/vexi-ui-host.registry';
import { BulkUploadLogService } from '../../bulk-uploads/services/bulk-upload-log.service';
import { WithholdingTaxService } from '../../withholding-tax/services/withholding-tax.service';
import { UomService } from '../services/uom.service';
import {
  DOCUMENT_LINES_COPY,
  DocumentLinesApi,
  ImportDocumentLine,
  ImportDocumentLines,
} from '../../settings/imports/services/document-lines.api';
import type { AddToPopCartRequest, PopCartItem, PopCartState, PopImportHandoff } from './interfaces/pop-cart.interface';
import { cartToPurchaseOrderRequest } from './interfaces/pop-order.interface';
import { AlertBannerComponent } from '../../../../../shared/components/alert-banner/alert-banner.component';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';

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
    currentState: { items: unknown[]; import_handoff?: PopImportHandoff };
    cartState$: Observable<unknown>;
    addPrebulkItems: jasmine.Spy;
    setImportHandoff: (handoff: PopImportHandoff) => void;
  };
  let toast: { success: jasmine.Spy; warning: jasmine.Spy; error: jasmine.Spy; info: jasmine.Spy };
  let api: { lines: jasmine.Spy; handedOff: jasmine.Spy };
  let router: { navigate: jasmine.Spy };
  let bulkLog: { register: jasmine.Spy };
  let queryParams: Record<string, unknown>;
  let routeId: string | null;
  let cartProvider: Provider[] | null;
  let store: { id: number } | null;

  /**
   * `render: false` runs the entry points without the template (like
   * `pop.component.spec.ts`); `render: true` mounts the real template with
   * its child components ignored (only the shared banner and button).
   */
  function createFixture(render = false): ComponentFixture<PopComponent> {
    TestBed.configureTestingModule({
      providers: [
        ...(cartProvider ?? [{ provide: PopCartService, useValue: cart }]),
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
        { provide: AuthFacade, useValue: {
            getUserId: () => 1,
            storeSupportsIngredients: () => false,
            activeFiscalAreas: () => [],
            userStore: () => store, // null: no localStorage
          } },
        { provide: StoreSettingsFacade, useValue: { settings: () => null } },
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
        ? { set: { imports: [AlertBannerComponent, ButtonComponent], schemas: [NO_ERRORS_SCHEMA] } }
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
    const state$ = new BehaviorSubject<unknown>({ items: [], summary: {} });
    cart = {
      currentState: { items: [] },
      cartState$: state$,
      addPrebulkItems: jasmine.createSpy('addPrebulkItems').and.returnValue(of({ items: [] })),
      setImportHandoff: (import_handoff) => {
        cart.currentState = { ...cart.currentState, import_handoff };
        state$.next({ ...cart.currentState, summary: {} });
      },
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
    cartProvider = null;
    store = null;
  });

  /** The order the cart would send for these requests (regular lines). */
  function orderItemsOf(requests: AddToPopCartRequest[]) {
    const items = requests.map(
      (req, i) => ({ ...req, id: `i${i}`, is_prebulk: !!req.is_prebulk }) as unknown as PopCartItem,
    );
    const state = { items, has_vat: false, orderDate: new Date(), summary: { subtotal: 0, tax_amount: 0, total: 0 } };
    return cartToPurchaseOrderRequest(state as unknown as PopCartState, 1).items;
  }

  describe('con ?import_run&table', () => {
    it('carga las 28 líneas al carrito como líneas de su producto del catálogo (por id)', async () => {
      const component = create();
      await component.ngOnInit();

      expect(api.lines).toHaveBeenCalledOnceWith(HANDOFF);
      expect(cart.addPrebulkItems).toHaveBeenCalledTimes(1);
      const requests = addedRequests();
      expect(requests.length).toBe(28);
      // Like a product the invoice scanner matched: regular line, not «nuevo».
      expect(requests[0]).toEqual({
        product: { id: 100, name: 'Producto 1', code: 'SKU-1', cost: 1000, price: 0, stock: 0, is_active: true },
        quantity: 1,
        unit_cost: 1000,
      });
      expect(requests.every((req) => !req.is_prebulk && !req.prebulk_data)).toBeTrue();
      expect(requests[27]).toEqual(jasmine.objectContaining({ quantity: 28, unit_cost: 1027 }));
      expect(toast.success).toHaveBeenCalledWith('28 líneas de la importación cargadas');
    });

    it('un producto sin SKU emparejado por código de barras entra por su id: la OC no crea otro', async () => {
      // Catálogo: «Leche 1L» id 55 sin SKU; el archivo trae el código del
      // proveedor, que no existe en el catálogo.
      api.lines.and.returnValue(
        of({
          lines: [
            { product_id: 55, sku: 'PROV-881', name: 'Leche 1L', quantity: 12, unit_cost: 3200 },
            { product_id: 56, sku: null, name: 'Pan', quantity: 2 },
          ],
          unmatched: [],
        }),
      );
      const component = create();
      await component.ngOnInit();

      const requests = addedRequests();
      expect(requests.map((req) => req.product.id)).toEqual([55, 56]);
      expect(component.importLinesNotices()).toEqual([]);
      const order = orderItemsOf(requests);
      expect(order[0]).toEqual(jasmine.objectContaining({ product_id: 55, quantity: 12, unit_price: 3200 }));
      expect(order[1]).toEqual(jasmine.objectContaining({ product_id: 56, quantity: 2, unit_price: 0 }));
      // Without the fields of a new product, the server never creates one.
      for (const item of order) {
        expect(item.product_name).toBeUndefined();
        expect(item.sku).toBeUndefined();
        expect(item.barcode).toBeUndefined();
      }
    });

    it('la variante viaja con la línea', async () => {
      api.lines.and.returnValue(
        of({ lines: [{ product_id: 5, product_variant_id: 8, sku: 'CAM-M', name: 'Camisa', quantity: 2, unit_cost: 9000 }], unmatched: [] }),
      );
      const component = create();
      await component.ngOnInit();

      const [request] = addedRequests();
      expect(request.variant).toEqual({ id: 8, sku: 'CAM-M' });
      expect(orderItemsOf([request])[0]).toEqual(jasmine.objectContaining({ product_id: 5, product_variant_id: 8 }));
    });

    it('las líneas repetidas del mismo producto se suman en una, al costo ponderado', async () => {
      api.lines.and.returnValue(
        of({
          lines: [
            { product_id: 7, sku: 'T-7', name: 'Tornillo', quantity: 2, unit_cost: 1000 },
            { product_id: 8, sku: 'T-8', name: 'Tuerca', quantity: 1, unit_cost: 50 },
            { product_id: 7, sku: 'T-7', name: 'Tornillo', quantity: 1, unit_cost: 1300 },
          ],
          unmatched: [],
        }),
      );
      const component = create();
      await component.ngOnInit();

      const requests = addedRequests();
      expect(requests.map((req) => [req.product.id, req.quantity, req.unit_cost])).toEqual([
        [7, 3, 1100],
        [8, 1, 50],
      ]);
      expect(toast.success).toHaveBeenCalledWith(DOCUMENT_LINES_COPY.loaded(3, 1));
    });

    it('muestra «2 líneas sin producto» con su etiqueta', async () => {
      const component = create();
      await component.ngOnInit();

      const [notice] = component.importLinesNotices();
      expect(notice?.title).toBe('2 líneas sin producto');
      expect(notice?.labels).toEqual(['Tornillo sin catálogo', 'REF-999']);

      component.dismissImportLinesNotice(notice);
      expect(component.importLinesNotices()).toEqual([]);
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

    it('si el carrito no las acepta, no cierra la importación y conserva la URL para reintentar', async () => {
      cart.addPrebulkItems.and.returnValue(throwError(() => new Error('cart')));
      const component = create();
      await component.ngOnInit();

      expect(api.handedOff).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith(DOCUMENT_LINES_COPY.placeError);
      expect(router.navigate).not.toHaveBeenCalled();
      expect(component.importLinesNotices()).toEqual([]);
    });

    it('muestra que está cargando mientras llegan las líneas', async () => {
      const pending = new Subject<ImportDocumentLines>();
      api.lines.and.returnValue(pending);
      const component = create();
      await component.ngOnInit();
      expect(component.importLinesLoading()).toBeTrue();

      pending.next(importView());
      expect(component.importLinesLoading()).toBeFalse();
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
      expect(component.importLinesNotices()).toEqual([]);
      expect(router.navigate).toHaveBeenCalledTimes(1);
    });

    for (const status of [0, 500]) {
      it(`un fallo pasajero al leer (${status}) conserva la URL para reintentar al recargar`, async () => {
        api.lines.and.returnValue(throwError(() => new HttpErrorResponse({ status })));
        const component = create();
        await component.ngOnInit();

        expect(toast.error).toHaveBeenCalledOnceWith(DOCUMENT_LINES_COPY.readRetryOrder);
        expect(router.navigate).not.toHaveBeenCalled();
        expect(component.importLinesLoading()).toBeFalse();
      });
    }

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

    it('solo líneas sin producto: las nombra y cierra la importación sin tocar el carrito', async () => {
      api.lines.and.returnValue(of({ lines: [], unmatched: [{ row_ref: 'S1!A2', label: 'REF-1' }] }));
      const component = create();
      await component.ngOnInit();

      expect(component.importLinesNotices()[0]?.labels).toEqual(['REF-1']);
      expect(cart.addPrebulkItems).not.toHaveBeenCalled();
      expect(api.handedOff).toHaveBeenCalledOnceWith(HANDOFF);

      // Taking the same import again does not repeat its labels.
      await TestBed.createComponent(PopComponent).componentInstance.ngOnInit();
      expect(cart.currentState.import_handoff?.taken.map((entry) => entry.unmatched.length)).toEqual([1]);
    });

    it('en una orden existente (/pop/:id) no toma las líneas: lo dice y limpia la URL', async () => {
      routeId = '15';
      const component = create();
      await component.ngOnInit();

      expect(api.lines).not.toHaveBeenCalled();
      expect(cart.addPrebulkItems).not.toHaveBeenCalled();
      expect(toast.warning).toHaveBeenCalledOnceWith(DOCUMENT_LINES_COPY.existingOrder);
      expect(router.navigate).toHaveBeenCalledOnceWith([], jasmine.objectContaining({
        queryParams: { import_run: null, table: null },
      }));
    });
  });

  /** The real cart: its merge with a draft is what the double cannot show. */
  describe('con un borrador en el carrito (PopCartService real)', () => {
    let realCart: PopCartService;
    let component: PopComponent;

    async function takeOver(lines: ImportDocumentLine[], withDraft = true): Promise<void> {
      cartProvider = [
        PopCartService,
        {
          provide: WithholdingTaxService,
          useValue: { previewWithholding: () => of({ lines: [], total_withholding: 0 }) },
        },
      ];
      api.lines.and.returnValue(of({ lines, unmatched: [] }));
      component = create();
      realCart = TestBed.inject(PopCartService);
      const product = { id: 55, name: 'Tornillo', code: 'T-1', cost: 5000, price: 0, stock: 0, is_active: true };
      if (withDraft) {
        realCart.addToCart({ product, quantity: 10, unit_cost: 5000 }).subscribe();
        realCart.addToCart({ product, variant: { id: 8, sku: 'T-1-M' }, quantity: 1, unit_cost: 7000 }).subscribe();
      }
      // `tick` runs ngOnInit (calling it here too would take the lines twice)
      // and the effect behind `cartState$`.
      TestBed.tick();
      await new Promise((resolve) => setTimeout(resolve));
      TestBed.tick();
    }

    function editLine(productId: number, change: { quantity?: number; unit_cost?: number }): void {
      const item = realCart.currentState.items.find((i) => i.product.id === productId && !i.variant)!;
      realCart
        .updateCartItem({ itemId: item.id, quantity: item.quantity, unit_cost: item.unit_cost, ...change })
        .subscribe();
      TestBed.tick();
    }

    const cartLines = () =>
      realCart.currentState.items.map((i) => [i.product.id, i.variant?.id ?? null, i.quantity, i.unit_cost]);

    it('una línea sin costo suma la cantidad y conserva el costo ya capturado, por variante', async () => {
      await takeOver([
        { product_id: 55, sku: 'T-1', name: 'Tornillo', quantity: 2 },
        { product_id: 55, product_variant_id: 8, sku: 'T-1-M', name: 'Tornillo', quantity: 3 },
        { product_id: 60, sku: 'N-1', name: 'Nuevo', quantity: 4 },
      ]);

      expect(cartLines()).toEqual([
        [60, null, 4, 0],
        [55, 8, 4, 7000],
        [55, null, 12, 5000],
      ]);
      expect(toast.success).toHaveBeenCalledWith(DOCUMENT_LINES_COPY.loaded(3, 2, true));
      // «Sin costo» is only the one that stayed at 0; the others took the cost of the draft.
      expect(component.importLinesNotices().map(({ keys, ...notice }) => notice)).toEqual([
        { kind: 'unpriced', title: '1 línea sin costo', hint: DOCUMENT_LINES_COPY.unpricedOrderHint, labels: ['Nuevo'] },
        {
          kind: 'mixed',
          title: '2 productos con unidades sin costo',
          hint: DOCUMENT_LINES_COPY.mixedHint,
          labels: ['Tornillo (T-1-M): 3 unidades venían sin costo', 'Tornillo: 2 unidades venían sin costo'],
        },
      ]);
    });

    it('avisa de las líneas sin costo por su nombre, y el aviso se va al escribirlo', async () => {
      await takeOver(
        [
          { product_id: 60, sku: 'N-1', name: 'Cable', quantity: 4 },
          { product_id: 61, sku: 'N-2', name: 'Tubo', quantity: 1, unit_cost: 800 },
          { product_id: 62, sku: 'N-3', name: 'Codo', quantity: 2 },
        ],
        false,
      );
      expect(toast.success).toHaveBeenCalledWith(DOCUMENT_LINES_COPY.loaded(3));
      expect(component.importLinesNotices().map((n) => n.title)).toEqual(['2 líneas sin costo']);
      expect([...component.importLinesNotices()[0].labels].sort()).toEqual(['Cable', 'Codo']);

      editLine(60, { unit_cost: 1500 });
      expect(component.importLinesNotices()[0].labels).toEqual(['Codo']);
      editLine(62, { unit_cost: 300 });
      expect(component.importLinesNotices()).toEqual([]);
    });

    it('avisa de las cantidades decimales según lo que quedó en el carrito', async () => {
      await takeOver([{ product_id: 5, sku: 'CAB', name: 'Cable', quantity: 2.5, unit_cost: 900 }], false);
      expect(component.importLinesNotices().map(({ keys, ...notice }) => notice)).toEqual([
        {
          kind: 'fraction',
          title: '1 línea con cantidad decimal',
          hint: DOCUMENT_LINES_COPY.fractionHint,
          labels: ['Cable: 2,5'],
        },
      ]);

      editLine(5, { quantity: 5 });
      expect(component.importLinesNotices()).toEqual([]);
    });

    it('un costo 0 en el archivo no borra el del borrador, y sin borrador se avisa', async () => {
      await takeOver([
        { product_id: 55, sku: 'T-1', name: 'Tornillo', quantity: 2, unit_cost: 0 },
        { product_id: 60, sku: 'N-1', name: 'Obsequio', quantity: 1, unit_cost: 0 },
      ]);

      expect(cartLines()).toContain([55, null, 12, 5000]);
      expect(component.importLinesNotices()[0].labels).toEqual(['Obsequio']);
    });

    it('dos variantes del mismo producto se distinguen por su código en el aviso', async () => {
      await takeOver(
        [
          { product_id: 5, product_variant_id: 1, sku: 'CAM-M', name: 'Camisa', quantity: 1 },
          { product_id: 5, product_variant_id: 2, sku: 'CAM-L', name: 'Camisa', quantity: 1 },
        ],
        false,
      );
      expect([...component.importLinesNotices()[0].labels].sort()).toEqual(['Camisa (CAM-L)', 'Camisa (CAM-M)']);
    });

    /** Enters POP again with the same URL and the same cart. */
    async function enterAgain(): Promise<PopComponent> {
      const fixture = TestBed.createComponent(PopComponent);
      await fixture.componentInstance.ngOnInit();
      return fixture.componentInstance;
    }

    it('si el cierre falló y se repite «Llevar…», no suma las líneas otra vez: reintenta el cierre', async () => {
      api.handedOff.and.returnValue(throwError(() => new HttpErrorResponse({ status: 500 })));
      await takeOver([{ product_id: 55, sku: 'T-1', name: 'Tornillo', quantity: 2, unit_cost: 5200 }]);
      const before = cartLines();
      api.handedOff.calls.reset();
      router.navigate.calls.reset();

      await enterAgain();
      expect(cartLines()).toEqual(before);
      expect(toast.info).toHaveBeenCalledOnceWith(DOCUMENT_LINES_COPY.alreadyLoaded);
      expect(api.handedOff).toHaveBeenCalledOnceWith(HANDOFF);
      expect(router.navigate).toHaveBeenCalledTimes(1);

      // An emptied order takes them again.
      realCart.clearCart().subscribe();
      await enterAgain();
      expect(cartLines()).toEqual([[55, null, 2, 5200]]);
    });

    it('los avisos terminan con el borrador: la orden siguiente no los hereda', async () => {
      await takeOver([{ product_id: 60, sku: 'N-1', name: 'Cable', quantity: 1 }], false);
      expect(component.importLinesNotices().length).toBe(1);

      realCart.clearCart().subscribe(); // «Vaciar orden» and saving the order
      realCart
        .addToCart({
          product: { id: 60, name: 'Cable', code: 'N-1', cost: 0, price: 0, stock: 0, is_active: true },
          quantity: 1,
          unit_cost: 0,
        })
        .subscribe();
      TestBed.tick();
      expect(component.cartState()?.items.length).toBe(1);
      expect(component.importLinesNotices()).toEqual([]);
    });

    it('otra importación en el mismo borrador conserva los avisos de la primera', async () => {
      await takeOver([{ product_id: 60, sku: 'N-1', name: 'Cable', quantity: 1 }], false);
      queryParams['table'] = '43';
      api.lines.and.returnValue(
        of({
          lines: [{ product_id: 61, sku: 'N-2', name: 'Tubo', quantity: 1 }],
          unmatched: [{ row_ref: 'S1!A2', label: 'REF-1' }],
        }),
      );
      const again = await enterAgain();
      TestBed.tick();

      expect(again.importLinesNotices().map((n) => [n.kind, [...n.labels].sort()])).toEqual([
        ['unmatched', ['REF-1']],
        ['unpriced', ['Cable', 'Tubo']],
      ]);
    });

    it('recargar POP conserva los avisos que la persona no cerró', async () => {
      const key = 'vendix_pop_cart_7720';
      localStorage.removeItem(key);
      store = { id: 7720 };
      try {
        await takeOver([{ product_id: 60, sku: 'N-1', name: 'Cable', quantity: 1 }], false);
        const handoff = realCart.currentState.import_handoff!;
        realCart.setImportHandoff({
          ...handoff,
          taken: handoff.taken.map((entry) => ({ ...entry, unmatched: [{ row_ref: 'S1!A2', label: 'REF-1' }] })),
        });
        TestBed.tick();
        component.dismissImportLinesNotice(component.importLinesNotices()[1]);
        TestBed.tick();
        await new Promise((resolve) => setTimeout(resolve, 350)); // debounced save

        // Reload: a new injector reads the saved draft, without ?import_run.
        TestBed.resetTestingModule();
        queryParams = {};
        api.lines.calls.reset();
        component = create();
        realCart = TestBed.inject(PopCartService);
        TestBed.tick();
        await new Promise((resolve) => setTimeout(resolve));
        TestBed.tick();

        expect(api.lines).not.toHaveBeenCalled();
        expect(cartLines()).toEqual([[60, null, 1, 0]]);
        expect(component.importLinesNotices().map((n) => [n.kind, n.labels])).toEqual([['unmatched', ['REF-1']]]);
      } finally {
        localStorage.removeItem(key);
      }
    });

    /** Avisos en pantalla, como `[título, etiquetas en orden alfabético]`. */
    const shown = (from: PopComponent = component): [string, string[]][] =>
      from.importLinesNotices().map((n) => [n.title, [...n.labels].sort()]);

    const removeLine = (productId: number): void => {
      for (const item of realCart.currentState.items.filter((i) => i.product.id === productId)) {
        realCart.removeFromCart(item.id).subscribe();
      }
      TestBed.tick();
    };

    describe('repetidas con y sin costo (u5-28)', () => {
      const MIXED = [
        { product_id: 7, sku: 'T-7', name: 'Tuerca', quantity: 1, unit_cost: 1000 },
        { product_id: 7, sku: 'T-7', name: 'Tuerca', quantity: 99 },
      ];

      it('1 a $1.000 y 99 sin costo: dice el producto y las 99, hasta que se corrige el costo', async () => {
        await takeOver(MIXED, false);

        expect(cartLines()).toEqual([[7, null, 100, 1000]]);
        expect(shown()).toEqual([
          ['1 producto con unidades sin costo', ['Tuerca: 99 unidades venían sin costo']],
        ]);
        editLine(7, { unit_cost: 950 });
        expect(shown()).toEqual([]);
      });

      it('unidades en 0 en el archivo también se avisan; el total del documento no cambia', async () => {
        await takeOver([MIXED[0], { ...MIXED[1], unit_cost: 0 }], false);

        expect(cartLines()).toEqual([[7, null, 100, 10]]);
        expect(shown()[0][1]).toEqual(['Tuerca: 99 unidades venían sin costo']);
      });

      it('todas con costo o todas sin costo: como antes', async () => {
        await takeOver(
          [
            { product_id: 7, sku: 'T-7', name: 'Tuerca', quantity: 1, unit_cost: 1000 },
            { product_id: 7, sku: 'T-7', name: 'Tuerca', quantity: 1, unit_cost: 1200 },
            { product_id: 8, sku: 'T-8', name: 'Codo', quantity: 2 },
            { product_id: 8, sku: 'T-8', name: 'Codo', quantity: 3 },
          ],
          false,
        );

        expect(cartLines()).toEqual([
          [8, null, 5, 0],
          [7, null, 2, 1100],
        ]);
        expect(shown()).toEqual([['1 línea sin costo', ['Codo']]]);
      });

      it('una línea sin costo que se suma a una del borrador con costo también lo dice', async () => {
        await takeOver([{ product_id: 55, sku: 'T-1', name: 'Tornillo', quantity: 1 }]);

        expect(cartLines()).toContain([55, null, 11, 5000]);
        expect(shown()).toEqual([
          ['1 producto con unidades sin costo', ['Tornillo: 1 unidad venía sin costo']],
        ]);
      });

      it('otra importación que trae más unidades del mismo producto conserva la cuenta', async () => {
        await takeOver(MIXED, false);
        queryParams['table'] = '43';
        api.lines.and.returnValue(
          of({ lines: [{ product_id: 7, sku: 'T-7', name: 'Tuerca', quantity: 10, unit_cost: 1100 }], unmatched: [] }),
        );
        const again = await enterAgain();
        TestBed.tick();

        expect(cartLines()).toEqual([[7, null, 110, 1100]]);
        expect(shown(again)[0][1]).toEqual(['Tuerca: 99 unidades venían sin costo']);
      });
    });

    it('un costo con más decimales entra en centavos (=4000/1,19)', async () => {
      await takeOver([{ product_id: 5, sku: 'CAB', name: 'Cable', quantity: 2, unit_cost: 3361.34453781513 }], false);
      expect(cartLines()).toEqual([[5, null, 2, 3361.34]]);
    });

    describe('repetir «Llevar…» después de quitar líneas (u5-28)', () => {
      const LINES = [
        { product_id: 60, sku: 'N-1', name: 'Cable', quantity: 4, unit_cost: 100 },
        { product_id: 61, sku: 'N-2', name: 'Tubo', quantity: 1, unit_cost: 800 },
      ];
      const DRAFT = [
        [55, 8, 1, 7000],
        [55, null, 10, 5000],
      ];

      it('sin ninguna de sus líneas en la orden, entran otra vez y el resto del borrador queda', async () => {
        await takeOver(LINES);
        removeLine(60);
        removeLine(61);
        expect(cartLines()).toEqual(DRAFT);

        await enterAgain();
        expect(cartLines()).toEqual([[61, null, 1, 800], [60, null, 4, 100], ...DRAFT]);
        expect(toast.info).not.toHaveBeenCalled();
      });

      it('una línea del mismo producto agregada a mano no cuenta como de la importación', async () => {
        await takeOver([LINES[0]]);
        removeLine(60);
        realCart
          .addToCart({
            product: { id: 60, name: 'Cable', code: 'N-1', cost: 90, price: 0, stock: 0, is_active: true },
            quantity: 1,
            unit_cost: 90,
          })
          .subscribe();

        await enterAgain();
        expect(cartLines()).toEqual([[60, null, 5, 100], ...DRAFT]);
      });

      it('mientras quede alguna, no se duplican', async () => {
        await takeOver(LINES);
        removeLine(61);
        const before = cartLines();

        await enterAgain();
        expect(cartLines()).toEqual(before);
        expect(toast.info).toHaveBeenCalledOnceWith(DOCUMENT_LINES_COPY.alreadyLoaded);
      });
    });

    describe('configurar una línea de la importación con variantes nuevas (u5-26)', () => {
      const MIXED = [
        { product_id: 7, sku: 'T-7', name: 'Tuerca', quantity: 1, unit_cost: 1000 },
        { product_id: 7, sku: 'T-7', name: 'Tuerca', quantity: 99 },
      ];
      const configure = (variants: { id: number; sku: string; cost_price?: number }[]): void => {
        const [item] = realCart.currentState.items.filter((i) => i.product.id === 7);
        component.configModalProduct.set(item.product);
        component.editingCartItemId.set(item.id);
        (component as unknown as { onProductConfigured: (result: unknown) => void }).onProductConfigured({
          variants, quantity: 1, unit_cost: item.unit_cost,
        });
        TestBed.tick();
      };

      for (const withDraft of [false, true]) {
        it(`«Llevar» otra vez no cambia las cantidades y el aviso de costo sigue (${withDraft ? 'con' : 'sin'} otras líneas)`, async () => {
          await takeOver(MIXED, withDraft);
          configure([{ id: 71, sku: 'T-7-A' }, { id: 72, sku: 'T-7-B' }]);
          const before = cartLines();
          expect(before.filter(([id]) => id === 7)).toEqual([[7, 72, 1, 1000], [7, 71, 1, 1000]]);
          expect(shown()).toEqual([
            ['2 productos con unidades sin costo', ['Tuerca (T-7-A): 1 unidad venía sin costo', 'Tuerca (T-7-B): 1 unidad venía sin costo']],
          ]);

          await enterAgain();
          expect(cartLines()).toEqual(before);
          expect(toast.info).toHaveBeenCalledOnceWith(DOCUMENT_LINES_COPY.alreadyLoaded);
        });
      }

      it('con otro costo en la variante ya no hay nada que avisar', async () => {
        await takeOver(MIXED, false);
        configure([{ id: 71, sku: 'T-7-A', cost_price: 1500 }]);
        expect(shown()).toEqual([]);
      });

      it('un aviso ya cerrado sigue cerrado', async () => {
        await takeOver(MIXED, false);
        component.dismissImportLinesNotice(component.importLinesNotices()[0]);
        TestBed.tick();
        configure([{ id: 71, sku: 'T-7-A' }]);
        expect(shown()).toEqual([]);
      });
    });

    describe('cerrar un aviso (u5-28)', () => {
      const CABLE = { product_id: 60, sku: 'N-1', name: 'Cable', quantity: 1 };

      it('no oculta el de otra línea de la importación que queda sin costo después', async () => {
        await takeOver([CABLE, { product_id: 61, sku: 'N-2', name: 'Tubo', quantity: 1, unit_cost: 800 }], false);
        component.dismissImportLinesNotice(component.importLinesNotices()[0]);
        TestBed.tick();
        expect(shown()).toEqual([]);

        editLine(61, { unit_cost: 0 });
        expect(shown()).toEqual([['1 línea sin costo', ['Tubo']]]);
      });

      it('otra importación vuelve a avisar de lo suyo, sin repetir lo que ya se cerró', async () => {
        await takeOver([CABLE], false);
        component.dismissImportLinesNotice(component.importLinesNotices()[0]);
        queryParams['table'] = '43';
        api.lines.and.returnValue(
          of({
            lines: [{ product_id: 61, sku: 'N-2', name: 'Tubo', quantity: 1 }],
            unmatched: [{ row_ref: 'S1!A2', label: 'REF-1' }],
          }),
        );
        const again = await enterAgain();
        TestBed.tick();

        expect(shown(again)).toEqual([
          ['1 línea sin producto', ['REF-1']],
          ['1 línea sin costo', ['Tubo']],
        ]);
      });
    });

    describe('ninguna línea tiene producto (u5-28)', () => {
      const key = 'vendix_pop_cart_7721';
      const saved = () => new Promise((resolve) => setTimeout(resolve, 350)); // debounced save
      const FIVE = Array.from({ length: 5 }, (_, i) => ({ row_ref: `S1!A${i + 2}`, label: `REF-${i + 1}` }));
      const NOTICE: [string, string[]] = ['5 líneas sin producto', FIVE.map((row) => row.label)];

      async function reload(): Promise<void> {
        await saved();
        TestBed.resetTestingModule();
        queryParams = {};
        component = create();
        realCart = TestBed.inject(PopCartService);
        TestBed.tick();
        await new Promise((resolve) => setTimeout(resolve));
        TestBed.tick();
      }

      beforeEach(async () => {
        localStorage.removeItem(key);
        store = { id: 7721 };
        await takeOver([], false);
        api.lines.and.returnValue(of({ lines: [], unmatched: FIVE }));
        queryParams['table'] = '44';
        await enterAgain();
        TestBed.tick();
        expect(shown()).toEqual([NOTICE]);
      });

      afterEach(() => localStorage.removeItem(key));

      it('recargar conserva el aviso, y cerrarlo lo quita del todo', async () => {
        await reload();
        expect(cartLines()).toEqual([]);
        expect(shown()).toEqual([NOTICE]);

        component.dismissImportLinesNotice(component.importLinesNotices()[0]);
        TestBed.tick();
        await reload();
        expect(shown()).toEqual([]);
        expect(localStorage.getItem(key)).toBeNull();
      });

      it('agregar una a mano y quitarla no borra la lista; «Vaciar orden» sí', async () => {
        realCart
          .addToCart({
            product: { id: 60, name: 'Cable', code: 'N-1', cost: 0, price: 0, stock: 0, is_active: true },
            quantity: 1,
            unit_cost: 10,
          })
          .subscribe();
        removeLine(60);
        expect(shown()).toEqual([NOTICE]);
        await reload();
        expect(shown()).toEqual([NOTICE]);

        realCart.clearCart().subscribe();
        TestBed.tick();
        await reload();
        expect(shown()).toEqual([]);
      });
    });

    it('una línea con costo actualiza el del borrador', async () => {
      await takeOver([{ product_id: 55, sku: 'T-1', name: 'Tornillo', quantity: 2, unit_cost: 5200 }]);

      expect(cartLines()).toContain([55, null, 12, 5200]);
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
      const labels = Array.from(host.querySelectorAll('app-alert-banner [role="alert"] li')).map((li) =>
        li.textContent?.trim(),
      );
      expect(labels).toEqual(['Tornillo sin catálogo', 'REF-999']);

      const dismiss = Array.from(host.querySelectorAll<HTMLButtonElement>('app-alert-banner button')).find(
        (button) => button.textContent?.trim() === DOCUMENT_LINES_COPY.dismiss,
      );
      dismiss!.click();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(host.textContent).not.toContain('2 líneas sin producto');
    });

    it('en un celular, los avisos juntos no dejan sin espacio el catálogo (u5-28)', async () => {
      cartProvider = [
        PopCartService,
        {
          provide: WithholdingTaxService,
          useValue: { previewWithholding: () => of({ lines: [], total_withholding: 0 }) },
        },
      ];
      api.lines.and.returnValue(
        of({
          lines: Array.from({ length: 20 }, (_, i) => ({
            product_id: i + 1,
            sku: `S-${i}`,
            name: `Producto ${i}`,
            quantity: 2.5,
          })),
          unmatched: Array.from({ length: 20 }, (_, i) => ({ row_ref: `S1!A${i}`, label: `REF-${i}` })),
        }),
      );
      const fixture = createFixture(true);
      const host: HTMLElement = fixture.nativeElement;
      Object.assign(host.style, { display: 'block', width: '390px', height: `${window.innerHeight}px` });
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(host.querySelectorAll('app-alert-banner').length).toBe(3);
      const catalog = host.querySelector<HTMLElement>('.shadow-card')!;
      expect(catalog.clientHeight).toBeGreaterThan(window.innerHeight * 0.6);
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
      expect(component.importLinesNotices()).toEqual([]);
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
