import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { OrgAdjustmentsService } from './org-adjustments.service';

/**
 * Como persona que administra la organización, quiero que el ajuste me pregunte
 * si enciendo el control de inventario, para no chocar con un error sin salida.
 */
describe('OrgAdjustmentsService · control de inventario', () => {
  const dto = {
    location_id: 4,
    items: [
      { product_id: 1, type: 'count_variance' as const, quantity_after: 5 },
    ],
  };
  const setup = (accepted: boolean) => {
    const confirm = jasmine.createSpy('confirm').and.resolveTo(accepted);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: DialogService, useValue: { confirm } },
      ],
    });
    return {
      confirm,
      service: TestBed.inject(OrgAdjustmentsService),
      http: TestBed.inject(HttpTestingController),
    };
  };
  const isBulk = (req: { url: string }) => req.url.endsWith('/bulk');
  const reject = (http: HttpTestingController, can_enable = true) =>
    http.expectOne(isBulk).flush(
      {
        error_code: 'INV_ADJ_CONTROL_OFF_001',
        message: 'x',
        details: {
          items: [
            {
              product_id: 1,
              product_variant_id: null,
              name: 'Agua',
              can_enable,
              reason: can_enable ? null : 'es un combo',
            },
          ],
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
  const settle = () => new Promise((resolve) => setTimeout(resolve));

  it('pregunta una vez y reenvía encendiendo el control', async () => {
    const { service, http, confirm } = setup(true);
    let result: unknown;
    service.createBulk(dto).subscribe((rows) => (result = rows));
    reject(http);
    await settle();
    expect(confirm).toHaveBeenCalledTimes(1);
    const retry = http.expectOne(isBulk);
    expect(retry.request.body.items[0].enable_inventory_control).toBeTrue();
    retry.flush({ data: [] });
    expect(result).toEqual([]);
    http.verify();
  });

  it('si dice que no, no reenvía y explica que nada cambió', async () => {
    const { service, http } = setup(false);
    let message = '';
    service.createBulk(dto).subscribe({ error: (e) => (message = e.message) });
    reject(http);
    await settle();
    http.verify();
    expect(message).not.toBe('');
    expect(message).not.toBe('x');
  });

  it('lo que no puede manejar inventario no se ofrece encender', async () => {
    const { service, http, confirm } = setup(true);
    let message = '';
    service.createBulk(dto).subscribe({ error: (e) => (message = e.message) });
    reject(http, false);
    await settle();
    expect(confirm).not.toHaveBeenCalled();
    expect(message).toContain('es un combo');
    http.verify();
  });
});
