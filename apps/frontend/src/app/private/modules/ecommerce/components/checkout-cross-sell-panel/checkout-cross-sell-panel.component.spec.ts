import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { EcommerceProduct } from '../../services/catalog.service';
import { CheckoutCrossSellPanelComponent } from './checkout-cross-sell-panel.component';

const product = (over: Partial<EcommerceProduct>): EcommerceProduct =>
  ({ id: 1, name: 'Tampico', image_url: null, final_price: 900, ...over }) as EcommerceProduct;

describe('CheckoutCrossSellPanelComponent', () => {
  let fixture: ComponentFixture<CheckoutCrossSellPanelComponent>;

  const render = async (inputs: Record<string, unknown> = {}) => {
    TestBed.configureTestingModule({
      imports: [CheckoutCrossSellPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: {
            currencyCode: signal('COP'),
            currencySymbol: signal('$'),
            currencyDecimals: signal(0),
            format: (v: number) => `$${v}`,
            loadCurrency: () => undefined,
          },
        },
      ],
    });
    fixture = TestBed.createComponent(CheckoutCrossSellPanelComponent);
    const all = {
      isOpen: true,
      title: '¿Se te olvidó algo?',
      products: [product({}), product({ id: 2, name: 'Leche' })],
      subtotal: 5000,
      ...inputs,
    };
    for (const [k, v] of Object.entries(all)) fixture.componentRef.setInput(k, v);
    await fixture.whenStable();
  };

  const el = () => fixture.nativeElement as HTMLElement;
  const all = (selector: string) => Array.from(el().querySelectorAll<HTMLButtonElement>(selector));
  const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

  it('el pie muestra subtotal, «Volver» e «Ir a pagar» en la misma línea y del mismo tamaño', async () => {
    await render();
    expect(text(el().querySelector('.cs-total__label'))).toBe('Subtotal');
    expect(text(el().querySelector('.cs-total__value'))).toBe('$5000');
    const [back, pay] = all('.cs-btn').map((b) => b.getBoundingClientRect());
    expect(all('.cs-btn').map(text)).toEqual(['Volver', 'Ir a pagar']);
    expect(Math.abs(back.width - pay.width)).toBeLessThan(1);
    expect(back.height).toBe(pay.height);
    expect(back.top).toBe(pay.top);
  });

  it('agregar emite el producto; «Ir a pagar» continúa y «Volver» solo cierra', async () => {
    await render();
    const add = jasmine.createSpy('add');
    const next = jasmine.createSpy('continue');
    fixture.componentInstance.add.subscribe(add);
    fixture.componentInstance.continue.subscribe(next);
    all('.cs-add')[1].click();
    expect(add).toHaveBeenCalledOnceWith(jasmine.objectContaining({ id: 2 }));
    all('.cs-btn')[1].click();
    expect(next).toHaveBeenCalledTimes(1);
    all('.cs-btn')[0].click();
    expect(fixture.componentInstance.isOpen()).toBeFalse();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('lo agregado queda marcado, no se puede repetir y se celebra', async () => {
    await render({ addedIds: [1] });
    expect(text(all('.cs-add')[0])).toBe('Agregado');
    expect(all('.cs-add')[0].disabled).toBeTrue();
    expect(all('.cs-add')[1].disabled).toBeFalse();
    expect(text(el().querySelector('.cs-cheer'))).toContain('Ya va en tu pedido');
  });

  it('solo muestra rebaja cuando el precio de verdad bajó', async () => {
    await render({
      products: [
        product({ final_price: 800, regular_final_price: 1000 }),
        product({ id: 2, final_price: 800, regular_final_price: 800 }),
        product({ id: 3, final_price: 800 }),
      ],
    });
    expect(all('.cs-off').map(text)).toEqual(['-20%']);
    expect(all('.cs-price__before').length).toBe(1);
  });

  it('con promoción activa muestra el precio que cobra el carrito', async () => {
    await render({
      products: [
        product({
          final_price: 1000,
          active_promotion: { promotional_price: 750 } as EcommerceProduct['active_promotion'],
        }),
      ],
    });
    expect(text(el().querySelector('.cs-price__now'))).toBe('$750');
    expect(text(el().querySelector('.cs-price__before'))).toBe('$1000');
    expect(text(el().querySelector('.cs-off'))).toBe('-25%');
  });

  it('con compra mínima sin cumplir no promete la rebaja', async () => {
    const active_promotion = {
      promotional_price: 750,
      min_purchase_amount: 50000,
    } as EcommerceProduct['active_promotion'];
    await render({ subtotal: 20000, products: [product({ final_price: 1000, active_promotion })] });
    expect(text(el().querySelector('.cs-price__now'))).toBe('$1000');
    expect(el().querySelector('.cs-off')).toBeNull();
    fixture.componentRef.setInput('subtotal', 50000);
    await fixture.whenStable();
    expect(text(el().querySelector('.cs-price__now'))).toBe('$750');
  });

  it('con un color medio de la tienda (naranja) la letra del botón es oscura', async () => {
    const root = document.documentElement.style;
    const ink = () => getComputedStyle(el().querySelector('.cs-btn--pay')!).color;
    try {
      root.setProperty('--color-primary', '#1e3a8a');
      await render();
      const onDark = ink();
      root.setProperty('--color-primary', '#f97316');
      expect(ink()).not.toBe(onDark);
    } finally {
      root.removeProperty('--color-primary');
    }
  });

  it('usa los colores de la tienda, sin colores fijos', async () => {
    const root = document.documentElement.style;
    const vars = { '--color-primary': '#7c3aed', '--color-secondary': '#0f766e' };
    Object.entries(vars).forEach(([key, value]) => root.setProperty(key, value));
    try {
      await render({ products: [product({ final_price: 800, regular_final_price: 1000 })] });
      const bg = (selector: string) => getComputedStyle(el().querySelector(selector)!).backgroundColor;
      expect(bg('.cs-btn:last-child')).toBe('rgb(124, 58, 237)');
      expect(bg('.cs-off')).toBe('rgb(15, 118, 110)');
    } finally {
      Object.keys(vars).forEach((key) => root.removeProperty(key));
    }
  });

  it('mientras recotiza el envío no deja tocar «Ir a pagar» dos veces', async () => {
    await render({ continuing: true });
    expect(all('.cs-btn')[1].disabled).toBeTrue();
    expect(text(all('.cs-btn')[1])).toContain('Calculando tu envío');
  });
});
