jest.mock('../services/payment-matching.service', () => ({
  lastDigits: (v: string | null) => {
    const digits = String(v ?? '').replace(/\D/g, '');
    return digits.length >= 4 ? digits.slice(-4) : null;
  },
}));

import { CheckNotice, decideCheck, reachesStore } from './payment-check.rules';

const AT = new Date('2027-01-05T20:40:00Z');
const ACCOUNTS = [{ account_number: '000004321', bank_name: 'Bancolombia', bank_code: null }];
const min = (minutes: number) => new Date(AT.getTime() + minutes * 60_000);
const notice = (over: Partial<CheckNotice> = {}): CheckNotice => ({
  id: 1, status: 'unassigned', parse_status: 'template', signature_verified: true, forwarder_authorized: true,
  bank: 'bancolombia', amount: 45000, occurred_at: AT, payer_name: 'Rosa Prueba Díaz', payer_bank: null, reference: null,
  destination_account_last4: '4321', use: null, ...over,
});
const used = (id: number, over: Partial<CheckNotice> = {}) =>
  notice({ id, status: 'assigned', use: { source_type: 'order_payment', source_id: 7, used_at: AT, used_by_user_id: 2 }, ...over });
const reading = (over: Record<string, unknown> = {}) =>
  ({ amount: 45000, occurred_at: null, payer_name: null, reference: null, destination_account_last4: null, ...over }) as never;
const ask = (over: Record<string, unknown> = {}) => ({ amount: 45000, asked_at: null, reading: null, ...over }) as never;

