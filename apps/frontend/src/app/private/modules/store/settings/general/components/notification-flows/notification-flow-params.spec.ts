import { notificationFlowParamError } from './notification-flow-params';

describe('notificationFlowParamError (QUI-1196 · parámetros del aviso)', () => {
  const days = { type: 'int' as const, min: 1, max: 30 };
  const threshold = { type: 'decimal' as const, min: 0, max: 1_000_000 };

  it('acepta un entero dentro del rango, extremos incluidos', () => {
    expect(notificationFlowParamError(days, 1)).toBeNull();
    expect(notificationFlowParamError(days, 30)).toBeNull();
  });

  it('rechaza decimales, vacío y fuera de rango en un parámetro entero', () => {
    for (const value of [2.5, Number.NaN, 0, 31]) {
      expect(notificationFlowParamError(days, value)).toBe('Debe ser un número entero entre 1 y 30.');
    }
  });

  it('un parámetro decimal acepta decimales dentro del rango', () => {
    expect(notificationFlowParamError(threshold, 2.5)).toBeNull();
    expect(notificationFlowParamError(threshold, 0)).toBeNull();
  });

  it('un parámetro decimal rechaza vacío y fuera de rango', () => {
    for (const value of [Number.NaN, -1, 1_000_001]) {
      expect(notificationFlowParamError(threshold, value)).toBe('Debe ser un número entre 0 y 1000000.');
    }
  });
});
