import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';

import {
  PartialDeliveryEditorComponent,
  PartialDeliveryValue,
} from './partial-delivery-editor.component';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { DispatchNoteItemSummary } from '../../interfaces/planilla.interface';

describe('PartialDeliveryEditorComponent', () => {
  let fixture: ComponentFixture<PartialDeliveryEditorComponent>;
  let component: PartialDeliveryEditorComponent;

  const items: DispatchNoteItemSummary[] = [
    {
      id: 1,
      product_id: 10,
      dispatched_quantity: 2,
      unit_price: '50000',
      total_price: '100000',
      product: { id: 10, name: 'Pantalón' },
    },
    {
      id: 2,
      product_id: 11,
      dispatched_quantity: 3,
      unit_price: 10000,
      total_price: 30000,
      product: { id: 11, name: 'Camisa' },
    },
  ];

  const create = (isPrepaid = false, pending = 130000) => {
    TestBed.configureTestingModule({
      imports: [PartialDeliveryEditorComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` },
        },
      ],
    });
    fixture = TestBed.createComponent(PartialDeliveryEditorComponent);
    fixture.componentRef.setInput('items', items);
    fixture.componentRef.setInput('pendingAmount', pending);
    fixture.componentRef.setInput('isPrepaid', isPrepaid);
    component = fixture.componentInstance;
  };

  it('datáfono pendiente: no dice que la orden esté pagada; al confirmarse, sí', () => {
    create(true, 0);
    fixture.componentRef.setInput('cardDue', 130000);
    fixture.detectChanges();
    const text = () => fixture.nativeElement.textContent as string;
    expect(text()).toContain('La orden se cobra con datáfono');
    expect(text()).not.toContain('ya está pagada');

    fixture.componentRef.setInput('cardDue', 0);
    fixture.detectChanges();
    expect(text()).toContain('La orden ya está pagada');
  });

  it('sin unidades no entregadas es inválido', () => {
    create();
    expect(component.value().valid).toBeFalse();
    expect(component.value().partial_items).toEqual([]);
  });

  it('calcula el valor no entregado y el recaudo de ambos modos', () => {
    create();
    component.setLine(1, { qty: 1 }); // 100000 / 2 = 50000
    component.setLine(2, { qty: 2 }); // 30000 * 2/3 = 20000

    expect(component.undeliveredAmount()).toBe(70000);
    expect(component.value().valid).toBeTrue();
    expect(component.value().partial_collection_mode).toBe('full');
    expect(component.value().expected_amount).toBe(130000);

    component.mode.set('delivered_only');
    expect(component.value().expected_amount).toBe(60000);
    expect(component.value().partial_collection_mode).toBe('delivered_only');
  });

  it('redondea en centavos enteros por línea, igual que el backend (1000,01 · 3 de 6)', () => {
    create(false, 1000.01);
    fixture.componentRef.setInput('items', [
      { id: 9, product_id: 90, dispatched_quantity: 6, unit_price: '166.67', total_price: '1000.01' },
    ]);
    component.setLine(9, { qty: 3 });
    component.mode.set('delivered_only');

    expect(component.undeliveredAmount()).toBe(500.01);
    expect(component.value().expected_amount).toBe(500);
  });

  it('cada editor usa su propio grupo de radios', () => {
    create();
    const other = TestBed.createComponent(PartialDeliveryEditorComponent).componentInstance;
    expect(other.radioGroup).not.toBe(component.radioGroup);
  });

  it('desechar exige motivo', () => {
    create();
    component.setLine(1, { qty: 1, disposition: 'discard' });
    expect(component.value().valid).toBeFalse();
    expect(component.errors().join(' ')).toContain('desechar');

    component.setLine(1, { dispositionReason: 'Roto' });
    expect(component.value().valid).toBeTrue();
    expect(component.value().partial_items[0]).toEqual(
      jasmine.objectContaining({
        dispatch_note_item_id: 1,
        undelivered_quantity: 1,
        disposition: 'discard',
        disposition_reason: 'Roto',
      }),
    );
  });

  it('todo no entregado es inválido (es un rechazo)', () => {
    create();
    component.setLine(1, { qty: 2 });
    component.setLine(2, { qty: 3 });
    expect(component.value().valid).toBeFalse();
  });

  it('no permite superar lo despachado', () => {
    create();
    component.setLine(1, { qty: 5 });
    expect(component.value().valid).toBeFalse();
  });

  it('prepagada: nada que recaudar y modo full', () => {
    create(true, 0);
    component.setLine(1, { qty: 1 });
    component.mode.set('delivered_only');

    expect(component.value().expected_amount).toBe(0);
    expect(component.value().partial_collection_mode).toBe('full');
    expect(component.value().valid).toBeTrue();
  });

  it('con seriales pide cuáles no se entregaron; la línea completa no pregunta', () => {
    create();
    const serials = [
      { id: 71, serial_number: 'S-1' },
      { id: 72, serial_number: 'S-2' },
      { id: 73, serial_number: 'S-3' },
    ];
    fixture.componentRef.setInput('items', [items[0], { ...items[1], serials }]);
    component.setLine(2, { qty: 1 });
    expect(component.value().valid).toBeFalse();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('S-2');

    component.toggleSerial(2, 72);
    expect(component.value().valid).toBeTrue();
    expect(component.value().partial_items[0].serial_number_ids).toEqual([72]);

    component.setLine(2, { qty: 3 });
    expect(component.value().valid).toBeTrue();
    expect(component.value().partial_items[0].serial_number_ids).toBeUndefined();
  });

  it('ya pagada: avisa cuánto hay por devolver al cliente', () => {
    create(true, 0);
    component.setLine(1, { qty: 1 });
    fixture.detectChanges();
    const notice = fixture.nativeElement.querySelector('[data-testid="prepaid_refund_due"]');
    expect(notice?.textContent).toContain('50000');
    expect(notice?.textContent).toContain('la bodega se ajusta al cerrar la ruta');
  });

  it('emite el valor al padre', async () => {
    create();
    const emitted: PartialDeliveryValue[] = [];
    component.valueChange.subscribe((v) => emitted.push(v));
    fixture.detectChanges();
    await fixture.whenStable();
    component.setLine(1, { qty: 1 });
    fixture.detectChanges();
    await fixture.whenStable();

    expect(emitted.length).toBeGreaterThan(0);
    expect(emitted[emitted.length - 1].partial_items.length).toBe(1);
  });

  it('venta a crédito: no ofrece «solo lo entregado» y recauda el total (revisión ronda 2, P1-1)', async () => {
    create();
    fixture.componentRef.setInput('isCredit', true);
    component.setLine(1, { qty: 1 });
    component.mode.set('delivered_only');
    fixture.detectChanges();
    await fixture.whenStable();

    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('[data-testid="mode_delivered_only"]')).toBeNull();
    expect(el.querySelector('[data-testid="credit_full_only"]')).not.toBeNull();
    expect(component.value().partial_collection_mode).toBe('full');
    expect(component.value().expected_amount).toBe(130000);
  });

  it('anticipo mayor que lo entregado: avisa el saldo a favor del cliente (P2-2)', async () => {
    // Pendiente 30000, no entregado 50000 → recaudo 0 y 20000 a favor.
    create(false, 30000);
    component.setLine(1, { qty: 1 });
    component.mode.set('delivered_only');
    fixture.detectChanges();
    await fixture.whenStable();

    expect(component.value().expected_amount).toBe(0);
    expect(component.customerCredit()).toBe(20000);
    const warn = fixture.nativeElement.querySelector('[data-testid="customer_credit_warning"]');
    expect(warn?.textContent).toContain('$20000');

    component.mode.set('full');
    expect(component.customerCredit()).toBe(0);
  });
});
