import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Observable, Subject, of, throwError } from 'rxjs';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import {
  QuickClosePreview,
  QuickCloseRow,
  QuickCloseStopDto,
} from '../../interfaces/planilla.interface';
import { SerialNumbersService } from '../../../serial-numbers/services/serial-numbers.service';
import { PlanillasRutasService } from '../../services/planillas-rutas.service';
import { PlanillaQuickCloseComponent } from './planilla-quick-close.component';

const row = (id: number, over: Partial<QuickCloseRow> = {}): QuickCloseRow => ({
  stop_id: id,
  stop_sequence: id,
  source: 'quick',
  action: 'deliver',
  dispatch_note_id: id,
  dispatch_number: `RM-${id}`,
  order_number: `OV-${id}`,
  customer_name: `Cliente ${id}`,
  grand_total: 10_000,
  delivered_amount: 10_000,
  undelivered_amount: 0,
  already_paid: 0,
  collected_amount: 10_000,
  max_collected: 10_000,
  withholding_amount: 0,
  payment_method: 'cash',
  is_prepaid: false,
  is_installments: false,
  needs_withholding: false,
  card_due_amount: 0,
  refund_due: 0,
  credit_undiscounted: 0,
  card_undiscounted: 0,
  items: [
    {
      id: id * 10,
      name: 'Arroz',
      sku: null,
      dispatched_quantity: 5,
      undelivered_quantity: 0,
      delivered_quantity: 5,
      total: 10_000,
      undelivered_amount: 0,
    },
  ],
  error: null,
  ...over,
});

const previewOf = (
  stops: QuickCloseRow[],
  expected: number,
  token = 'token-1',
): QuickClosePreview => ({
  route: { id: 7, route_number: 'PLN-7', status: 'dispatched' },
  stops,
  token,
  summary: {
    stops_count: stops.length,
    delivered_count: stops.length,
    removed_count: 0,
    items_delivered: 15,
    items_returned: 0,
    delivered_amount: 30_000,
    already_paid: 10_000,
    withholding_total: 0,
    refund_due_total: 0,
    expected_total: expected,
    expected_cash: expected,
    by_method: [{ method: 'cash', amount: expected, stops: 2 }],
    errors_count: stops.filter((r) => r.error).length,
  },
});

