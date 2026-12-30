import { NO_ERRORS_SCHEMA } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { OrderCouponSectionComponent } from './order-coupon-section.component';

/** QUI-1520 — en el detalle de la orden el cupón es una línea que se abre al tocarla. */
describe('OrderCouponSectionComponent — contraído', () => {
  async function render(inputs: Record<string, unknown>) {
    TestBed.overrideComponent(OrderCouponSectionComponent, { set: { imports: [], schemas: [NO_ERRORS_SCHEMA] } });
    const fixture = TestBed.createComponent(OrderCouponSectionComponent);
    for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    return {
      fixture,
      el,
      toggle: () => el.querySelector<HTMLButtonElement>('[data-testid="order-coupon-toggle"]'),
      field: () => el.querySelector('input'),
    };
  }

  it('arranca en una línea con «Ninguno» y se abre y cierra al tocarla', async () => {
    const { fixture, toggle, field } = await render({ order: { id: 1 }, collapsible: true });
    expect(toggle()!.textContent).toContain('Ninguno');
    expect(toggle()!.getAttribute('aria-expanded')).toBe('false');
    expect(field()).toBeNull();

    toggle()!.click();
    await fixture.whenStable();
    expect(toggle()!.getAttribute('aria-expanded')).toBe('true');
    expect(field()).not.toBeNull();

    toggle()!.click();
    await fixture.whenStable();
    expect(field()).toBeNull();
  });

  it('un código rechazado la abre con el motivo, y se puede contraer', async () => {
    const { fixture, el, toggle, field } = await render({ order: { id: 1 }, collapsible: true, errorMessage: 'Cupón vencido' });
    expect(field()).not.toBeNull();
    expect(el.textContent).toContain('Cupón vencido');

    toggle()!.click();
    await fixture.whenStable();
    expect(field()).toBeNull();
    expect(el.textContent).toContain('Cupón vencido');
  });

  it('en el cobro sigue abierta como siempre', async () => {
    const { toggle, field } = await render({ order: { id: 1 } });
    expect(toggle()).toBeNull();
    expect(field()).not.toBeNull();
  });
});
