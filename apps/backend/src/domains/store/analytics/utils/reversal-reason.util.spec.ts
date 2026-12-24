import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
    ['Cobro o pedido doble', 'duplicate'],
    // El comentario no cambia el motivo elegido.
    ['Demora: ya no hay tiempo', 'delay'],
    ['Error del mesero: marcó doble', 'service_error'],
    ['Error del mesero: no hay ese plato', 'service_error'],
    ['Plato en mal estado: se demoró mucho', 'bad_condition'],
    ['Cliente cambió de opinión: estaba de prueba', 'customer_change'],
    ['Otro: era una prueba', 'other'],
    // Texto libre que solo empieza parecido: sigue por parecido.
    ['Demora no, estaba dañado', 'delay'],
    ['Pedido de prueba: borrar', 'test'],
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
    ['me equivoqué', 'service_error'],
    // Sin causa.
    ['cancelado', 'none'],
    ['Cancelado en cocina', 'none'],
    ['Liberada desde el POS al vaciar el carrito (orden ORD-12)', 'none'],
    ['', 'none'],
    ['...', 'none'],
    [null, 'none'],
    ['Pago en línea no completado en 2 horas: cancelación automática', 'automatic'],
    ['Salida anticipada: noche no dormida', 'automatic'],
    ['cumpleaños aplazado', 'other'],
  ])('«%s» → %s', (text, expected) => {
    expect(classifyReversalReason(text)).toBe(expected);
  });

  it('ningún comentario cambia el grupo de los motivos que ofrecen las pantallas', () => {
    const app = join(__dirname, '../../../../../../frontend/src/app');
    const listOf = (file: string, name: string) => {
      const text = readFileSync(join(app, file), 'utf8');
      const body = text.split(`export const ${name}: readonly string[] = [`)[1].split(']')[0];
      return [...body.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    };
    const reasons = [
      ...listOf('shared/constants/cancel-reasons.constant.ts', 'CANCEL_REASON_PRESETS'),
      ...listOf(
        'private/modules/store/orders/components/order-refund-modal/order-refund-modal.component.ts',
        'REFUND_REASON_PRESETS',
      ),
    ];
    expect(reasons).toHaveLength(16);
    const comments = ['prueba', 'cobro doble', 'agotado', 'demora', 'dañado', 'error', 'ya no'];
    for (const reason of reasons) {
      const groups = comments.map((comment) => classifyReversalReason(`${reason}: ${comment}`));
      expect({ reason, groups: [...new Set(groups)] }).toEqual({
        reason,
        groups: [classifyReversalReason(reason)],
      });
    }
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
    expect(isSystemReason('Salida anticipada: noche no dormida')).toBe(true);
    expect(isSystemReason('pago rechazado')).toBe(false);
  });

  it('reconoce el trabajo de soporte', () => {
    expect(isSupportReason('Limpieza de soporte')).toBe(true);
    expect(isSupportReason('Cancelación masiva')).toBe(true);
    expect(isSupportReason('Limpieza de órdenes viejas')).toBe(true);
    expect(isSupportReason('no lo quiere')).toBe(false);
    expect(isSupportReason('limpieza de mesa')).toBe(false);
  });
});
