import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { OrderProgress } from '../../utils/order-progress.util';
import { OrderTrackingProgressComponent } from './order-tracking-progress.component';

describe('OrderTrackingProgressComponent · pasos según lo vendido (QUI-1486)', () => {
  let fixture: ComponentFixture<OrderTrackingProgressComponent>;
  let component: OrderTrackingProgressComponent;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    fixture = TestBed.createComponent(OrderTrackingProgressComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('reducedMotion', true);
    fixture.componentRef.setInput('orderState', 'created');
  });

  function show(kitchen: boolean, fulfillment: OrderProgress['fulfillment'], stage: OrderProgress['stage'] = 'confirmed'): string[] {
    fixture.componentRef.setInput('progress', { kitchen, fulfillment, stage });
    return component.steps().map((step) => step.label);
  }

  it('muestra los pasos de cada tipo de pedido', () => {
    expect(show(true, 'delivery')).toEqual(['Confirmado', 'En preparación', 'Listo', 'En camino', 'Entregado']);
    expect(show(true, 'pickup')).toEqual(['Confirmado', 'En preparación', 'Listo para recoger', 'Recogido']);
    expect(show(false, 'delivery')).toEqual(['Confirmado', 'Preparando tu pedido', 'En camino', 'Entregado']);
    expect(show(false, 'pickup')).toEqual(['Confirmado', 'Preparando tu pedido', 'Listo para recoger', 'Recogido']);
  });

  it('sin cocina no usa íconos de cocina', () => {
    for (const fulfillment of ['delivery', 'pickup'] as const) {
      show(false, fulfillment);
      const icons = component.steps().map((step) => step.icon as string);
      expect(icons).not.toContain('flame');
      expect(icons).not.toContain('concierge-bell');
    }
  });

  it('avanza con la cocina aunque la orden siga pendiente de pago', () => {
    fixture.componentRef.setInput('orderState', 'pending_payment');
    show(true, 'delivery', 'ready');
    expect(component.milestoneIndex()).toBe(2);
    expect(component.statusText()).toBe('Tu pedido está listo');
  });

  it('el último paso llega a 100 y la cancelación congela la barra', () => {
    show(true, 'delivery', 'completed');
    expect(component.displayed()).toBe(100);
    expect(component.statusText()).toBe('¡Pedido entregado!');
    fixture.componentRef.setInput('orderState', 'cancelled');
    show(true, 'delivery', 'cancelled');
    expect(component.isFrozen()).toBeTrue();
    expect(component.statusText()).toBe('Pedido cancelado');
  });

  it('sin avance del servidor usa el estado de la orden', () => {
    fixture.componentRef.setInput('hasShippingAddress', true);
    fixture.componentRef.setInput('orderState', 'shipped');
    expect(component.statusText()).toBe('Tu pedido va en camino');
    fixture.componentRef.setInput('orderState', 'finished');
    expect(component.isComplete()).toBeTrue();
  });
});
