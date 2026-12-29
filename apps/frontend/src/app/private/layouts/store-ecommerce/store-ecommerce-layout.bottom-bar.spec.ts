import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, DeferBlockState, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { provideMockStore } from '@ngrx/store/testing';
import { EMPTY, of } from 'rxjs';

import { AuthFacade, TenantFacade } from '../../../core/store';
import { CurrencyFormatService } from '../../../shared/pipes/currency';
import { StoreBottomBarComponent } from '../../modules/ecommerce/components/store-bottom-bar/store-bottom-bar.component';
import { CartService } from '../../modules/ecommerce/services/cart.service';
import { StoreUiService } from '../../modules/ecommerce/services/store-ui.service';
import { CheckoutService } from '../../modules/ecommerce/services/checkout.service';
import { GuestCheckoutDataModalComponent } from '../../modules/ecommerce/components/guest-checkout-data-modal/guest-checkout-data-modal.component';
import { By } from '@angular/platform-browser';
import { TableContextService } from '../../modules/ecommerce/services/table-context.service';
import { WishlistService } from '../../modules/ecommerce/services/wishlist.service';
import { StoreEcommerceLayoutComponent } from './store-ecommerce-layout.component';

const notice = signal<string | null>(null);
/** Ajustes `ecommerce.checkout` de la tienda (null = sin configuración). */
let checkoutSettings: Record<string, unknown> | null = null;

/** Página con su propia barra fija, como el checkout. */
@Component({
  selector: 'app-bar-page',
  standalone: true,
  imports: [StoreBottomBarComponent],
  template: `
    <div style="height: 900px"></div>
    <app-store-bottom-bar
      [itemCount]="1"
      [total]="3099000"
      ctaLabel="Continuar"
      backLabel="Volver al carrito"
      [linesTemplate]="empty"
      [breakdownTemplate]="empty"
    >
      @if (notice(); as text) {
        <p barAlert style="flex: 0 0 100%; height: 60px">{{ text }}</p>
      }
    </app-store-bottom-bar>
    <ng-template #empty />
  `,
})
class BarPageComponent {
  readonly notice = notice;
}

@Component({
  selector: 'app-plain-page',
  standalone: true,
  template: '<p>Página</p>',
})
class PlainPageComponent {}

