import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { OrgPurchaseOrdersService } from './org-purchase-orders.service';

/** Organización: crear + recibir no recibe si nadie dijo si la compra lleva IVA. */
describe('OrgPurchaseOrdersService — IVA sin confirmar', () => {
  let service: OrgPurchaseOrdersService;
  let http: HttpTestingController;
  const dto = { supplier_id: 1, destination_location_id: 2, items: [] };
  const created = {
    success: true,
    data: { id: 9, status: 'draft', purchase_order_items: [{ id: 4, product_id: 1, quantity_ordered: 3 }] },
  };

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(OrgPurchaseOrdersService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  it('sin respuesta (`null`) la orden queda en borrador y no se recibe', () => {
    let id: number | undefined;
    service.createApproveAndReceive(dto, undefined, () => of(null)).subscribe((r) => (id = r.data.id));
    http.expectOne((r) => r.method === 'POST' && r.url.endsWith('/purchase-orders')).flush(created);
    expect(id).toBe(9);
  });

  it('aprobada, recibe todas las líneas', () => {
    service.createApproveAndReceive(dto, undefined, () => of({})).subscribe();
    http.expectOne((r) => r.url.endsWith('/purchase-orders')).flush(created);
    const receive = http.expectOne((r) => r.url.endsWith('/purchase-orders/9/receive'));
    expect(receive.request.body.items).toEqual([{ id: 4, quantity_received: 3 }]);
    receive.flush(created);
  });

  it('confirmLineTaxes manda las respuestas por línea', () => {
    const lines = [{ line_id: 4, tax_rate: 0 }];
    service.confirmLineTaxes(9, lines).subscribe();
    const req = http.expectOne((r) => r.method === 'PATCH' && r.url.endsWith('/purchase-orders/9/confirm-tax'));
    expect(req.request.body).toEqual({ lines });
    req.flush({ success: true, data: { total_amount: 1, warning: null } });
  });
});