describe('PlanillaQuickCloseComponent (QUI-1376)', () => {
  let fixture: ComponentFixture<PlanillaQuickCloseComponent>;
  let service: jasmine.SpyObj<PlanillasRutasService>;
  let toast: jasmine.SpyObj<ToastService>;
  let closed: jasmine.Spy;
  const paid = row(3, { is_prepaid: true, collected_amount: 0, already_paid: 10_000 });
  const base = previewOf([row(1), row(2), paid], 20_000);

  const el = (id: string) =>
    fixture.nativeElement.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const click = (id: string) => el(id)!.click();
  const submitBtn = () => el('submit') as HTMLButtonElement;
  const paint = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  /** Pasa la espera antes de pedir las cifras nuevas. */
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await paint();
  };
  const lastStops = (): QuickCloseStopDto[] =>
    service.previewQuickClose.calls.mostRecent().args[1];
  const httpError = (error_code: string, message: string) =>
    throwError(() => ({ status: 409, error: { error_code, message } }));

  async function open(preview: QuickClosePreview | Observable<QuickClosePreview> = base) {
    service.previewQuickClose.and.returnValue(
      preview instanceof Observable ? preview : of(preview),
    );
    fixture = TestBed.createComponent(PlanillaQuickCloseComponent);
    fixture.componentRef.setInput('routeId', 7);
    closed = jasmine.createSpy('closed');
    fixture.componentInstance.closed.subscribe(closed);
    await paint();
  }

  beforeEach(() => {
    service = jasmine.createSpyObj('PlanillasRutasService', [
      'previewQuickClose',
      'quickClose',
      'getCloseOptions',
    ]);
    service.getCloseOptions.and.returnValue(of({ cash_required: false, sessions: [] }));
    service.quickClose.and.returnValue(of({ already_closed: false, route: {} as any }));
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'info']);
    TestBed.configureTestingModule({
      imports: [PlanillaQuickCloseComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: PlanillasRutasService, useValue: service },
        { provide: ToastService, useValue: toast },
        { provide: SerialNumbersService, useValue: { listAvailable: () => of([]) } },
        {
          provide: CurrencyFormatService,
          useValue: {
            format: (v: number) => `$${v}`,
            loadCurrency: () => {},
            currencyDecimals: () => 0,
            currencyFormatStyle: () => 'dot_comma',
          },
        },
      ],
    });
  });

  afterEach(() => {
    fixture.destroy();
  });

  it('abre todo marcado y cierra con un toque, con lo esperado como recibido', async () => {
    await open();
    const boxes = Array.from(
      fixture.nativeElement.querySelectorAll('input[data-row]'),
    ) as HTMLInputElement[];
    expect(boxes.map((b) => b.checked)).toEqual([true, true, true]);
    expect(el('expected')!.textContent).toContain('$20000');
    expect(el('difference')).toBeNull();

    submitBtn().click();
    expect(service.quickClose).toHaveBeenCalledOnceWith(7, {
      stops: [],
      preview_token: 'token-1',
      received_total: 20_000,
    });
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('sacar una remisión pregunta qué pasó y pide las cifras al servidor', async () => {
    await open();
    click('remove-1');
    await paint();
    expect((el('release-1') as HTMLInputElement).checked).toBeTrue();
    // Mientras las cifras no correspondan a lo marcado, no se puede cerrar.
    expect(submitBtn().disabled).toBeTrue();

    service.previewQuickClose.and.returnValue(
      of(previewOf([row(1, { action: 'release' }), row(2), paid], 10_000, 'token-2')),
    );
    await settle();
    expect(lastStops()).toEqual([{ stop_id: 1, action: 'release' }]);
    expect(el('expected')!.textContent).toContain('$10000');
    expect(submitBtn().disabled).toBeFalse();

    click('reject-1');
    await settle();
    expect(lastStops()).toEqual([{ stop_id: 1, action: 'reject' }]);

    click('remove-1');
    await settle();
    expect(lastStops()).toEqual([{ stop_id: 1, action: 'deliver' }]);
  });

  it('bajar unidades manda lo no entregado; quitarlo todo saca la remisión', async () => {
    await open();
    click('expand-1');
    await paint();
    const c = fixture.componentInstance;
    c.setDelivered(base.stops[0], base.stops[0].items[0], 3);
    await settle();
    expect(lastStops()).toEqual([
      {
        stop_id: 1,
        action: 'deliver',
        items: [{ dispatch_note_item_id: 10, undelivered_quantity: 2 }],
      },
    ]);
    expect(el('row-1')!.textContent).toContain('3 de 5');

    click('remove-item-10');
    await settle();
    expect(lastStops()).toEqual([{ stop_id: 1, action: 'reject' }]);
  });

  it('una venta a cuotas se abre sola, con «A cuotas» y el valor pagado a la vista', async () => {
    const owed = { is_installments: true, credit_undiscounted: 0 };
    await open(
      previewOf([row(1, owed), row(2), row(3, { ...owed, is_prepaid: true })], 20_000),
    );
    expect(el('row-1')!.textContent).toContain('A cuotas');
    expect(el('row-1')!.textContent).toContain('Cuánto pagó el cliente');
    expect(el('expand-1')!.getAttribute('aria-expanded')).toBe('true');
    expect(el('expand-2')!.getAttribute('aria-expanded')).toBe('false');
    expect(el('row-2')!.textContent).not.toContain('A cuotas');
    // La que ya está pagada no pide nada.
    expect(el('row-3')!.textContent).not.toContain('A cuotas');
    expect(el('expand-3')!.getAttribute('aria-expanded')).toBe('false');
  });

  it('si vuelve parte de una línea con seriales, pregunta cuáles y los manda', async () => {
    const serials = [801, 802].map((id) => ({ id, serial_number: `SN-${id}` }));
    const line = { ...row(1).items[0], dispatched_quantity: 2, delivered_quantity: 2, serials };
    const one = row(1, { items: [line] });
    await open(previewOf([one, row(2)], 20_000));
    click('expand-1');
    await paint();
    expect(el('serials-10')).toBeNull();

    fixture.componentInstance.setDelivered(one, line, 1);
    await paint();
    expect(el('serials-10')!.textContent).toContain('SN-802');
    (el('serials-10')!.querySelectorAll('input')[1] as HTMLInputElement).click();
    await settle();
    expect(lastStops()).toEqual([
      {
        stop_id: 1,
        action: 'deliver',
        items: [
          { dispatch_note_item_id: 10, undelivered_quantity: 1, serial_number_ids: [802] },
        ],
      },
    ]);
  });

  it('cambia el medio de pago de varias a la vez, sin tocar las pagadas', async () => {
    await open();
    click('group-start');
    await paint();
    fixture.componentInstance.pickAll();
    await paint();
    click('group-transfer');
    await settle();
    expect(lastStops()).toEqual([
      { stop_id: 1, action: 'deliver', payment_method: 'transfer' },
      { stop_id: 2, action: 'deliver', payment_method: 'transfer' },
    ]);
  });

  it('si lo recibido no coincide, muestra la diferencia y exige el motivo', async () => {
    await open();
    fixture.componentInstance.setReceived(18_000);
    await paint();
    expect(el('difference')!.textContent).toContain('Faltan');
    expect(el('difference')!.textContent).toContain('$2000');
    expect(submitBtn().disabled).toBeTrue();

    fixture.componentInstance.reason.set('Billete roto');
    await paint();
    submitBtn().click();
    expect(service.quickClose.calls.mostRecent().args[1]).toEqual(
      jasmine.objectContaining({
        received_total: 18_000,
        difference_reason: 'Billete roto',
      }),
    );
  });

  it('pide la caja cuando la tienda la exige', async () => {
    const session = (id: number) => ({
      id,
      register_id: id,
      register_name: `Caja ${id}`,
      opened_by: { id: 1, name: 'Ana' },
      opened_at: '',
    });
    service.getCloseOptions.and.returnValue(
      of({ cash_required: true, sessions: [session(4), session(5)] }),
    );
    await open();
    expect(submitBtn().disabled).toBeTrue();
    fixture.componentInstance.sessionId.set(5);
    await paint();
    submitBtn().click();
    expect(
      service.quickClose.calls.mostRecent().args[1].cash_register_session_id,
    ).toBe(5);
  });

  it('si no cargan las cajas, el aviso sigue y «Reintentar» las pide otra vez', async () => {
    service.getCloseOptions.and.returnValue(
      httpError('SYS_X', 'No se pudieron cargar las cajas abiertas.'),
    );
    await open();
    expect(submitBtn().disabled).toBeTrue();
    // Tocar una fila no borra el motivo por el que no se puede cerrar.
    fixture.componentInstance.patch(1, { method: 'transfer' });
    await settle();
    expect(el('notice')!.textContent).toContain('cargar las cajas');
    expect(submitBtn().disabled).toBeTrue();

    service.getCloseOptions.and.returnValue(of({ cash_required: false, sessions: [] }));
    click('retry');
    await paint();
    expect(el('notice')).toBeNull();
    expect(submitBtn().disabled).toBeFalse();
    // La elección ya hecha se conserva.
    expect(lastStops()).toEqual([
      { stop_id: 1, action: 'deliver', payment_method: 'transfer' },
    ]);
  });

  it('una remisión con problema bloquea el cierre y dice por qué', async () => {
    await open(previewOf([row(1, { error: 'Falta la retención' }), row(2)], 20_000));
    expect(el('error-1')!.textContent).toContain('Falta la retención');
    expect(submitBtn().disabled).toBeTrue();
  });

  it('si la ruta cambió, avisa, trae lo nuevo y conserva lo que sigue pendiente', async () => {
    await open();
    click('remove-1');
    click('remove-2');
    await settle();
    service.quickClose.and.returnValue(
      httpError('DISPATCH_ROUTE_QUICK_CLOSE_STALE', 'La ruta cambió'),
    );
    service.previewQuickClose.and.returnValue(
      of(previewOf([row(1, { source: 'registered' }), row(2), paid], 10_000, 'token-3')),
    );
    submitBtn().click();
    await settle();
    expect(el('notice')!.textContent).toContain('La ruta cambió');
    expect(closed).not.toHaveBeenCalled();
    expect(el('remove-1')).toBeNull();
    expect(lastStops()).toEqual([{ stop_id: 2, action: 'release' }]);
  });

  it('si otra persona registró una que yo había cambiado, recalcula y deja cerrar', async () => {
    await open();
    click('remove-1');
    await settle();
    // La respuesta trae la 1 ya registrada: mi elección sobre ella no cuenta.
    const fresh = previewOf([row(1, { source: 'registered' }), row(2), paid], 20_000, 'token-4');
    service.previewQuickClose.and.returnValue(of(fresh));
    click('remove-2');
    await settle();
    await settle();
    expect(lastStops()).toEqual([{ stop_id: 2, action: 'release' }]);
    expect(submitBtn().disabled).toBeFalse();
    const calls = service.previewQuickClose.calls.count();
    await settle();
    expect(service.previewQuickClose.calls.count()).toBe(calls);
  });

  it('un doble toque manda una sola confirmación; si ya estaba cerrada, sale', async () => {
    await open();
    const pending = new Subject<any>();
    service.quickClose.and.returnValue(pending);
    submitBtn().click();
    fixture.componentInstance.submit();
    expect(service.quickClose).toHaveBeenCalledTimes(1);
    expect(fixture.componentInstance.canClose()).toBeFalse();
    pending.error({
      status: 409,
      error: { error_code: 'DISPATCH_ROUTE_ALREADY_CLOSED', message: 'cerrada' },
    });
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('si otro equipo la cerró antes, no dice que valió lo de esta pantalla', async () => {
    await open();
    service.quickClose.and.returnValue(of({ already_closed: true, route: {} as any }));
    submitBtn().click();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledOnceWith(
      'Esta ruta ya estaba cerrada. Revisa cómo quedó.',
    );
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('si faltan números de serie los pide, sin perder lo elegido, y cierra con ellos', async () => {
    await open();
    service.quickClose.and.returnValue(
      throwError(() => ({
        status: 400,
        error: {
          error_code: 'SERIAL_REQUIRED_001',
          message: 'Faltan los números de serie',
          details: {
            serial_lines: [
              {
                dispatch_note_item_id: 10,
                dispatch_number: 'RM-1',
                product_id: 5,
                product_name: 'Cámara',
                dispatched_quantity: 1,
              },
            ],
          },
        },
      })),
    );
    const previews = service.previewQuickClose.calls.count();
    submitBtn().click();
    await paint();
    expect(el('notice')).toBeNull();
    expect(service.previewQuickClose.calls.count()).toBe(previews);
    const first = service.quickClose.calls.mostRecent().args[1];

    service.quickClose.and.returnValue(of({ already_closed: false, route: {} as any }));
    const area = document.querySelector('textarea')!;
    area.value = 'SN-1';
    area.dispatchEvent(new Event('input'));
    await paint();
    Array.from(document.querySelectorAll('button'))
      .find((b) => b.textContent?.trim() === 'Confirmar')!
      .click();
    expect(service.quickClose.calls.mostRecent().args[1]).toEqual({
      ...first,
      item_serials: [{ dispatch_note_item_id: 10, serial_numbers: ['SN-1'] }],
    });
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('un error sin texto propio sale en español, no el técnico', async () => {
    await open();
    service.quickClose.and.returnValue(
      httpError(
        'DISPATCH_ROUTE_CASH_SESSION_INVALID',
        'The selected cash session is not open or does not belong to this store',
      ),
    );
    submitBtn().click();
    await paint();
    expect(el('notice')!.textContent).toContain('La caja elegida ya no está abierta');
  });

  it('avisa cuánto devolver y qué parte de la deuda a crédito no baja', async () => {
    await open(
      previewOf([row(1, { refund_due: 5_000 }), row(2, { credit_undiscounted: 3_000 })], 0),
    );
    expect(el('row-1')!.textContent).toContain('devolverle $5000');
    expect(el('row-1')!.textContent).not.toContain('Venta a crédito');
    expect(el('row-2')!.textContent).toContain('sigue incluyendo');
    expect(el('row-2')!.textContent).toContain('$3000');
    expect(el('row-2')!.textContent).not.toContain('devolverle');
  });

  it('con datáfono y algo devuelto dice cuánto cobrar de verdad', async () => {
    const card = { is_prepaid: true, collected_amount: 0 };
    await open(
      previewOf(
        [
          row(1, { ...card, card_due_amount: 6_000, card_undiscounted: 4_000 }),
          row(2, { ...card, card_due_amount: 10_000 }),
          row(3, { ...card, action: 'reject', card_undiscounted: 10_000 }),
        ],
        0,
      ),
    );
    const text = (id: number) => el(`row-${id}`)!.textContent!.replace(/\s+/g, ' ');
    expect(text(1)).toContain('Por cobrar con datáfono $6000');
    expect(text(1)).toContain('Cobra con datáfono solo $6000.');
    expect(text(1)).toContain('todavía incluye $4000 de lo que volvió');
    expect(text(2)).not.toContain('todavía incluye');
    expect(text(3)).toContain('todavía incluye $10000');
    expect(text(3)).not.toContain('Cobra con datáfono');
  });

  it('con el teclado: flechas entre filas y Supr para sacar', async () => {
    await open();
    const boxes = fixture.nativeElement.querySelectorAll(
      'input[data-row]',
    ) as NodeListOf<HTMLInputElement>;
    const press = (key: string) =>
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );
    boxes[0].focus();
    press('ArrowDown');
    expect(document.activeElement).toBe(boxes[1]);
    press('Delete');
    expect(fixture.componentInstance.choices().get(2)?.action).toBe('release');
  });
});
