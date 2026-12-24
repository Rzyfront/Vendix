import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { of } from 'rxjs';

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
import { UomService } from '../services/uom.service';

/**
 * QUI-1078 — abrir `/admin/inventory/pop/:id` de una OC ya recibida no debe
 * volcarla al carrito ni dejar crear otra OC (stock sumado dos veces).
 */
describe('PopComponent — QUI-1078 OC abierta por :id', () => {
  const READ_ONLY_MESSAGE = 'Esta orden de compra ya fue recibida. Ábrela para consultarla.';

  let cart: any;
  let po: { getPurchaseOrderById: jasmine.Spy; createPurchaseOrder: jasmine.Spy };
  let toast: { success: jasmine.Spy; warning: jasmine.Spy; error: jasmine.Spy; info: jasmine.Spy };
  let navigate: jasmine.Spy;

  function emptyState(): any {
    return { items: [], has_vat: false, supplierId: null, locationId: null, summary: null };
  }

  async function openWithRoute(id: string | null, status?: string): Promise<PopComponent> {
    po.getPurchaseOrderById.and.returnValue(
      of({ success: true, data: { id: 42, order_number: 'PO-42', status, purchase_order_items: [] } }),
    );
    TestBed.configureTestingModule({
      providers: [
        { provide: PopCartService, useValue: cart },
        { provide: PurchaseOrdersService, useValue: po },
        { provide: ProductsService, useValue: {} },
        {
          provide: ActivatedRoute,
          useValue: { paramMap: of({ get: () => id }), queryParams: of({}) },
        },
        { provide: Router, useValue: { navigate } },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: {} },
        { provide: AuthFacade, useValue: { getUserId: () => 1 } },
        { provide: StoreSettingsFacade, useValue: { settings: () => null } },
        { provide: DispatchNotesService, useValue: {} },
        { provide: VexiUiHostRegistry, useValue: { register: () => undefined, unregister: () => undefined } },
        { provide: BulkUploadLogService, useValue: { register: () => of(true) } },
        { provide: UomService, useValue: { getCatalog: () => of({ success: true, data: [] }) } },
      ],
    });
    TestBed.overrideComponent(PopComponent, { set: { template: '', imports: [] } });
    const component = TestBed.createComponent(PopComponent).componentInstance;
    await component.ngOnInit();
    return component;
  }

  beforeEach(() => {
    cart = {
      currentState: emptyState(),
      cartState$: of(emptyState()),
      loadOrder: jasmine.createSpy('loadOrder'),
    };
    po = {
      getPurchaseOrderById: jasmine.createSpy('getPurchaseOrderById'),
      createPurchaseOrder: jasmine.createSpy('createPurchaseOrder').and.returnValue(of({})),
    };
    toast = {
      success: jasmine.createSpy('success'),
      warning: jasmine.createSpy('warning'),
      error: jasmine.createSpy('error'),
      info: jasmine.createSpy('info'),
    };
    navigate = jasmine.createSpy('navigate').and.returnValue(Promise.resolve(true));
  });

  for (const status of ['received', 'partial', 'cancelled']) {
    it(`OC «${status}»: no carga el carrito, avisa y abre su detalle`, async () => {
      const component = await openWithRoute('42', status);

      expect(po.getPurchaseOrderById).toHaveBeenCalledWith(42);
      expect(cart.loadOrder).not.toHaveBeenCalled();
      expect(toast.warning).toHaveBeenCalledWith(READ_ONLY_MESSAGE);
      expect(navigate).toHaveBeenCalledWith(['/admin/orders/purchase-orders', 42]);
      expect(component.readOnlyOrder()).toBeTrue();
    });
  }

  it('OC recibida: «Borrador», «Crear orden», «Crear + Recibir» y confirmar no crean otra OC', async () => {
    const component = await openWithRoute('42', 'received');
    // Aunque el carrito llegue con líneas por otra vía, el guard corta.
    cart.currentState = { ...emptyState(), items: [{ id: 'a' }], supplierId: 1, locationId: 1 };
    toast.warning.calls.reset();

    component.onSaveAsDraft();
    component.onSubmitOrder();
    component.onCreateAndReceive();
    component.onOrderConfirmed();

    expect(po.createPurchaseOrder).not.toHaveBeenCalled();
    expect(component.showOrderConfirmModal()).toBeFalse();
    expect(component.isProcessingOrder()).toBeFalse();
    expect(toast.warning).toHaveBeenCalledTimes(4);
    expect(toast.warning).toHaveBeenCalledWith(READ_ONLY_MESSAGE);
  });

  for (const status of ['draft', 'approved']) {
    it(`OC «${status}»: se carga al carrito como antes`, async () => {
      const component = await openWithRoute('42', status);

      expect(cart.loadOrder).toHaveBeenCalledTimes(1);
      expect(cart.loadOrder.calls.mostRecent().args[0].id).toBe(42);
      expect(toast.info).toHaveBeenCalledWith('Orden cargada exitosamente');
      expect(navigate).not.toHaveBeenCalled();
      expect(component.readOnlyOrder()).toBeFalse();
    });
  }

  it('sin :id: flujo normal, no pide ninguna OC y no bloquea', async () => {
    const component = await openWithRoute(null);

    expect(po.getPurchaseOrderById).not.toHaveBeenCalled();
    expect(cart.loadOrder).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(component.readOnlyOrder()).toBeFalse();

    component.onSubmitOrder();
    expect(toast.warning).toHaveBeenCalledWith(
      'Por favor agrega al menos un producto antes de crear la orden.',
    );
    expect(toast.warning).not.toHaveBeenCalledWith(READ_ONLY_MESSAGE);
  });

  it('«Cambiar estrategia →» abre el costeo, no las existencias (QUI-1228)', async () => {
    const component = await openWithRoute(null);

    component.onNavigateToSettings();

    expect(navigate).toHaveBeenCalledOnceWith(['/admin/settings/general/logistica'], {
      queryParams: { ajuste: 'costeo-inventario' },
    });
  });
});
