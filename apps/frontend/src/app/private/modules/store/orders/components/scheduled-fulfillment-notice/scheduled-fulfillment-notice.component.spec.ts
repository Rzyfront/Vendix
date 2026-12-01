import { TestBed } from '@angular/core/testing';
import { ScheduledFulfillmentNoticeComponent } from './scheduled-fulfillment-notice.component';
import type { OrderScheduledFulfillment } from '../../interfaces/order.interface';

/**
 * Como cajero en el detalle de un pedido programado, quiero ver arriba de los
 * artículos «Programado para el jue 4 dic, 10:00 a. m.» (hora de la tienda) y
 * su estado, para preparar y entregar a tiempo. Sin programación no hay aviso.
 */
describe('ScheduledFulfillmentNoticeComponent', () => {
  const TZ = 'America/Bogota';

  const render = (schedule: OrderScheduledFulfillment | null) => {
    const fixture = TestBed.createComponent(ScheduledFulfillmentNoticeComponent);
    fixture.componentRef.setInput('schedule', schedule);
    fixture.componentRef.setInput('timezone', TZ);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  };

  beforeEach(() => {
    TestBed.configureTestingModule({ imports: [ScheduledFulfillmentNoticeComponent] });
  });

  it('con programación: fecha y hora en la zona de la tienda, ventana y estado', () => {
    // 15:00 UTC = 10:00 a. m. en Bogotá (UTC-5), jueves 4 de diciembre de 2025.
    const el = render({
      id: 31,
      status: 'scheduled',
      scheduled_start: '2025-12-04T15:00:00.000Z',
      scheduled_end: '2025-12-04T16:00:00.000Z',
      fulfillment_type: 'pickup',
    });

    const notice = el.querySelector('[data-testid="scheduled-fulfillment-notice"]');
    expect(notice).not.toBeNull();
    const title = el
      .querySelector('[data-testid="scheduled-fulfillment-title"]')!
      .textContent!.trim();
    expect(title).toMatch(/^Programado para el jue 4 dic, 10:00\sa\.\sm\.$/);
    expect(notice!.textContent).toContain('Recogida en tienda');
    expect(notice!.textContent).toMatch(/10:00\sa\.\sm\.\s–\s11:00\sa\.\sm\./);
    expect(
      el.querySelector('[data-testid="scheduled-fulfillment-status"]')!.textContent!.trim(),
    ).toBe('Programada');
  });

  it('cerrado: fondo de superficie y detalle legible (no bg-muted ni text-text-secondary)', () => {
    const el = render({
      id: 32,
      status: 'delivered',
      scheduled_start: '2025-12-04T15:00:00.000Z',
      scheduled_end: null,
      fulfillment_type: 'delivery',
    } as OrderScheduledFulfillment);

    const notice = el.querySelector('[data-testid="scheduled-fulfillment-notice"]')!;
    expect(notice.classList).toContain('bg-surface-secondary');
    expect(notice.classList).not.toContain('bg-muted');
    const detail = el.querySelector('[data-testid="scheduled-fulfillment-detail"]')!;
    expect(detail.classList).toContain('text-text-primary/80');
    expect(detail.classList).not.toContain('text-text-secondary');
  });

  it('sin programación no pinta nada', () => {
    const el = render(null);

    expect(el.querySelector('[data-testid="scheduled-fulfillment-notice"]')).toBeNull();
  });
});
