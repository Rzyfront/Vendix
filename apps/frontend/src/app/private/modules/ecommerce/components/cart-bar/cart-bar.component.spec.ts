import { provideZonelessChangeDetection, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { throwError } from 'rxjs';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { Cart, CartItem, CartService } from '../../services/cart.service';
import { CartBarComponent } from './cart-bar.component';

const item = (over: Partial<CartItem> = {}): CartItem =>
  ({
    id: 1,
    line_key: '10:0:0',
    product_id: 10,
    product_variant_id: null,
    quantity: 2,
    unit_price: 11900,
    total_price: 23800,
    tax_rate: 0.19,
    product: { name: 'Café de origen', slug: 'cafe', sku: 'C1', image_url: null, final_price: 11900 },
    ...over,
  }) as CartItem;

const cart = (items: CartItem[]): Cart => ({
  id: 1,
  currency: 'COP',
  subtotal: items.reduce((s, i) => s + i.total_price, 0),
  item_count: items.reduce((s, i) => s + i.quantity, 0),
  items,
});

/** QUI-1227 · S1/S3: la barra única del carrito y su detalle. */
describe('CartBarComponent', () => {
  let cartService: jasmine.SpyObj<CartService>;
  let toast: jasmine.SpyObj<ToastService>;

  const render = async (inputs: Record<string, unknown>) => {
    cartService = jasmine.createSpyObj<CartService>('CartService', ['updateCartItem', 'removeCartItem']);
    cartService.updateCartItem.and.returnValue(of({}));
    cartService.removeCartItem.and.returnValue(of({}));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['warning', 'error']);
    TestBed.configureTestingModule({
      imports: [CartBarComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CartService, useValue: cartService },
        { provide: ToastService, useValue: toast },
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
    const fixture = TestBed.createComponent(CartBarComponent);
    for (const [k, v] of Object.entries(inputs)) fixture.componentRef.setInput(k, v);
    await fixture.whenStable();
    return fixture;
  };

  const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ') ?? '';

  it('plegada: muestra cantidad, total, «Ver detalle» y «Pedir», sin el detalle abierto', async () => {
    const fixture = await render({ cart: cart([item()]) });
    const el = fixture.nativeElement as HTMLElement;
    expect(text(el.querySelector('.cart-bar__count'))).toContain('2');
    expect(text(el.querySelector('.cart-bar__total'))).toContain('23');
    expect(text(el)).toContain('Ver detalle');
    expect(text(el.querySelector('.cart-bar__cta'))).toContain('Pedir');
    expect(el.querySelector('.sheet-drawer')).toBeNull();
  });

  it('«Ver detalle» abre el detalle con productos, subtotal, envío y total', async () => {
    const fixture = await render({ cart: cart([item()]) });
    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.cart-bar__summary') as HTMLButtonElement).click();
    await fixture.whenStable();
    const drawer = el.querySelector('.sheet-drawer');
    expect(drawer).not.toBeNull();
    expect(text(drawer)).toContain('Café de origen');
    expect(text(drawer)).toContain('Subtotal de productos');
    expect(text(drawer)).toContain('Envío');
    expect(text(drawer)).toContain('Total');
  });

  it('impuestos ocultos por defecto (13A)', async () => {
    const fixture = await render({ cart: cart([item()]) });
    fixture.componentInstance.openDetail();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('[data-testid="cart-bar-taxes"]')).toBeNull();
  });

  it('con el ajuste activo muestra «Impuestos incluidos» con el impuesto de las líneas', async () => {
    const fixture = await render({ cart: cart([item()]), showTaxes: true });
    fixture.componentInstance.openDetail();
    await fixture.whenStable();
    const row = fixture.nativeElement.querySelector('[data-testid="cart-bar-taxes"]');
    expect(row).not.toBeNull();
    expect(text(row)).toContain('Impuestos incluidos');
    expect(fixture.componentInstance.taxIncluded()).toBe(3800);
  });

  it('editar la cantidad desde el detalle usa el carrito; 0 quita la línea', async () => {
    const fixture = await render({ cart: cart([item()]) });
    const cmp = fixture.componentInstance;
    cmp.updateQuantity(item(), 3);
    expect(cartService.updateCartItem).toHaveBeenCalledWith(
      jasmine.objectContaining({ product_id: 10, item_id: 1 }),
      3,
    );
    cmp.updateQuantity(item(), 0);
    expect(cartService.removeCartItem).toHaveBeenCalledWith(jasmine.objectContaining({ product_id: 10 }));
  });

  it('respeta el tope por producto de la tienda', async () => {
    const fixture = await render({ cart: cart([item()]), maxQuantity: 2 });
    fixture.componentInstance.updateQuantity(item(), 3);
    expect(cartService.updateCartItem).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalled();
  });

  it('un rechazo del servidor al cambiar la cantidad muestra su mensaje (nombra el producto)', async () => {
    const fixture = await render({ cart: cart([item()]) });
    cartService.updateCartItem.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 409, error: { message: 'Solo quedan 2 unidades de Café 500 g' } })),
    );
    fixture.componentInstance.updateQuantity(item(), 3);
    expect(toast.error).toHaveBeenCalledWith('Solo quedan 2 unidades de Café 500 g', 'Error al actualizar');
    expect(fixture.componentInstance.updatingLineKey()).toBeNull();
  });

  it('si quitar una línea falla, avisa', async () => {
    const fixture = await render({ cart: cart([item()]) });
    cartService.removeCartItem.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 500, error: { message: 'No pudimos quitar el producto' } })),
    );
    fixture.componentInstance.removeItem(item());
    expect(toast.error).toHaveBeenCalledWith('No pudimos quitar el producto', 'Error al quitar el producto');
  });

  it('el detalle se cierra con Escape y bloquea el scroll del fondo mientras está abierto', async () => {
    const fixture = await render({ cart: cart([item()]) });
    const cmp = fixture.componentInstance;
    cmp.openDetail();
    await fixture.whenStable();
    expect(document.body.style.overflow).toBe('hidden');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await fixture.whenStable();
    expect(cmp.detailOpen()).toBeFalse();
    expect(document.body.style.overflow).toBe('');
  });

  it('tienda con registro obligatorio y sin sesión: el botón dice «Iniciar sesión»', async () => {
    const fixture = await render({ cart: cart([item()]), requiresRegistration: true });
    expect(text(fixture.nativeElement.querySelector('.cart-bar__cta'))).toContain('Iniciar sesión');
  });

  it('«Pedir» emite checkout y WhatsApp solo aparece si la tienda lo usa', async () => {
    const fixture = await render({ cart: cart([item()]), whatsappEnabled: true });
    const emitted: string[] = [];
    fixture.componentInstance.checkout.subscribe(() => emitted.push('checkout'));
    (fixture.nativeElement.querySelector('.cart-bar__cta') as HTMLButtonElement).click();
    expect(emitted).toEqual(['checkout']);
    fixture.componentInstance.openDetail();
    await fixture.whenStable();
    expect(text(fixture.nativeElement)).toContain('Finalizar por WhatsApp');
  });

  it('con WhatsApp activo el botón está en la barra plegada, sin abrir el detalle', async () => {
    const fixture = await render({ cart: cart([item()]), whatsappEnabled: true });
    const emitted: string[] = [];
    fixture.componentInstance.whatsapp.subscribe(() => emitted.push('whatsapp'));
    fixture.componentInstance.checkout.subscribe(() => emitted.push('checkout'));
    const wa = fixture.nativeElement.querySelector(
      '.cart-bar [data-testid="cart-bar-whatsapp"]',
    ) as HTMLButtonElement | null;
    expect(wa).not.toBeNull();
    expect(wa!.getAttribute('aria-label')).toBe('Finalizar por WhatsApp');
    expect(fixture.nativeElement.querySelector('.cart-bar__cta')).not.toBeNull();
    wa!.click();
    expect(emitted).toEqual(['whatsapp']);
    expect(fixture.componentInstance.detailOpen()).toBeFalse();
  });

  it('los botones de WhatsApp (barra y detalle) muestran el logo de marca', async () => {
    const fixture = await render({ cart: cart([item()]), whatsappEnabled: true });
    fixture.componentInstance.openDetail();
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const buttons = [
      el.querySelector('[data-testid="cart-bar-whatsapp"]'),
      el.querySelector('[data-testid="cart-bar-sheet-whatsapp"]'),
    ];
    for (const button of buttons) {
      expect(button).not.toBeNull();
      const logo = button!.querySelector('app-whatsapp-logo svg');
      expect(logo).not.toBeNull();
      expect(logo!.getAttribute('aria-hidden')).toBe('true');
      expect(button!.querySelector('svg.lucide')).toBeNull();
    }
    expect(buttons[0]!.getAttribute('aria-label')).toBe('Finalizar por WhatsApp');
  });

  it('r4 n1: con un pedido por WhatsApp en curso el botón de la barra se ve cargando y no emite otro', async () => {
    const fixture = await render({ cart: cart([item()]), whatsappEnabled: true, whatsappBusy: true });
    const emitted: string[] = [];
    fixture.componentInstance.whatsapp.subscribe(() => emitted.push('whatsapp'));
    const button = fixture.nativeElement.querySelector(
      '[data-testid="cart-bar-whatsapp"]',
    ) as HTMLButtonElement;

    expect(button.disabled).toBeTrue();
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.querySelector('.wa-bar-button__spinner')).not.toBeNull();
    button.click();
    expect(emitted).toEqual([]);
  });

  it('sin WhatsApp activo no hay botón de WhatsApp ni en la barra ni en el detalle', async () => {
    const fixture = await render({ cart: cart([item()]), whatsappEnabled: false });
    expect(fixture.nativeElement.querySelector('[data-testid="cart-bar-whatsapp"]')).toBeNull();
    fixture.componentInstance.openDetail();
    await fixture.whenStable();
    expect(text(fixture.nativeElement)).not.toContain('WhatsApp');
  });

  // Corrección 1 PR #2009: en 360-390 px, «Iniciar sesión» + WhatsApp cortaba el
  // total. Bajo 480 px el botón dice «Entrar» y el total se lee completo.
  describe('celular angosto con registro obligatorio y WhatsApp', () => {
    const frame = window.frameElement as HTMLElement | null;
    const frameWidth = frame?.style.width ?? '';
    afterEach(() => {
      if (frame) frame.style.width = frameWidth;
    });

    it('«Entrar» como rótulo corto, con «Iniciar sesión» completo para lectores de pantalla', async () => {
      const fixture = await render({
        cart: cart([item()]),
        requiresRegistration: true,
        whatsappEnabled: true,
      });
      const cta = fixture.nativeElement.querySelector('.cart-bar__cta') as HTMLElement;
      expect(text(cta.querySelector('.cart-bar__cta-short'))).toContain('Entrar');
      expect(text(cta.querySelector('.cart-bar__cta-long'))).toContain('Iniciar sesión');
      expect(cta.getAttribute('aria-label')).toBe('Iniciar sesión');
    });

    it('con sesión o sin registro obligatorio no hay rótulo corto («Pedir»)', async () => {
      const fixture = await render({ cart: cart([item()]), whatsappEnabled: true });
      const cta = fixture.nativeElement.querySelector('.cart-bar__cta') as HTMLElement;
      expect(cta.querySelector('.cart-bar__cta-short')).toBeNull();
      expect(cta.getAttribute('aria-label')).toBeNull();
    });

    // Corrección 2: también «Pedir» (sin login), que a 360 px no se probaba.
    const cases = [
      { mode: 'Entrar', requiresRegistration: true },
      { mode: 'Pedir', requiresRegistration: false },
    ];
    for (const width of [360, 390]) {
      for (const { mode, requiresRegistration } of cases) {
        it(`a ${width} px con «${mode}» ni el total ni el botón se cortan`, async () => {
          if (!frame) {
            pending('Karma no corre en iframe: no se puede fijar el ancho');
            return;
          }
          frame.style.width = `${width}px`;
          const big = item({ quantity: 1, unit_price: 1250000, total_price: 1250000 });
          const fixture = await render({
            cart: cart([big]),
            requiresRegistration,
            whatsappEnabled: true,
          });
          await new Promise<void>((r) => requestAnimationFrame(() => r()));
          const el = fixture.nativeElement as HTMLElement;
          const total = el.querySelector('.cart-bar__total') as HTMLElement;
          const cta = el.querySelector('.cart-bar__cta') as HTMLElement;
          const bar = el.querySelector('.cart-bar') as HTMLElement;
          expect(window.innerWidth).toBe(width);
          expect(el.querySelector('[data-testid="cart-bar-whatsapp"]')).not.toBeNull();
          expect(text(cta)).toContain(mode);
          expect(total.scrollWidth).toBeLessThanOrEqual(total.clientWidth);
          expect(cta.scrollWidth).toBeLessThanOrEqual(cta.clientWidth);
          expect(cta.getBoundingClientRect().right).toBeLessThanOrEqual(
            bar.getBoundingClientRect().right + 0.5,
          );
        });
      }
    }
  });
});
