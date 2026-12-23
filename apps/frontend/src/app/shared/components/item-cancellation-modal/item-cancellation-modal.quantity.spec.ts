import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CurrencyFormatService } from '../../pipes/currency/currency.pipe';
import { ItemCancellationModalComponent, ItemCancellationSubmit } from './item-cancellation-modal.component';
import {
  PARTIAL_CANCEL_PROMO_NOTICE,
  partialCancelFields,
  partialCancelMaxUnits,
  partialCancelPromoNotice,
} from './item-cancellation-units';
import { keptPartialLineAmounts, previewItemCancellation } from './item-cancellation-totals';

/**
 * QUI-1333 — elegir cuántas unidades de un ítem cancelar.
 *
 * Como cajero o mesero, con un ítem de 4 unidades abro la ventana de
 * cancelación, elijo 2 (o «Cancelar todas»), escribo el motivo y confirmo.
 */
describe('ItemCancellationModalComponent — QUI-1333 cuántas unidades cancelar', () => {
  let fixture: ComponentFixture<ItemCancellationModalComponent>;
  let host: HTMLElement;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ItemCancellationModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: {
            format: (n: number) => `$ ${n}`,
            loadCurrency: () => Promise.resolve(null),
            currencyDecimals: () => 0,
            currencyFormatStyle: () => 'standard',
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(ItemCancellationModalComponent);
    host = fixture.nativeElement;
    fixture.componentRef.setInput('itemName', 'Bandeja paisa');
  });

  afterEach(() => fixture?.destroy());

  async function openWith(maxQuantity: number): Promise<ItemCancellationModalComponent> {
    fixture.componentRef.setInput('maxQuantity', maxQuantity);
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
    return fixture.componentInstance;
  }

  const summary = () =>
    host.querySelector('[data-testid="item-cancellation-quantity-summary"]')?.textContent?.replace(/\s+/g, ' ').trim();

  it('ítem de 1 unidad: no muestra selector y confirma la cancelación de siempre', async () => {
    const component = await openWith(1);
    expect(host.querySelector('[data-testid="item-cancellation-quantity"]')).toBeNull();
    component.reason.set('Error al tomar el pedido');
    const emitted: ItemCancellationSubmit[] = [];
    component.confirmed.subscribe((v) => emitted.push(v));
    component.onConfirm();
    expect(emitted[0].quantity).toBe(1);
  });

  it('r3 · con promoción o descuento: aviso claro, sin selector, y se cancelan todas', async () => {
    fixture.componentRef.setInput('partialBlockedNotice', PARTIAL_CANCEL_PROMO_NOTICE);
    // La página pasa máximo 1 (sin selector) y cancela la línea entera.
    const component = await openWith(1);
    expect(host.querySelector('[data-testid="item-cancellation-quantity"]')).toBeNull();
    expect(host.querySelector('[data-testid="item-cancellation-partial-blocked"]')?.textContent).toContain(
      'Este ítem tiene una promoción o descuento; la cancelación parcial no está disponible',
    );
    component.reason.set('Error al tomar el pedido');
    const emitted: ItemCancellationSubmit[] = [];
    component.confirmed.subscribe((v) => emitted.push(v));
    component.onConfirm();
    expect(emitted[0].quantity).toBe(1);
  });

  it('4 unidades: arranca en 1, el selector sube a 2 y se confirma «2 de 4»', async () => {
    const component = await openWith(4);
    expect(host.querySelector('[data-testid="item-cancellation-quantity"]')).not.toBeNull();
    expect(summary()).toBe('1 de 4 · quedan 3');

    const plus = host.querySelector<HTMLButtonElement>('app-quantity-control button[aria-label="Aumentar cantidad"]')
      ?? Array.from(host.querySelectorAll<HTMLButtonElement>('app-quantity-control button')).pop()!;
    plus.click();
    await fixture.whenStable();
    expect(component.quantity()).toBe(2);
    expect(summary()).toBe('2 de 4 · quedan 2');
    expect(host.textContent).toContain('Se cancelarán 2 de 4 unidades');

    component.reason.set('Eran 2, no 4');
    const emitted: ItemCancellationSubmit[] = [];
    component.confirmed.subscribe((v) => emitted.push(v));
    component.onConfirm();
    expect(emitted).toEqual([{ reason: 'Eran 2, no 4', destination: 'waste', quantity: 2 }]);
  });

  it('«Cancelar todas» elige todas las unidades y queda deshabilitado', async () => {
    const component = await openWith(4);
    const all = host.querySelector<HTMLElement>('[data-testid="item-cancellation-cancel-all"] button')!;
    expect(all.textContent).toContain('Cancelar todas (4)');
    all.click();
    await fixture.whenStable();
    expect(component.quantity()).toBe(4);
    expect(component.cancelsAll()).toBeTrue();
    expect(summary()).toBe('4 de 4');
    expect(host.querySelector<HTMLButtonElement>('[data-testid="item-cancellation-cancel-all"] button')!.disabled).toBeTrue();
  });

  it('nunca emite más unidades que las de la línea ni menos de 1', async () => {
    const component = await openWith(3);
    component.setQuantity(9);
    expect(component.quantity()).toBe(3);
    component.setQuantity(0);
    expect(component.quantity()).toBe(1);
  });

  it('al reabrir vuelve a 1 unidad (no arrastra la elección anterior)', async () => {
    const component = await openWith(4);
    component.cancelAllUnits();
    fixture.componentRef.setInput('isOpen', false);
    await fixture.whenStable();
    await openWith(4);
    expect(component.quantity()).toBe(1);
  });

  it('en vuelo no cambia la cantidad ni deja «Cancelar todas»', async () => {
    const component = await openWith(4);
    fixture.componentRef.setInput('inFlight', true);
    await fixture.whenStable();
    component.cancelAllUnits();
    expect(component.quantity()).toBe(1);
  });
});

