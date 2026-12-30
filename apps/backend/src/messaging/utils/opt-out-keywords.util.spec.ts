import { isOptOutKeyword } from './opt-out-keywords.util';

describe('isOptOutKeyword', () => {
  it.each(['STOP', 'stop', 'Baja', ' baja. ', 'PARAR', 'parar', 'Salir!', 'NO MÁS', 'no mas!', 'Dar de baja', 'Cancelar suscripción', 'unsubscribe', 'Detener promociones', 'Stop promotions', 'No más promociones'])(
    'opts out on %p',
    (text) => expect(isOptOutKeyword(text)).toBe(true),
  );

  it.each(['no más rápido, por favor', 'quiero dar de baja mi pedido', 'stopper', 'voy a salir', 'parar el pedido', '', null, undefined, 'hola'])(
    'ignores %p',
    (text) => expect(isOptOutKeyword(text)).toBe(false),
  );
});
