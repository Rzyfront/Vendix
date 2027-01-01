import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import type { OrderPaymentSeal } from '../../../payment-center/interfaces/payment-center.interface';
import type { OrderPaymentStatus } from '../../utils/order-payment-status.util';
import { OrderSummaryItem, OrderSummaryStripComponent } from './order-summary-strip.component';

/** QUI-1551 — como tendero en celular, quiero el resumen en una fila y abrir el detalle al tocarlo. */
describe('OrderSummaryStripComponent', () => {
  const items: OrderSummaryItem[] = [
    { id: 'channel', icon: 'message-circle', label: 'Canal', value: 'WhatsApp' },
    { id: 'delivery', icon: 'truck', label: 'Entrega', value: 'Domicilio', editable: true },
    { id: 'production', icon: 'flame', label: 'Producción', value: 'En producción', tone: 'warning', badges: [{ text: 'En producción', variant: 'warning' }] },
    { id: 'table', icon: 'utensils', label: 'Mesa', value: 'Mesa 4 (Salón)', tone: 'warning', count: '4' },
    { id: 'credit', icon: 'credit-card', label: 'Crédito', value: 'Cuotas · 1 vencida', tone: 'error', badges: [{ text: 'Crédito · Cuotas', variant: 'primary' }, { text: '1 vencida', variant: 'error' }] },
    { id: 'forced', icon: 'triangle-alert', label: 'Estado forzado', value: 'Completada a mano', tone: 'warning', badges: [{ text: 'Estado forzado', variant: 'warning' }], hint: 'Completada a mano' },
  ];
  const fraud: OrderPaymentSeal = {
    order_id: 1, status: 'possible_fraud', payment_ref: 'p-5', score: 45, alert: null, validated_at: null,
  };
  const unvalidated: OrderPaymentStatus = { kind: 'paid', note: 'unvalidated' };

  async function render(
    { status = unvalidated, seal = null, canView = true }:
      { status?: OrderPaymentStatus | null; seal?: OrderPaymentSeal | null; canView?: boolean } = {},
  ) {
    TestBed.configureTestingModule({
      imports: [OrderSummaryStripComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: AuthFacade, useValue: { hasPermission: () => canView } },
      ],
    });
    const fixture = TestBed.createComponent(OrderSummaryStripComponent);
    fixture.componentRef.setInput('items', items);
    fixture.componentRef.setInput('status', status);
    fixture.componentRef.setInput('seal', seal);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const get = <T extends HTMLElement>(id: string) => el.querySelector<T>(`[data-testid="${id}"]`);
    const text = (id: string) => (get(id)?.textContent ?? '').replace(/\s+/g, ' ').trim();
    return { fixture, el, get, text };
  }

  it('celular: todos los iconos y el estado en la barra; al tocarla se abre y se cierra el detalle', async () => {
    const { fixture, el, get, text } = await render();
    const bar = get<HTMLButtonElement>('order-strip-compact')!;
    expect(bar.querySelectorAll('[data-icon]').length).toBe(items.length);
    expect(text('order-strip-compact-status')).toBe('Pagado · No validado');
    expect(bar.getAttribute('aria-label')).toContain('Entrega: Domicilio');
    expect(bar.getAttribute('aria-label')).toContain('Pago: Pagado, No validado');
    expect(get('order-strip-detail')).toBeNull();

    bar.click();
    await fixture.whenStable();
    expect(bar.getAttribute('aria-expanded')).toBe('true');
    for (const item of items) expect(text('order-strip-detail')).toContain(item.value);
    expect(text('order-strip-help')).toContain('no se ha validado con la cuenta bancaria');
    expect(text('order-strip-activate')).toContain('Requiere plan AI Business');
    expect(get('order-strip-activate')!.getAttribute('href')).toBe('/admin/payments/assistant');

    bar.click();
    await fixture.whenStable();
    expect(el.querySelector('[data-testid="order-strip-detail"]')).toBeNull();
  });

  it('celular: la posible estafa se ve sin abrir el detalle, y la barra conserva el color del pago', async () => {
    const { fixture, get, text } = await render({ seal: fraud });
    expect(text('order-strip-compact-status')).toBe('Pagado · Posible estafa');
    expect(get('order-summary-strip')!.className).toContain('bg-info/10');
    get('order-strip-compact')!.click();
    await fixture.whenStable();
    expect(text('order-strip-detail')).toContain('Puntaje 45/100');
  });

  it('sin acceso a Pagos explica, pero no ofrece activar; anulada no dice estado', async () => {
    const { fixture, get, text } = await render({ canView: false });
    get('order-strip-compact')!.click();
    await fixture.whenStable();
    expect(text('order-strip-help')).toContain('no se ha validado');
    expect(get('order-strip-activate')).toBeNull();

    fixture.componentRef.setInput('status', null);
    await fixture.whenStable();
    expect(get('order-strip-compact-status')).toBeNull();
    expect(get('order-summary-strip')!.className).toContain('bg-surface');
  });

  it('la entrega se edita desde la barra', async () => {
    const { fixture, get } = await render();
    let edits = 0;
    fixture.componentInstance.editDelivery.subscribe(() => edits++);
    get('order-strip-delivery')!.click();
    expect(edits).toBe(1);
  });
});
