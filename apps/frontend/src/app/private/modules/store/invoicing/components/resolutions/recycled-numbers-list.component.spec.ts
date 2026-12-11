import { TestBed } from '@angular/core/testing';

import { RecycledNumbersListComponent } from './recycled-numbers-list.component';
import type { RecycledNumber } from '../../services/invoicing.service';

const row = (over: Partial<RecycledNumber>): RecycledNumber => ({
  id: 1,
  resolution_id: 1,
  resolution_prefix: 'FE',
  resolution_number: '123',
  document_type: 'sales_invoice',
  invoice_number: 'FE1005',
  number: 1005,
  reason: 'draft_deleted',
  source_document_id: null,
  released_at: '2030-01-05T00:00:00.000Z',
  reused_at: null,
  reused_by_document_id: null,
  status: 'available',
  ...over,
});

function setup(items: RecycledNumber[]) {
  TestBed.configureTestingModule({ imports: [RecycledNumbersListComponent] });
  const fixture = TestBed.createComponent(RecycledNumbersListComponent);
  fixture.componentRef.setInput('items', items);
  fixture.detectChanges();
  return fixture;
}

describe('RecycledNumbersListComponent', () => {
  it('starts collapsed and shows the count', () => {
    const text = setup([row({})]).nativeElement.textContent as string;
    expect(text).toContain('Números liberados (1)');
    expect(text).not.toContain('FE1005');
  });

  it('expanded shows number, Spanish reason and status', () => {
    const fixture = setup([
      row({}),
      row({ id: 2, invoice_number: 'FE1006', reason: 'dian_rejected_voided', status: 'unrecoverable' }),
      row({ id: 3, invoice_number: 'FE1007', reason: 'document_creation_failed', status: 'reused' }),
      row({ id: 4, invoice_number: 'FE1008', reason: 'cancelled_before_send' }),
    ]);
    fixture.componentInstance.open.set(true);
    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('FE1005');
    expect(text).toContain('Borrador eliminado');
    expect(text).toContain('Disponible');
    expect(text).toContain('Rechazo DIAN anulado');
    expect(text).toContain('No recuperable');
    expect(text).toContain('Falló la creación del documento');
    expect(text).toContain('Reutilizado');
    expect(text).toContain('Descartado sin enviar');
  });

  it('shows pending review and burned numbers with the audit trail', () => {
    const fixture = setup([
      row({
        id: 5,
        invoice_number: 'FE1009',
        reason: 'discarded_dian_unknown',
        status: 'pending_review',
        source_document_id: 77,
        released_by: 'user',
        released_by_user_id: 12,
      }),
      row({
        id: 6,
        invoice_number: 'NCVS7',
        reason: 'dian_duplicate_number',
        status: 'burned',
        released_by: 'system',
      }),
      row({ id: 7, invoice_number: 'FE1010', status: 'reused', reused_by_document_id: 90 }),
    ]);
    fixture.componentInstance.open.set(true);
    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('En revisión manual');
    expect(text).toContain('Descartado sin respuesta cierta de la DIAN');
    expect(text).toContain('por usuario #12');
    expect(text).toContain('Documento original #77');
    expect(text).toContain('Quemado (no se reutiliza)');
    expect(text).toContain('La DIAN ya tenía este número');
    expect(text).toContain('por el sistema');
    expect(text).toContain('Reusado en #90');
  });

  it('expanded with no items says there are none', () => {
    const fixture = setup([]);
    fixture.componentInstance.open.set(true);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('No hay números liberados.');
  });
});
