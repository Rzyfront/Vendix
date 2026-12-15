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
    expect(text(el().querySelector('.cs-total'))).toBe('Subtotal $5000');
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

  it('mientras recotiza el envío no deja tocar «Ir a pagar» dos veces', async () => {
    await render({ continuing: true });
    expect(all('.cs-btn')[1].disabled).toBeTrue();
    expect(text(all('.cs-btn')[1])).toContain('Calculando tu envío');
  });
});
