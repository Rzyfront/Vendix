import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { of, throwError } from 'rxjs';

import {
  CancelRetentionState,
  OrderCancelRetentionComponent,
} from './order-cancel-retention.component';
import { StoreOrdersService } from '../../services/store-orders.service';
import { CancellationPreview } from '../../interfaces/order.interface';

/** QUI-1015 — bloque Pagado / Se retiene / Se devuelve del modal de cancelar. */
describe('OrderCancelRetentionComponent', () => {
  const preview = (overrides: Partial<CancellationPreview> = {}): CancellationPreview => ({
    applies: true,
    paid_amount: 100000,
    retainable_amount: 100000,
    mode: 'retain_percent',
    percent: 30,
    fixed_amount: null,
    suggested_retention: 30000,
    refund_amount: 70000,
    can_override: false,
    ...overrides,
  });

  function build(response: ReturnType<StoreOrdersService['getCancellationPreview']>) {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        // La moneda inyecta CurrencyFormatService → TenantFacade → Store.
        provideMockStore({ initialState: {} }),
        { provide: StoreOrdersService, useValue: { getCancellationPreview: () => response } },
      ],
    });
    const fixture = TestBed.createComponent(OrderCancelRetentionComponent);
    fixture.componentRef.setInput('orderId', 10);
    const states: CancelRetentionState[] = [];
    fixture.componentInstance.stateChange.subscribe((s) => states.push(s));
    fixture.detectChanges();
    TestBed.flushEffects();
    fixture.detectChanges();
    const last = () => states[states.length - 1];
    return { fixture, component: fixture.componentInstance, last };
  }

  it('sin política que aplique no pinta nada y no cambia la cancelación', () => {
    const { fixture, last } = build(of(preview({ applies: false })));

    expect(fixture.nativeElement.querySelector('[data-testid="order-cancel-retention"]')).toBeNull();
    expect(last()).toEqual({ applies: false, retention_amount: null, retention_reason: null, valid: true });
  });

  it('si la vista previa falla no bloquea cancelar', () => {
    const { fixture, last } = build(throwError(() => new Error('500')));

    expect(fixture.nativeElement.querySelector('[data-testid="order-cancel-retention"]')).toBeNull();
    expect(last().valid).toBeTrue();
    expect(last().applies).toBeFalse();
  });

  it('retener 30 % de $100.000 muestra lo retenido y lo devuelto, sin edición para quien no tiene permiso', () => {
    const { fixture, component, last } = build(of(preview()));

    const block: HTMLElement = fixture.nativeElement.querySelector('[data-testid="order-cancel-retention"]');
    expect(block).not.toBeNull();
    expect(block.textContent).toContain('Solo un usuario con permiso puede cambiar lo retenido');
    expect(block.querySelector('app-input')).toBeNull();
    expect(component.retained()).toBe(30000);
    expect(component.refund()).toBe(70000);
    expect(last()).toEqual({ applies: true, retention_amount: 30000, retention_reason: null, valid: true });
  });

  it('con permiso, cambiar lo retenido exige un motivo antes de confirmar', () => {
    const { fixture, component, last } = build(of(preview({ can_override: true })));

    component.onRetainedChange(0);
    TestBed.flushEffects();
    fixture.detectChanges();
    expect(component.refund()).toBe(100000);
    expect(last()).toEqual({ applies: true, retention_amount: 0, retention_reason: '', valid: false });

    component.reason.set('Cliente frecuente');
    TestBed.flushEffects();
    expect(last()).toEqual({
      applies: true,
      retention_amount: 0,
      retention_reason: 'Cliente frecuente',
      valid: true,
    });
  });

  it('no deja retener más que el anticipo retenible', () => {
    const { fixture, component, last } = build(of(preview({ can_override: true })));

    component.onRetainedChange(150000);
    component.reason.set('x');
    TestBed.flushEffects();
    fixture.detectChanges();
    expect(component.amountError()).toBe('No puede superar el anticipo retenible.');
    expect(last().valid).toBeFalse();
  });
});
