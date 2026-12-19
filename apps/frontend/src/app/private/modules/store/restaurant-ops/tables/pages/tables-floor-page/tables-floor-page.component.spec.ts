import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../../shared/components/index';
import { Table } from '../../interfaces';
import { AdminTablesSseService } from '../../services/admin-tables-sse.service';
import { TablesService } from '../../services/tables.service';
import { tablesOpenedBy } from '../../utils/my-tables.util';
import { TablesFloorPageComponent } from './tables-floor-page.component';
import { KitchenTicketsService } from '../../../kds/services/kitchen-tickets.service';
import { DialogService } from '../../../../../../../shared/components';

const USER_ID = 7;

function table(id: number, openedBy?: number | null): Table {
  return {
    id,
    store_id: 1,
    name: `Mesa ${id}`,
    zone: null,
    capacity: 4,
    status: 'available',
    pos_x: null,
    pos_y: null,
    created_at: '',
    updated_at: '',
    effective_status: openedBy === undefined ? 'available' : 'occupied',
    active_session:
      openedBy === undefined
        ? null
        : {
            id: id * 10,
            order_id: id * 100,
            opened_by: openedBy,
            waiter: null,
            opened_at: '',
            closed_at: null,
            guest_count: null,
          },
  };
}

// 1 libre, 2 mía, 3 de otro mesero, 4 abierta por el cliente desde el QR.
const FLOOR = [table(1), table(2, USER_ID), table(3, 99), table(4, null)];

describe('tablesOpenedBy', () => {
  it('deja solo las mesas que abrió el usuario', () => {
    expect(tablesOpenedBy(FLOOR, USER_ID).map((t) => t.id)).toEqual([2]);
  });

  it('acepta el id como texto y no devuelve nada sin usuario', () => {
    expect(tablesOpenedBy(FLOOR, '7').map((t) => t.id)).toEqual([2]);
    expect(tablesOpenedBy(FLOOR, null)).toEqual([]);
  });
});

describe('TablesFloorPageComponent · Mis mesas', () => {
  let fixture: ComponentFixture<TablesFloorPageComponent>;
  const floorTables = signal<Table[]>([]);

  beforeEach(async () => {
    localStorage.clear();
    floorTables.set(FLOOR);
    await TestBed.configureTestingModule({
      imports: [TablesFloorPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: AuthFacade, useValue: { user: signal({ id: USER_ID }) } },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined } },
        { provide: KitchenTicketsService, useValue: { getSnapshot: () => of({ tickets: [], total: 0, server_ts: 0, window_minutes: 720 }), markDelivered: () => of({}) } },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(false) } },
        {
          provide: TablesService,
          useValue: { floorTables, getFloorMap: () => of(floorTables()) },
        },
        {
          provide: AdminTablesSseService,
          useValue: {
            tablesLive: signal(new Map()),
            connectionState: signal('connected'),
            mode: signal('sse'),
            waiterCall: signal(null),
            lastEvent: signal(null),
            connect: () => undefined,
            disconnect: () => undefined,
          },
        },
      ],
    })
      // Solo interesa el filtro: los modales traen dependencias propias.
      .overrideComponent(TablesFloorPageComponent, {
        set: { template: '', imports: [] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(TablesFloorPageComponent);
    await fixture.whenStable();
  });

  it('empieza en «Todas» y cuenta las mías en la pestaña', () => {
    const page = fixture.componentInstance;
    expect(page.visibleTables().length).toBe(4);
    expect(page.headerTabs().map((t) => t.label)).toEqual([
      'Todas',
      'Mis mesas (1)',
      'Mis entregas (0)',
    ]);
  });

  it('«Mis mesas» muestra solo las mías y se actualiza con el mapa', () => {
    const page = fixture.componentInstance;
    page.onTabChanged('mine');
    expect(page.visibleTables().map((t) => t.id)).toEqual([2]);

    floorTables.set([...FLOOR, table(5, USER_ID)]);
    expect(page.visibleTables().map((t) => t.id)).toEqual([2, 5]);
  });

  it('recuerda la pestaña al volver a entrar', () => {
    fixture.componentInstance.onTabChanged('mine');
    const again = TestBed.createComponent(TablesFloorPageComponent);
    expect(again.componentInstance.view()).toBe('mine');
  });
});
