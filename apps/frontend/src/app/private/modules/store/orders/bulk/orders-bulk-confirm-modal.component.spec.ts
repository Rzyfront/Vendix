import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { OrdersBulkConfirmModalComponent } from './orders-bulk-confirm-modal.component';
import { OrdersBulkService } from './orders-bulk.service';
import type {
  BulkOrdersPreviewResult,
  BulkOrdersResult,
} from './orders-bulk.interface';
import { Subject } from 'rxjs';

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

describe('OrdersBulkConfirmModalComponent — vista previa vigente (QUI-1412)', () => {
  const preview = (...ids: number[]): BulkOrdersPreviewResult => ({
    total: ids.length,
    ok: ids.length,
    warnings: 0,
    skipped: 0,
    errors: 0,
    items: ids.map((id) => ({
      id,
      order_number: `O-${id}`,
      current_state: 'processing',
      status: 'ok' as const,
    })),
  });
  const edit = (change: object) => ({
    kind: 'edit',
    change,
    title: '',
    subtitle: '',
    confirmVerb: 'Cambiar',
    danger: false,
  });
  const NOTE = edit({ action: 'note', note: 'Hola' });
  const SELLER = edit({ action: 'seller', seller_user_id: 9 });
  const TRANSITION = {
    ...NOTE,
    kind: 'transition',
    targetState: 'finished',
  };

  function setup() {
    const previews: Subject<BulkOrdersPreviewResult>[] = [];
    const writes: Subject<BulkOrdersResult>[] = [];
    const next = <T>(list: Subject<T>[]) => () => {
      const subject = new Subject<T>();
      list.push(subject);
      return subject;
    };
    const service = {
      resetProgress: () => undefined,
      previewEditInBatches: jasmine.createSpy().and.callFake(next(previews)),
      previewTransitionInBatches: jasmine
        .createSpy()
        .and.callFake(next(previews)),
      editInBatches: jasmine.createSpy().and.callFake(next(writes)),
      transitionInBatches: jasmine.createSpy().and.callFake(next(writes)),
    };
    TestBed.configureTestingModule({
      imports: [OrdersBulkConfirmModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: OrdersBulkService, useValue: service },
      ],
    }).overrideComponent(OrdersBulkConfirmModalComponent, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(OrdersBulkConfirmModalComponent);
    const component = fixture.componentInstance;
    const open = (ids: number[], request: object) => {
      fixture.componentRef.setInput('ids', ids);
      fixture.componentRef.setInput('request', request);
      component.modalOpen.set(true);
      fixture.detectChanges();
    };
    const close = () => {
      component.onClose();
      fixture.detectChanges();
    };
    return { fixture, component, service, previews, writes, open, close };
  }
  afterEach(() => TestBed.resetTestingModule());

  it('la vista previa que se canceló no reemplaza a la nueva', () => {
    const t = setup();
    t.open([1, 2, 3, 4], NOTE);
    t.close();
    t.open([7], SELLER);
    t.previews[1].next(preview(7));
    t.previews[0].next(preview(1, 2, 3, 4));

    expect(t.previews[0].observed).toBeFalse();
    expect(t.component.applicableCount()).toBe(1);
    t.component.onConfirm();
    expect(t.service.editInBatches.calls.mostRecent().args[0]).toEqual([7]);
  });

  it('un cambio de estado se guarda sobre lo revisado aunque la selección cambie', () => {
    const t = setup();
    t.open([1, 2], TRANSITION);
    t.previews[0].next(preview(1, 2));
    t.fixture.componentRef.setInput('ids', [1, 2, 3, 4]);
    t.fixture.detectChanges();
    t.component.onConfirm();
    expect(t.service.transitionInBatches.calls.mostRecent().args[0].ids).toEqual(
      [1, 2],
    );
  });

  it('no se puede cerrar mientras guarda', () => {
    const t = setup();
    t.open([1], NOTE);
    t.previews[0].next(preview(1));
    t.component.onConfirm();
    expect(t.component.canClose()).toBeFalse();
    t.close();
    expect(t.component.modalOpen()).toBeTrue();

    t.writes[0].next({ total: 1, successful: 1, failed: 0, results: [] });
    expect(t.component.canClose()).toBeTrue();
    t.close();
    expect(t.component.modalOpen()).toBeFalse();
  });

  it('avisa del mensaje al cliente solo al cambiar la fecha', () => {
    const t = setup();
    t.open([1], NOTE);
    expect(t.component.notifiesCustomers()).toBeFalse();
    t.fixture.componentRef.setInput(
      'request',
      edit({ action: 'schedule', start: 'a', end: 'b' }),
    );
    expect(t.component.notifiesCustomers()).toBeTrue();
  });
});
