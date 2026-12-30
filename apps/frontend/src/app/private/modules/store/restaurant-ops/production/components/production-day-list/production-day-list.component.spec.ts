import { ComponentRef } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { DialogService, ToastService } from '../../../../../../../shared/components';
import { storeToday } from '../../../../../../../shared/utils/date.util';
import { addDays } from '../../../../scheduled-orders/utils/ymd.util';
import {
  ProductionOrdersService,
  ProductionSessionService,
  ProductionSseService,
} from '../../services';
import { HOME_PANEL_ID } from '../../../../dashboard/home-panels/home-panel-memory.service';
import { ProductionDayListComponent } from './production-day-list.component';

const TZ = 'America/Bogota';
const EMPTY_DAY = {
  date: '2026-03-10',
  timezone: TZ,
  cards: [],
  summary: { waiting: 0, in_progress: 0, completed: 0 },
  next_cursor: null,
};

function setup(
  data: Record<string, unknown>,
  date: string | null,
  sessionOpts: { canProduce?: boolean; startFails?: boolean; inPanel?: boolean; plantId?: string } = {},
) {
  const router = { navigate: jasmine.createSpy('navigate').and.resolveTo(true) };
  const service = { getDay: jasmine.createSpy('getDay').and.returnValue(of(EMPTY_DAY)) };
  const productionSession = {
    useSite: jasmine.createSpy('useSite'),
    loaded: () => true,
    plants: () => [{ id: 7, name: 'Cocina' }, { id: 8, name: 'Panadería' }],
    canProduce: () => sessionOpts.canProduce ?? true,
    start: jasmine
      .createSpy('start')
      .and.returnValue(
        sessionOpts.startFails
          ? throwError(() => 'No se pudo iniciar')
          : of({ id: 5, state: 'active' }),
      ),
  };
  const toast = {
    success: jasmine.createSpy('success'),
    error: jasmine.createSpy('error'),
  };
  const queryParamMap = convertToParamMap({
    ...(date ? { date } : {}),
    ...(sessionOpts.plantId ? { plant_id: sessionOpts.plantId } : {}),
  });

  TestBed.configureTestingModule({
    providers: [
      // La sesión de planta (QUI-1013) lee la tienda activa del AuthFacade.
      { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }), userId: () => 1 } },
      ...(sessionOpts.inPanel ? [{ provide: HOME_PANEL_ID, useValue: 'production' }] : []),
      { provide: Router, useValue: router },
      {
        provide: ActivatedRoute,
        useValue: { snapshot: { data, queryParamMap }, queryParamMap: of(queryParamMap) },
      },
      { provide: ProductionOrdersService, useValue: service },
      { provide: ProductionSessionService, useValue: productionSession },
      {
        provide: ProductionSseService,
        useValue: { canStream: () => false, listen: () => undefined },
      },
      { provide: StoreSettingsFacade, useValue: { timezone: () => TZ } },
      { provide: ToastService, useValue: toast },
      { provide: DialogService, useValue: {} },
    ],
  });
  // Template and child components are out of scope: only the state logic is tested.
  TestBed.overrideComponent(ProductionDayListComponent, {
    set: { template: '', imports: [] },
  });
  const fixture = TestBed.createComponent(ProductionDayListComponent);
  fixture.detectChanges();
  return {
    fixture,
    ref: fixture.componentRef as ComponentRef<ProductionDayListComponent>,
    component: fixture.componentInstance,
    router,
    service,
    productionSession,
    toast,
  };
}

