import { NO_ERRORS_SCHEMA } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import type { OrgTransfer } from '../../../interfaces/org-transfer.interface';
import { OrgTransferDetailModalComponent } from './transfer-detail-modal.component';

const transfer = (lost: number): OrgTransfer =>
  ({
    id: 1,
    status: 'in_transit',
    dispatched_at: '2026-11-10T10:00:00Z',
    from_location: { id: 7, name: 'Norte', store_id: 3 },
    to_location: { id: 9, name: 'Sur', store_id: 4 },
    stock_transfer_items: [
      {
        id: 21,
        quantity: 10,
        quantity_dispatched: 10,
        quantity_received: 0,
        quantity_lost: lost,
      },
    ],
  }) as unknown as OrgTransfer;

/**
 * QUI-1452 — la ventana de la organización queda abierta después de guardar:
 * si el formulario también, un segundo clic registraba dos veces la pérdida.
 */
describe('OrgTransferDetailModalComponent', () => {
  it('cierra la recepción cuando llega el traslado actualizado', () => {
    TestBed.configureTestingModule({
      imports: [OrgTransferDetailModalComponent],
    }).overrideComponent(OrgTransferDetailModalComponent, {
      set: { template: '', imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(OrgTransferDetailModalComponent);
    const modal = fixture.componentInstance;
    const sent: any[] = [];
    modal.completeTransfer.subscribe((v) => sent.push(v));
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('canComplete', true);
    fixture.componentRef.setInput('transfer', transfer(0));
    fixture.detectChanges();

    modal.startCompleting();
    modal.updateReceivedDraft(21, { target: { value: '0' } } as never);
    modal.reviewReception();
    fixture.detectChanges();
    const [row] = modal.missingRows()!;
    expect([row.missing, row.expected_pending, row.expected_resent]).toEqual([
      10, 10, 0,
    ]);
    modal.emitComplete([
      {
        id: 21,
        action: 'lost',
        quantity: 4,
        expected_pending: row.expected_pending,
        expected_resent: row.expected_resent,
        reason: 'Se rompió',
        loss_bearer: 'sender',
      },
    ]);
    expect(sent[0].items).toEqual([]);
    expect(sent[0].shortages[0].expected_pending).toBe(10);

    fixture.componentRef.setInput('transfer', transfer(4));
    fixture.detectChanges();
    expect(modal.missingRows()).toBeNull();
    expect(modal.isCompleting()).toBeFalse();
    expect(modal.confirmReception()).toBeFalse();
  });
});
