import { Component, input, output, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';

import { ProductCardComponent } from './product-card.component';
import { EcommerceProduct } from '../../services/catalog.service';
import { CartService } from '../../services/cart.service';
import { EcommerceProductOptionsService } from '../../services/ecommerce-product-options.service';
import { TableContextService } from '../../services/table-context.service';
import { ProductQuickViewModalComponent } from '../product-quick-view-modal/product-quick-view-modal.component';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { ToastService } from '../../../../../shared/components/toast/toast.service';

/** Doble del selector: el real carga el producto por HTTP. */
@Component({
  selector: 'app-product-quick-view-modal',
  standalone: true,
  template: '<div class="stub-selector">{{ addLabel() }}</div>',
})
class QuickViewStubComponent {
  readonly isOpen = input<boolean>(false);
  readonly productSlug = input<string | null>(null);
  readonly addLabel = input<string>('');
  readonly closed = output<void>();
  readonly addedToCart = output<unknown>();
}

function makeProduct(overrides: Partial<EcommerceProduct> = {}): EcommerceProduct {
  return {
    id: 7,
    name: 'Hamburguesa',
    slug: 'hamburguesa',
    description: null,
    base_price: 20000,
    sku: null,
    stock_quantity: 10,
    track_inventory: true,
    available_stock: 10,
    is_available: true,
    final_price: 20000,
    image_url: null,
    brand: null,
    categories: [],
    ...overrides,
  } as EcommerceProduct;
}

describe('ProductCardComponent — botón «Agregar» en píldora (QUI-1290)', () => {
  let fixture: ComponentFixture<ProductCardComponent>;
  let router: Router;
  const isOpenTab = signal(false);
  const isActive = signal(false);
  const hideDineInPurchase = signal(false);
  let addProduct: jasmine.Spy;
  let hasOptions: jasmine.Spy;
  let toastSuccess: jasmine.Spy;
  let toastError: jasmine.Spy;

  beforeEach(() => {
    isOpenTab.set(false);
    isActive.set(false);
    hideDineInPurchase.set(false);
    addProduct = jasmine.createSpy('addProduct').and.returnValue(of({ success: true }));
    hasOptions = jasmine.createSpy('hasOptions').and.returnValue(false);
    toastSuccess = jasmine.createSpy('success');
    toastError = jasmine.createSpy('error');

    TestBed.configureTestingModule({
      imports: [ProductCardComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: CartService, useValue: { addProduct } },
        { provide: EcommerceProductOptionsService, useValue: { hasOptions } },
        { provide: ToastService, useValue: { success: toastSuccess, error: toastError } },
        {
          provide: TableContextService,
          useValue: { isOpenTab, isActive, hideDineInPurchase },
        },
        {
          provide: TenantFacade,
          useValue: { domainConfig: signal(null), getCurrentDomainConfig: () => null },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            currencyCode: signal('COP'),
            format: (v: number) => `$ ${v}`,
          },
        },
      ],
    });
    TestBed.overrideComponent(ProductCardComponent, {
      remove: { imports: [ProductQuickViewModalComponent] },
      add: { imports: [QuickViewStubComponent] },
    });
    router = TestBed.inject(Router);
    spyOn(router, 'navigate').and.resolveTo(true);
    spyOn(router, 'navigateByUrl').and.resolveTo(true);
  });

  /**
   * `addOnTap`: la tienda en línea activa «tocar la tarjeta agrega»
   * (QUI-1309); la landing y la página de producto no.
   */
  async function render(
    product: EcommerceProduct,
    { addOnTap = true }: { addOnTap?: boolean } = {},
  ): Promise<HTMLElement> {
    fixture = TestBed.createComponent(ProductCardComponent);
    fixture.componentRef.setInput('product', product);
    fixture.componentRef.setInput('add_on_tap', addOnTap);
    fixture.detectChanges();
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  }

  function quickBtn(el: HTMLElement): HTMLButtonElement | null {
    return el.querySelector<HTMLButtonElement>('[data-testid="quick-cart-btn"]');
  }

  it('la píldora dice «Agregar a la orden» (texto y nombre accesible)', async () => {
    const el = await render(makeProduct());
    const btn = quickBtn(el)!;
    expect(btn.getAttribute('aria-label')).toBe('Agregar a la orden');
    expect(btn.querySelector('.quick-cart-label--full')!.textContent!.trim()).toBe(
      'Agregar a la orden',
    );
  });

  it('nunca dice «Agregar al carrito» (mismo texto en restaurante y comercio)', async () => {
    const el = await render(makeProduct());
    expect(el.textContent).not.toContain('Agregar al carrito');
  });

  it('mesa activa sin cuenta abierta (addProduct no agrega): no confirma ni notifica', async () => {
    isActive.set(true);
    isOpenTab.set(false);
    addProduct.and.returnValue(undefined);
    const el = await render(makeProduct());
    const emitted: EcommerceProduct[] = [];
    fixture.componentInstance.add_to_cart.subscribe((p) => emitted.push(p));

    quickBtn(el)!.click();
    await fixture.whenStable();

    expect(addProduct).toHaveBeenCalledOnceWith(7, 1);
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(emitted.length).toBe(0);
  });

  it('invitado sin mesa (carrito local, addProduct sin respuesta): confirma', async () => {
    addProduct.and.returnValue(undefined);
    const el = await render(makeProduct());

    quickBtn(el)!.click();
    await fixture.whenStable();

    expect(toastSuccess).toHaveBeenCalledWith('Se agregó Hamburguesa a la orden');
  });

  it('producto simple: tocar la píldora agrega, confirma y NO abre el detalle', async () => {
    const el = await render(makeProduct());
    const emitted: EcommerceProduct[] = [];
    fixture.componentInstance.add_to_cart.subscribe((p) => emitted.push(p));

    quickBtn(el)!.click();
    await fixture.whenStable();

    expect(addProduct).toHaveBeenCalledOnceWith(7, 1);
    expect(router.navigate).not.toHaveBeenCalled();
    expect(toastSuccess).toHaveBeenCalledWith('Se agregó Hamburguesa a la orden');
    expect(emitted.length).toBe(1);
  });

  it('con variantes: abre el selector en la tarjeta, no agrega ni navega', async () => {
    const el = await render(makeProduct({ variant_count: 3 }));
    expect(quickBtn(el)!.getAttribute('aria-haspopup')).toBe('dialog');
    expect(el.querySelector('.stub-selector')).toBeNull();

    quickBtn(el)!.click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(addProduct).not.toHaveBeenCalled();
    expect(router.navigate).not.toHaveBeenCalled();
    const selector = el.querySelector('.stub-selector');
    expect(selector).not.toBeNull();
    expect(selector!.textContent!.trim()).toBe('Agregar a la orden');
  });

  it('con adiciones (QUI-1277): abre el selector para elegirlas antes de agregar', async () => {
    hasOptions.and.returnValue(true);
    const el = await render(makeProduct());
    quickBtn(el)!.click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(addProduct).not.toHaveBeenCalled();
    expect(router.navigate).not.toHaveBeenCalled();
    expect(el.querySelector('.stub-selector')).not.toBeNull();
  });

  it('con varias presentaciones: abre el selector', async () => {
    const el = await render(makeProduct({ sale_unit_count: 2 } as Partial<EcommerceProduct>));
    quickBtn(el)!.click();
    fixture.detectChanges();
    expect(addProduct).not.toHaveBeenCalled();
    expect(el.querySelector('.stub-selector')).not.toBeNull();
  });

  it('tras agregar desde el selector: lo cierra y confirma', async () => {
    const el = await render(makeProduct({ variant_count: 2 }));
    quickBtn(el)!.click();
    fixture.detectChanges();

    fixture.componentInstance.onSelectorAdded();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(el.querySelector('.stub-selector')).toBeNull();
    expect(toastSuccess).toHaveBeenCalledWith('Se agregó Hamburguesa a la orden');
  });

  function cardHit(el: HTMLElement): HTMLButtonElement {
    return el.querySelector<HTMLButtonElement>('[data-testid="card-hit"]')!;
  }

  function eyeBtn(el: HTMLElement): HTMLAnchorElement {
    return el.querySelector<HTMLAnchorElement>('[data-testid="view-detail-btn"]')!;
  }

  /** Elemento que recibe un toque real en el centro de `target`. */
  function hitAt(target: Element): Element | null {
    target.scrollIntoView({ block: 'center' });
    const r = target.getBoundingClientRect();
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  }

  async function renderNarrow(product: EcommerceProduct): Promise<HTMLElement> {
    const el = await render(product);
    // Tarjeta de vitrina típica: cabe en la ventana de prueba.
    el.style.width = '220px';
    await fixture.whenStable();
    return el;
  }

  it('QUI-1309: tocar la tarjeta agrega igual que la píldora, confirma y NO abre el detalle', async () => {
    const el = await render(makeProduct());
    const emitted: EcommerceProduct[] = [];
    fixture.componentInstance.add_to_cart.subscribe((p) => emitted.push(p));

    cardHit(el).click();
    await fixture.whenStable();

    expect(addProduct).toHaveBeenCalledOnceWith(7, 1);
    expect(toastSuccess).toHaveBeenCalledWith('Se agregó Hamburguesa a la orden');
    expect(emitted.length).toBe(1);
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('QUI-1309: el botón de la tarjeta cubre nombre, precio e imagen (el toque real llega a él)', async () => {
    const el = await renderNarrow(makeProduct());
    const hit = cardHit(el);
    expect(hitAt(el.querySelector('.product-name')!)).toBe(hit);
    expect(hitAt(el.querySelector('.product-price .price')!)).toBe(hit);
    // Cubre la tarjeta entera (imagen incluida), no solo el texto.
    const card = el.querySelector('article.product-card')!.getBoundingClientRect();
    const box = hit.getBoundingClientRect();
    expect(Math.abs(box.width - card.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(box.height - card.height)).toBeLessThanOrEqual(2);
  });

  it('QUI-1309: el ojo y la píldora quedan por encima del botón de la tarjeta', async () => {
    const el = await renderNarrow(makeProduct());
    expect(eyeBtn(el).contains(hitAt(eyeBtn(el)))).toBeTrue();
    expect(quickBtn(el)!.contains(hitAt(quickBtn(el)!))).toBeTrue();
  });

  it('QUI-1309: con variantes, tocar la tarjeta abre el selector sin salir de la lista', async () => {
    const el = await render(makeProduct({ variant_count: 2, has_variants: true } as Partial<EcommerceProduct>));
    expect(cardHit(el).getAttribute('aria-haspopup')).toBe('dialog');

    cardHit(el).click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(el.querySelector('.stub-selector')).not.toBeNull();
    expect(addProduct).not.toHaveBeenCalled();
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('QUI-1309: con adiciones obligatorias, tocar la tarjeta abre el selector', async () => {
    hasOptions.and.returnValue(true);
    const el = await render(makeProduct());

    cardHit(el).click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(el.querySelector('.stub-selector')).not.toBeNull();
    expect(addProduct).not.toHaveBeenCalled();
  });

  it('QUI-1309: el ojo es un enlace al detalle completo y no agrega', async () => {
    const el = await render(makeProduct());
    const eye = eyeBtn(el);
    // Enlace real: abrir en otra pestaña y la pulsación larga siguen sirviendo.
    expect(eye.tagName).toBe('A');
    expect(eye.getAttribute('href')).toBe('/products/hamburguesa');
    expect(eye.getAttribute('aria-label')).toBe('Ver detalle de Hamburguesa');
    expect(eye.getAttribute('title')).toBe('Ver detalle');

    eye.click();
    await fixture.whenStable();

    const [target] = (router.navigateByUrl as jasmine.Spy).calls.mostRecent().args;
    expect(router.serializeUrl(target)).toBe('/products/hamburguesa');
    expect(addProduct).not.toHaveBeenCalled();
  });

  it('QUI-1309: un doble toque mientras se agrega no agrega dos veces', async () => {
    const pending = new Subject<{ success: boolean }>();
    addProduct.and.returnValue(pending.asObservable());
    const el = await render(makeProduct());

    cardHit(el).click();
    cardHit(el).click();
    quickBtn(el)!.click();
    expect(addProduct).toHaveBeenCalledTimes(1);
    expect(fixture.componentInstance.adding()).toBeTrue();

    pending.next({ success: true });
    pending.complete();
    await fixture.whenStable();
    expect(fixture.componentInstance.adding()).toBeFalse();
    expect(toastSuccess).toHaveBeenCalledTimes(1);

    // Terminado el agregado, un toque nuevo vuelve a agregar.
    addProduct.and.returnValue(of({ success: true }));
    cardHit(el).click();
    expect(addProduct).toHaveBeenCalledTimes(2);
  });

  it('QUI-1309: si el agregado falla, la tarjeta vuelve a quedar disponible', async () => {
    addProduct.and.returnValue(throwError(() => ({ status: 400, error: { message: 'Sin stock' } })));
    const el = await render(makeProduct());

    cardHit(el).click();
    await fixture.whenStable();

    expect(toastError).toHaveBeenCalled();
    expect(fixture.componentInstance.adding()).toBeFalse();
  });

  it('fuera de la tienda en línea (landing, página de producto): tocar la tarjeta abre el detalle, como antes', async () => {
    const el = await render(makeProduct(), { addOnTap: false });
    const hit = cardHit(el);
    expect(hit.getAttribute('aria-label')).toBe('Ver detalle de Hamburguesa');
    expect(hit.getAttribute('aria-haspopup')).toBeNull();
    // Sin ojo: la tarjeta entera ya es «ver detalle».
    expect(eyeBtn(el)).toBeNull();

    hit.click();
    await fixture.whenStable();

    expect(router.navigate).toHaveBeenCalledOnceWith(['/products', 'hamburguesa']);
    expect(addProduct).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('fuera de la tienda en línea, la píldora sigue agregando sin salir de la tarjeta', async () => {
    const el = await render(makeProduct(), { addOnTap: false });

    quickBtn(el)!.click();
    await fixture.whenStable();

    expect(addProduct).toHaveBeenCalledOnceWith(7, 1);
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('QUI-1309: la tarjeta es un botón nativo con nombre accesible (Enter y Espacio del navegador)', async () => {
    const el = await render(makeProduct());
    const hit = cardHit(el);
    expect(hit.tagName).toBe('BUTTON');
    expect(hit.type).toBe('button');
    expect(hit.tabIndex).toBe(0);
    expect(hit.getAttribute('aria-label')).toBe('Agregar a la orden: Hamburguesa');
    // Los controles no quedan anidados dentro del botón de la tarjeta.
    expect(hit.children.length).toBe(0);
  });

  it('QUI-1309: servicio con reserva: tocar la tarjeta va a la reserva como la píldora', async () => {
    const el = await render(
      makeProduct({ product_type: 'service', requires_booking: true } as Partial<EcommerceProduct>),
    );
    expect(cardHit(el).getAttribute('aria-label')).toBe('Agendar: Hamburguesa');
    cardHit(el).click();
    expect(router.navigate).toHaveBeenCalledWith(['/book', 7]);
    expect(addProduct).not.toHaveBeenCalled();
  });

  it('QUI-1309: producto agotado: la tarjeta no agrega y abre el detalle', async () => {
    const el = await render(makeProduct({ is_available: false, available_stock: 0 }));
    expect(cardHit(el).getAttribute('aria-label')).toBe('Ver detalle de Hamburguesa');

    cardHit(el).click();

    expect(addProduct).not.toHaveBeenCalled();
    expect(router.navigate).toHaveBeenCalledWith(['/products', 'hamburguesa']);
  });

  it('QUI-1309: mesa por QR sin compra en línea: la tarjeta abre el detalle, no agrega', async () => {
    isActive.set(true);
    hideDineInPurchase.set(true);
    const el = await render(makeProduct());
    expect(quickBtn(el)).toBeNull();

    cardHit(el).click();

    expect(addProduct).not.toHaveBeenCalled();
    expect(router.navigate).toHaveBeenCalledWith(['/products', 'hamburguesa']);
  });

  it('QUI-1309: cuenta de mesa por QR: tocar la tarjeta abre el detalle y no envía el plato; la píldora sí lo agrega', async () => {
    isOpenTab.set(true);
    isActive.set(true);
    const el = await render(makeProduct());
    expect(cardHit(el).getAttribute('aria-label')).toBe('Ver detalle de Hamburguesa');

    cardHit(el).click();

    expect(addProduct).not.toHaveBeenCalled();
    expect(router.navigate).toHaveBeenCalledOnceWith(['/products', 'hamburguesa']);

    // Agregar sigue siendo explícito con «Agregar a mi cuenta».
    quickBtn(el)!.click();
    await fixture.whenStable();
    expect(addProduct).toHaveBeenCalledOnceWith(7, 1);
  });

  it('QUI-1309: cuenta de mesa por QR con adiciones: la tarjeta abre el detalle, no el selector', async () => {
    isOpenTab.set(true);
    isActive.set(true);
    hasOptions.and.returnValue(true);
    const el = await render(makeProduct());
    expect(cardHit(el).getAttribute('aria-haspopup')).toBeNull();

    cardHit(el).click();

    expect(fixture.componentInstance.selectorOpen()).toBeFalse();
    expect(addProduct).not.toHaveBeenCalled();
    expect(router.navigate).toHaveBeenCalledOnceWith(['/products', 'hamburguesa']);
  });

  it('producto agotado: no hay botón para agregar', async () => {
    const el = await render(makeProduct({ is_available: false, available_stock: 0 }));
    expect(quickBtn(el)).toBeNull();
  });

  it('plato fuera de horario: no hay botón para agregar', async () => {
    const el = await render(makeProduct({ is_available_now: false } as Partial<EcommerceProduct>));
    expect(quickBtn(el)).toBeNull();
  });

  it('servicio con reserva: se mantiene «Agendar» y va a la reserva', async () => {
    const el = await render(
      makeProduct({ product_type: 'service', requires_booking: true } as Partial<EcommerceProduct>),
    );
    const btn = quickBtn(el)!;
    expect(btn.getAttribute('aria-label')).toBe('Agendar');
    btn.click();
    expect(router.navigate).toHaveBeenCalledWith(['/book', 7]);
    expect(addProduct).not.toHaveBeenCalled();
  });

  it('si el servidor rechaza el agregado directo: avisa el error y no confirma', async () => {
    addProduct.and.returnValue(throwError(() => ({ status: 400, error: { message: 'Sin stock' } })));
    const el = await render(makeProduct());

    quickBtn(el)!.click();
    await fixture.whenStable();

    expect(toastError).toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('cuenta de mesa por QR con adiciones: no muestra el contador (la cantidad va en el selector)', async () => {
    isOpenTab.set(true);
    hasOptions.and.returnValue(true);
    const el = await render(makeProduct());
    expect(el.querySelector('.open-tab-qty')).toBeNull();
    expect(quickBtn(el)).not.toBeNull();
  });

  it('cuenta de mesa por QR: la píldora dice «Agregar a mi cuenta» y no tapa el contador', async () => {
    isOpenTab.set(true);
    const el = await render(makeProduct());
    const btn = quickBtn(el)!;
    expect(btn.getAttribute('aria-label')).toBe('Agregar a mi cuenta');
    // Texto visible de la píldora: el completo, nunca «Agregar» a secas.
    expect(btn.querySelector('.quick-cart-label--full')!.textContent!.trim()).toBe(
      'Agregar a mi cuenta',
    );
    expect(btn.textContent!.trim()).toBe('Agregar a mi cuenta');
    // El contador sube sobre la fila de la píldora.
    const qty = el.querySelector('.open-tab-qty') as HTMLElement;
    expect(qty.classList).toContain('open-tab-qty--above-pill');
    expect(qty.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      btn.getBoundingClientRect().top + 1,
    );

    btn.click();
    await fixture.whenStable();
    expect(addProduct).toHaveBeenCalledOnceWith(7, 1);
    // El aviso de la mesa lo da `cartService.addProduct`.
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('computador: con foco en la tarjeta la píldora muestra el texto', async () => {
    const el = await render(makeProduct());
    // TestBed monta la tarjeta en el documento: el foco dispara :focus-within.
    const btn = quickBtn(el)!;
    const full = btn.querySelector('.quick-cart-label--full') as HTMLElement;
    expect(getComputedStyle(full).opacity).toBe('0');

    btn.focus();
    await new Promise((r) => setTimeout(r, 350));
    expect(Number(getComputedStyle(full).opacity)).toBe(1);
    expect(parseFloat(getComputedStyle(full).maxWidth)).toBeGreaterThan(0);
  });

  it('la píldora expandida no tapa «N variantes»: la etiqueta se desvanece mientras tanto', async () => {
    const el = await render(makeProduct({ variant_count: 3, has_variants: true } as Partial<EcommerceProduct>));
    const badge = el.querySelector('.variant-badge') as HTMLElement;
    expect(badge.textContent).toContain('3 variantes');
    expect(Number(getComputedStyle(badge).opacity)).toBe(1);

    quickBtn(el)!.focus();
    await new Promise((r) => setTimeout(r, 350));
    expect(Number(getComputedStyle(badge).opacity)).toBe(0);

    quickBtn(el)!.blur();
    await new Promise((r) => setTimeout(r, 350));
    expect(Number(getComputedStyle(badge).opacity)).toBe(1);

    // Celular: igual cuando la tarjeta está en el foco de la pantalla.
    const css = Array.from(document.querySelectorAll('style'))
      .map((s) => s.textContent ?? '')
      .join('\n');
    expect(css).toMatch(/is-view-focus[^{]*variant-badge[^{]*\{\s*opacity:\s*0/);
  });

  it('celular: la píldora usa letra y relleno compactos para caber en tarjetas angostas', () => {
    TestBed.createComponent(ProductCardComponent);
    // Reglas de la píldora dentro de la media query táctil (CSSOM).
    const touchPill: CSSStyleRule[] = [];
    for (const sheet of Array.from(document.styleSheets)) {
      for (const rule of Array.from(sheet.cssRules)) {
        if (!(rule instanceof CSSMediaRule) || !rule.conditionText.includes('hover: none')) continue;
        for (const inner of Array.from(rule.cssRules)) {
          if (inner instanceof CSSStyleRule && /^\.quick-cart-btn\[/.test(inner.selectorText)) {
            touchPill.push(inner);
          }
        }
      }
    }
    const compact = touchPill.find((r) => r.style.fontSize !== '');
    expect(compact).withContext('regla táctil con letra compacta').toBeDefined();
    // La escala de interfaz (QUI-1229) puede envolver el rem en calc(...).
    expect(compact!.style.fontSize).toContain('0.6875rem');
    expect(compact!.style.padding || compact!.cssText).toContain('8px');
  });

  it('celular: la píldora se expande cuando la tarjeta está en el foco (clase is-view-focus)', async () => {
    const el = await render(makeProduct());
    const css = Array.from(document.querySelectorAll('style'))
      .map((s) => s.textContent ?? '')
      .join('\n');
    // Táctil se detecta por capacidad, no por ancho de pantalla.
    expect(css).toMatch(/@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)/);
    expect(css).toMatch(/is-view-focus[^{]*quick-cart-label--full/);
    // Sin animación: la píldora visible directo en celular.
    expect(css).toMatch(/prefers-reduced-motion:\s*reduce\)\s*and\s*\(hover:\s*none\)/);
    // La tarjeta lleva la directiva del foco de pantalla.
    expect(el.querySelector('article.product-card')!.hasAttribute('appviewfocus')).toBeTrue();
  });
});
