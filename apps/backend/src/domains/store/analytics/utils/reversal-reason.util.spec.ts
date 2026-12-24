import {
  classifyReversalReason,
  isMeaninglessReason,
  isSupportReason,
  isSystemReason,
} from './reversal-reason.util';

describe('QUI-1349 · motivos agrupados por parecido', () => {
  it.each([
    // Lista actual y su comentario.
    ['Cliente cambió de opinión', 'customer_change'],
    ['Error del mesero: marcó otra mesa', 'service_error'],
    ['Pedido equivocado', 'service_error'],
    ['Agotado', 'out_of_stock'],
    ['Demora: esperó mucho', 'delay'],
    ['Plato en mal estado', 'bad_condition'],
    ['Producto en mal estado', 'bad_condition'],
    ['Pedido doble', 'duplicate'],
    ['Cobro duplicado', 'duplicate'],
    ['Prueba', 'test'],
    ['Otro: cumpleaños aplazado', 'other'],
    // Lista anterior, ya guardada en órdenes.
    ['Error de mesero', 'service_error'],
    ['Cliente canceló', 'customer_change'],
    ['Producto agotado', 'out_of_stock'],
    ['Demora en la preparación', 'delay'],
    ['Producto defectuoso', 'bad_condition'],
    ['Cliente insatisfecho', 'bad_condition'],
    ['Demora en la entrega', 'delay'],
    ['Otro', 'other'],
    // Escritos a mano.
    ['no lo quiere', 'customer_change'],
    ['no la quiere', 'customer_change'],
    ['No quiere', 'customer_change'],
    ['cambio', 'customer_change'],
    ['ya no hay', 'out_of_stock'],
    ['Cargo digitado dos veces', 'duplicate'],
    ['se cayo al piso', 'bad_condition'],
    ['test', 'test'],
    // Sin causa.
    ['cancelado', 'none'],
    ['Cancelado en cocina', 'none'],
    ['', 'none'],
    ['...', 'none'],
    [null, 'none'],
    ['Pago en línea no completado en 2 horas: cancelación automática', 'automatic'],
    ['cumpleaños aplazado', 'other'],
  ])('«%s» → %s', (text, expected) => {
    expect(classifyReversalReason(text)).toBe(expected);
  });

  it('reconoce los textos sin sentido y no marca los cortos que sí dicen algo', () => {
    for (const text of ['asdf', 'xxx', '...', 'kk', 'aaaa', 'Otro: xx', 'Otro:']) {
      expect(isMeaninglessReason(text)).toBe(true);
    }
    for (const text of ['cambio', 'frío', 'Demora', 'Otro: se fue la luz', null, '']) {
      expect(isMeaninglessReason(text)).toBe(false);
    }
  });

  it('distingue lo que canceló el sistema de lo que escribió una persona', () => {
    expect(isSystemReason('Pago en línea no completado en 2 horas: cancelación automática')).toBe(true);
    expect(isSystemReason('pago rechazado')).toBe(false);
  });

  it('reconoce el trabajo de soporte', () => {
    expect(isSupportReason('Limpieza de soporte')).toBe(true);
    expect(isSupportReason('Cancelación masiva')).toBe(true);
    expect(isSupportReason('no lo quiere')).toBe(false);
  });
});
