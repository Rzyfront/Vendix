import {
  BADGE_VARIANT_ACCENT,
  BADGE_VARIANT_TEXT_COLOR,
  kitchenStatusVariant,
  orderProductionStatusVariant,
  orderStateColor,
  orderStateVariant,
  productionStatusVariant,
  scheduledStatusAccent,
  scheduledStatusVariant,
} from './status-tone.util';

describe('status-tone.util (QUI-1014: one color per state)', () => {
  it('KDS: pendiente neutro, en preparación ámbar, listo verde, entregado azul, cancelado rojo, vencido neutro', () => {
    expect(kitchenStatusVariant('pending')).toBe('neutral');
    expect(kitchenStatusVariant('in_preparation')).toBe('warning');
    expect(kitchenStatusVariant('ready')).toBe('success');
    expect(kitchenStatusVariant('delivered')).toBe('info');
    expect(kitchenStatusVariant('cancelled')).toBe('error');
    expect(kitchenStatusVariant('expired')).toBe('neutral');
  });

  it('Producción: en espera neutro, en producción ámbar (antes azul), finalizada verde, cancelada roja', () => {
    expect(productionStatusVariant('draft')).toBe('neutral');
    expect(productionStatusVariant('released')).toBe('neutral');
    expect(productionStatusVariant('in_progress')).toBe('warning');
    expect(productionStatusVariant('partially_completed')).toBe('warning');
    expect(productionStatusVariant('completed')).toBe('success');
    expect(productionStatusVariant('cancelled')).toBe('error');
    // Day cards use `waiting` for "En espera".
    expect(productionStatusVariant('waiting')).toBe('neutral');
  });

  it('producción de la orden (franja del detalle): pending / in_progress / completed', () => {
    expect(orderProductionStatusVariant('pending')).toBe('neutral');
    expect(orderProductionStatusVariant('in_progress')).toBe('warning');
    expect(orderProductionStatusVariant('completed')).toBe('success');
  });

  it('Agenda: programado neutro, entregado azul (ya no el color de marca), cancelado rojo, vencido neutro', () => {
    expect(scheduledStatusVariant('scheduled')).toBe('neutral');
    expect(scheduledStatusVariant('in_production')).toBe('warning');
    expect(scheduledStatusVariant('ready')).toBe('success');
    expect(scheduledStatusVariant('delivered')).toBe('info');
    expect(scheduledStatusVariant('cancelled')).toBe('error');
    expect(scheduledStatusVariant('expired')).toBe('neutral');
  });

  it('el mismo estado tiene el mismo color en KDS, Producción, agenda y la orden', () => {
    // En preparación (KDS) = En producción (Producción y agenda) = Procesando (orden).
    const inProgress = [
      kitchenStatusVariant('in_preparation'),
      productionStatusVariant('in_progress'),
      scheduledStatusVariant('in_production'),
      orderProductionStatusVariant('in_progress'),
      orderStateVariant('processing'),
    ];
    expect(new Set(inProgress)).toEqual(new Set(['warning']));
    // Entregado del plato = Entregado de la agenda = Entregada de la orden.
    expect(
      new Set([
        kitchenStatusVariant('delivered'),
        scheduledStatusVariant('delivered'),
        orderStateVariant('delivered'),
      ]),
    ).toEqual(new Set(['info']));
    // Listo (KDS) = Finalizada (Producción) = Finalizada (orden).
    expect(
      new Set([
        kitchenStatusVariant('ready'),
        productionStatusVariant('completed'),
        scheduledStatusVariant('ready'),
        orderStateVariant('finished'),
      ]),
    ).toEqual(new Set(['success']));
    expect(
      new Set([
        kitchenStatusVariant('cancelled'),
        productionStatusVariant('cancelled'),
        scheduledStatusVariant('cancelled'),
        orderStateVariant('cancelled'),
      ]),
    ).toEqual(new Set(['error']));
  });

  it('estado de la orden: los que no son de la escala conservan su color de hoy', () => {
    expect(orderStateVariant('draft')).toBe('neutral');
    expect(orderStateVariant('created')).toBe('neutral');
    expect(orderStateVariant('pending_payment')).toBe('warning');
    expect(orderStateVariant('shipped')).toBe('warning');
    expect(orderStateVariant('refunded')).toBe('warning');
  });

  it('un estado desconocido o vacío cae en neutro, nunca en un color con significado', () => {
    expect(kitchenStatusVariant('nuevo_estado')).toBe('neutral');
    expect(productionStatusVariant(undefined)).toBe('neutral');
    expect(scheduledStatusVariant(null)).toBe('neutral');
    expect(orderStateVariant('')).toBe('neutral');
  });

  it('los acentos de la agenda salen de tokens del tema, nunca del color de marca', () => {
    expect(scheduledStatusAccent('delivered')).toBe('var(--color-info, #3b82f6)');
    expect(scheduledStatusAccent('in_production')).toBe('var(--color-warning, #f59e0b)');
    for (const accent of Object.values(BADGE_VARIANT_ACCENT)) {
      expect(accent).not.toContain('--color-primary');
    }
  });

  it('listado de órdenes: el color de cada estado es el mismo del detalle (P2-3)', () => {
    // Procesando y Enviada = ámbar, Entregada = azul, Finalizada = verde, como en el detalle.
    expect(orderStateColor('processing')).toBe('var(--color-warning-700, #b45309)');
    expect(orderStateColor('shipped')).toBe('var(--color-warning-700, #b45309)');
    expect(orderStateColor('delivered')).toBe('var(--color-info-700, #1d4ed8)');
    expect(orderStateColor('finished')).toBe('var(--color-success-700, #15803d)');
    expect(orderStateColor('cancelled')).toBe('var(--color-error-700, #b91c1c)');
    expect(orderStateColor('draft')).toBe('var(--color-neutral-600, #475569)');
    expect(orderStateColor('created')).toBe('var(--color-neutral-600, #475569)');
    // Fuera de la escala: conservan su ámbar, también el reembolso parcial del listado.
    expect(orderStateColor('pending_payment')).toBe('var(--color-warning-700, #b45309)');
    expect(orderStateColor('refunded')).toBe('var(--color-warning-700, #b45309)');
    expect(orderStateColor('partially_refunded')).toBe('var(--color-warning-700, #b45309)');
    expect(orderStateColor('estado_nuevo')).toBe('var(--color-neutral-600, #475569)');
    for (const color of Object.values(BADGE_VARIANT_TEXT_COLOR)) {
      expect(color).not.toContain('--color-primary');
    }
  });
});
