import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../../shared/components';
import type { FulfillmentDay } from '../../interfaces/scheduled-order.interface';
import { ScheduledOrdersApiService } from '../../services/scheduled-orders-api.service';
import { ScheduleExistingOrderModalComponent } from './schedule-existing-order-modal.component';

/**
 * QUI-1012 — «Programar entrega» desde el detalle de una orden vendida sin
 * programación: mismas franjas y cupos que el POS, y guarda con la nota.
 */
describe('ScheduleExistingOrderModalComponent (QUI-1012)', () => {
  const DAYS: FulfillmentDay[] = [
    {
      date: '2026-12-07',
      day_of_week: 1,
      blocked_reason: null,
      exception_reason: null,
      day_capacity: null,
      day_taken: 0,
      slots: [
        {
          start: '2026-12-07T20:00:00.000Z',
          end: '2026-12-07T21:00:00.000Z',
          local_start: '15:00',
          local_end: '16:00',
          capacity: 2,
          taken: 2,
          available: false,
          blocked_reason: 'slot_full',
        },
        {
          start: '2026-12-07T21:00:00.000Z',
          end: '2026-12-07T22:00:00.000Z',
          local_start: '16:00',
          local_end: '17:00',
          capacity: 2,
          taken: 0,
          available: true,
          blocked_reason: null,
        },
      ],
    },
  ];

  function setup(
    opts: { deliveryType?: string; saveError?: boolean; saleClosed?: boolean; kitchenActive?: boolean } = {},
  ) {
    const api = {
      getAvailability: jasmine.createSpy('getAvailability').and.returnValue(of(DAYS)),
      scheduleExistingOrder: jasmine
        .createSpy('scheduleExistingOrder')
        .and.returnValue(opts.saveError ? throwError(() => ({ error: { message: 'No hay cupo en esa franja. Elige otra hora.' } })) : of({})),
    };
    const toast = { success: jasmine.createSpy('success'), error: jasmine.createSpy('error') };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: ScheduledOrdersApiService, useValue: api },
        {
          provide: StoreSettingsFacade,
          useValue: {
            timezone: () => 'America/Bogota',
            settings: () => ({ scheduled_orders: { enabled: true, max_days_ahead: 7 } }),
          },
        },
        { provide: ToastService, useValue: toast },
      ],
    });
    TestBed.overrideComponent(ScheduleExistingOrderModalComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(ScheduleExistingOrderModalComponent);
    fixture.componentRef.setInput('orderId', 60);
    fixture.componentRef.setInput('orderNumber', 'ORD-60');
    fixture.componentRef.setInput('deliveryType', opts.deliveryType ?? 'direct_delivery');
    if (opts.saleClosed !== undefined) fixture.componentRef.setInput('saleClosed', opts.saleClosed);
    if (opts.kitchenActive !== undefined) fixture.componentRef.setInput('kitchenActive', opts.kitchenActive);
    fixture.detectChanges();
    return { fixture, cmp: fixture.componentInstance, el: fixture.nativeElement as HTMLElement, api, toast };
  }

  it('lee la disponibilidad de la tienda y abre en el primer día con cupo', () => {
    const { cmp, api } = setup();
    expect(api.getAvailability).toHaveBeenCalledTimes(1);
    expect(cmp.selectedDate()).toBe('2026-12-07');
  });

  it('la franja sin cupo no se puede elegir y lo explica', () => {
    const { el } = setup();
    const buttons = Array.from(el.querySelectorAll('button')).filter((b) => b.textContent?.includes('15:00'));
    expect(buttons.length).toBe(1);
    expect(buttons[0].disabled).toBeTrue();
    expect(buttons[0].textContent).toContain('Sin cupo');
  });

  it('la franja con cupo dice cuántos quedan, como el selector del POS', () => {
    const { cmp } = setup();
    const slot = DAYS[0].slots[1];
    expect(cmp.slotHint(slot)).toBe('Quedan 2 cupos');
    expect(cmp.slotHint({ ...slot, taken: 1 })).toBe('Queda 1 cupo');
  });

  it('muestra el tipo de entrega según el método de envío de la orden', () => {
    expect(setup().el.querySelector('[data-testid="schedule-existing-fulfillment-type"]')?.textContent).toContain(
      'Recoge en la tienda',
    );
    TestBed.resetTestingModule();
    expect(
      setup({ deliveryType: 'home_delivery' }).el.querySelector('[data-testid="schedule-existing-fulfillment-type"]')
        ?.textContent,
    ).toContain('Entrega a domicilio');
  });

  it('venta de contado cerrada: explica que se reabre y se finaliza al entregarla sin volver a costear', () => {
    expect(setup().el.querySelector('[data-testid="schedule-existing-closed-notice"]')).toBeNull();
    TestBed.resetTestingModule();
    const notice = setup({ saleClosed: true }).el.querySelector('[data-testid="schedule-existing-closed-notice"]');
    const text = notice?.textContent?.replace(/\s+/g, ' ') ?? '';
    expect(text).toContain('se reabre y se finaliza al entregarla');
    expect(text).toContain('no se vuelve a descontar ni a costear');
    expect(text).not.toContain('sigue cerrada');
  });

  it('platos en la pantalla de cocina: avisa que programar no los retira', () => {
    expect(setup().el.querySelector('[data-testid="schedule-existing-kitchen-notice"]')).toBeNull();
    TestBed.resetTestingModule();
    const notice = setup({ kitchenActive: true }).el.querySelector('[data-testid="schedule-existing-kitchen-notice"]');
    expect(notice?.textContent?.replace(/\s+/g, ' ')).toContain('Hay platos de esta orden en la pantalla de cocina');
  });

  it('guarda la franja elegida con la nota y avisa al detalle', () => {
    const { cmp, api, toast } = setup();
    const scheduled = jasmine.createSpy('scheduled');
    cmp.scheduled.subscribe(scheduled);
    cmp.selectedSlot.set(DAYS[0].slots[1]);
    cmp.notes.set('  Recoge la hermana  ');
    cmp.save();
    expect(api.scheduleExistingOrder).toHaveBeenCalledWith(60, {
      start: '2026-12-07T21:00:00.000Z',
      end: '2026-12-07T22:00:00.000Z',
      notes: 'Recoge la hermana',
    });
    expect(toast.success).toHaveBeenCalledWith('Entrega programada');
    expect(scheduled).toHaveBeenCalledTimes(1);
  });

  it('sin franja elegida no guarda', () => {
    const { cmp, api } = setup();
    cmp.save();
    expect(api.scheduleExistingOrder).not.toHaveBeenCalled();
  });

  it('si el servidor rechaza (cupo tomado), muestra el motivo y no cierra', () => {
    const { cmp, toast } = setup({ saveError: true });
    const scheduled = jasmine.createSpy('scheduled');
    cmp.scheduled.subscribe(scheduled);
    cmp.selectedSlot.set(DAYS[0].slots[1]);
    cmp.save();
    expect(toast.error).toHaveBeenCalled();
    expect(scheduled).not.toHaveBeenCalled();
    expect(cmp.saving()).toBeFalse();
  });
});
