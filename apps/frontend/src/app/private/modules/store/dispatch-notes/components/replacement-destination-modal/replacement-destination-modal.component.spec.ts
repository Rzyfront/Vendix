import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  ReplacementDestination,
  ReturnReplacementView,
} from '../../interfaces/dispatch-note.interface';
import { ReplacementDestinationModalComponent } from './replacement-destination-modal.component';

/**
 * QUI-1127 fase 2 (Rafael, 7-dic) — «Enviar reposición» lets the admin pick
 * the destination: 1) annexed to the original order (default), 2) a new sales
 * order, 3) a standalone $0 remisión.
 */
describe('ReplacementDestinationModalComponent', () => {
  const free = { available: true, free_of_charge: true, blocked_reason: null, message: null };
  const blocked = {
    available: false,
    free_of_charge: true,
    blocked_reason: 'collected_delivered_only' as const,
    message: 'El cliente pagó solo lo entregado: la reposición no se puede enviar sin cobrar.',
  };
  const base: ReturnReplacementView = {
    role: 'return',
    original: { id: 10, dispatch_number: 'REM-10' },
    return_note: { id: 20, dispatch_number: 'REM-20' },
    replacement: null,
    replacement_order: null,
    original_order: { id: 500, order_number: 'ORD-500' },
    can_create: true,
    destinations: { original_order: free, new_order: free, standalone: free },
    blocked_reason: null,
    message: null,
  };

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [ReplacementDestinationModalComponent],
      providers: [provideZonelessChangeDetection()],
    });
    TestBed.overrideComponent(ReplacementDestinationModalComponent, {
      set: { template: '', imports: [] },
    });
  });

  function open(view: ReturnReplacementView) {
    const fixture = TestBed.createComponent(ReplacementDestinationModalComponent);
    fixture.componentRef.setInput('replacement', view);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    return fixture.componentInstance;
  }

  it('ofrece las 3 opciones en orden y por defecto anexa a la orden original', () => {
    const c = open(base);
    expect(c.choices().map((x) => x.value)).toEqual(['original_order', 'new_order', 'standalone']);
    expect(c.choices()[0].title).toContain('orden original');
    expect(c.choices()[0].description).toContain('ORD-500');
    expect(c.selected()).toBe('original_order');
    expect(c.canSubmit()).toBeTrue();
  });

  it('confirmar emite el destino elegido', () => {
    const c = open(base);
    const emitted: ReplacementDestination[] = [];
    c.confirmed.subscribe((d) => emitted.push(d));
    c.selected.set('standalone');
    c.onSubmit();
    expect(emitted).toEqual(['standalone']);
  });

  it('si el cliente pagó solo lo entregado, solo queda la orden nueva (cobrada) y es la opción por defecto', () => {
    const c = open({
      ...base,
      destinations: {
        original_order: blocked,
        standalone: blocked,
        new_order: { available: true, free_of_charge: false, blocked_reason: null, message: null },
      },
    });
    const [annex, order, loose] = c.choices();
    expect(annex.available).toBeFalse();
    expect(annex.message).toBe(blocked.message);
    expect(loose.available).toBeFalse();
    expect(order.available).toBeTrue();
    expect(order.description).toContain('precio normal');
    expect(c.selected()).toBe('new_order');
  });

  it('una opción no disponible no se puede confirmar', () => {
    const c = open({
      ...base,
      destinations: { ...base.destinations!, original_order: blocked },
    });
    const emitted: ReplacementDestination[] = [];
    c.confirmed.subscribe((d) => emitted.push(d));
    c.selected.set('original_order');
    expect(c.canSubmit()).toBeFalse();
    c.onSubmit();
    expect(emitted).toEqual([]);
  });

  it('mientras crea, no permite confirmar dos veces', () => {
    const fixture = TestBed.createComponent(ReplacementDestinationModalComponent);
    fixture.componentRef.setInput('replacement', base);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('loading', true);
    fixture.detectChanges();
    expect(fixture.componentInstance.canSubmit()).toBeFalse();
  });
});