describe('QUI-1333 — unidades elegibles y body de la cancelación', () => {
  it('solo las líneas de varias unidades homogéneas dejan elegir cuántas', () => {
    expect(partialCancelMaxUnits({ quantity: 4 })).toBe(4);
    expect(partialCancelMaxUnits({ quantity: 1 })).toBe(1);
    expect(partialCancelMaxUnits(null)).toBe(1);
    expect(partialCancelMaxUnits({ quantity: 4, weight: 1.2 })).toBe(1);
    expect(partialCancelMaxUnits({ quantity: 4, refunded_qty: 1 })).toBe(1);
    expect(partialCancelMaxUnits({ quantity: 4, order_item_options: [{ scope: 'per_line' }] })).toBe(1);
    expect(partialCancelMaxUnits({ quantity: 4, order_item_options: [{ scope: 'per_unit' }] })).toBe(4);
  });

  it('r3 · promoción, cupón o descuento con dinero (línea u orden): solo entera, con aviso', () => {
    const line = { quantity: 4 };
    expect(partialCancelMaxUnits(line, { discount_amount: '0.00', order_promotions: [] })).toBe(4);
    expect(partialCancelPromoNotice(line, { discount_amount: 0 })).toBeNull();
    for (const [l, o] of [
      [{ ...line, discount_amount: '4000.00' }, null],
      [line, { discount_amount: 5000 }],
      [line, { order_promotions: [{ discount_amount: 2500 }] }],
    ] as const) {
      expect(partialCancelMaxUnits(l, o)).toBe(1);
      expect(partialCancelPromoNotice(l, o)).toBe(PARTIAL_CANCEL_PROMO_NOTICE);
    }
    // Una sola unidad: sin aviso (no hay nada que elegir).
    expect(partialCancelPromoNotice({ quantity: 1, discount_amount: 10 }, null)).toBeNull();
  });

  it('r4 MINOR-1 · cupón o promoción de $0 (mesa): el selector aparece, como en el backend', () => {
    const line = { quantity: 4 };
    const order = { discount_amount: '0.00', coupon_id: 3, order_promotions: [{ discount_amount: '0.00' }] };
    expect(partialCancelPromoNotice(line, order)).toBeNull();
    expect(partialCancelMaxUnits(line, order)).toBe(4);
  });

  it('el body lleva la cantidad elegida y la cantidad vista; sin selector, nada extra', () => {
    expect(partialCancelFields(4, 2)).toEqual({ quantity: 2, expected_quantity: 4 });
    expect(partialCancelFields(4, 4)).toEqual({ quantity: 4, expected_quantity: 4 });
    expect(partialCancelFields(4, 9)).toEqual({ quantity: 4, expected_quantity: 4 });
    expect(partialCancelFields(1, 1)).toEqual({});
    expect(partialCancelFields(4, null)).toEqual({});
  });

  it('preview: cancelar 2 de 4 baja exactamente 2 unidades con su impuesto', () => {
    const lines = [
      { id: 1, quantity: 4, total_price: 100000, order_item_taxes: [{ tax_amount: 19000 }] },
      { id: 2, quantity: 1, total_price: 10000, order_item_taxes: [{ tax_amount: 1900 }] },
    ];
    const order = { shipping_cost: 0, discount_amount: 0, tip_amount: 0 };
    expect(previewItemCancellation(lines, 1, order, 2)!.previewTotal).toBe(50000 + 9500 + 11900);
    // Todas o sin cantidad: la línea entera sale del total (como siempre).
    expect(previewItemCancellation(lines, 1, order, 4)!.previewTotal).toBe(11900);
    expect(previewItemCancellation(lines, 1, order)!.previewTotal).toBe(11900);
  });

  it('M2 · preview con precio decimal e IVA 19 %: lo que queda = unit_price × unidades y round2(base × 19 %), igual que el backend', () => {
    // 2 × $33,33 = $66,66 con IVA 12,67 (antes de cancelar). Cancelo 1.
    const lines = [
      {
        id: 1,
        quantity: 2,
        unit_price: 33.33,
        total_price: 66.66,
        order_item_taxes: [{ tax_amount: 12.67, tax_rate: 0.19 }],
      },
    ];
    const p = previewItemCancellation(lines, 1, {}, 1)!;
    expect(p.liveSubtotal).toBe(33.33);
    // `total × keep` daría 6,34 (12,67 / 2); el backend persiste 6,33.
    expect(p.liveTax).toBe(6.33);
    expect(keptPartialLineAmounts(lines[0], 1)).toEqual({ totalPrice: 33.33, taxRows: [6.33] });
  });
});
