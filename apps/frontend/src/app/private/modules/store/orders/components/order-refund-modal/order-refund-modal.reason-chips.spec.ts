import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { OrderRefundModalComponent } from './order-refund-modal.component';
import { StoreOrdersService } from '../../services/store-orders.service';
import { InventoryService } from '../../../inventory/services/inventory.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import type { Order, RefundRecord, ReturnOptions } from '../../interfaces/order.interface';

/**
 * QUI-1317 — «Motivo de la devolución» ofrece motivos rápidos propios del
 * reembolso con el mismo componente de pastillas de la cancelación: tocar
 * uno llena el campo, que sigue siendo editable y obligatorio.
 */
describe('OrderRefundModalComponent — QUI-1317 motivos rápidos', () => {
  let fixture: ComponentFixture<OrderRefundModalComponent>;
  let refunds: Subject<RefundRecord[]>;
  let options: Subject<ReturnOptions>;
  let locations: Subject<{ data: { id: number; name: string; code: string; is_default: boolean }[] }>;
  let methods: Subject<{ methods: []; bank_accounts: [] }>;

  beforeEach(async () => {
    refunds = new Subject();
    options = new Subject();
    locations = new Subject();
    methods = new Subject();
    await TestBed.configureTestingModule({
      imports: [OrderRefundModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: StoreOrdersService,
          useValue: {
            getReturnOptions: () => options,
            getOrderRefunds: jasmine.createSpy().and.returnValue(refunds),
            getAvailableRefundMethods: jasmine.createSpy().and.returnValue(methods),
            previewRefund: jasmine.createSpy().and.returnValue(new Subject()),
          },
        },
        {
          provide: InventoryService,
          useValue: { getLocations: jasmine.createSpy().and.returnValue(locations) },
        },
        // CurrencyPipe / InputComponent leen la moneda de la tienda.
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
    fixture = TestBed.createComponent(OrderRefundModalComponent);
  });

  afterEach(() => fixture?.destroy());

  async function open(): Promise<OrderRefundModalComponent> {
    fixture.componentRef.setInput('order', {
      id: 42,
      order_items: [
        {
          id: 1,
          product_name: 'Camiseta',
          variant_sku: 'CAM-1',
          quantity: 2,
          unit_price: 10000,
          total_price: 20000,
          products: { product_type: 'physical' },
        },
      ],
    } as unknown as Order);
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
    locations.next({ data: [{ id: 7, name: 'Principal', code: 'MAIN', is_default: true }] });
    refunds.next([]);
    options.next({
      version: '0:0', is_open: true,
      lines: [{
        order_item_id: 1, available: 2, returnable: 2, decidable: 2, held: 2, pending_replacement: 0,
        is_delivered: true, replaceable: 5, is_serialized: false, serials_per_unit: 0,
        sold_serials: [], available_serials: [],
      }],
    });
    methods.next({ methods: [], bank_accounts: [] });
    await fixture.whenStable();
    return fixture.componentInstance;
  }

  const host = (): HTMLElement => fixture.nativeElement as HTMLElement;
  const chips = (): HTMLButtonElement[] =>
    Array.from(host().querySelectorAll<HTMLButtonElement>('app-reason-chips button'));
  const reasonTextarea = (): HTMLTextAreaElement =>
    host().querySelector<HTMLTextAreaElement>('app-textarea textarea')!;

  it('muestra los motivos propios del reembolso encima del campo, no los de cancelación', async () => {
    await open();
    const labels = chips().map((b) => b.textContent?.trim());
    expect(labels).toEqual([
      'Cliente cambió de opinión',
      'Pedido equivocado',
      'Producto en mal estado',
      'Demora',
      'Agotado',
      'Cobro o pedido doble',
      'Prueba',
      'Otro',
    ]);
    expect(labels).not.toContain('Error del mesero');

    const chipsGroup = host().querySelector('app-reason-chips')!;
    const field = host().querySelector('app-textarea')!;
    // Las pastillas van antes (encima) del campo «Motivo de la devolución».
    expect(chipsGroup.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(field.textContent).toContain('Motivo de la devolución');
  });

  it('tocar un motivo llena el campo, sigue editable y viaja como motivo del reembolso', async () => {
    const component = await open();
    component.toggleSelectAll();
    await fixture.whenStable();

    chips().find((b) => b.textContent?.trim() === 'Cobro o pedido doble')!.click();
    await fixture.whenStable();
    expect(component.reason()).toBe('Cobro o pedido doble');
    expect(reasonTextarea().value).toBe('Cobro o pedido doble');
    expect(chips().find((b) => b.textContent?.trim() === 'Cobro o pedido doble')!
      .getAttribute('aria-pressed')).toBe('true');
    expect(component.canAdvance()).toBeTrue();

    const textarea = reasonTextarea();
    textarea.value = 'Cobro o pedido doble: pagó dos veces con tarjeta';
    textarea.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(component.reason()).toBe('Cobro o pedido doble: pagó dos veces con tarjeta');
    expect(component['buildDto']().reason).toBe('Cobro o pedido doble: pagó dos veces con tarjeta');
  });

  it('el campo sigue siendo obligatorio: sin motivo no se puede avanzar', async () => {
    const component = await open();
    component.toggleSelectAll();
    await fixture.whenStable();
    expect(component.reason()).toBe('');
    expect(component.canAdvance()).toBeFalse();
    expect(chips().every((b) => b.getAttribute('aria-pressed') === 'false')).toBeTrue();
  });

  it('«Otro» sin explicación no deja avanzar', async () => {
    const component = await open();
    component.toggleSelectAll();
    component.pickReason('Otro');
    expect(component.canAdvance()).toBeFalse();
    component.reason.set('Otro: se fue la luz');
    expect(component.canAdvance()).toBeTrue();
  });
});
