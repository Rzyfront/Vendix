import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of, throwError } from 'rxjs';

import { StorePurchaseOrderDetailComponent } from './purchase-order-detail.component';
import { PurchaseOrdersService } from '../../../../inventory/services/purchase-orders.service';
import { DispatchNotesService } from '../../../../dispatch-notes/services/dispatch-notes.service';
import { PurchaseOrderPrintService } from '../../services/purchase-order-print.service';
import { SupportDocumentService } from '../../../../invoicing/services/support-document.service';
import { ToastService, DialogService } from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';

/**
 * Recibir desde el detalle productos con número de serie: se piden antes de
 * crear la remisión y reintentar sigue sobre la misma.
 */
describe('StorePurchaseOrderDetailComponent — números de serie antes de recibir', () => {
  const PO_ID = 40;
  let component: any;
  let dn: Record<string, jasmine.Spy>;
  let warning: jasmine.Spy;
  let note: any;

  const emptyService = (overrides: Record<string, unknown> = {}): any =>
    new Proxy(overrides, {
      get: (target, key) =>
        key in target ? target[key as string] : () => of({ data: [] }),
    });

  const phone = { id: 7, name: 'Celular', requires_serial_numbers: true };
  const items: any[] = [
    { id: 11, product_id: 7, quantity_ordered: 2, quantity_received: 0, unit_cost: 10, products: phone },
    { id: 12, product_id: 8, quantity_ordered: 5, quantity_received: 0, unit_cost: 1, products: { id: 8, name: 'Funda' } },
    { id: 13, product_id: 7, quantity_ordered: 1, quantity_received: 0, unit_cost: 12, products: phone },
  ];

  const build = () => {
    note = {
      id: 272,
      status: 'draft',
      purchase_order_id: PO_ID,
      dispatch_note_items: items.map((item, i) => ({
        id: 501 + i,
        product_id: item.product_id,
        purchase_order_item_id: item.id,
        dispatched_quantity: item.quantity_ordered,
      })),
    };
    dn = {
      createPurchaseReceipt: jasmine.createSpy('create').and.callFake(() => of(note)),
      confirm: jasmine.createSpy('confirm').and.callFake(() => of(note)),
      receive: jasmine.createSpy('receive').and.callFake(() => of(note)),
      getDispatchNote: jasmine.createSpy('get').and.callFake(() => of(note)),
      invalidateCache: jasmine.createSpy('invalidateCache'),
    };
    warning = jasmine.createSpy('warning');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({ id: String(PO_ID) }) } },
        },
        { provide: Router, useValue: { navigate: () => undefined } },
        {
          provide: PurchaseOrdersService,
          useValue: emptyService({
            getPurchaseOrderById: () =>
              of({ data: { id: PO_ID, status: 'approved', location_id: 1, purchase_order_items: items } }),
          }),
        },
        { provide: DispatchNotesService, useValue: dn },
        { provide: PurchaseOrderPrintService, useValue: emptyService() },
        { provide: ToastService, useValue: emptyService({ warning }) },
        { provide: DialogService, useValue: emptyService() },
        { provide: CurrencyFormatService, useValue: emptyService({ format: (v: number) => `$${v}` }) },
        { provide: SupportDocumentService, useValue: emptyService() },
      ],
    });
    component = TestBed.runInInjectionContext(() => new StorePurchaseOrderDetailComponent());
  };

  beforeEach(() => window.history.replaceState(null, ''));
  afterEach(() => window.history.replaceState(null, ''));

  const setQuantity = (id: number, receive_quantity: number) =>
    component.receiveLines.update((lines: any[]) =>
      lines.map((l) => (l.id === id ? { ...l, receive_quantity } : l)),
    );

  it('sin seriales no crea la remisión: dice qué falta y abre la captura', () => {
    build();
    component.receiveAll();
    component.confirmReception();

    expect(dn['createPurchaseReceipt']).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith(
      'Faltan números de serie: 2 de «Celular», 1 de «Celular».',
    );
    expect(component.serialModalOpen()).toBeTrue();
    expect(component.serialModalMaxCount()).toBe(2);
  });

  it('comprado por docena pide 12 seriales por docena', () => {
    items[0].purchase_factor = 12;
    try {
      build();
      setQuantity(11, 1);
      component.confirmReception();
      expect(dn['createPurchaseReceipt']).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledWith('Faltan números de serie: 12 de «Celular».');
      expect(component.serialModalMaxCount()).toBe(12);

      const typed = Array.from({ length: 12 }, (_, i) => `S${i}`);
      component.serialsByLine.set(new Map([[11, typed]]));
      component.confirmReception();
      expect(dn['confirm'].calls.mostRecent().args[1].item_serials[0].serial_numbers).toEqual(typed);
    } finally {
      delete items[0].purchase_factor;
    }
  });

  it('dos líneas del mismo producto llevan cada una sus seriales', () => {
    build();
    component.receiveAll();
    component.serialsByLine.set(new Map([[11, ['S1', 'S2']], [13, ['S3']]]));
    component.confirmReception();

    expect(dn['confirm']).toHaveBeenCalledOnceWith(272, {
      item_serials: [
        { dispatch_note_item_id: 501, serial_numbers: ['S1', 'S2'] },
        { dispatch_note_item_id: 503, serial_numbers: ['S3'] },
      ],
    });
    expect(dn['receive']).toHaveBeenCalledTimes(1);
  });

  it('recibir solo lo que no lleva serial sigue igual', () => {
    build();
    setQuantity(12, 5);
    component.confirmReception();

    expect(warning).not.toHaveBeenCalled();
    expect(dn['createPurchaseReceipt']).toHaveBeenCalledTimes(1);
    expect(dn['confirm']).toHaveBeenCalledOnceWith(272, {});
  });

  it('reintentar con otros seriales usa la misma remisión', () => {
    build();
    component.receiveAll();
    component.serialsByLine.set(new Map([[11, ['MALO', 'S2']], [13, ['S3']]]));
    dn['confirm'].and.returnValues(throwError(() => ({ status: 400 })), of(note));
    component.confirmReception();
    component.serialsByLine.set(new Map([[11, ['S1', 'S2']], [13, ['S3']]]));
    component.confirmReception();

    expect(dn['createPurchaseReceipt']).toHaveBeenCalledTimes(1);
    expect(dn['confirm'].calls.mostRecent().args[1].item_serials[0].serial_numbers).toEqual(['S1', 'S2']);
  });

  it('viniendo de «Crear + Recibir» sigue sobre la remisión en borrador', () => {
    window.history.replaceState({ pendingReceiptId: 272 }, '');
    build();
    expect(component.pendingReceiptId()).toBe(272);
    expect(component.receiveLines().map((l: any) => l.receive_quantity)).toEqual([2, 5, 1]);

    component.confirmReception();
    expect(warning).toHaveBeenCalled();
    component.serialsByLine.set(new Map([[11, ['S1', 'S2']], [13, ['S3']]]));
    component.confirmReception();
    expect(dn['createPurchaseReceipt']).not.toHaveBeenCalled();
    expect(dn['confirm']).toHaveBeenCalledTimes(1);
  });

  it('una remisión ya recibida o de otra orden no se retoma', () => {
    window.history.replaceState({ pendingReceiptId: 272 }, '');
    build();
    note = { ...note, status: 'received' };
    component.reload();
    expect(component.pendingReceiptId()).toBeNull();
  });
});
