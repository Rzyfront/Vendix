import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { DialogService, ToastService } from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { STORE_TIMEZONE } from '../../../../../../../shared/services/store-timezone.token';
import { TableFloorMapComponent } from '../../components/table-floor-map/table-floor-map.component';
import type { Table } from '../../interfaces';
import { AdminTablesSseService } from '../../services/admin-tables-sse.service';
import { TableQrPrintService } from '../../services/table-qr-print.service';
import { TablesService } from '../../services/tables.service';
import { TablesManagePageComponent } from './tables-manage-page.component';

const table = (id: number): Table => ({
  id, store_id: 1, name: `Mesa ${id}`, zone: null, capacity: 4, status: 'available',
  pos_x: (id % 6) * 174, pos_y: Math.floor(id / 6) * 140, created_at: '', updated_at: '',
});

/** T137 — «Gestionar mesas» abre el plano como lo deja «Encuadrar». */
describe('TablesManagePageComponent · plano', () => {
  it('muestra todas las mesas cada vez que se pasa de la tabla al plano', async () => {
    await TestBed.configureTestingModule({
      imports: [TablesManagePageComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: TablesService,
          useValue: {
            listPaginated: () => of({ data: Array.from({ length: 30 }, (_, i) => table(i)) }),
            getFloorMap: () => of([]),
          },
        },
        { provide: ToastService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: TableQrPrintService, useValue: {} },
        { provide: AdminTablesSseService, useValue: { paidSessionIds: signal(new Set()) } },
        { provide: CurrencyFormatService, useValue: { format: String } },
        { provide: STORE_TIMEZONE, useValue: () => 'America/Bogota' },
        { provide: AuthFacade, useValue: { userPermissions: signal<string[]>(['store:tables:update']) } },
      ],
    })
      .overrideComponent(TablesManagePageComponent, {
        set: { imports: [TableFloorMapComponent], schemas: [NO_ERRORS_SCHEMA] },
      })
      .compileComponents();
    const fixture = TestBed.createComponent(TablesManagePageComponent);
    fixture.nativeElement.style.setProperty('--floor-map-height', '500px');
    await fixture.whenStable();

    for (let visit = 0; visit < 2; visit++) {
      fixture.componentInstance.setView('floor');
      await fixture.whenStable();
      const map = fixture.debugElement.query((node) => node.name === 'app-table-floor-map')
        .componentInstance as TableFloorMapComponent;
      const view = () => [map.zoom(), map.panX(), map.panY()];
      const opened = view();
      expect(map.isMoving()).toBeFalse();
      expect(opened[0]).toBeLessThan(0.6);
      map.zoom.set(2);
      map.resetView();
      view().forEach((value, i) => expect(opened[i]).toBeCloseTo(value, 1));
      map.zoomIn();
      fixture.componentInstance.setView('table');
      await fixture.whenStable();
    }
    fixture.destroy();
  });
});