describe('decideCheck', () => {
  it('confirma solo con un aviso auténtico y libre', () => {
    expect(decideCheck(ask(), [notice()], ACCOUNTS)).toMatchObject({ status: 'confirmed', notice: { id: 1 } });
    for (const over of [{ signature_verified: false }, { forwarder_authorized: false }, { parse_status: 'ai' }]) {
      expect(decideCheck(ask(), [notice(over)], ACCOUNTS)).toEqual({ status: 'pending', untrusted: true });
    }
  });

  it('sin aviso queda pendiente y no dice que hubo otra transferencia parecida', () => {
    expect(decideCheck(ask(), [], ACCOUNTS)).toEqual({ status: 'pending', untrusted: false });
    expect(decideCheck(ask({ reading: reading(), asked_at: AT }), [notice({ amount: 40000 })], ACCOUNTS)).toEqual({
      status: 'pending', untrusted: false,
    });
  });

  it('con el mismo pagador a la misma hora y otro valor, no coincide', () => {
    const question = ask({ asked_at: AT, reading: reading({ payer_name: 'Rosa Prueba Díaz' }) });
    expect(decideCheck(question, [notice({ amount: 4500 })], ACCOUNTS)).toMatchObject({
      status: 'mismatch', differences: [{ field: 'amount', asked: '45000', bank: '4500' }],
    });
  });

  it('una foto enviada a otra cuenta no coincide, aunque haya entrado un pago igual de otra persona', () => {
    for (const notices of [[], [notice()]]) {
      expect(decideCheck(ask({ reading: reading({ destination_account_last4: '9999' }) }), notices, ACCOUNTS)).toEqual({
        status: 'mismatch', notice: null, differences: [{ field: 'destination_account', asked: '9999', bank: null }],
      });
    }
    const own = ask({ asked_at: AT, reading: reading({ destination_account_last4: '4321' }) });
    expect(decideCheck(own, [notice()], ACCOUNTS)).toMatchObject({ status: 'confirmed' });
  });

  describe('la tienda recibe en dos cuentas y la foto dice a cuál se envió', () => {
    const TWO = [...ACCOUNTS, { account_number: '000002222', bre_b_key: '3001237777', bank_name: 'Bancolombia', bank_code: null }];
    const toFirst = ask({ asked_at: AT, reading: reading({ destination_account_last4: '4321' }) });
    const toKey = ask({ asked_at: AT, reading: reading({ destination_account_last4: '7777' }) });
    const other = (over: Partial<CheckNotice> = {}) => notice({ id: 2, destination_account_last4: '2222', ...over });

    it('el pago de otro cliente a la otra cuenta no la confirma', () => {
      expect(decideCheck(toFirst, [other()], TWO)).toEqual({ status: 'pending', untrusted: false });
      expect(decideCheck(toFirst, [used(2, { destination_account_last4: '2222' })], TWO)).toEqual({ status: 'pending', untrusted: false });
      // Tampoco con la misma referencia: la cuenta manda.
      const referenced = ask({ asked_at: AT, reading: reading({ destination_account_last4: '4321', reference: 'M12345678' }) });
      expect(decideCheck(referenced, [other({ reference: 'M12345678' })], TWO)).toEqual({ status: 'pending', untrusted: false });
    });

    it('con los dos pagos, toma el de su cuenta', () => {
      expect(decideCheck(toFirst, [other(), notice()], TWO)).toMatchObject({ status: 'confirmed', notice: { id: 1 } });
    });

    it('la llave Bre-B vale como su cuenta', () => {
      expect(decideCheck(toKey, [notice(), other()], TWO)).toMatchObject({ status: 'confirmed', notice: { id: 2 } });
      expect(decideCheck(toKey, [notice()], TWO)).toEqual({ status: 'pending', untrusted: false });
    });

    it('sin cuenta en la foto se miran todas', () => {
      expect(decideCheck(ask({ asked_at: AT, reading: reading() }), [other(), notice()], TWO)).toMatchObject({ status: 'several_matches' });
    });
  });

  it('una foto sin hora no se confirma sola: la persona dice si es ese pago', () => {
    expect(decideCheck(ask({ reading: reading() }), [notice()], ACCOUNTS)).toMatchObject({
      status: 'several_matches', matches: [{ notice_id: 1, used: false }],
    });
    expect(decideCheck(ask({ reading: reading() }), [], ACCOUNTS)).toEqual({ status: 'pending', untrusted: false });
    // La misma referencia sí basta.
    const referenced = ask({ reading: reading({ reference: 'M12345678' }) });
    expect(decideCheck(referenced, [notice({ reference: 'M12345678' })], ACCOUNTS)).toMatchObject({ status: 'confirmed' });
  });

  it('un pago usado a pocos minutos del libre se muestra, aunque el libre quede más cerca', () => {
    const both = [used(1, { occurred_at: min(1) }), notice({ id: 2 })];
    expect(decideCheck(ask({ asked_at: AT, reading: reading() }), both, ACCOUNTS)).toMatchObject({
      status: 'several_matches', matches: [{ notice_id: 2, used: false }, { notice_id: 1, used: true }],
    });
  });

  it('una transferencia rechazada o programada no se confirma con el pago de otra persona', () => {
    for (const state of [{ rejected: true }, { scheduled: true }]) {
      expect(decideCheck(ask({ reading: reading(state) }), [notice()], ACCOUNTS)).toEqual({ status: 'pending', untrusted: false });
      const own = reading({ ...state, reference: 'M12345678' });
      expect(decideCheck(ask({ reading: own }), [notice({ reference: 'M12345678' })], ACCOUNTS)).toMatchObject({ status: 'confirmed' });
    }
  });

  describe('solo hay un aviso igual y ya se usó: puede ser el pago de otro cliente', () => {
    const photo = (minutes: number, over: Record<string, unknown> = {}) => ask({ asked_at: min(minutes), reading: reading(over) });

    it('con la foto a más de 3 minutos, el suyo sigue pendiente y al llegar se confirma', () => {
      for (const minutes of [-4, 5, 9]) {
        expect(decideCheck(photo(minutes), [used(1)], ACCOUNTS)).toEqual({ status: 'pending', untrusted: false });
        const arrived = [used(1), notice({ id: 2, occurred_at: min(minutes) })];
        expect(decideCheck(photo(minutes), arrived, ACCOUNTS)).toMatchObject({ status: 'confirmed', notice: { id: 2 } });
      }
    });

    it('más cerca, sin hora o sin foto, lo dice sin asegurar que sea ese', () => {
      for (const question of [photo(0), photo(2), photo(3), ask({ reading: reading() }), ask()]) {
        expect(decideCheck(question, [used(1)], ACCOUNTS)).toMatchObject({ status: 'already_used', notice: { id: 1 }, maybe_other: true });
      }
    });

    it('con la misma referencia, o si es la venta por la que se pregunta, es seguro', () => {
      const referenced = photo(9, { reference: 'M12345678' });
      expect(decideCheck(referenced, [used(1, { reference: 'M12345678' })], ACCOUNTS)).toEqual({ status: 'already_used', notice: expect.anything() });
      const sale = ask({ asked_at: min(9), reading: reading(), payment_ref: 'order_payment:7' });
      expect(decideCheck(sale, [used(1)], ACCOUNTS)).toEqual({ status: 'already_used', notice: expect.anything() });
    });

    it('un aviso sin comprobar se sigue diciendo', () => {
      const doubtful = notice({ id: 2, signature_verified: false });
      expect(decideCheck(photo(5), [used(1), doubtful], ACCOUNTS)).toEqual({ status: 'pending', untrusted: true });
    });
  });

  it('un aviso ya usado se dice; con otro libre igual, no se adivina', () => {
    expect(decideCheck(ask(), [used(1)], ACCOUNTS)).toMatchObject({ status: 'already_used' });
    const both = [used(1), notice({ id: 2, occurred_at: min(4) })];
    expect(decideCheck(ask({ asked_at: AT, reading: reading() }), both, ACCOUNTS)).toMatchObject({ status: 'several_matches' });
    expect(decideCheck(ask({ asked_at: min(4), reading: reading() }), both, ACCOUNTS)).toMatchObject({ status: 'confirmed', notice: { id: 2 } });
    expect(decideCheck(ask({ asked_at: min(2), reading: reading() }), both, ACCOUNTS)).toMatchObject({ status: 'several_matches' });
    // La foto de Beto cae más cerca del aviso ya usado de Ana: se ven los dos, y cuál ya se usó.
    expect(decideCheck(ask({ asked_at: min(1), reading: reading() }), both, ACCOUNTS)).toMatchObject({
      status: 'several_matches', matches: [{ notice_id: 1, used: true }, { notice_id: 2, used: false }],
    });
    // Con dos libres también se muestra el usado que quedó más cerca.
    const three = [...both, notice({ id: 3, occurred_at: min(5) })];
    expect(decideCheck(ask({ asked_at: AT, reading: reading() }), three, ACCOUNTS)).toMatchObject({
      matches: [{ notice_id: 1, used: true }, { notice_id: 2 }, { notice_id: 3 }],
    });
  });

  it('una foto sin hora, con un aviso usado y otro libre, muestra los dos', () => {
    const both = [used(1), notice({ id: 2, occurred_at: min(4) })];
    const decision = decideCheck(ask({ reading: reading() }), both, ACCOUNTS);
    expect(decision).toMatchObject({ status: 'several_matches', matches: [{ occurred_at: AT.toISOString() }, {}] });
    // Sin foto se pregunta por plata sin usar: la libre basta.
    expect(decideCheck(ask(), both, ACCOUNTS)).toMatchObject({ status: 'confirmed', notice: { id: 2 } });
  });

  it('dos pagos iguales en el mismo instante se pueden elegir por separado', () => {
    const twins = [notice({ id: 1, payer_name: 'Ana' }), notice({ id: 2, payer_name: 'Luis' })];
    const decision = decideCheck(ask(), twins, ACCOUNTS);
    if (decision.status !== 'several_matches') throw new Error(decision.status);
    expect(decision.matches).toMatchObject([{ notice_id: 1, payer_name: 'Ana' }, { notice_id: 2, payer_name: 'Luis' }]);
  });

  it('la referencia ayuda a escoger, pero su falta no frena', () => {
    const two = [notice({ id: 1 }), notice({ id: 2, reference: 'M12345678' })];
    expect(decideCheck(ask({ reading: reading({ reference: 'M12345678' }) }), two, ACCOUNTS)).toMatchObject({ status: 'confirmed', notice: { id: 2 } });
    expect(decideCheck(ask({ reading: reading({ reference: 'X99999999' }), asked_at: AT }), [notice()], ACCOUNTS)).toMatchObject({ status: 'confirmed' });
  });

  it('un aviso de una cuenta que no es de la tienda no cuenta', () => {
    expect(reachesStore({ bank: 'bancolombia', destination_account_last4: '4321' }, ACCOUNTS)).toBe(true);
    expect(reachesStore({ bank: 'bancolombia', destination_account_last4: '1111' }, ACCOUNTS)).toBe(false);
  });
});
