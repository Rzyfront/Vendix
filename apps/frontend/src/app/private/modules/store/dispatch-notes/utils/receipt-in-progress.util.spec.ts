import { receiveBlockedMessage, voidBlockedMessage } from './receipt-in-progress.util';

describe('Por qué no se pudo recibir o anular la remisión', () => {
  const error = (error_code: string, message: string) => ({ error: { error_code, message } });

  it('dice el motivo cuando el pedido ya tiene una devolución registrada (QUI-1402)', () => {
    const decided =
      'Este pedido ya tiene una devolución registrada, así que su remisión no se puede anular.';
    expect(voidBlockedMessage(error('RET_DECISION_CHANGED_001', decided))).toBe(decided);
    const back = '«Camisa» ya tiene una devolución registrada en el pedido: revisa la cantidad.';
    expect(receiveBlockedMessage(error('RET_DECISION_ALREADY_BACK_001', back))).toBe(back);
  });

  it('un error que la persona no puede resolver conserva el aviso de siempre', () => {
    expect(voidBlockedMessage(error('SYS_INTERNAL_001', 'Falló algo en el servidor.'))).toBeNull();
    expect(receiveBlockedMessage(error('SYS_INTERNAL_001', 'Falló algo en el servidor.'))).toBeNull();
  });
});
