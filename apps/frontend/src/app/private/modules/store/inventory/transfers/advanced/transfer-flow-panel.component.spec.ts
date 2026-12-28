import { ComponentFixture, TestBed } from '@angular/core/testing';

import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { TransferFlowPanelComponent } from './transfer-flow-panel.component';
import type { TransferFlowView } from './transfer-advanced';
import { receiveSuccessMessage } from './transfer-shortage';

function transfer(over: Partial<TransferFlowView> = {}): TransferFlowView {
  return {
    id: 1,
    status: 'in_transit',
    movement_mode: 'with_dispatch_notes',
    is_external_destination: false,
    dispatched_at: '2026-11-10T10:00:00Z',
    expected_date: '2026-11-15T00:00:00Z',
    stock_transfer_items: [
      {
        id: 11,
        quantity: 5,
        quantity_dispatched: 5,
        quantity_received: 2,
        quantity_lost: 0,
        products: { id: 10, name: 'Café' },
      },
    ],
    ...over,
  };
}

/**
 * Panel del detalle de la orden avanzada (P3): despacho con conteo, alerta de
 * salida sin soporte, aviso de tienda de la recepción y qué pasa con lo que
 * falta (QUI-1452).
 */
describe('TransferFlowPanelComponent', () => {
  let fixture: ComponentFixture<TransferFlowPanelComponent>;
  let component: TransferFlowPanelComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [TransferFlowPanelComponent],
      providers: [
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            format: (value: number) => `$ ${value.toLocaleString('es-CO')}`,
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(TransferFlowPanelComponent);
    component = fixture.componentInstance;
  });

  function render(
    t: TransferFlowView | null,
    inputs: Record<string, unknown> = {},
  ): HTMLElement {
    fixture.componentRef.setInput('transfer', t);
    for (const [k, v] of Object.entries(inputs))
      fixture.componentRef.setInput(k, v);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const q = (el: HTMLElement, id: string) =>
    el.querySelector(`[data-testid="${id}"]`);

  it('m6: muestra el costo de transporte con formato de moneda', () => {
    const el = render(transfer({ shipping_cost: 25000 } as any));
    expect(q(el, 'shipping-cost')?.textContent?.trim()).toBe('$ 25.000');
  });

  it('QUI-1452: al recibir, el mensaje dice cómo quedó la transferencia', () => {
    expect(receiveSuccessMessage('received')).toBe('Transferencia recibida');
    expect(receiveSuccessMessage('partially_received')).toContain('por llegar');
    expect(receiveSuccessMessage('cancelled')).toContain('cancelada');
    expect(receiveSuccessMessage('closed_with_loss')).toContain('con pérdida');
  });

  it('QUI-1452: decidir lo que falta no espera la fecha límite', () => {
    const el = render(transfer({ expected_date: '2099-11-25T00:00:00Z' }));
    expect(q(el, 'shortage-open')?.textContent).toContain('(3)');
    expect(
      q(render(transfer(), { allowShortage: false }), 'shortage-open'),
    ).toBeNull();
  });

  it('QUI-1452: nada viene marcado y la pérdida exige motivo y quién la asume', () => {
    const sent: unknown[] = [];
    component.shortage.subscribe((v) => sent.push(v));
    const el = render(
      transfer({
        from_location: { name: 'Bodega Norte', store_id: 3 },
        to_location: { name: 'Bodega Sur', store_id: 4 },
      }),
      { surface: 'store', currentStoreId: 4 },
    );
    const click = (id: string) => {
      const node = q(el, id) as HTMLElement;
      (node.querySelector('button') ?? node).click();
      fixture.detectChanges();
    };
    click('shortage-open');
    expect(el.querySelectorAll('[aria-pressed="true"]').length).toBe(0);
    click('shortage-confirm');
    expect(q(el, 'shortage-error')).not.toBeNull();

    click('shortage-11-lost');
    const reason = q(el, 'shortage-reason-11') as HTMLTextAreaElement;
    reason.value = 'Se rompió en el camino';
    reason.dispatchEvent(new Event('input'));
    click('shortage-confirm');
    expect(q(el, 'shortage-error')?.textContent).toContain('quién asume');
    expect(sent).toEqual([]);

    click('shortage-bearer-11-receiver');
    click('shortage-confirm');
    expect(sent).toEqual([
      {
        path: 'shortages',
        body: {
          shortages: [
            {
              id: 11,
              action: 'lost',
              quantity: 3,
              expected_pending: 3,
              expected_resent: 0,
              reason: 'Se rompió en el camino',
              loss_bearer: 'receiver',
            },
          ],
        },
      },
    ]);
  });

  it('QUI-1452: el reenvío le aparece a quien envió y pide decir dónde estaban', () => {
    const sent: unknown[] = [];
    component.shortage.subscribe((v) => sent.push(v));
    const view = transfer({
      from_location: { name: 'Bodega Norte', store_id: 3 },
      to_location: { name: 'Bodega Sur', store_id: 4 },
    });
    view.stock_transfer_items[0].quantity_resend_requested = 3;
    let el = render(view, { surface: 'store', currentStoreId: 4 });
    expect(q(el, 'shortage-resend')).toBeNull();
    expect(q(el, 'shortage-waiting')).not.toBeNull();

    el = render({ ...view }, { surface: 'store', currentStoreId: 3 });
    expect(q(el, 'shortage-resend')).not.toBeNull();
    const press = (id: string) => {
      const node = q(el, id) as HTMLElement;
      (node.querySelector('button') ?? node).click();
      fixture.detectChanges();
    };
    press('resend-confirm');
    expect(sent).toEqual([]);
    press('resend-11-at_origin');
    press('resend-confirm');
    expect(sent).toEqual([
      {
        path: 'resend',
        body: {
          items: [
            {
              id: 11,
              quantity: 3,
              missing_were: 'at_origin',
              expected_requested: 3,
            },
          ],
        },
      },
    ]);
  });

  it('QUI-1452: al reponer solo una parte se elige cuál serial se perdió', () => {
    const sent: any[] = [];
    component.shortage.subscribe((v) => sent.push(v));
    const view = transfer({
      from_location: { name: 'Bodega Norte', store_id: 3 },
      to_location: { name: 'Bodega Sur', store_id: 4 },
      stock_transfer_events: [
        {
          id: 1,
          stock_transfer_item_id: 11,
          event_type: 'resend_requested',
          quantity: 2,
          serial_numbers: ['S1', 'S2'],
          created_at: '2026-11-12T10:00:00Z',
        },
      ],
    });
    Object.assign(view.stock_transfer_items[0], {
      quantity_resend_requested: 2,
      serial_options: ['S1', 'S2', 'S3'],
    });
    const el = render(view, { surface: 'store', currentStoreId: 3 });
    const press = (id: string) => {
      const node = q(el, id) as HTMLElement;
      (node.querySelector('button') ?? node).click();
      fixture.detectChanges();
    };
    press('resend-11-lost');
    // Las 2 que pidieron ya vienen señaladas: no hay nada que elegir.
    expect(q(el, 'resend-serials-11')).toBeNull();

    const quantity = q(el, 'resend-qty-11') as HTMLInputElement;
    quantity.value = '1';
    quantity.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    const boxes = q(el, 'resend-serials-11')!.querySelectorAll('input');
    expect(boxes.length).toBe(2);
    press('resend-confirm');
    expect(sent).toEqual([]);
    expect(el.textContent).toContain('Elige 1 serial(es)');

    boxes[1].click();
    fixture.detectChanges();
    press('resend-confirm');
    expect(sent[0].body.items).toEqual([
      {
        id: 11,
        quantity: 1,
        missing_were: 'lost',
        expected_requested: 2,
        serial_numbers: ['S2'],
      },
    ]);
  });

  it('muestra la alerta de salida sin documento ni motivo', () => {
    const el = render(
      transfer({
        is_external_destination: true,
        no_support_alert: true,
        external_destination_name: 'Cliente X',
      }),
    );
    expect(q(el, 'flow-exit-alert')?.textContent).toContain(
      'sin documento ni motivo',
    );
    expect(el.textContent).toContain('Cliente X');
  });

  it('despacha con el conteo de salida editado', () => {
    const emitted: unknown[] = [];
    component.dispatch.subscribe((v) => emitted.push(v));
    const el = render(
      transfer({
        status: 'in_transit',
        dispatched_at: null,
        stock_transfer_items: [
          {
            id: 11,
            quantity: 5,
            quantity_dispatched: null,
            batch_id: 9,
            products: { id: 10, name: 'Café' },
          },
        ],
      }),
    );
    expect(q(el, 'flow-dispatch-open')).not.toBeNull();
    component.openDispatch();
    component.setDispatchQty(11, '3');
    component.confirmDispatch();
    expect(emitted).toEqual([
      { items: [{ id: 11, quantity_dispatched: 3, batch_id: 9 }] },
    ]);

    component.setDispatchQty(11, '9');
    component.confirmDispatch();
    expect(component.dispatchError()).toContain('más de lo pedido');
    expect(emitted.length).toBe(1);
  });

  it('no ofrece despachar sin permiso ni en filas del flujo anterior', () => {
    const pending = transfer({
      status: 'approved',
      dispatched_at: null,
      stock_transfer_items: [
        { id: 11, quantity: 5, quantity_dispatched: null },
      ],
    });
    expect(
      q(render(pending, { allowDispatch: false }), 'flow-dispatch-open'),
    ).toBeNull();
    expect(
      q(
        render({ ...pending, movement_mode: null }, { allowDispatch: true }),
        'flow-dispatch-open',
      ),
    ).toBeNull();
  });

  it('R3-2: guía cuando las entregas siguen en otra tienda', () => {
    const el = render(
      transfer({
        receipt_note: {
          id: 5,
          dispatch_number: 'REM261119-0001',
          store_id: 4,
          store: { id: 4, name: 'Centro' },
        },
      }),
      { surface: 'store', currentStoreId: 3 },
    );
    expect(q(el, 'flow-receipt-store-block')?.textContent).toContain('Centro');
    expect(q(el, 'flow-receipt-note')?.textContent).toContain('REM261119-0001');
  });

  it('QUI-1452: si la pérdida la asume una bodega central, avisa que no es gasto de una tienda; si la asume la que recibe, que puede no registrarse', () => {
    const el = render(
      transfer({
        from_location: { name: 'Bodega central', store_id: null },
        to_location: { name: 'Bodega Sur', store_id: 4 },
      }),
      { surface: 'store', currentStoreId: 4 },
    );
    const click = (id: string) => {
      const node = q(el, id) as HTMLElement;
      (node.querySelector('button') ?? node).click();
      fixture.detectChanges();
    };
    click('shortage-open');
    click('shortage-11-lost');
    expect(q(el, 'shortage-central-11')).toBeNull();
    click('shortage-bearer-11-sender');
    expect(q(el, 'shortage-central-11')?.textContent).toContain(
      'no es de ninguna tienda',
    );
    // La asume la tienda, pero esa mercancía no estaba en sus libros.
    click('shortage-bearer-11-receiver');
    expect(q(el, 'shortage-central-11')?.textContent).toContain(
      'queda sin registrar',
    );
  });

  it('QUI-1452: al señalar seriales advierte que la lista puede traer otros', () => {
    const view = transfer({
      from_location: { name: 'Bodega Norte', store_id: 3 },
      to_location: { name: 'Bodega Sur', store_id: 4 },
    });
    view.stock_transfer_items[0].serial_options = ['S1', 'S2', 'S3', 'S4'];
    const el = render(view, { surface: 'store', currentStoreId: 4 });
    const click = (id: string) => {
      const node = q(el, id) as HTMLElement;
      (node.querySelector('button') ?? node).click();
      fixture.detectChanges();
    };
    click('shortage-open');
    click('shortage-11-lost');
    expect(q(el, 'shortage-serial-note-11')?.textContent).toContain(
      'siguen en la bodega de origen',
    );
  });

  it('QUI-1452: «Llegó después» solo ofrece los seriales que siguen perdidos', () => {
    const el = render(
      transfer({
        from_location: { name: 'Bodega Norte', store_id: 3 },
        to_location: { name: 'Bodega Sur', store_id: 4 },
        stock_transfer_events: [
          {
            id: 1,
            stock_transfer_item_id: 11,
            event_type: 'lost',
            quantity: 2,
            quantity_recovered: 1,
            serial_numbers: ['S1', 'S2'],
            created_at: '2026-11-12T10:00:00Z',
          },
          {
            id: 2,
            stock_transfer_item_id: 11,
            event_type: 'recovered',
            quantity: 1,
            recovers_event_id: 1,
            serial_numbers: ['S1'],
            created_at: '2026-11-13T10:00:00Z',
          },
        ],
      }),
      { surface: 'store', currentStoreId: 4 },
    );
    const open = q(el, 'recover-open-1') as HTMLElement;
    (open.querySelector('button') ?? open).click();
    fixture.detectChanges();
    const labels = Array.from(
      q(el, 'shortage-history')!.querySelectorAll('label'),
    ).map((label) => label.textContent?.trim());
    expect(labels).toEqual(['S2']);
  });

  it('emite la remisión al pulsarla', () => {
    const opened: unknown[] = [];
    component.openNote.subscribe((n) => opened.push(n));
    const note = { id: 7, dispatch_number: 'REM-7' };
    const el = render(transfer({ dispatch_note: note }));
    (q(el, 'flow-dispatch-note') as HTMLButtonElement).click();
    expect(opened).toEqual([note]);
  });
});
