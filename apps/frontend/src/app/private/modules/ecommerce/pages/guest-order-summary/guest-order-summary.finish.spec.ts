import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DomSanitizer } from '@angular/platform-browser';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { Subject, of } from 'rxjs';
import {
  GuestOrderSummary,
  GuestOrderSummaryComponent,
} from './guest-order-summary.component';
import { AccountService } from '../../services/account.service';
import { CheckoutService } from '../../services/checkout.service';
import { GuestOrderPrintService } from '../../services/guest-order-print.service';
import { GuestOrderSseService } from '../../services/guest-order-sse.service';
import { OrderReviewsService } from '../../services/order-reviews.service';
import { WhatsappOrderMessageService } from '../../services/whatsapp-order-message.service';
import { markAddiStarted } from '../../utils/order-finish.util';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { ToastService } from '../../../../../shared/components/toast/toast.service';

/**
 * QUI-1543 · Como cliente de la tienda, quiero que al terminar mi pedido me
 * pidan la calificación y luego me lleven al WhatsApp de la tienda con el
 * pedido escrito, para coordinar sin repetir nada.
 */
describe('GuestOrderSummaryComponent · cierre en WhatsApp', () => {
  let fixture: ComponentFixture<GuestOrderSummaryComponent>;
  let component: GuestOrderSummaryComponent;
  let checkout: { whatsapp_checkout?: boolean; whatsapp_number?: string };
  let queryParams: Record<string, string>;
  let summary: GuestOrderSummary;
  let review$: Subject<unknown>;
  let open: jasmine.Spy;
  /** Cada prueba usa su propio pedido: nada queda recordado entre pruebas. */
  let token = '';
  let orderId = Date.now();
  const status = (can_review_experience = true) => ({
    order_id: orderId,
    can_review_experience,
    order_review: null,
    items: [],
  });

  beforeEach(() => {
    jasmine.clock().install();
    orderId += 1;
    token = `tok-${orderId}`;
    checkout = { whatsapp_checkout: true, whatsapp_number: '3001112233' };
    queryParams = { success: 'true' };
    summary = {
      token,
      customer: { first_name: 'Ana', phone: '3009998877' },
      order: {
        order_number: 'ORD95',
        state: 'pending_payment',
        delivery_type: 'pickup',
        items: [
          { product_name: 'Tampico', quantity: 2, unit_price: 50, total_price: 100, product_type: 'physical' },
        ],
        discount_amount: 0,
        subtotal_amount: 100,
        tax_amount: 19,
        shipping_cost: 0,
        grand_total: 119,
        payments: [
          { payment_id: 63, state: 'pending', method: 'Transferencia', method_type: 'bank_transfer', has_receipt: true },
        ],
      },
    };
    review$ = new Subject();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AccountService, useValue: {} },
        {
          provide: CheckoutService,
          useValue: { getGuestOrderSummary: () => of({ success: true, data: summary }) },
        },
        { provide: GuestOrderPrintService, useValue: {} },
        { provide: ToastService, useValue: {} },
        {
          provide: TenantFacade,
          useValue: {
            getCurrentDomainConfig: () => ({
              store_name: 'Roku',
              customConfig: { ecommerce: { checkout } },
            }),
          },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencyCode: signal('COP'),
            loadCurrency: () => undefined,
            format: (v: number) => `$${v}`,
          },
        },
        { provide: DomSanitizer, useValue: {} },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              get paramMap() {
                return convertToParamMap({ token });
              },
              get queryParamMap() {
                return convertToParamMap(queryParams);
              },
            },
          },
        },
        {
          provide: OrderReviewsService,
          useValue: { getStatusByToken: () => review$, getStatusByOrder: () => review$ },
        },
        {
          provide: GuestOrderSseService,
          useValue: {
            connect: () => undefined,
            disconnect: () => undefined,
            applyOrder: () => undefined,
            orderState: signal(null),
            progress: signal(null),
            deliveryType: signal(null),
            kitchenByProduct: signal({}),
            paymentsLive: signal([]),
            eta: signal(null),
            connectionState: signal('idle'),
            prefersReducedMotion: signal(false),
          },
        },
      ],
    });
    TestBed.overrideComponent(GuestOrderSummaryComponent, {
      set: { imports: [], styles: [], template: '' },
    });
    open = spyOn(TestBed.inject(WhatsappOrderMessageService), 'open');
  });

  afterEach(() => {
    try {
      TestBed.resetTestingModule();
    } finally {
      jasmine.clock().uninstall();
    }
  });

  function create(): void {
    fixture = TestBed.createComponent(GuestOrderSummaryComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }
  function reviewLoads(canReview = true): void {
    review$.next(status(canReview));
    fixture.detectChanges();
  }
  const text = () =>
    decodeURIComponent(String(open.calls.mostRecent().args[0]).split('?text=')[1]);

  it('abre la calificación y, al cerrarla, pasa al chat con el pedido escrito', () => {
    create();
    reviewLoads();
    jasmine.clock().tick(1000);
    expect(component.showExperienceModal()).toBeTrue();
    expect(open).not.toHaveBeenCalled();

    component.onExperienceDismissed();
    expect(open).toHaveBeenCalledTimes(1);
    for (const part of [
      'soy *Ana*',
      'ORD95',
      'Tampico x2',
      'Recoger en tienda',
      'Transferencia (comprobante enviado)',
      '$119',
      '3009998877',
    ]) {
      expect(text()).withContext(part).toContain(part);
    }
  });

  it('al enviar la calificación pasa una sola vez', () => {
    create();
    reviewLoads();
    jasmine.clock().tick(1000);
    component.onExperienceSubmitted({ id: 1, rating: 5 } as never);
    fixture.detectChanges();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('si ya calificó pasa igual, sin abrir la calificación', () => {
    create();
    reviewLoads(false);
    jasmine.clock().tick(1000);
    expect(component.showExperienceModal()).toBeFalse();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('si la calificación falla pasa igual', () => {
    create();
    review$.error(new Error('off'));
    fixture.detectChanges();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('si la calificación no responde en 8 segundos pasa igual', () => {
    create();
    jasmine.clock().tick(7999);
    expect(open).not.toHaveBeenCalled();
    jasmine.clock().tick(1);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('volver atrás o recargar deja ver el pedido, con el botón para abrir WhatsApp', () => {
    create();
    reviewLoads(false);
    fixture.destroy();
    open.calls.reset();
    review$ = new Subject();
    create();
    reviewLoads(false);
    expect(open).not.toHaveBeenCalled();
    expect(component.storeChatUrl()).toContain('https://wa.me/3001112233');
  });

  it('opción apagada: califica y se queda en su pedido', () => {
    checkout = { whatsapp_checkout: false, whatsapp_number: '3001112233' };
    create();
    reviewLoads();
    jasmine.clock().tick(1000);
    expect(component.showExperienceModal()).toBeTrue();
    component.onExperienceDismissed();
    expect(open).not.toHaveBeenCalled();
    expect(component.storeChatUrl()).toBe('');
  });

  it('abrir un pedido viejo no lleva a WhatsApp', () => {
    queryParams = {};
    create();
    reviewLoads(false);
    expect(open).not.toHaveBeenCalled();
  });

  it('Wompi por redirección: solo cuando el pago entró', () => {
    queryParams = { wompi_callback: 'true' };
    create();
    expect(component.justPurchased()).toBeFalse();
    fixture.destroy();

    summary = {
      ...summary,
      order: { ...summary.order, payments: [{ state: 'succeeded', method: 'Wompi' }] },
    };
    review$ = new Subject();
    create();
    expect(component.justPurchased()).toBeTrue();
    reviewLoads(false);
    expect(text()).toContain('Wompi (pagado)');
  });

  it('Addi aprobado: solo si el pago salió desde este navegador', () => {
    queryParams = {};
    create();
    component.onAddiApproved();
    expect(component.justPurchased()).toBeFalse();
    markAddiStarted(token);
    component.onAddiApproved();
    expect(component.justPurchased()).toBeTrue();
  });

  it('con IVA y cupón, productos + envío − descuento da el total del mensaje', () => {
    summary = {
      ...summary,
      order: {
        ...summary.order,
        items: [
          { product_name: 'Tampico', quantity: 1, unit_price: 100000, total_price: 100000, line_total_gross: 119000, product_type: 'physical' },
        ],
        // Como lo guarda el servidor: descuento sin impuesto ($11.900 con IVA).
        discount_amount: 10000,
        subtotal_amount: 100000,
        tax_amount: 17100,
        shipping_cost: 5000,
        grand_total: 112100,
      },
    };
    create();
    reviewLoads(false);
    expect(text()).toContain('$119000');
    expect(text()).toContain('*Descuento:* -$11900');
    expect(text()).toContain('*Envío:* $5000');
    expect(text()).toContain('*Total:* $112100');
  });

  it('rescate sin tarifa: el envío queda por definir y el pago por acordar', () => {
    summary = {
      ...summary,
      order: { ...summary.order, channel: 'whatsapp', delivery_type: 'other', payments: [] },
    };
    create();
    reviewLoads(false);
    expect(text()).toContain('por definir con la tienda');
    expect(text()).toContain('por acordar con la tienda');
  });
});
