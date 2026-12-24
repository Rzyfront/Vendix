import { signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import { EMPTY } from 'rxjs';
import { UnsavedWorkService } from '../../../../../core/app-update/unsaved-work.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { MenusService } from '../../restaurant-ops/menus/services/menus.service';
import { TablesService } from '../../restaurant-ops/tables/services/tables.service';
import type { TableSession } from '../../restaurant-ops/tables/interfaces';
import { PosPaymentService } from './pos-payment.service';
import { PosRestaurantIntegrationService } from './pos-restaurant-integration.service';

describe('PosRestaurantIntegrationService — mesa al recargar por versión nueva (QUI-1332)', () => {
  // Karma toma cualquier `beforeunload` como una recarga de la página de pruebas.
  const karmaUnload = window.onbeforeunload;

  /** Un arranque nuevo de la app: servicios nuevos, mismo almacenamiento de la pestaña. */
  function boot(): PosRestaurantIntegrationService {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: HttpClient, useValue: {} },
        { provide: Store, useValue: { select: () => EMPTY } },
        { provide: AuthFacade, useValue: { isRestaurant: signal(true), storeIndustries: signal([]) } },
        { provide: TablesService, useValue: {} },
        { provide: MenusService, useValue: {} },
        { provide: PosPaymentService, useValue: {} },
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
});
