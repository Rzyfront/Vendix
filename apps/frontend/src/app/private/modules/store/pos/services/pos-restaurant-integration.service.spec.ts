import { signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import { EMPTY, NEVER, Observable, of, throwError } from 'rxjs';
import { UnsavedWorkService } from '../../../../../core/app-update/unsaved-work.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { MenusService } from '../../restaurant-ops/menus/services/menus.service';
import { TablesService } from '../../restaurant-ops/tables/services/tables.service';
import type { TableSession } from '../../restaurant-ops/tables/interfaces';
import { PosPaymentService } from './pos-payment.service';
import { PosRestaurantIntegrationService, TABLE_CHECK_MS } from './pos-restaurant-integration.service';

describe('PosRestaurantIntegrationService — mesa al recargar por versión nueva (QUI-1332)', () => {
  // Karma toma cualquier `beforeunload` como una recarga de la página de pruebas.
  const karmaUnload = window.onbeforeunload;

  /** Un arranque nuevo de la app: servicios nuevos, mismo almacenamiento de la pestaña. */
  function boot(http: unknown = {}, payment: unknown = {}): PosRestaurantIntegrationService {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: HttpClient, useValue: http },
        { provide: Store, useValue: { select: () => EMPTY } },
        { provide: AuthFacade, useValue: { isRestaurant: signal(true), storeIndustries: signal([]) } },
        { provide: TablesService, useValue: {} },
        { provide: MenusService, useValue: {} },
        { provide: PosPaymentService, useValue: payment },
      ],
    });
    return TestBed.inject(PosRestaurantIntegrationService);
  }

  beforeEach(() => {
    window.onbeforeunload = null;
    sessionStorage.removeItem('vendix_pos_table_before_update');
  });
  afterEach(() => {
    window.onbeforeunload = karmaUnload;
    sessionStorage.removeItem('vendix_pos_table_before_update');
  });

  it('la mesa abierta vuelve después de la recarga', () => {
    boot().currentTableSession.set({ id: 9 } as TableSession);
    expect(TestBed.inject(UnsavedWorkService).preserve()).toEqual([]);
    expect(boot().currentTableSession()?.id).toBe(9);
  });

  it('si la recarga no ocurrió, una mesa ya cerrada no reaparece', () => {
    const service = boot();
    service.currentTableSession.set({ id: 9 } as TableSession);
    const work = TestBed.inject(UnsavedWorkService);
    work.preserve();
    work.discardPreserved();
    service.clearTableSession();
    expect(boot().currentTableSession()).toBeNull();
  });

  describe('ensureTableIsFree — antes de cobrar en una mesa', () => {
    const check = (rows: Observable<unknown>, ownOrderId: number | null = null): string => {
      let result = 'sin respuesta';
      boot({ get: () => rows }).ensureTableIsFree(7, ownOrderId).subscribe({
        next: () => (result = 'libre'),
        error: (err: Error) => (result = err.message),
      });
      return result;
    };
    const floor = (active_session: unknown) => of({ data: [{ id: 3, name: '3' }, { id: 7, name: '7', active_session }] });

    it('deja cobrar si no hay cuenta, si ya se cerró o si es la orden que se cobra', () => {
      expect(check(floor(null))).toBe('libre');
      expect(check(floor({ id: 1, order_id: 40, closed_at: '2026-12-26T10:00:00Z' }))).toBe('libre');
      expect(check(floor({ id: 1, order_id: 40, closed_at: null }), 40)).toBe('libre');
    });

    it('pregunta solo por esa mesa', () => {
      const get = jasmine.createSpy('get').and.returnValue(floor(null));
      boot({ get }).ensureTableIsFree(7, null).subscribe();
      expect(get.calls.mostRecent().args[1]).toEqual({ params: { table_ids: 7 } });
    });

    it('con otra cuenta abierta no cobra, dice qué mesa es y manda a revisarla', () => {
      expect(check(floor({ id: 1, order_id: 40, closed_at: null }), 41)).toBe(
        'Mesa 7 ya tiene una cuenta abierta. No se cobró nada: revísala en Mesas antes de cobrar.',
      );
    });

    it('sin conexión o sin respuesta tampoco cobra a ciegas', () => {
      expect(check(throwError(() => ({ status: 0 })))).toContain('No pudimos comprobar que la mesa siga libre');
      jasmine.clock().install();
      try {
        let message = '';
        boot({ get: () => NEVER }).ensureTableIsFree(7, null).subscribe({ error: (err: Error) => (message = err.message) });
        jasmine.clock().tick(TABLE_CHECK_MS);
        expect(message).toContain('No se cobró nada');
      } finally {
        jasmine.clock().uninstall();
      }
    });
  });

  describe('QUI-1484 — la orden de mostrador que el servidor ya envió a cocina', () => {
    const result = { kitchen_ticket_id: 5, order_id: 40, fired_item_ids: [1] };

    const save = (kitchen_auto_fire?: unknown) => {
      const post = jasmine.createSpy('post').and.returnValue(of({ data: result }));
      const service = boot(
        { get: () => of({ data: { id: 40, order_items: [{ id: 1 }] } }), post },
        { saveDraft: () => of({ success: true, order: { id: 40 }, ...(kitchen_auto_fire ? { kitchen_auto_fire } : {}) }) },
      );
      let answer: unknown = 'sin respuesta';
      service.createCounterDraftOrder({} as never).subscribe((order) =>
        service.fireCounterOrder(order, [1]).subscribe({
          next: (fired) => (answer = fired),
          error: () => (answer = 'falló'),
        }),
      );
      return { answer, post };
    };

    it('no la envía otra vez y usa ese resultado', () => {
      const { answer, post } = save({ status: 'sent', result });
      expect(answer).toEqual(result);
      expect(post).not.toHaveBeenCalled();
    });

    it('si no había nada por enviar no avisa una falla; si falló, sí', () => {
      expect(save({ status: 'nothing' }).answer).toBeNull();
      const failed = save({ status: 'failed' });
      expect(failed.answer).toBe('falló');
      expect(failed.post).not.toHaveBeenCalled();
    });

    it('si el servidor no se encargó, la envía la pantalla como siempre', () => {
      expect(save().post).toHaveBeenCalledTimes(1);
    });
  });
});
