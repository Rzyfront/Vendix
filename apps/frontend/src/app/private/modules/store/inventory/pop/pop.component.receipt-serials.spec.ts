import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { of, throwError } from 'rxjs';

import { PopComponent } from './pop.component';
import { PopCartService } from './services/pop-cart.service';
import { PurchaseOrdersService } from '../services';
import { ProductsService } from '../../products/services/products.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { PurchaseTaxConfirmService } from '../../../../../shared/components/purchase-tax-confirm-modal';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { DispatchNotesService } from '../../dispatch-notes/services/dispatch-notes.service';
import { VexiUiHostRegistry } from '../../../../../core/services/vexi-ui-host.registry';
import { BulkUploadLogService } from '../../bulk-uploads/services/bulk-upload-log.service';
import { UomService } from '../services/uom.service';

/**
 * «Crear + Recibir» con productos que llevan número de serie: los capturados
 * viajan al confirmar la remisión, un faltante se dice en español sin crear
 * remisión y reintentar sigue sobre la que ya existe.
 */
describe('PopComponent — «Crear + Recibir» con números de serie', () => {
  const PHONE = { id: 7, name: 'Celular', requires_serial_numbers: true };
  const CASE = { id: 8, name: 'Funda', requires_serial_numbers: false };
  let component: any;
  let cart: any;
  let po: Record<string, jasmine.Spy>;
  let dn: Record<string, jasmine.Spy>;
  let toast: Record<string, jasmine.Spy>;
  let navigate: jasmine.Spy;
  let order: any;
  let note: any;

  beforeEach(() => {
    order = {
      id: 774,
      order_number: 'PO-774',
      total_amount: 30,
      status: 'approved',
      location_id: 1,
      supplier_id: 1,
      purchase_order_items: [
        { id: 11, product_id: 7, product_variant_id: null, quantity_ordered: 2, quantity_received: 0, unit_cost: 10, products: PHONE },
        { id: 12, product_id: 8, product_variant_id: null, quantity_ordered: 1, quantity_received: 0, unit_cost: 10, products: CASE },
      ],
    };
    note = {
      id: 272,
      status: 'draft',
      purchase_order_id: 774,
      dispatch_note_items: [
        { id: 501, product_id: 7, purchase_order_item_id: 11, dispatched_quantity: 2 },
        { id: 502, product_id: 8, purchase_order_item_id: 12, dispatched_quantity: 1 },
      ],
    };
    const state = {
      items: [
        { id: 'a', product: { id: 7, name: 'Celular' }, quantity: 2, unit_cost: 10, tax_rate: 0 },
        { id: 'b', product: { id: 8, name: 'Funda' }, quantity: 1, unit_cost: 10, tax_rate: 0 },
      ],
      has_vat: false,
      vat_declared: true,
      supplierId: 1,
      locationId: 1,
      orderDate: new Date('2026-12-25'),
      summary: { subtotal: 30, tax_amount: 0, total: 30 },
    };
    cart = {
      currentState: state,
      cartState$: of(state),
      clearCart: jasmine.createSpy('clearCart').and.returnValue(of(null)),
    };
    po = {
      createPurchaseOrder: jasmine.createSpy('create').and.callFake(() => of({ success: true, data: order })),
      approvePurchaseOrder: jasmine.createSpy('approve').and.callFake(() => of({ success: true, data: order })),
      getPurchaseOrderById: jasmine.createSpy('get').and.callFake(() => of({ success: true, data: order })),
    };
    dn = {
      createPurchaseReceipt: jasmine.createSpy('createPurchaseReceipt').and.callFake(() => of(note)),
      confirm: jasmine.createSpy('confirm').and.callFake(() => of(note)),
      receive: jasmine.createSpy('receive').and.callFake(() => of(note)),
      getDispatchNote: jasmine.createSpy('getDispatchNote').and.callFake(() => of(note)),
    };
    toast = {
      success: jasmine.createSpy('success'),
      warning: jasmine.createSpy('warning'),
      error: jasmine.createSpy('error'),
      info: jasmine.createSpy('info'),
    };
    navigate = jasmine.createSpy('navigate').and.returnValue(Promise.resolve(true));
    TestBed.configureTestingModule({
      providers: [
        { provide: PopCartService, useValue: cart },
        { provide: PurchaseOrdersService, useValue: po },
        { provide: ProductsService, useValue: {} },
        { provide: ActivatedRoute, useValue: { paramMap: of({ get: () => null }) } },
        { provide: Router, useValue: { navigate } },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: {} },
        { provide: PurchaseTaxConfirmService, useValue: {} },
        { provide: AuthFacade, useValue: { getUserId: () => 1 } },
        { provide: StoreSettingsFacade, useValue: { settings: () => null } },
        { provide: DispatchNotesService, useValue: dn },
        { provide: VexiUiHostRegistry, useValue: { register: () => undefined, unregister: () => undefined } },
        { provide: BulkUploadLogService, useValue: { register: () => of(true) } },
        { provide: UomService, useValue: { getCatalog: () => of({ success: true, data: [] }) } },
      ],
    });
    TestBed.overrideComponent(PopComponent, { set: { template: '', imports: [] } });
    component = TestBed.createComponent(PopComponent).componentInstance;
    component.confirmOrderAction = 'create-receive';
    component.ackReceive.set(true);
  });

  const capture = (serials: string[]) =>
    component.receiptSerials?.set(new Map([['7-0', serials]]));

  it('manda los seriales capturados al confirmar, solo en la línea que los lleva', () => {
    capture(['SN-1', 'SN-2']);
    component.onOrderConfirmed();

    expect(dn['confirm']).toHaveBeenCalledOnceWith(272, {
      item_serials: [{ dispatch_note_item_id: 501, serial_numbers: ['SN-1', 'SN-2'] }],
    });
    expect(dn['receive']).toHaveBeenCalledTimes(1);
    expect(component.orderResult()?.failedStage).toBeUndefined();
  });

  it('sin productos con serial recibe igual que antes: confirma sin cuerpo', () => {
    order.purchase_order_items = [order.purchase_order_items[1]];
    component.onOrderConfirmed();

    expect(dn['createPurchaseReceipt']).toHaveBeenCalledTimes(1);
    expect(dn['confirm'].calls.mostRecent().args[1]).toBeUndefined();
    expect(dn['getDispatchNote']).not.toHaveBeenCalled();
    expect(dn['receive']).toHaveBeenCalledTimes(1);
  });

  it('si aun así faltan, dice qué producto y cuántos y no crea ninguna remisión, tampoco al reintentar', () => {
    capture(['SN-1']);
    component.onOrderConfirmed();
    component.onOrderConfirmed();

    expect(po['createPurchaseOrder']).toHaveBeenCalledTimes(1);
    expect(dn['createPurchaseReceipt']).not.toHaveBeenCalled();
    expect(toast['error'].calls.mostRecent().args[0]).toContain(
      'Faltan números de serie: 1 de «Celular».',
    );
  });

  it('reintentar tras un fallo al confirmar usa la MISMA remisión', () => {
    capture(['SN-1', 'SN-2']);
    dn['confirm'].and.returnValues(throwError(() => ({ status: 500 })), of(note));
    component.onOrderConfirmed();
    expect(component.orderResult()?.failedStage).toBe('receive');

    component.onOrderConfirmed();

    expect(dn['createPurchaseReceipt']).toHaveBeenCalledTimes(1);
    expect(dn['confirm']).toHaveBeenCalledTimes(2);
    expect(component.orderResult()?.failedStage).toBeUndefined();
  });

  it('reintentar tras un fallo al recibir no vuelve a confirmar', () => {
    capture(['SN-1', 'SN-2']);
    dn['receive'].and.returnValues(throwError(() => ({ status: 500 })), of(note));
    component.onOrderConfirmed();
    note = { ...note, status: 'confirmed' };
    component.onOrderConfirmed();

    expect(dn['createPurchaseReceipt']).toHaveBeenCalledTimes(1);
    expect(dn['confirm']).toHaveBeenCalledTimes(1);
    expect(dn['receive']).toHaveBeenCalledTimes(2);
  });

  it('«Ver orden» le pasa al detalle la remisión que quedó en borrador', () => {
    capture(['SN-1', 'SN-2']);
    dn['confirm'].and.returnValue(throwError(() => ({ status: 500 })));
    component.onOrderConfirmed();
    component.onPartialViewOrder();

    expect(navigate).toHaveBeenCalledWith(['/admin/orders/purchase-orders', 774], {
      state: { pendingReceiptId: 272 },
    });
  });
});
