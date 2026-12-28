import { computed, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { DocumentPrintService } from '../../../../../shared/services/print/document-print.service';
import { DispatchNotePrintService } from '../../dispatch-notes/services/dispatch-note-print.service';
import { KitchenTicketsService } from '../../restaurant-ops/kds/services/kitchen-tickets.service';
import { OrdersBulkDocumentsService } from './orders-bulk-documents.service';
import type { BulkOrderDocuments } from './orders-bulk.interface';
import { OrdersBulkService } from './orders-bulk.service';

describe('OrdersBulkDocumentsService — comandas de varias órdenes', () => {
  const ticket = (id: number, order_id: number) => ({
    id,
    order_id,
    number: `#${id}`,
    status: 'pending',
  });

  /** Con el servicio real de comandas: ahí vive la regla de una hoja por orden. */
  function setup(kitchen_mode: string, result: BulkOrderDocuments) {
    const printed: number[] = [];
    const toast = jasmine.createSpyObj('ToastService', ['warning', 'error']);
    const settings = signal({ restaurant: { kitchen_mode } });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: ToastService, useValue: toast },
        { provide: OrdersBulkService, useValue: { documents: () => of(result) } },
        { provide: DispatchNotePrintService, useValue: {} },
        {
          provide: StoreSettingsFacade,
          useValue: { settings: computed(() => settings()) },
        },
        {
          provide: KitchenTicketsService,
          useValue: { markManualPrint: () => of({}) },
        },
        {
          provide: DocumentPrintService,
          useValue: {
            printViaGateway: async ({ documentId }: { documentId: number }) => {
              printed.push(documentId);
              return { documents: 1 };
            },
          },
        },
      ],
    });
    return { service: TestBed.inject(OrdersBulkDocumentsService), printed, toast };
  }
  afterEach(() => TestBed.resetTestingModule());

  const documents = [ticket(10, 1), ticket(11, 1), ticket(20, 2)];

  it('cocina física: una hoja por cada orden, no solo la primera', async () => {
    const t = setup('physical', { documents, skipped: [] });
    await t.service.print([1, 2], 'kitchen_ticket');
    expect(t.printed).toEqual([10, 20]);
    expect(t.toast.warning).not.toHaveBeenCalled();
  });

  it('cocina híbrida: todas las comandas de cada orden', async () => {
    const t = setup('hybrid', { documents, skipped: [] });
    await t.service.print([1, 2], 'kitchen_ticket');
    expect(t.printed).toEqual([10, 11, 20]);
  });

  it('dice qué órdenes no tienen comanda', async () => {
    const t = setup('physical', {
      documents: [],
      skipped: [{ id: 3, order_number: 'O-3', message: 'No tiene comandas' }],
    });
    await t.service.print([3], 'kitchen_ticket');
    expect(t.printed).toEqual([]);
    expect(t.toast.warning.calls.mostRecent().args[0]).toContain('O-3');
  });
});