/** El pie de la tienda se lee entero por encima de la barra fija que haya. */
describe('StoreEcommerceLayoutComponent — espacio del pie bajo la barra fija', () => {
  let fixture: ComponentFixture<StoreEcommerceLayoutComponent>;
  let el: HTMLElement;
  const frame = window.frameElement as HTMLElement | null;
  const frameWidth = frame?.style.width ?? '';

  const render = async (url: string, itemCount = 1, atTable = false) => {
    const cart = {
      id: 1,
      currency: 'COP',
      subtotal: 3099000,
      item_count: itemCount,
      items: [],
    };
    TestBed.configureTestingModule({
      imports: [StoreEcommerceLayoutComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([
          { path: 'checkout', component: BarPageComponent },
          { path: '**', component: PlainPageComponent },
        ]),
        provideMockStore({ initialState: {} }),
        {
          provide: CartService,
          useValue: {
            cart$: of(cart),
            itemAdded$: EMPTY,
            purgeExpiredLocalCart: () => undefined,
            discardOptions: () => undefined,
            getMaxQuantityPerItem: () => null,
            // Lo que lee el pedido directo por WhatsApp.
            cart: signal({
              items: [{ product_id: 10, quantity: 1, product: { product_type: 'physical' } }],
            }),
            hasBookableServices: () => false,
            hasPhysicalItems: () => true,
            clearAllCart: () => undefined,
          },
        },
        {
          provide: WishlistService,
          useValue: { wishlist$: of(null), itemAdded$: EMPTY },
        },
        {
          provide: AuthFacade,
          useValue: {
            isAuthenticated$: of(false),
            isAuthenticated: () => false,
            user$: of(null),
            authError: signal(null),
            authLoading: signal(false),
            passwordResetEmailSent: signal(false),
            setAuthError: () => undefined,
            clearPasswordResetState: () => undefined,
          },
        },
        {
          provide: TenantFacade,
          useValue: {
            domainConfig$: of(null),
            getCurrentDomainConfig: () =>
              checkoutSettings
                ? { customConfig: { ecommerce: { checkout: checkoutSettings } } }
                : null,
            getCurrentStore: () => null,
            getCurrentStoreId: () => null,
            getCurrentTenantConfig: () => null,
          },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencyCode: signal('COP'),
            currencySymbol: signal('$'),
            format: (v: number) => `$${v}`,
            loadCurrency: () => undefined,
          },
        },
      ],
    });
    if (atTable) {
      Object.assign(TestBed.inject(TableContextService), {
        isActive: signal(true),
        identityChosen: signal(true),
        tableName: signal('4'),
      });
    }
    fixture = TestBed.createComponent(StoreEcommerceLayoutComponent);
    el = fixture.nativeElement as HTMLElement;
    await goTo(url);
  };

  const goTo = async (url: string) => {
    await TestBed.inject(Router).navigateByUrl(url);
    await settle();
  };

  const nextFrame = () =>
    new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

  /** El alto de la barra llega por ResizeObserver: dos cuadros lo aplican. */
  const settle = async () => {
    await fixture.whenStable();
    await nextFrame();
    await nextFrame();
    await fixture.whenStable();
  };

  const bars = () =>
    Array.from(el.querySelectorAll<HTMLElement>('.cart-bar, .table-banner')).filter(
      (bar) => bar.offsetHeight > 0,
    );

  /** Espacio entre el final del texto del pie y el borde superior de la barra. */
  const footerGap = () => {
    const footer = el.querySelector('.ecommerce-footer')!;
    const content = el.querySelector('.footer-bottom')!;
    const below =
      footer.getBoundingClientRect().bottom -
      content.getBoundingClientRect().bottom;
    return below - bars()[0].offsetHeight;
  };

  const setWidth = (width: string) => {
    if (frame) frame.style.width = width;
  };

  beforeEach(() => {
    notice.set(null);
    checkoutSettings = null;
    setWidth('390px');
  });
  afterEach(() => setWidth(frameWidth));

  it('en /checkout hay una sola barra y el pie queda completo por encima', async () => {
    await render('/checkout');
    expect(bars().length).toBe(1);
    expect(footerGap()).toBeGreaterThanOrEqual(0);
    expect(footerGap()).toBeLessThan(40);
  });

  it('si la barra crece con el aviso de bloqueo, el espacio del pie crece igual', async () => {
    await render('/checkout');
    const before = bars()[0].offsetHeight;
    const gap = footerGap();
    notice.set('Marca tu ubicación en el mapa');
    await settle();
    expect(bars()[0].offsetHeight).toBeGreaterThan(before + 50);
    expect(footerGap()).toBeCloseTo(gap, 0);
  });

  it('del catálogo al checkout y de vuelta, siempre reserva el alto de la barra viva', async () => {
    await render('/catalog');
    expect(el.querySelector('app-cart-bar')).not.toBeNull();
    expect(footerGap()).toBeGreaterThanOrEqual(0);
    await goTo('/checkout');
    expect(el.querySelector('app-cart-bar')).toBeNull();
    expect(footerGap()).toBeGreaterThanOrEqual(0);
    await goTo('/catalog');
    expect(footerGap()).toBeGreaterThanOrEqual(0);
  });

  it('con la barra de la mesa (QR) el pie también queda completo', async () => {
    await render('/cartas', 1, true);
    expect(bars().length).toBe(1);
    expect(bars()[0].classList).toContain('table-banner');
    expect(footerGap()).toBeGreaterThanOrEqual(0);
    expect(footerGap()).toBeLessThan(40);
  });

  it('QUI-1351: «Pagar la cuenta» deja elegir otro método y, si caja cobró de otra forma, dice que ya está pagada', async () => {
    await render('/cartas', 1, true);
    const table = TestBed.inject(TableContextService);
    const layout = fixture.componentInstance;
    Object.assign(table, { enableTableCheckout: signal(true) });
    table.bill.set({ items: [], grand_total: 20000, total_paid: 5000, balance_due: 15000 } as never);
    table.paymentPending.set({ payment_id: 8, amount: 15000, method: 'bank_transfer', state: 'pending' });
    layout.show_payment_modal.set(true);
    fixture.changeDetectorRef.markForCheck();
    await settle();
    const text = () => document.body.textContent ?? '';
    expect(text()).toContain('Esperando que caja confirme tu pago');
    expect(text()).toContain('Elegir otro método');

    // QUI-1488 — caja ya la confirmó y falta el banco: no se ofrece pagar otra vez.
    const waiting = { payment_id: 8, amount: 15000, method_type: 'bank_transfer', has_receipt: false };
    table.bill.update((bill) => ({ ...bill!, pending_payments: [{ ...waiting, awaiting_bank: true }] }));
    await settle();
    expect(text()).toContain('Estamos verificando tu transferencia en el banco');
    expect(text()).not.toContain('Elegir otro método');
    expect(text()).not.toContain('Pagar lo que falta');
    // Pidieron algo más mientras tanto: solo eso se puede pagar.
    table.bill.update((bill) => ({ ...bill!, balance_due: 23000, payable_amount: 8000 }));
    await settle();
    expect(text()).toContain('Faltan $8000 de la cuenta.');
    expect(text()).toContain('Pagar lo que falta');
    layout.choosing_other_method.set(true);
    await settle();
    expect(text()).toContain('lo que falta de la cuenta:');
    expect(layout.table_payable_amount()).toBe(8000);
    layout.choosing_other_method.set(false);
    table.bill.update((bill) => ({ ...bill!, balance_due: 15000, payable_amount: undefined }));
    // Si en Pagos marcan que no llegó, lo dice y deja pagar de otra forma aunque ya haya comprobante.
    table.receiptSentFor.set(new Set([8]));
    table.bill.update((bill) => ({ ...bill!, pending_payments: [{ ...waiting, has_receipt: true, bank_rejected: true }] }));
    await settle();
    expect(text()).toContain('No encontramos tu transferencia en el banco');
    expect(text()).toContain('Elegir otro método');
    expect(text()).not.toContain('Comprobante enviado');
    table.receiptSentFor.set(new Set());
    table.bill.update((bill) => ({ ...bill!, pending_payments: [waiting] }));
    await settle();

    layout.choosing_other_method.set(true);
    await settle();
    expect(text()).toContain('lo que falta de la cuenta:');
    expect(text()).toContain('$15000');
    expect(text()).not.toContain('Esperando que caja confirme tu pago');

    table.applySessionPaid();
    await settle();
    expect(text()).toContain('La cuenta ya está pagada');
    layout.closePaymentModal();
  });

  it('mientras baja «Iniciar sesión» muestra que está cargando', async () => {
    await render('/catalog');
    for (const block of await fixture.getDeferBlocks()) {
      await block.render(DeferBlockState.Loading);
    }
    expect(el.querySelector('[role="status"][aria-label="Cargando"]')).not.toBeNull();
  });

  it('«Iniciar sesión» se descarga aparte: abre, cierra y vuelve a abrir', async () => {
    await render('/catalog');
    const layout = fixture.componentInstance;
    const modal = () => fixture.debugElement.query(By.css('app-auth-modal'));
    expect(modal()).toBeNull();
    layout.is_auth_modal_open.set(true);
    // El código real baja con `import()`: se espera a que llegue.
    for (let i = 0; i < 100 && !modal(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await settle();
    expect(modal().componentInstance.isOpen()).toBeTrue();
    expect(el.querySelector('[role="status"][aria-label="Cargando"]')).toBeNull();
    layout.closeAuthModal();
    await settle();
    expect(modal().componentInstance.isOpen()).toBeFalse();
    layout.is_auth_modal_open.set(true);
    await settle();
    expect(modal().componentInstance.isOpen()).toBeTrue();
    layout.closeAuthModal();
    await settle();
  });

  // QUI-1319: en celular la barra del carrito sale en todas las vistas donde
  // se compra, también en el detalle del producto (antes se apagaba en
  // /products/<slug>).
  it('con productos en el carrito, la barra sale en inicio, catálogo, búsqueda, carta y detalle del producto', async () => {
    await render('/');
    for (const url of [
      '/',
      '/catalog',
      '/productos?search=pan',
      '/cartas',
      '/products/hamburguesa',
      '/catalog/hamburguesa',
      '/productos/hamburguesa',
    ]) {
      await goTo(url);
      expect(el.querySelectorAll('app-cart-bar').length).withContext(url).toBe(1);
      expect(bars().length).withContext(url).toBe(1);
      expect(footerGap()).withContext(url).toBeGreaterThanOrEqual(0);
    }
  });

  it('en el carrito hay una sola barra y en el checkout solo la suya', async () => {
    await render('/cart');
    expect(el.querySelectorAll('app-cart-bar').length).toBe(1);
    expect(bars().length).toBe(1);
    await goTo('/products/hamburguesa');
    expect(bars().length).toBe(1);
    await goTo('/checkout');
    expect(el.querySelector('app-cart-bar')).toBeNull();
    expect(bars().length).toBe(1);
  });

  it('en el detalle con la mesa (QR) activa manda la barra de la mesa, sin la del carrito', async () => {
    await render('/products/hamburguesa', 1, true);
    expect(el.querySelector('app-cart-bar')).toBeNull();
    expect(bars().length).toBe(1);
    expect(bars()[0].classList).toContain('table-banner');
  });

  // En el detalle la barra del pedido sale SIEMPRE,
  // aun con el carrito vacío, para que se sepa dónde ir a pagar.
  it('con el carrito vacío el detalle igual muestra la barra, con «Pedir» deshabilitado', async () => {
    await render('/products/hamburguesa', 0);
    // El detalle avisa al cargar el producto que NO es un servicio con reserva.
    TestBed.inject(StoreUiService).setProductDetailBookable(false);
    await settle();
    expect(el.querySelectorAll('app-cart-bar').length).toBe(1);
    expect(bars().length).toBe(1);
    const cta = el.querySelector<HTMLButtonElement>('.cart-bar .cart-bar__cta')!;
    expect(cta.disabled).toBeTrue();
    await goTo('/catalog');
    expect(el.querySelector('app-cart-bar')).toBeNull();
  });

  // En un servicio con reserva la barra vacía NO sale (se agenda, no se
  // pide), como antes; con algo en el pedido sí.
  it('servicio con reserva: sin pedido no hay barra; con pedido sí', async () => {
    await render('/products/masaje-relajante', 0);
    // El detalle avisa al cargar el producto que es un servicio con reserva.
    TestBed.inject(StoreUiService).setProductDetailBookable(true);
    await settle();
    expect(el.querySelector('app-cart-bar')).toBeNull();
    expect(bars().length).toBe(0);
  });

  // Sin parpadeo: mientras el producto carga aún no se sabe si es un servicio
  // con reserva, así que la barra vacía espera en vez de aparecer y esconderse.
  it('con el carrito vacío, mientras el producto carga la barra no aparece', async () => {
    // Estado inicial (`null`): el detalle aún no dijo qué producto es.
    await render('/products/masaje-relajante', 0);
    const ui = TestBed.inject(StoreUiService);
    expect(el.querySelector('app-cart-bar')).toBeNull();
    expect(bars().length).toBe(0);
    // Llega el producto: es un servicio con reserva → sigue sin barra.
    ui.setProductDetailBookable(true);
    await settle();
    expect(bars().length).toBe(0);
    // Otro detalle empieza a cargar y resulta ser un producto normal → barra.
    ui.setProductDetailBookable(null);
    await goTo('/products/hamburguesa');
    expect(bars().length).toBe(0);
    ui.setProductDetailBookable(false);
    await settle();
    expect(bars().length).toBe(1);
  });

  it('con algo en el pedido la barra sale aunque el producto siga cargando', async () => {
    await render('/products/hamburguesa', 1);
    expect(TestBed.inject(StoreUiService).product_detail_bookable()).toBeNull();
    expect(bars().length).toBe(1);
  });

  it('servicio con reserva con algo en el pedido: la barra sí sale', async () => {
    await render('/products/masaje-relajante', 1);
    TestBed.inject(StoreUiService).setProductDetailBookable(true);
    await settle();
    expect(bars().length).toBe(1);
  });

  it('en el detalle, «Pedir» de la barra lleva al checkout', async () => {
    await render('/products/hamburguesa');
    el.querySelector<HTMLButtonElement>('.cart-bar .cart-bar__cta')!.click();
    await settle();
    expect(TestBed.inject(Router).url).toBe('/checkout');
  });

  it('en escritorio la barra sale en el detalle (no en el catálogo) y el pie le deja espacio', async () => {
    setWidth('1280px');
    await render('/products/hamburguesa');
    expect(bars().length).toBe(1);
    expect(footerGap()).toBeGreaterThanOrEqual(0);
    await goTo('/catalog/hamburguesa');
    expect(bars().length).toBe(1);
    await goTo('/catalog');
    expect(bars().length).toBe(0);
  });

  it('sin barra (carrito vacío) o en escritorio no reserva nada', async () => {
    await render('/catalog', 0);
    const padding = () =>
      getComputedStyle(el.querySelector('.ecommerce-footer')!).paddingBottom;
    const base = padding();
    setWidth('1280px');
    await goTo('/checkout');
    expect(bars().length).toBe(0);
    expect(padding()).toBe(base);
  });

  // Corrección 1 PR #2009: «Finalizar por WhatsApp» solo con el checkout por
  // WhatsApp activo Y un número; si falta cualquiera, no aparece nada.
  describe('botón «Finalizar por WhatsApp» en la barra', () => {
    const waButton = () => el.querySelector('[data-testid="cart-bar-whatsapp"]');

    it('activo y con número: aparece', async () => {
      checkoutSettings = { whatsapp_checkout: true, whatsapp_number: '3001234567' };
      await render('/catalog');
      expect(fixture.componentInstance.cart_bar_whatsapp_enabled()).toBeTrue();
      expect(waButton()).not.toBeNull();
    });

    it('activo sin número: no aparece', async () => {
      checkoutSettings = { whatsapp_checkout: true };
      await render('/catalog');
      expect(fixture.componentInstance.cart_bar_whatsapp_enabled()).toBeFalse();
      expect(waButton()).toBeNull();
    });

    it('activo con el número en blanco: no aparece', async () => {
      checkoutSettings = { whatsapp_checkout: true, whatsapp_number: '   ' };
      await render('/catalog');
      expect(fixture.componentInstance.cart_bar_whatsapp_enabled()).toBeFalse();
      expect(waButton()).toBeNull();
    });

    it('al tocarlo (invitado) pide sus datos, crea la orden directa y abre el chat de la tienda, sin ir al checkout', async () => {
      checkoutSettings = { whatsapp_checkout: true, whatsapp_number: '3001234567' };
      localStorage.removeItem('vendix_guest_contact');
      await render('/catalog');
      const router = TestBed.inject(Router);
      const navigate = spyOn(router, 'navigate').and.resolveTo(true);
      spyOn(TestBed.inject(CheckoutService), 'getDeliveryOptions').and.returnValue(
        of({ success: true, data: [] }),
      );
      const whatsappCheckout = spyOn(TestBed.inject(CheckoutService), 'whatsappCheckout').and.returnValue(
        of({
          success: true,
          data: {
            order_id: 5,
            order_number: 'ORD-5',
            total: 1000,
            state: 'pending_payment',
            message: 'ok',
            public_order_token: 'tok-5',
            items: [{ name: 'Pan', variant_sku: null, quantity: 1, unit_price: 1000, total_price: 1000 }],
          },
        }),
      );
      spyOnProperty(navigator, 'clipboard', 'get').and.returnValue({
        writeText: () => Promise.resolve(),
      } as unknown as Clipboard);
      const openSpy = spyOn(window, 'open').and.returnValue({} as Window);

      (waButton() as HTMLButtonElement).click();
      await settle();

      const modal = fixture.debugElement.query(By.directive(GuestCheckoutDataModalComponent))
        .componentInstance as GuestCheckoutDataModalComponent;
      expect(modal.isOpen()).toBeTrue();
      expect(whatsappCheckout).not.toHaveBeenCalled();

      modal.completed.emit({ first_name: 'Ana' });
      await settle();

      expect(whatsappCheckout).toHaveBeenCalledTimes(1);
      expect(whatsappCheckout.calls.mostRecent().args[0].guest_customer?.first_name).toBe('Ana');
      const url = String(openSpy.calls.mostRecent().args[0]);
      expect(url.startsWith('https://wa.me/3001234567?text=')).toBeTrue();
      expect(decodeURIComponent(url)).toContain('*Pedido:* ORD-5');
      expect(navigate).not.toHaveBeenCalledWith(['/checkout'], jasmine.anything());
      expect(navigate).toHaveBeenCalledWith(['/pedido', 'tok-5']);
    });

    it('r4 n2: en /cart el layout no monta su pedido directo (la página ya tiene el suyo)', async () => {
      checkoutSettings = { whatsapp_checkout: true, whatsapp_number: '3001234567' };
      await render('/cart');
      expect(waButton()).not.toBeNull();
      expect(el.querySelector('app-whatsapp-direct-checkout')).toBeNull();
    });

    it('r4 n2: fuera de /cart el layout sí lo monta (atiende la barra)', async () => {
      checkoutSettings = { whatsapp_checkout: true, whatsapp_number: '3001234567' };
      await render('/catalog');
      expect(el.querySelectorAll('app-whatsapp-direct-checkout').length).toBe(1);
    });

    it('con número pero sin activar: no aparece', async () => {
      checkoutSettings = { whatsapp_checkout: false, whatsapp_number: '3001234567' };
      await render('/catalog');
      expect(fixture.componentInstance.cart_bar_whatsapp_enabled()).toBeFalse();
      expect(waButton()).toBeNull();
    });
  });
});
