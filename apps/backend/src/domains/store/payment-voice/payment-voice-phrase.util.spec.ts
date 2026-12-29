import { confirmedPhrase, resolvePaymentVoice, spokenAmount } from './payment-voice-phrase.util';

describe('payment voice phrases (QUI-1465)', () => {
  const payment = { amount: 45_000, currency: 'COP', bank: 'Nequi', table: 'Mesa 12', customer: 'Andrea Ruiz' };

  it('dice el valor en palabras', () => {
    expect(spokenAmount(109_000, 'COP')).toBe('ciento nueve mil pesos');
    expect(spokenAmount(1_000_000, null)).toBe('un millón de pesos');
    expect(spokenAmount(21, 'USD')).toBe('veintiún dólares');
  });

  it('cada opción suma a la anterior y el cliente solo sale si la tienda lo eligió', () => {
    const base = 'Pago confirmado: cuarenta y cinco mil pesos';
    expect(confirmedPhrase(payment, 'amount')).toBe(base);
    expect(confirmedPhrase(payment, 'bank')).toBe(`${base}, por Nequi`);
    expect(confirmedPhrase(payment, 'table')).toBe(`${base}, por Nequi. Mesa 12`);
    expect(confirmedPhrase(payment, 'customer')).toBe(`${base}, por Nequi. Mesa 12. De Andrea Ruiz`);
  });

  it('una transferencia que nadie comparó con el banco no se da por confirmada', () => {
    expect(confirmedPhrase(payment, 'bank', true)).toBe('Transferencia por verificar: cuarenta y cinco mil pesos, por Nequi');
  });

  it('sin banco, mesa o cliente la frase sigue completa; una mesa «12» se dice «Mesa 12»', () => {
    expect(confirmedPhrase({ amount: 1000, table: '12' }, 'customer')).toBe('Pago confirmado: mil pesos. Mesa 12');
    expect(confirmedPhrase({ amount: 1000 }, 'customer')).toBe('Pago confirmado: mil pesos');
  });

  it('sin ajuste guardado está apagada y solo diría el valor', () => {
    expect(resolvePaymentVoice(undefined)).toEqual({
      enabled: false,
      detail: 'amount',
      announce_confirmed: true,
      announce_unverified: true,
      announce_repeated: true,
      announce_review: true,
    });
    expect(resolvePaymentVoice({ enabled: true, detail: 'otra' }).detail).toBe('amount');
    // Quien ya había callado los cobros no empieza a oír «por verificar».
    expect(resolvePaymentVoice({ enabled: true, announce_confirmed: false }).announce_unverified).toBe(false);
  });
});
