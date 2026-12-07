import { signal, WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { DialogService, ToastService } from '../../../../../../../shared/components/index';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { of, throwError } from 'rxjs';
import {
  ProductionOrdersService,
  ProductionSessionService,
  ProductionSseService,
} from '../../services';
import { ProductionOrdersListPageComponent } from './production-orders-list-page.component';

describe('ProductionOrdersListPageComponent — dates in the store timezone (QUI-1041)', () => {
  let page: ProductionOrdersListPageComponent;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        { provide: ProductionOrdersService, useValue: {} },
        { provide: ProductionSseService, useValue: {} },
        { provide: ProductionSessionService, useValue: { plants: signal([]) } },
        { provide: ToastService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
      ],
    });
    page = TestBed.runInInjectionContext(() => new ProductionOrdersListPageComponent());
  });

  const column = (key: string) => {
    const col = page.tableColumns.find((c) => c.key === key);
    if (!col?.transform) throw new Error(`missing column ${key}`);
    return col.transform;
  };

  it('«Creada» shows the store day of an order created at night (17/11 23:01 Bogotá, not the UTC 18/11)', () => {
    expect(column('created_at')('2026-11-18T04:01:00Z', {})).toBe('17/11/2026');
  });

  it('«Producida» uses the store day too', () => {
    expect(column('produced_at')('2026-11-18T04:59:00Z', {})).toBe('17/11/2026');
    expect(column('produced_at')(null, {})).toBe('—');
  });

  it('the mobile card «Creada» uses the store day', () => {
    const field = page.cardConfig.detailKeys?.find((f) => f.key === 'created_at');
    expect(field?.transform?.('2026-11-18T04:01:00Z')).toBe('17/11/2026');
  });

  it('keeps an afternoon order on its own day', () => {
    expect(column('created_at')('2026-11-17T18:00:00Z', {})).toBe('17/11/2026');
  });
});

describe('ProductionOrdersListPageComponent — «Producción activa» (QUI-1098)', () => {
  type Plant = { id: number; name: string; is_default: boolean };
  let page: ProductionOrdersListPageComponent;
  let navigate: jasmine.Spy;
  let toast: { success: jasmine.Spy; error: jasmine.Spy; warning: jasmine.Spy };
  let session: {
    plants: WritableSignal<Plant[]>;
    canProduce: WritableSignal<boolean>;
    startPlantId: WritableSignal<number | null>;
    useSite: jasmine.Spy;
    refresh: jasmine.Spy;
    start: jasmine.Spy;
    selectPlant: jasmine.Spy;
  };

  const board = ['/admin/restaurant-ops/production/active'];

  beforeEach(() => {
    navigate = jasmine.createSpy('navigate').and.resolveTo(true);
    toast = {
      success: jasmine.createSpy('success'),
      error: jasmine.createSpy('error'),
      warning: jasmine.createSpy('warning'),
    };
    session = {
      plants: signal<Plant[]>([]),
      canProduce: signal(false),
      startPlantId: signal<number | null>(null),
      useSite: jasmine.createSpy('useSite'),
      refresh: jasmine.createSpy('refresh').and.returnValue(of(null)),
      start: jasmine.createSpy('start').and.returnValue(of({ id: 1 })),
      selectPlant: jasmine.createSpy('selectPlant'),
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: ProductionOrdersService, useValue: {} },
        { provide: ProductionSseService, useValue: {} },
        { provide: ProductionSessionService, useValue: session },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: {} },
        { provide: Router, useValue: { navigate } },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
      ],
    });
    page = TestBed.runInInjectionContext(() => new ProductionOrdersListPageComponent());
  });

  it('with the session of the day open, one click goes to the board without starting anything', async () => {
    session.canProduce.set(true);
    await page.openActiveProduction();
    expect(session.useSite).toHaveBeenCalledWith('kitchen');
    expect(session.start).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(board);
  });

  it('without a session (one plant) it opens the session and then enters the board', async () => {
    session.plants.set([{ id: 7, name: 'Cocina', is_default: true }]);
    await page.openActiveProduction();
    expect(session.start).toHaveBeenCalledWith('kitchen');
    expect(toast.success).toHaveBeenCalledWith('Sesión de producción iniciada');
    expect(navigate).toHaveBeenCalledWith(board);
    expect(page.openingActive()).toBeFalse();
  });

  it('without a session and 2+ plants it asks for the plant before opening it', async () => {
    session.plants.set([
      { id: 7, name: 'Cocina', is_default: true },
      { id: 8, name: 'Panadería', is_default: false },
    ]);
    session.startPlantId.set(7);
    await page.openActiveProduction();
    expect(page.plantPickOpen()).toBeTrue();
    expect(page.plantPickId()).toBe(7);
    expect(session.start).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();

    page.plantPickId.set(8);
    page.confirmPlantPick();
    expect(session.selectPlant).toHaveBeenCalledWith(8);
    expect(session.start).toHaveBeenCalledWith('kitchen');
    expect(navigate).toHaveBeenCalledWith(board);
  });

  it('cancelling the plant choice neither opens the session nor enters', async () => {
    session.plants.set([
      { id: 7, name: 'Cocina', is_default: true },
      { id: 8, name: 'Panadería', is_default: false },
    ]);
    await page.openActiveProduction();
    page.onPlantPickOpenChange(false);
    expect(page.plantPickOpen()).toBeFalse();
    expect(page.openingActive()).toBeFalse();
    expect(session.start).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('a failed start shows the error and stays on the list', async () => {
    session.start.and.returnValue(throwError(() => 'Sin permiso'));
    await page.openActiveProduction();
    expect(toast.error).toHaveBeenCalledWith('Sin permiso');
    expect(navigate).not.toHaveBeenCalled();
    expect(page.openingActive()).toBeFalse();
  });

  it('the header action «active» triggers the same flow', () => {
    const open = spyOn(page, 'openActiveProduction').and.resolveTo();
    page.onActionClick('active');
    expect(open).toHaveBeenCalledTimes(1);
  });
});
