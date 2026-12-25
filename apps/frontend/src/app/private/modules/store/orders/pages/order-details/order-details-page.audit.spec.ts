import { signal } from '@angular/core';
import { of, Subject, throwError } from 'rxjs';
import { OrderDetailsPageComponent } from './order-details-page.component';
import { bookingStatusLabel } from './order-item-row-summary.util';

/**
 * Auditoría del detalle de orden: estados de error con «Reintentar», acciones
 * que antes no hacían nada y etiquetas legibles. Corre los métodos REALES del
 * prototipo con dobles mínimos de servicios y señales.
 */
describe('OrderDetailsPageComponent — auditoría de estados y acciones', () => {
  const proto = OrderDetailsPageComponent.prototype as any;
  const destroyRef = { onDestroy: () => () => undefined };

  describe('carga de la orden (loadData)', () => {
    function page(timeline$: any, order$: any = of({ id: 5, state: 'processing' })) {
      const self = Object.create(proto);
      Object.assign(self, {
        orderId: '5',
        destroyRef,
        isLoading: signal(false),
        error: signal<string | null>(null),
        order: signal<any>(null),
        timelineLegacy: signal(false),
        rawTimeline: signal<any[]>([]),
        ordersService: {
          getOrderById: () => order$,
          getOrderTimeline: () => timeline$,
        },
        loadPaymentMethods: jasmine.createSpy('loadPaymentMethods'),
        loadRefunds: jasmine.createSpy('loadRefunds'),
        loadRefundCoverage: jasmine.createSpy('loadRefundCoverage'),
        loadInvoiceNotes: jasmine.createSpy('loadInvoiceNotes'),
        loadDispatchNotes: jasmine.createSpy('loadDispatchNotes'),
      });
      return self;
    }

    it('muestra la orden aunque falle el historial (antes tumbaba toda la vista)', () => {
      const self = page(throwError(() => new Error('timeline down')));
      self.loadData();
      expect(self.error()).toBeNull();
      expect(self.order()?.id).toBe(5);
      expect(self.rawTimeline()).toEqual([]);
      expect(self.isLoading()).toBeFalse();
    });

    it('si falla la orden deja un mensaje corto y quita el spinner', () => {
      const self = page(of([]), throwError(() => new Error('500')));
      self.loadData();
      expect(self.error()).toBe('No se pudo cargar la orden.');
      expect(self.isLoading()).toBeFalse();
    });

    it('pide reembolsos, cobertura y remisiones sin esperar a la orden, una vez cada uno (QUI-1396)', () => {
      const order$ = new Subject<any>();
      const self = page(of([]), order$);
      self.loadData();
      const early = [self.loadRefunds, self.loadRefundCoverage, self.loadDispatchNotes];
      for (const load of early) expect(load).toHaveBeenCalledTimes(1);
      // Las notas sí necesitan la factura que trae la orden.
      expect(self.loadInvoiceNotes).not.toHaveBeenCalled();

      order$.next({ id: 5, state: 'processing' });
      order$.complete();
      for (const load of early) expect(load).toHaveBeenCalledTimes(1);
      expect(self.loadInvoiceNotes).toHaveBeenCalledTimes(1);
    });
  });

  describe('remisiones (loadDispatchNotes)', () => {
    function page(response$: () => any) {
      const self = Object.create(proto);
      Object.assign(self, {
        orderId: '5',
        destroyRef,
        dispatchNotes: signal<any[]>([]),
        dispatchNotesError: signal(false),
        dispatchNotesService: { getByOrder: jasmine.createSpy('getByOrder').and.callFake(response$) },
      });
      return self;
    }

    it('marca el error para mostrar «Reintentar» y lo limpia al reintentar con éxito', () => {
      let fail = true;
      const self = page(() => (fail ? throwError(() => new Error('x')) : of([{ id: 1 }])));
      self.loadDispatchNotes();
      expect(self.dispatchNotesError()).toBeTrue();
      expect(self.dispatchNotes()).toEqual([]);

      fail = false;
      self.loadDispatchNotes();
      expect(self.dispatchNotesError()).toBeFalse();
      expect(self.dispatchNotes()).toEqual([{ id: 1 }]);
    });
  });

  describe('métodos de envío (openShippingAssignCard)', () => {
    function page(response$: () => any) {
      const self = Object.create(proto);
      Object.assign(self, {
        destroyRef,
        showShippingMethodCard: signal(false),
        isLoadingShippingMethods: signal(false),
        shippingMethods: signal<any[]>([]),
        shippingMethodsError: signal(false),
        shippingMethodsService: { getStoreShippingMethods: jasmine.createSpy().and.callFake(response$) },
      });
      return self;
    }

    it('distingue un fallo de carga de «no hay métodos activos» y permite reintentar', () => {
      let fail = true;
      const self = page(() =>
        fail ? throwError(() => new Error('x')) : of([{ id: 1, is_active: true }, { id: 2, is_active: false }]),
      );
      self.openShippingAssignCard();
      expect(self.shippingMethodsError()).toBeTrue();
      expect(self.isLoadingShippingMethods()).toBeFalse();

      fail = false;
      self.openShippingAssignCard();
      expect(self.shippingMethodsError()).toBeFalse();
      expect(self.shippingMethods().map((m: any) => m.id)).toEqual([1]);
    });
  });

  describe('aviso FE→NC (startFeNoticeNote)', () => {
    function page(candidates: number[]) {
      const self = Object.create(proto);
      const refund = { id: 11, amount: 5000 };
      Object.assign(self, {
        feNotice: () => ({ suggested_refund_ids: [11] }),
        refundNoteState: () => null,
        refundNoteCandidateIds: () => new Set(candidates),
        orderRefunds: () => [refund],
        startRefundNote: jasmine.createSpy('startRefundNote'),
        toastService: { info: jasmine.createSpy('info') },
      });
      return { self, refund };
    }

    it('con reembolso elegible abre la nota sin avisos', () => {
      const { self, refund } = page([11]);
      self.startFeNoticeNote();
      expect(self.startRefundNote).toHaveBeenCalledOnceWith(refund);
      expect(self.toastService.info).not.toHaveBeenCalled();
    });

    it('sin reembolso elegible avisa en vez de no hacer nada', () => {
      const { self } = page([]);
      self.startFeNoticeNote();
      expect(self.startRefundNote).not.toHaveBeenCalled();
      expect(self.toastService.info).toHaveBeenCalledOnceWith(
        'No hay un reembolso con detalle listo para esta nota crédito.',
      );
    });
  });

  describe('nota crédito del reembolso (retryRefundNote)', () => {
    it('limpia el estado fallido y vuelve a crear la nota del mismo reembolso', () => {
      const self = Object.create(proto);
      const state = signal<any>({ refundId: 11, stage: 'created', error: 'boom' });
      const order: string[] = [];
      Object.assign(self, {
        refundNoteState: state,
        refundSourceChoices: signal({ 1: 2 }),
        refundShippingChoice: signal(3),
        startRefundNote: jasmine.createSpy('startRefundNote').and.callFake(() => {
          order.push(state() === null ? 'start-after-reset' : 'start-with-stale-state');
        }),
      });
      const refund = { id: 11 };
      self.retryRefundNote(refund);
      expect(self.startRefundNote).toHaveBeenCalledOnceWith(refund);
      expect(order).toEqual(['start-after-reset']);
    });
  });

  it('la plantilla compila (bloques @if/@else/@empty balanceados)', () => {
    expect(() => (OrderDetailsPageComponent as any).ɵcmp).not.toThrow();
  });

  describe('estado de las citas', () => {
    it('se muestra en español, con el valor crudo solo como respaldo', () => {
      expect(bookingStatusLabel('no_show')).toBe('No asistió');
      expect(bookingStatusLabel('in_progress')).toBe('En curso');
      expect(bookingStatusLabel('otro')).toBe('otro');
    });
  });
});
