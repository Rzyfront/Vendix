import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, tap } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StreamTicketService } from '../../../../../../../core/services/stream-ticket.service';
import {
  DialogService,
  ToastService,
} from '../../../../../../../shared/components/index';
import { KdsSseService } from '../../../kds/services/kds-sse.service';
import { KitchenTicketPrintService } from '../../../kds/services/kitchen-ticket-print.service';
import { Table } from '../../interfaces';
import { TablesService } from '../../services/tables.service';
import { TablesFloorPageComponent } from './tables-floor-page.component';

class EventSourceStub {
  static instances: EventSourceStub[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  close = jasmine.createSpy('close');
  constructor(readonly url: string) {
    EventSourceStub.instances.push(this);
  }
}

/** Plantilla real con los hijos como etiquetas: aquí interesa la estructura. */
describe('TablesFloorPageComponent incrustado (QUI-1328)', () => {
  let fixture: ComponentFixture<TablesFloorPageComponent>;
  let floor: Table[];
  let kdsDisconnect: jasmine.Spy;
  const original = globalThis.EventSource;
  const el = (): HTMLElement => fixture.nativeElement;
  const mesa = (id: number, occupied: boolean): Table =>
    ({
      id,
      name: `Mesa ${id}`,
      status: 'available',
      effective_status: occupied ? 'occupied' : 'available',
      active_session: occupied ? { id: id * 10, order_id: id * 100, opened_by: 7 } : null,
    }) as unknown as Table;

  const create = async (embedded: boolean): Promise<void> => {
    fixture = TestBed.createComponent(TablesFloorPageComponent);
    fixture.componentRef.setInput('embedded', embedded);
    await fixture.whenStable();
  };

  beforeEach(async () => {
    localStorage.clear();
    EventSourceStub.instances = [];
    (globalThis as { EventSource: unknown }).EventSource = EventSourceStub;
    floor = [mesa(1, false), mesa(2, false)];
    kdsDisconnect = jasmine.createSpy('kdsDisconnect');
    const floorTables = signal<Table[]>([]);
    await TestBed.configureTestingModule({
      imports: [TablesFloorPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: AuthFacade, useValue: { user: signal({ id: 7 }) } },
        { provide: ToastService, useValue: {} },
        { provide: DialogService, useValue: {} },
        {
          provide: TablesService,
          useValue: {
            floorTables,
            getFloorMap: () => of(floor).pipe(tap((list) => floorTables.set(list))),
          },
        },
        {
          provide: StreamTicketService,
          useValue: { streamUrl: (url: string) => Promise.resolve(url), isAuthError: () => false },
        },
        {
          provide: KdsSseService,
          useValue: { lastEvent: signal(null), connect: () => undefined, disconnect: kdsDisconnect },
        },
        { provide: KitchenTicketPrintService, useValue: { isPhysicalKitchen: signal(false) } },
      ],
    })
      .overrideComponent(TablesFloorPageComponent, {
        set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
      })
      .compileComponents();
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    globalThis.EventSource = original;
  });

  it('deja una barra con las pestañas y acciones, sin cabecera ni tarjetas', async () => {
    await create(true);
    expect(el().querySelector('app-sticky-header')).toBeNull();
    expect(el().querySelector('app-stats')).toBeNull();
    expect(el().querySelector('app-scrollable-tabs')).not.toBeNull();
    expect(
      Array.from(el().querySelectorAll('[data-action-id]')).map((b) => b.getAttribute('aria-label')),
    ).toEqual(['Gestionar mesas', 'Refrescar']);
    expect(el().querySelector('app-table-floor-map')).not.toBeNull();
  });

  it('en su ruta normal conserva cabecera y tarjetas', async () => {
    await create(false);
    expect(el().querySelector('app-sticky-header')).not.toBeNull();
    expect(el().querySelectorAll('app-stats').length).toBe(4);
    expect(el().querySelector('[data-testid="tables-embedded-toolbar"]')).toBeNull();
    fixture.destroy();
    expect(kdsDisconnect).not.toHaveBeenCalled();
  });

  it('una mesa que se abre en otro equipo se ve ocupada sin recargar; al salir cierra los streams', async () => {
    await create(true);
    expect(el().textContent).toContain('2 disponibles · 0 ocupadas');
    expect(EventSourceStub.instances.length).toBe(1);
    const stream = EventSourceStub.instances[0];
    stream.onopen?.();

    floor = [mesa(1, true), mesa(2, false)];
    stream.onmessage?.({
      data: JSON.stringify({ type: 'session_opened', data: { session_id: 10, table_id: 1 } }),
    });
    await fixture.whenStable();
    expect(el().textContent).toContain('1 disponibles · 1 ocupadas');

    fixture.destroy();
    expect(stream.close).toHaveBeenCalledTimes(1);
    expect(kdsDisconnect).toHaveBeenCalledTimes(1);
  });
});
