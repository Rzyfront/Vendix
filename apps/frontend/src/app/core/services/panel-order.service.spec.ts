import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { AuthFacade } from '../store/auth/auth.facade';
import { PanelOrderService } from './panel-order.service';

describe('PanelOrderService (QUI-1392)', () => {
  const order = { modules: ['products'], submodules: {} };
  const panel_order = { STORE_ADMIN: order };
  let service: PanelOrderService;
  let http: HttpTestingController;
  let facade: { storeSettings: unknown; updateStoreSettings: jasmine.Spy; panelOrderSynced: jasmine.Spy };

  beforeEach(() => {
    facade = {
      storeSettings: signal({ panel_ui: { STORE_ADMIN: { pos: false } }, panel_order }),
      updateStoreSettings: jasmine.createSpy('updateStoreSettings'),
      panelOrderSynced: jasmine.createSpy('panelOrderSynced'),
    };
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AuthFacade, useValue: facade },
      ],
    });
    service = TestBed.inject(PanelOrderService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  const answer = (path: string, body: object) => {
    const request = http.expectOne((r) => r.method === 'PUT' && r.url.endsWith(path));
    request.flush(body);
    return request.request.body;
  };

  it('el orden propio va a la cuenta y no toca el de la tienda', () => {
    service.saveOwnOrder(order).subscribe();
    expect(answer('/auth/panel-order', { success: true, data: { panel_order } })).toEqual(order);
    expect(facade.panelOrderSynced).toHaveBeenCalledOnceWith(panel_order);
    expect(facade.updateStoreSettings).not.toHaveBeenCalled();
  });

  it('volver al recomendado quita el orden de la tienda y conserva lo apagado', () => {
    service.saveStoreOrder(null).subscribe();
    const body = answer('/store/settings/panel-order', { success: true, data: { panel_order: null } });
    expect(body).toEqual({ modules: [], submodules: {} });
    expect(facade.updateStoreSettings).toHaveBeenCalledOnceWith({
      panel_ui: { STORE_ADMIN: { pos: false } },
    });
  });

  it('si el servidor lo rechaza, el menú no cambia', () => {
    let failed = false;
    service.saveOwnOrder(order).subscribe({ error: () => (failed = true) });
    answer('/auth/panel-order', { success: false, message: 'No' });
    expect(failed).toBeTrue();
    expect(facade.panelOrderSynced).not.toHaveBeenCalled();
  });
});