describe('ProductionDayListComponent', () => {
  describe('routed', () => {
    const data = {
      detailBase: '/admin/scheduled-orders/orders',
      activeBase: '/admin/scheduled-orders/active',
      consolidatedPath: '/admin/scheduled-orders/consolidated',
    };

    it('reads route data and the date query param', () => {
      const { component, service } = setup(data, '2026-03-10');
      expect(component.embedded()).toBeFalse();
      expect(component.detailBase()).toBe('/admin/scheduled-orders/orders');
      expect(component.activeBase()).toBe('/admin/scheduled-orders/active');
      expect(component.consolidatedPath()).toBe('/admin/scheduled-orders/consolidated');
      expect(component.date()).toBe('2026-03-10');
      expect(service.getDay.calls.mostRecent().args[0]).toBe('2026-03-10');
      expect(component.headerActions().map((a) => a.id)).toEqual(['consolidated', 'active']);
    });

    it('QUI-1532: the kitchen day follows the plant chosen in the list, and only that one', () => {
      expect(setup(data, '2026-03-10', { plantId: '8' }).service.getDay.calls.mostRecent().args[3]).toBe(8);
      TestBed.resetTestingModule();
      expect(setup(data, '2026-03-10').service.getDay.calls.mostRecent().args[3]).toBeNull();
      TestBed.resetTestingModule();
      expect(setup(data, '2026-03-10', { plantId: '99' }).service.getDay.calls.mostRecent().args[3]).toBeNull();
    });

    it('navigates with the date query param when the day changes', () => {
      const { component, router } = setup(data, '2026-03-10');
      component.goToDay(1);
      expect(router.navigate).toHaveBeenCalledWith(
        [],
        jasmine.objectContaining({
          queryParams: { date: '2026-03-11' },
          queryParamsHandling: 'merge',
        }),
      );
    });

    it('«Iniciar producción del día» with an active session goes straight to the board', () => {
      const { component, router, productionSession } = setup(data, '2026-03-10');
      component.onHeaderAction('active');
      expect(productionSession.start).not.toHaveBeenCalled();
      expect(router.navigate).toHaveBeenCalledWith(['/admin/scheduled-orders/active'], {
        queryParams: { date: '2026-03-10' },
      });
    });

    it('«Iniciar producción del día» without a session starts the session of the day, then goes to the board', () => {
      const { component, router, productionSession, toast } = setup(data, '2026-03-10', {
        canProduce: false,
      });
      component.onHeaderAction('active');
      expect(productionSession.start).toHaveBeenCalledTimes(1);
      expect(toast.success).toHaveBeenCalledWith('Sesión de producción iniciada');
      expect(router.navigate).toHaveBeenCalledWith(['/admin/scheduled-orders/active'], {
        queryParams: { date: '2026-03-10' },
      });
    });

    it('if the session cannot start, it shows the error and stays on the list', () => {
      const { component, router, toast } = setup(data, '2026-03-10', {
        canProduce: false,
        startFails: true,
      });
      component.onHeaderAction('active');
      expect(toast.error).toHaveBeenCalledWith('No se pudo iniciar');
      expect(router.navigate).not.toHaveBeenCalled();
    });

    it('«Insumos consolidados» still navigates without touching the session', () => {
      const { component, router, productionSession } = setup(data, '2026-03-10', {
        canProduce: false,
      });
      component.onHeaderAction('consolidated');
      expect(productionSession.start).not.toHaveBeenCalled();
      expect(router.navigate).toHaveBeenCalledWith(['/admin/scheduled-orders/consolidated'], {
        queryParams: { date: '2026-03-10' },
      });
    });

    it('hides the active action when the route has no activeBase', () => {
      const { component } = setup({ detailBase: '/x/orders' }, null);
      expect(component.activeBase()).toBeNull();
      expect(component.headerActions()).toEqual([]);
    });
  });

  describe('embedded', () => {
    it('falls back to the restaurant-ops defaults without route data', () => {
      const { component } = setup({}, null);
      expect(component.embedded()).toBeTrue();
      expect(component.detailBase()).toBe('/admin/manufacturing/kitchen/orders');
      expect(component.activeBase()).toBe('/admin/manufacturing/kitchen/active');
      expect(component.consolidatedPath()).toBeNull();
      expect(component.date()).toBe(storeToday(TZ));
    });

    it('changing the day keeps local state and does not navigate', () => {
      const { component, router, fixture, service } = setup({}, null);
      const today = storeToday(TZ);
      component.goToDay(1);
      fixture.detectChanges();
      expect(component.date()).toBe(addDays(today, 1));
      expect(router.navigate).not.toHaveBeenCalled();
      expect(service.getDay.calls.mostRecent().args[0]).toBe(addDays(today, 1));
      component.goToToday();
      expect(component.date()).toBe(today);
      expect(router.navigate).not.toHaveBeenCalled();
    });

    it('in the Panel Principal the picked day is still there when coming back; «Hoy» is not pinned', () => {
      const { component, fixture, service } = setup({}, null, { inPanel: true });
      const today = storeToday(TZ);
      const comeBack = () => {
        const next = TestBed.createComponent(ProductionDayListComponent);
        next.detectChanges();
        return next;
      };
      component.goToDay(1);
      fixture.detectChanges();
      fixture.destroy();

      const second = comeBack();
      expect(second.componentInstance.date()).toBe(addDays(today, 1));
      expect(service.getDay.calls.mostRecent().args[0]).toBe(addDays(today, 1));
      second.componentInstance.goToToday();
      second.detectChanges();
      second.destroy();

      // Not stored as a date: the next day it opens on that day.
      expect(comeBack().componentInstance['localDate']()).toBeNull();
    });

    it('inputs take precedence over route data and `embedded` forces local date', () => {
      const { component, ref, router, fixture } = setup(
        { detailBase: '/route/orders', activeBase: '/route/active' },
        '2026-03-10',
      );
      ref.setInput('detailBase', '/input/orders');
      ref.setInput('activeBase', null);
      ref.setInput('consolidatedPath', '/input/consolidated');
      ref.setInput('embedded', true);
      fixture.detectChanges();
      expect(component.detailBase()).toBe('/input/orders');
      expect(component.activeBase()).toBeNull();
      expect(component.consolidatedPath()).toBe('/input/consolidated');
      expect(component.embedded()).toBeTrue();
      component.goToDay(-1);
      expect(router.navigate).not.toHaveBeenCalled();
    });
  });
});
