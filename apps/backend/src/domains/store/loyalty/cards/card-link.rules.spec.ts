import { isCardToken, newCardToken, newScanCode } from './card-codes';
import {
  canRedeemOnline,
  consentAtConfirmation,
  consentAtSignup,
  consentFromCard,
  type PromotionConsent,
  seesMovements,
  seesWholeCard,
} from './card-link.rules';

const all = (value: PromotionConsent['whatsapp']): PromotionConsent => ({
  whatsapp: value, sms: value, email: value,
});
const IN = all('opted_in');
const OUT = all('opted_out');
const UNKNOWN = all('unknown');

describe('permiso de promociones al activar (plan §11.3)', () => {
  it.each(['new', 'unconfirmed', 'confirmed'] as const)('sin marcar y sin respuesta previa: baja (%s)', (status) => {
    expect(consentAtSignup(false, status, UNKNOWN)).toEqual(OUT);
  });
  it.each(['new', 'unconfirmed', 'confirmed'] as const)('sin marcar y aceptado antes: no cambia (%s)', (status) => {
    expect(consentAtSignup(false, status, IN)).toEqual({});
  });
  it('sin marcar: cada canal por su lado', () => {
    expect(consentAtSignup(false, 'new', { whatsapp: 'opted_in', sms: 'unknown', email: 'opted_out' })).toEqual({
      sms: 'opted_out',
    });
  });
  it.each(['new', 'confirmed'] as const)('marcada: aceptado por los tres canales (%s)', (status) => {
    expect(consentAtSignup(true, status, UNKNOWN)).toEqual(IN);
  });
  it('marcada con el celular de otro cliente: espera a la caja', () => {
    expect(consentAtSignup(true, 'unconfirmed', UNKNOWN)).toEqual({});
  });
});

describe('permiso al confirmar el enlace', () => {
  const created_at = new Date('2027-07-05T12:00:00Z');
  it('aplica el «sí» que esperaba', () => {
    expect(consentAtConfirmation({ marketing_opt_in: true, created_at, marketing_answered_at: null }, null)).toEqual(IN);
  });
  it('una respuesta posterior del cliente manda sobre ese «sí»', () => {
    const later = new Date('2027-07-05T13:00:00Z');
    expect(consentAtConfirmation({ marketing_opt_in: true, created_at, marketing_answered_at: null }, later)).toEqual({});
  });
  it('sin marcar no cambia nada; apagarla en la tarjeta sí', () => {
    expect(consentAtConfirmation({ marketing_opt_in: null, created_at, marketing_answered_at: null }, null)).toEqual({});
    expect(consentAtConfirmation({ marketing_opt_in: false, created_at, marketing_answered_at: null }, null)).toEqual(OUT);
  });
  it('el «sí» de «Mis datos» manda sobre la baja que dejó al activar', () => {
    const declined_at = new Date('2027-07-05T12:00:01Z');
    const link = { marketing_opt_in: true, created_at, marketing_answered_at: new Date('2027-07-05T12:05:00Z') };
    expect(consentAtConfirmation(link, declined_at)).toEqual(IN);
    // Se dio de baja por otro medio después de ese «sí».
    expect(consentAtConfirmation(link, new Date('2027-07-05T12:06:00Z'))).toEqual({});
  });
});

describe('«Mis datos»', () => {
  it('un enlace sin confirmar no cambia lo que aceptó el dueño del celular', () => {
    expect(consentFromCard(false, 'unconfirmed', IN)).toEqual({});
    expect(consentFromCard(true, 'unconfirmed', OUT)).toEqual({});
    expect(consentFromCard(false, 'unconfirmed', UNKNOWN)).toEqual(OUT);
  });
  it('los demás mandan sobre su propio permiso', () => {
    expect(consentFromCard(false, 'new', IN)).toEqual(OUT);
    expect(consentFromCard(true, 'confirmed', OUT)).toEqual(IN);
  });
});

describe('qué ve cada enlace (plan §13.2)', () => {
  it.each([
    ['new', true, false, false],
    ['unconfirmed', false, false, false],
    ['confirmed', true, true, true],
    ['revoked', false, false, false],
  ])('%s: avance completo %s, compras %s, usar premios %s', (status, whole, movements, redeem) => {
    expect([seesWholeCard(status), seesMovements(status), canRedeemOnline(status)]).toEqual([whole, movements, redeem]);
  });
});

describe('códigos', () => {
  it('el enlace lleva 32 bytes y no se repite', () => {
    const tokens = new Set(Array.from({ length: 200 }, newCardToken));
    expect(tokens.size).toBe(200);
    for (const token of tokens) {
      expect(isCardToken(token)).toBe(true);
      expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    }
  });
  it.each([undefined, '', 'corto', `${newCardToken()}x`, ['a'], 5])('rechaza %p', (value) => {
    expect(isCardToken(value)).toBe(false);
  });
  it('el QR es VXF y 16 letras o números sin confusión', () => {
    for (let n = 0; n < 200; n++) expect(newScanCode()).toMatch(/^VXF[0-9A-HJKMNP-TV-Z]{16}$/);
  });
});
