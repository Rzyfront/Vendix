import { simpleParser } from 'mailparser';
import { readFixture } from './__tests__/fixtures';
import { looksLikeNequiIncoming, parseNequiNotice, readNequiNotice } from './nequi-notice.parser';

const SUBJECT = '¡Recibiste plata por Bre-B!';
const say = (over: { amount?: string; payer?: string; when?: string; tail?: string } = {}) =>
  `${SUBJECT}\n¡Hola, Tienda!\n\nRecibiste ${over.amount ?? '40.000'}${over.payer ?? ' de ANA RUIZ'} el ${
    over.when ?? '8 de diciembre de 2026 a las 8:56 p.m'
  }${over.tail ?? ', desde el banco Daviplata. Revisa el detalle en tu app.'}`;
const parse = (over?: Parameters<typeof say>[0]) => parseNequiNotice(say(over), { subject: SUBJECT });

describe('Nequi notice parser (QUI-1450)', () => {
  it('reads the Bre-B notice from the mail', async () => {
    const mail = await simpleParser(readFixture('nequi-a-breb.eml'));
    expect(readNequiNotice({ subject: mail.subject, text: mail.text, html: mail.html as string })).toEqual({
      amount: 40000,
      currency: 'COP',
      occurred_at: new Date('2026-12-09T01:56:00.000Z'),
      destination_account_last4: null,
      payer_name: 'ANA RUIZ',
      reference: null,
      payer_bank: 'Daviplata',
      issues: [],
    });
  });

  it.each([
    ['40.000', 40000],
    ['$40.000', 40000],
    ['$ 1.250.000,50', 1250000.5],
    ['5000', 5000],
    ['COP 40.000', 40000],
    ['40.000 pesos', 40000],
  ])('amount %s', (amount, expected) => expect(parse({ amount })?.amount).toBe(expected));

  it.each([
    ['8:56 a.m.', '13:56'],
    ['8:56 p. m.', '01:56'],
    ['8:56 PM', '01:56'],
    ['8:56pm', '01:56'],
    ['12:00 p.m.', '17:00'],
    ['12:00 m.', '17:00'],
    ['12:05 a.m.', '05:05'],
    ['20:56', '01:56'],
  ])('time %s', (time, utc) => {
    expect(parse({ when: `8 de diciembre de 2026 a las ${time}` })?.occurred_at.toISOString().slice(11, 16)).toBe(utc);
  });

  it('reads «a la 1:05 p.m.» and never guesses a time without a.m. or p.m.', () => {
    expect(parse({ when: '8 de diciembre de 2026 a la 1:05 p.m.' })?.occurred_at.toISOString()).toBe('2026-12-08T18:05:00.000Z');
    expect(parse({ when: '8 de diciembre de 2026 a las 8:56' })).toBeNull();
  });

  it.each([
    [' de José Ñáñez Peña', 'JOSÉ ÑÁÑEZ PEÑA'],
    [' de MAR*** RU**', 'MAR*** RU**'],
    [' de ANA R.', 'ANA R.'],
    [' de 3001234567', null],
    ['', null],
  ])('payer «%s»', (payer, expected) => {
    expect(parse({ payer })).toMatchObject({ amount: 40000, payer_name: expected });
  });

  it('the source bank is optional and may carry S.A.', () => {
    expect(parse({ tail: '.' })).toMatchObject({ amount: 40000, payer_bank: null });
    expect(parse({ tail: ', desde el banco Banco de Bogotá.' })?.payer_bank).toBe('Banco de Bogotá');
    expect(parse({ tail: ', desde el banco Daviplata Revisa el detalle en tu app' })?.payer_bank).toBe('Daviplata');
  });

  it('is null when ambiguous: a second amount or date, money sent, words as amount', () => {
    expect(parse({ payer: ' de ANA. Recibiste 900.000 de LUIS' })).toBeNull();
    expect(parse({ tail: '. Tu saldo es $900.000.' })).toBeNull();
    expect(parse({ tail: '. Vence el 9/12/2026.' })).toBeNull();
    expect(parse({ tail: '. Enviaste 10.000 a LUIS.' })).toBeNull();
    expect(parse({ amount: '40 mil' })).toBeNull();
  });

  it('does not invent the format without Bre-B: it is kept for a person', () => {
    const text = say().replace(SUBJECT, 'Nequi');
    expect(parseNequiNotice(text, { subject: 'Nequi' })).toBeNull();
    expect(looksLikeNequiIncoming(text)).toBe(true);
  });

  it.each([
    'ANA RUIZ te ha enviado 40.000',
    'ANA RUIZ te envió 40.000',
    'Te hicieron un envío de $40.000',
    'Te han hecho una transferencia por 40.000',
    'Te acaban de enviar 40.000',
    'Has recibido un pago de ANA RUIZ por $40.000',
    'Recibiste: $40.000',
    'Recibiste 500 de ANA',
    'Recibiste $500 de ANA',
    'Te enviaron 500 pesos',
  ])('money received in other words is kept for a person: %s', (text) => {
    expect(looksLikeNequiIncoming(text)).toBe(true);
    expect(parseNequiNotice(text)).toBeNull();
  });

  it.each([
    'Te enviamos el código 123456',
    'Te llegó un código: 123456',
    'Recibiste 500 puntos',
    'Recibiste 500 de descuento',
    'Le has enviado 40.000 a ANA',
    'Hiciste un envío de $40.000',
    'Enviaste 40.000 a ANA',
    'Recibe $20.000 si invitas a un amigo',
    'Recibiste 5.000 puntos',
    'Tu código es 123456',
  ])('other Nequi mail is not money received: %s', (text) => {
    expect(looksLikeNequiIncoming(text)).toBe(false);
  });
});
