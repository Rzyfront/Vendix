import { HttpClient } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { ListUrlStateService } from '../../../../../shared/services/list-url-state.service';
import { OrgTransfersComponent } from '../../../organization/inventory/pages/transfers/transfers.component';
import { OrgInventoryService } from '../../../organization/inventory/services/org-inventory.service';
import { OrgTransfersService } from '../../../organization/inventory/services/org-transfers.service';
import { TransfersService } from './services';
import { TransfersComponent } from './transfers.component';

/**
 * Como bodeguero, si otra persona ya registró algo del mismo traslado, quiero
 * ver los datos al día para decidir sobre lo que de verdad falta.
 */
describe('Traslados · otra persona registró algo mientras la ventana estaba abierta', () => {
  const line = { id: 1, quantity: 5, quantity_dispatched: 5, quantity_received: 0 };
  const shown = { id: 7, status: 'in_transit', stock_transfer_items: [line] };
  const moved = { ...shown, stock_transfer_items: [{ ...line, quantity_received: 3 }] };

  function providers(status: number, current: object) {
    const fail = () => throwError(() => ({ status, message: 'Otra persona ya registró algo' }));
    const read = jasmine.createSpy('read').and.returnValue(of(current));
    const transfers = { getById: read, findOne: read, receive: fail, complete: fail, shortage: fail };
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: TransfersService, useValue: transfers },
        { provide: OrgTransfersService, useValue: transfers },
        { provide: OrgInventoryService, useValue: {} },
        { provide: HttpClient, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: ListUrlStateService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: ActivatedRoute, useValue: { queryParamMap: of(convertToParamMap({})) } },
        {
          provide: AuthFacade,
          useValue: { operatingScope: signal('ORGANIZATION'), hasPermission: () => true },
        },
      ],
    });
    return read;
  }

  const screens = {
    tienda: () => {
      const page = TestBed.runInInjectionContext(() => new TransfersComponent());
      page.selectedTransfer.set(shown as never);
      return {
        selected: () => page.selectedTransfer() as unknown,
        recibir: () => page.onComplete({ items: [] } as never),
        faltante: () => page.onShortage({ path: 'resolve' } as never),
      };
    },
    organización: () => {
      const page = TestBed.runInInjectionContext(() => new OrgTransfersComponent());
      page.selectedTransfer.set(shown as never);
      return {
        selected: () => page.selectedTransfer() as unknown,
        recibir: () => page.onComplete(shown as never, [{ id: 1, quantity_received: 1 }] as never),
        faltante: () => page.onShortage({ path: 'resolve' } as never),
      };
    },
  };

  for (const name of ['tienda', 'organización'] as const) {
    for (const action of ['recibir', 'faltante'] as const) {
      it(`${name}, ${action}: vuelve a cargar los datos`, () => {
        const read = providers(409, moved);
        const page = screens[name]();
        page[action]();
        expect(read).toHaveBeenCalledOnceWith(7);
        expect(page.selected()).toBe(moved);
      });
    }

    it(`${name}: si nada cambió conserva lo que la persona escribía`, () => {
      providers(409, { ...shown });
      const page = screens[name]();
      page.recibir();
      expect(page.selected()).toBe(shown);
    });

    it(`${name}: otro error no recarga`, () => {
      const read = providers(400, moved);
      const page = screens[name]();
      page.recibir();
      expect(read).not.toHaveBeenCalled();
    });
  }
});
