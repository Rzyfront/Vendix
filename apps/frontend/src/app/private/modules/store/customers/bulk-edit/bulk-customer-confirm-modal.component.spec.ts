import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { BulkCustomerConfirmModalComponent } from './bulk-customer-confirm-modal.component';

/** QUI-1411 — solo se cambia a quien la vista previa mostró que cambia. */
describe('BulkCustomerConfirmModalComponent', () => {
  let fixture: ComponentFixture<BulkCustomerConfirmModalComponent>;
  let http: HttpTestingController;

  const open = async (ids: number[]) => {
    await TestBed.configureTestingModule({
      imports: [BulkCustomerConfirmModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(BulkCustomerConfirmModalComponent);
    fixture.componentRef.setInput('ids', ids);
    fixture.componentRef.setInput('changes', { state: 'inactive' });
    fixture.componentRef.setInput('modalOpen', true);
    await fixture.whenStable();
  };

  /** Responde el lote en curso; `statusOf` decide cada cliente. */
  const answerPreview = (
    statusOf: (id: number) => 'ok' | 'error' | 'same' = () => 'ok',
  ) => {
    const request = http.expectOne((r) => r.url.endsWith('/bulk-edit/preview'));
    const items = (request.request.body.ids as number[]).map((id) => {
      const status = statusOf(id);
      return {
        id,
        name: `Cliente ${id}`,
        document_number: null,
        status: status === 'same' ? 'ok' : status,
        changes:
          status === 'ok'
            ? [{ field: 'state', current: 'active', next: 'inactive' }]
            : [],
      };
    });
    const errors = items.filter((item) => item.status === 'error').length;
    request.flush({
      success: true,
      data: {
        total: items.length,
        ok: items.length - errors,
        warnings: 0,
        errors,
        tier_overwrite_count: 0,
        deactivate_with_balance_count: 0,
        items,
      },
    });
  };

  const appliedIds = () => {
    const request = http.expectOne((r) => r.url.endsWith('/bulk-edit'));
    const ids = request.request.body.ids as number[];
    request.flush({
      success: true,
      data: { total: ids.length, successful: ids.length, skipped: 0, failed: 0, results: [] },
    });
    return ids;
  };

  const modalCanClose = () => fixture.componentInstance.canClose();

  afterEach(() => http.verify());

  it('si falla la revisión de un lote, a esos clientes no se les cambia nada', async () => {
    const ids = Array.from({ length: 300 }, (_, i) => i + 1);
    await open(ids);
    answerPreview();
    http
      .expectOne((r) => r.url.endsWith('/bulk-edit/preview'))
      .flush(null, { status: 500, statusText: 'Error' });
    answerPreview();

    const modal = fixture.componentInstance;
    expect(modal.changingCount()).toBe(200);
    expect(modal.applyBatches()).toBe(2);

    modal.onConfirm();
    const sent = [...appliedIds(), ...appliedIds()];
    expect(sent).toEqual(ids.filter((id) => id <= 100 || id > 200));
    expect(modal.stage()).toBe('done');
  });

  it('no envía a quien no se puede cambiar ni a quien ya estaba igual', async () => {
    await open([1, 2, 3]);
    answerPreview((id) => (id === 1 ? 'ok' : id === 2 ? 'error' : 'same'));

    fixture.componentInstance.onConfirm();
    expect(appliedIds()).toEqual([1]);

    await fixture.whenStable();
    const text = (document.body.textContent ?? '').replace(/\s+/g, ' ');
    expect(text).toContain('1 cliente que no se podía cambiar quedó igual.');
  });

  it('si no se pudo revisar a nadie, no deja aplicar', async () => {
    await open([1, 2]);
    answerPreview(() => 'error');

    expect(fixture.componentInstance.canConfirm()).toBeFalse();
    fixture.componentInstance.onConfirm();
    http.expectNone((r) => r.url.endsWith('/bulk-edit'));
  });

  it('una revisión cancelada no reemplaza a la de la nueva selección', async () => {
    await open([1, 2, 3]);
    const cancelled = http.expectOne((r) => r.url.endsWith('/bulk-edit/preview'));
    const modal = fixture.componentInstance;

    modal.onClose();
    await fixture.whenStable();
    expect(cancelled.cancelled).toBeTrue();

    fixture.componentRef.setInput('ids', [9]);
    fixture.componentRef.setInput('changes', { person_type: null });
    modal.modalOpen.set(true);
    await fixture.whenStable();
    answerPreview();

    expect(modal.changingIds()).toEqual([9]);
    modal.onConfirm();
    expect(appliedIds()).toEqual([9]);
  });

  it('mientras se aplican los cambios no se puede cerrar', async () => {
    await open([1]);
    expect(modalCanClose()).toBeTrue();
    answerPreview();
    fixture.componentInstance.onConfirm();
    expect(modalCanClose()).toBeFalse();

    appliedIds();
    expect(modalCanClose()).toBeTrue();
  });
});
