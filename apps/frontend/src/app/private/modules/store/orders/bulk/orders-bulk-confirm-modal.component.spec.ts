import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { OrdersBulkConfirmModalComponent } from './orders-bulk-confirm-modal.component';
import { OrdersBulkService } from './orders-bulk.service';
import { BulkOrdersResult } from './orders-bulk.interface';

describe('OrdersBulkConfirmModalComponent — final report (QUI-1151)', () => {
  function setup(): OrdersBulkConfirmModalComponent {
    TestBed.configureTestingModule({
      imports: [OrdersBulkConfirmModalComponent],
      providers: [provideZonelessChangeDetection(), { provide: OrdersBulkService, useValue: { resetProgress: () => undefined } }],
    }).overrideComponent(OrdersBulkConfirmModalComponent, { set: { template: '', imports: [] } });
    const fixture = TestBed.createComponent(OrdersBulkConfirmModalComponent);
    fixture.detectChanges();
    return fixture.componentInstance;
  }
  afterEach(() => TestBed.resetTestingModule());

  it('lists only the processed orders that bring notices; failures stay in their own list', () => {
    const component = setup();
    const result: BulkOrdersResult = {
      total: 3,
      successful: 2,
      failed: 1,
      results: [
        { id: 1, status: 'ok', message: 'Estado actualizado a cancelled' },
        {
          id: 2,
          status: 'ok',
          message: 'Estado actualizado a cancelled',
          warnings: ['La reserva BKG-7 tiene un anticipo: cancélala desde Reservas.'],
        },
        { id: 3, status: 'error', code: 'ORD_X', message: 'No se pudo cancelar' },
      ],
    };
    component.applyResult.set(result);

    expect(component.warningResults().map((r) => r.id)).toEqual([2]);
    expect(component.warningResults()[0].warnings).toEqual([
      'La reserva BKG-7 tiene un anticipo: cancélala desde Reservas.',
    ]);
    // Neighbour flow unchanged: the failed list is the same as before.
    expect(component.failedResults().map((r) => r.id)).toEqual([3]);
  });

  it('shows no notices when no row brings any', () => {
    const component = setup();
    component.applyResult.set({
      total: 1,
      successful: 1,
      failed: 0,
      results: [{ id: 1, status: 'ok', warnings: [] }],
    });
    expect(component.warningResults()).toEqual([]);
  });
});
