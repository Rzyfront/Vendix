import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Observable, Subject, of } from 'rxjs';
import {
  DialogService,
  ToastService,
} from '../../../../../../../shared/components/index';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import type { Table, TablePosition } from '../../interfaces';
import { TableQrPrintService } from '../../services/table-qr-print.service';
import { TablesService } from '../../services/tables.service';
import { TablesManagePageComponent } from './tables-manage-page.component';

const table = (id: number, pos_x: number | null, pos_y: number | null): Table => ({
  id, store_id: 1, name: `Mesa ${id}`, zone: null, capacity: 4,
  status: 'available', pos_x, pos_y, created_at: '', updated_at: '',
});

// QUI-1387 — el plano guarda todas las posiciones juntas o ninguna.
describe('TablesManagePageComponent posiciones del plano', () => {
  let page: TablesManagePageComponent;
  let requests: Array<{ positions: TablePosition[]; reply: Subject<{ count: number }> }>;
  let toast: jasmine.SpyObj<ToastService>;

  beforeEach(() => {
    requests = [];
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'info']);
    const service = {
      listPaginated: () => of({ data: [table(1, 0, 0), table(2, null, null)] }),
      getFloorMap: () => of([]),
      updatePositions: (positions: TablePosition[]) =>
        new Observable<{ count: number }>((observer) => {
          const reply = new Subject<{ count: number }>();
          requests.push({ positions, reply });
          return reply.subscribe(observer);
        }),
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        TablesManagePageComponent,
        { provide: TablesService, useValue: service },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: {} },
        { provide: TableQrPrintService, useValue: {} },
        { provide: AuthFacade, useValue: { userPermissions: signal<string[]>(['store:tables:update']) } },
      ],
    });
    page = TestBed.inject(TablesManagePageComponent);
    page.ngOnInit();
  });

  const places = () => page.tables().map((t) => [t.pos_x, t.pos_y]);
  const answer = (index: number) => {
    requests[index].reply.next({ count: 1 });
    requests[index].reply.complete();
  };

  it('guarda varias mesas en una sola solicitud', () => {
    const positions = [{ id: 1, pos_x: 5, pos_y: 5 }, { id: 2, pos_x: 179, pos_y: 5 }];
    page.onTablesRepositioned({ positions, source: 'align' });
    expect(requests.map((r) => r.positions)).toEqual([positions]);
    expect(places()).toEqual([[5, 5], [179, 5]]);
    answer(0);
    expect(toast.success).toHaveBeenCalledOnceWith('Mesas alineadas');
  });

  it('si falla, todas vuelven a su lugar', () => {
    page.onTablesRepositioned({
      positions: [{ id: 1, pos_x: 5, pos_y: 5 }, { id: 2, pos_x: 179, pos_y: 5 }],
      source: 'align',
    });
    requests[0].reply.error('sin conexión');
    expect(places()).toEqual([[0, 0], [null, null]]);
    expect(toast.error).toHaveBeenCalledOnceWith('sin conexión');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('dos arrastres seguidos de la misma mesa se guardan en orden', () => {
    page.onTablesRepositioned({ positions: [{ id: 1, pos_x: 10, pos_y: 0 }], source: 'drag' });
    page.onTablesRepositioned({ positions: [{ id: 1, pos_x: 20, pos_y: 0 }], source: 'drag' });
    expect(requests.length).toBe(1);
    answer(0);
    expect(requests[1].positions).toEqual([{ id: 1, pos_x: 20, pos_y: 0 }]);
    answer(1);
    expect(places()[0]).toEqual([20, 0]);
  });

  it('si fallan los dos, vuelve al último lugar guardado', () => {
    page.onTablesRepositioned({ positions: [{ id: 1, pos_x: 10, pos_y: 0 }], source: 'drag' });
    page.onTablesRepositioned({ positions: [{ id: 1, pos_x: 20, pos_y: 0 }], source: 'drag' });
    requests[0].reply.error('sin conexión');
    expect(places()[0]).toEqual([20, 0]);
    requests[1].reply.error('sin conexión');
    expect(places()[0]).toEqual([0, 0]);
  });

  it('si falla y otra mesa ya ocupa su lugar, las dos vuelven al suyo', () => {
    page.onTablesRepositioned({
      positions: [{ id: 1, pos_x: 900, pos_y: 0 }, { id: 2, pos_x: 400, pos_y: 0 }],
      source: 'drag',
    });
    answer(0);
    page.onTablesRepositioned({ positions: [{ id: 1, pos_x: 0, pos_y: 500 }], source: 'drag' });
    page.onTablesRepositioned({ positions: [{ id: 2, pos_x: 890, pos_y: 10 }], source: 'drag' });
    requests[1].reply.error('sin conexión');
    expect(places()).toEqual([[900, 0], [400, 0]]);
    expect(requests.length).withContext('no guarda la que volvió').toBe(2);

    page.onTablesRepositioned({ positions: [{ id: 2, pos_x: 500, pos_y: 300 }], source: 'drag' });
    expect(requests[2].positions).toEqual([{ id: 2, pos_x: 500, pos_y: 300 }]);
  });

  it('si falla y su lugar sigue libre, no toca las demás', () => {
    page.onTablesRepositioned({ positions: [{ id: 1, pos_x: 600, pos_y: 0 }], source: 'drag' });
    page.onTablesRepositioned({ positions: [{ id: 2, pos_x: 400, pos_y: 300 }], source: 'drag' });
    requests[0].reply.error('sin conexión');
    expect(places()).toEqual([[0, 0], [400, 300]]);
    expect(requests[1].positions).toEqual([{ id: 2, pos_x: 400, pos_y: 300 }]);
  });

  it('refrescar mientras se guarda no devuelve la mesa a su lugar anterior', () => {
    page.onTablesRepositioned({ positions: [{ id: 1, pos_x: 10, pos_y: 0 }], source: 'drag' });
    page.onHeaderAction('refresh');
    expect(places()).toEqual([[10, 0], [null, null]]);
    answer(0);
    expect(places()[0]).toEqual([10, 0]);
  });

  it('refrescar mientras se guarda y luego fallar la devuelve a lo guardado', () => {
    page.onTablesRepositioned({ positions: [{ id: 1, pos_x: 10, pos_y: 0 }], source: 'drag' });
    page.onHeaderAction('refresh');
    requests[0].reply.error('sin conexión');
    expect(places()[0]).toEqual([0, 0]);
  });

  it('salir de la página no cancela lo que ya se soltó', () => {
    page.onTablesRepositioned({ positions: [{ id: 1, pos_x: 10, pos_y: 0 }], source: 'drag' });
    TestBed.resetTestingModule();
    expect(requests[0].reply.observed).toBeTrue();
  });
});
