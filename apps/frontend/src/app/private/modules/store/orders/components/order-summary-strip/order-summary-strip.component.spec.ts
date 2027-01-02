import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import type { OrderPaymentSeal } from '../../../payment-center/interfaces/payment-center.interface';
import type { OrderPaymentStatus } from '../../utils/order-payment-status.util';
import { OrderSummaryItem, OrderSummaryStripComponent } from './order-summary-strip.component';

/** QUI-1551 — como tendero en celular, quiero el resumen en una fila (Opción A) y abrir el detalle al tocarlo. */
describe('OrderSummaryStripComponent', () => {
  const items: OrderSummaryItem[] = [
    { id: 'channel', icon: 'message-circle', label: 'Canal', shortLabel: 'Canal', value: 'WhatsApp' },
    { id: 'delivery', icon: 'truck', label: 'Entrega', shortLabel: 'Entrega', value: 'Domicilio', editable: true },
    { id: 'production', icon: 'flame', label: 'Producción', shortLabel: 'Prod.', value: 'En producción', tone: 'warning', badges: [{ text: 'En producción', variant: 'warning' }] },
    { id: 'table', icon: 'utensils', label: 'Mesa', shortLabel: 'Mesa', value: 'Mesa 4 (Salón)', tone: 'warning', count: '4' },
    { id: 'credit', icon: 'credit-card', label: 'Crédito', shortLabel: 'Créd.', value: 'Cuotas · 1 vencida', tone: 'error', badges: [{ text: 'Crédito · Cuotas', variant: 'primary' }, { text: '1 vencida', variant: 'error' }] },
    { id: 'forced', icon: 'triangle-alert', label: 'Estado forzado', shortLabel: 'Forz.', value: 'Completada a mano', tone: 'warning', badges: [{ text: 'Estado forzado', variant: 'warning' }], hint: 'Completada a mano' },
  ];
  const fraud: OrderPaymentSeal = {
    order_id: 1, status: 'possible_fraud', payment_ref: 'order_payment:5', score: 45, alert: null, validated_at: null,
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

  it('celular Opción A: fichas con icono y etiqueta corta + estado; al tocar abre y cierra el detalle', async () => {
    const { fixture, el, get, text } = await render();
    const bar = get<HTMLButtonElement>('order-strip-compact')!;
    expect(bar.querySelectorAll('[data-icon]').length).toBe(items.length);
    const tileLabels = [...bar.querySelectorAll('[data-testid="order-strip-tile-label"]')].map((node) => node.textContent?.trim());
    expect(tileLabels).toEqual(['Canal', 'Entrega', 'Prod.', 'Mesa', 'Créd.', 'Forz.']);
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

  it('posible estafa: barra en rojo fuerte, puntaje en móvil y escritorio, sello rojo y CTA al análisis (nunca AI Business)', async () => {
    const { fixture, get, text } = await render({ seal: fraud });
    expect(get('order-summary-strip')!.className).toContain('border-red-700');
    expect(get('order-strip-fraud-bar')!.className).toContain('bg-red-600');
    expect(text('order-strip-compact-status')).toBe('Posible estafa 45/100');
    expect(text('order-payment-status')).toBe('Posible estafa 45/100');
    expect(get('order-strip-compact')!.getAttribute('aria-label')).toContain('Posible estafa, 45/100');
    expect(get('order-strip-seal')!.querySelector('[data-testid="order-payment-seal"]')!.className).toContain('text-red-700');

    get('order-strip-compact')!.click();
    await fixture.whenStable();
    expect(text('order-strip-detail')).toContain('Puntaje 45/100');
    expect(text('order-strip-fraud-help')).toContain('no coincide con la cuenta bancaria');
    expect(text('order-strip-fraud-cta')).toContain('Ver el análisis del pago');
    expect(text('order-strip-fraud-cta')).toContain('Validador de pagos');
    expect(get('order-strip-fraud-cta')!.getAttribute('href')).toBe('/admin/payments/detail/order_payment:5');
    expect(get('order-strip-help')).toBeNull();
    expect(get('order-strip-activate')).toBeNull();
  });

  it('posible estafa sin puntaje o comprobante repetido: muestra el motivo y respeta permiso de Pagos', async () => {
    const { fixture, get, text } = await render({
      seal: { ...fraud, score: 100, alert: 'reused' },
      canView: false,
    });
    expect(text('order-strip-compact-status')).toBe('Posible estafa Repetido');
    expect(text('order-payment-status')).toBe('Posible estafa Repetido');

    get('order-strip-compact')!.click();
    await fixture.whenStable();
    expect(text('order-strip-fraud-help')).toContain('ya fue usado');
    expect(get('order-strip-fraud-cta')).toBeNull();
    expect(get('order-strip-activate')).toBeNull();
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
