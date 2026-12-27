import {
  htmlToText,
  looksLikeTransferNotice,
  parseBancolombiaNotice,
  parseMoney,
  readBancolombiaNotice,
} from './bancolombia-notice.parser';
import { fixtureText } from './__tests__/fixtures';

// Every fixture is RECONSTRUCTED pending 5-10 real Bancolombia emails (D10).
const at = (iso: string) => new Date(iso);

describe('parseMoney', () => {
  it.each([
    ['150,000.00', 150000],
    ['150,000', 150000],
    ['150.000', 150000],
    ['1.250.000,50', 1250000.5],
    ['1,250,000.50', 1250000.5],
    ['1.250.000', 1250000],
    ['150', 150],
    ['150.5', 150.5],
    ['150,5', 150.5],
    ['150,000.', 150000],
  ])('reads %s', (input, expected) => expect(parseMoney(input)).toBe(expected));

  it.each(['', 'abc', '1.2.3', '1,23,456', '12.345,6789', '1.250,000.00', '0', '0,00', '99999999999999999'])(
    'rejects %p',
    (input) => expect(parseMoney(input)).toBeNull(),
  );
});

describe('parseBancolombiaNotice (reconstructed templates)', () => {
  it('(f) structure of a real notice: provider wrapper, **1234 and two-digit year', async () => {
    expect(parseBancolombiaNotice(await fixtureText('bancolombia-f-an-subdomain.eml'))).toMatchObject({
      amount: 2500,
      occurred_at: at('2026-12-08T19:32:00.000Z'),
      destination_account_last4: '1234',
      payer_name: 'ANA RUIZ',
      reference: null,
      issues: [],
    });
  });

  it('(a) Transferencia recibida, US amount, 24 h time, from fixture', async () => {
    expect(parseBancolombiaNotice(await fixtureText('bancolombia-a-text.eml'))).toEqual({
      amount: 150000,
      currency: 'COP',
      occurred_at: at('2026-12-08T19:32:00.000Z'),
      destination_account_last4: '1234',
      payer_name: 'JUAN PEREZ GOMEZ',
      reference: null,
      issues: [],
    });
  });

  it('(b) Recibiste una transferencia, Colombian amount, 12 h time, HTML-only fixture', async () => {
    const text = await fixtureText('bancolombia-b-html-only.eml');
    expect(text).not.toMatch(/<[a-z]/i);
    expect(parseBancolombiaNotice(text)).toEqual({
      amount: 150000,
      currency: 'COP',
      occurred_at: at('2026-12-08T19:32:00.000Z'),
      destination_account_last4: '1234',
      payer_name: 'JUAN PEREZ',
      reference: null,
      issues: [],
    });
  });

  it('(c) Bre-B with decimals, account type, reference, from fixture', async () => {
    expect(parseBancolombiaNotice(await fixtureText('bancolombia-c-text.eml'))).toEqual({
      amount: 1250000.5,
      currency: 'COP',
      occurred_at: at('2026-12-08T19:32:00.000Z'),
      destination_account_last4: '5678',
      payer_name: 'MARIA LOPEZ',
      reference: 'M1234567',
      issues: [],
    });
  });

  it('reads inline strings and 12 h edge cases', () => {
    const base = 'Bancolombia: Recibiste una transferencia por $10.000 de ANA RUIZ en tu cuenta *9999, el 01/01/2027 a las';
    expect(parseBancolombiaNotice(`${base} 12:05 a.m.`)?.occurred_at).toEqual(at('2027-01-01T05:05:00.000Z'));
    expect(parseBancolombiaNotice(`${base} 12:05 p.m.`)?.occurred_at).toEqual(at('2027-01-01T17:05:00.000Z'));
    expect(parseBancolombiaNotice(`${base} 11:59 PM`)?.occurred_at).toEqual(at('2027-01-02T04:59:00.000Z'));
    expect(parseBancolombiaNotice(`${base} 00:00`)?.occurred_at).toEqual(at('2027-01-01T05:00:00.000Z'));
  });

  it('tolerates line breaks and non-breaking spaces', () => {
    const text = 'Bancolombia le informa\nTransferencia recibida por $ 150,000.00\nde JUAN PEREZ en su cuenta *1234\nel 08/12/2026 a las 14:32.';
    expect(parseBancolombiaNotice(text)).toMatchObject({ amount: 150000, destination_account_last4: '1234' });
  });

  it('leaves optional fields null when absent', () => {
    const parsed = parseBancolombiaNotice('Recibiste $50.000 por Bre-B. 08/12/2026 09:10');
    expect(parsed).toMatchObject({
      amount: 50000,
      destination_account_last4: null,
      payer_name: null,
      reference: null,
      issues: ['account_missing'],
    });
  });
});

describe('parseBancolombiaNotice rejections', () => {
  describe('looksLikeTransferNotice', () => {
    it('accepts the three templates and the unknown-format notice', async () => {
      for (const name of ['bancolombia-a-text.eml', 'bancolombia-c-text.eml', 'unknown-format.eml']) {
        expect(looksLikeTransferNotice(await fixtureText(name))).toBe(true);
      }
    });
    it('rejects marketing or security mail without an amount', () => {
      expect(looksLikeTransferNotice('Conoce nuestras nuevas tarjetas y beneficios.')).toBe(false);
      expect(looksLikeTransferNotice('Se inicio sesion en tu app desde un nuevo dispositivo.')).toBe(false);
      expect(looksLikeTransferNotice('Gana hasta $500.000 en premios con tu tarjeta.')).toBe(false);
    });
  });

  it('returns null for the unknown-format fixture', async () => {
    expect(parseBancolombiaNotice(await fixtureText('unknown-format.eml'))).toBeNull();
  });

  it.each([
    ['empty', ''],
    ['no keyword', 'Su saldo es $150.000 el 08/12/2026 14:32'],
    ['missing amount', 'Bancolombia le informa Transferencia recibida el 08/12/2026 a las 14:32.'],
    ['missing date', 'Bancolombia le informa Transferencia recibida por $150.000 de JUAN PEREZ.'],
    ['date without time', 'Transferencia recibida por $150.000 el 08/12/2026.'],
    ['two different amounts', 'Transferencia recibida por $150.000 de JUAN. Saldo disponible $2.500.000. 08/12/2026 14:32'],
    ['two different dates', 'Transferencia recibida por $150.000. 08/12/2026 14:32 y 09/12/2026 10:00'],
    ['invalid day', 'Transferencia recibida por $150.000. 31/02/2026 14:32'],
    ['invalid month', 'Transferencia recibida por $150.000. 08/13/2026 14:32'],
    ['invalid hour', 'Transferencia recibida por $150.000. 08/12/2026 25:32'],
    ['13 p.m.', 'Transferencia recibida por $150.000. 08/12/2026 13:32 p.m.'],
    ['unreadable amount', 'Transferencia recibida por $1.2.3. 08/12/2026 14:32'],
    ['zero amount', 'Transferencia recibida por $0. 08/12/2026 14:32'],
    ['outgoing money', 'Recibiste una transferencia por $150.000 pero transferiste $150.000. 08/12/2026 14:32'],
  ])('%s', (_name, text) => expect(parseBancolombiaNotice(text)).toBeNull());

  it('is not fooled by a text with the same amount twice and two different last4', () => {
    const parsed = parseBancolombiaNotice('Transferencia recibida por $150.000 en su cuenta *1111 y $150.000 en su cuenta *2222. 08/12/2026 14:32');
    expect(parsed).toMatchObject({ amount: 150000, destination_account_last4: null, issues: ['account_ambiguous'] });
  });

  it('handles adversarial input without hanging or throwing', () => {
    const started = Date.now();
    for (const text of [
      '$'.repeat(60000),
      '$1' + '.000'.repeat(10000),
      'Transferencia recibida ' + ' '.repeat(60000) + 'x',
      'Transferencia recibida por $150.000 ' + 'a'.repeat(60000),
      '08/12/2026 '.repeat(5000),
      ('cuenta ' + '*'.repeat(100) + ' ').repeat(500),
    ]) {
      expect(() => parseBancolombiaNotice(text)).not.toThrow();
    }
    expect(parseBancolombiaNotice('x'.repeat(70_000))).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(parseBancolombiaNotice(undefined as unknown as string)).toBeNull();
  });
});

// D18 (Rafael, 2026-12-08): no real Bancolombia mail yet; the reader must
// tolerate the plausible variants and never guess. Variants are RECONSTRUCTED.
describe('D18 · tolerant reading of variants', () => {
  const wrap = (amount: string, when = '08/12/2026 a las 14:32', account = 'en tu cuenta *1234') =>
    `Bancolombia te informa: Recibiste una transferencia por ${amount} de JUAN PEREZ ${account}, el ${when}.`;
  const at1432 = at('2026-12-08T19:32:00.000Z');

  it.each([
    ['$1.234.567,89', 1234567.89],
    ['$1,234,567.89', 1234567.89],
    ['$1.234.567', 1234567],
    ['$ 1234567', 1234567],
    ['$150.000,00 COP', 150000],
    ['COP 150.000', 150000],
    ['COP$150.000', 150000],
    ['150.000 COP', 150000],
    ['150.000 pesos', 150000],
  ])('amount %s', (amount, expected) => {
    expect(parseBancolombiaNotice(wrap(amount))).toMatchObject({ amount: expected, occurred_at: at1432, issues: [] });
  });

  it.each([
    ['08/12/2026 a las 14:32'],
    ['8/12/2026 14:32'],
    ['08-12-2026 14:32'],
    ['08/12/26 14:32'],
    ['2026-12-08 14:32'],
    ['2026/12/08 14:32:59'],
    ['8 de diciembre de 2026 a las 2:32 p.m.'],
    ['08 dic 2026 02:32 p. m.'],
    ['08 dic. 2026 2:32PM'],
    ['08/12/2026 a las 02:32 PM'],
  ])('date/time %s', (when) => {
    expect(parseBancolombiaNotice(wrap('$150.000', when))?.occurred_at).toEqual(at1432);
  });

  it('date and time apart («Fecha: … Hora: …»)', () => {
    const text = 'Transferencia recibida. Valor: $150.000. Fecha: 08/12/2026. Hora: 14:32. Cuenta destino: *1234';
    expect(parseBancolombiaNotice(text)).toMatchObject({ amount: 150000, occurred_at: at1432, destination_account_last4: '1234' });
  });

  it.each([
    ['en tu cuenta *1234'],
    ['en su cuenta **1234'],
    ['en tu cuenta ****1234'],
    ['en tu cuenta xxxx1234'],
    ['en tu cuenta •••• 1234'],
    ['en tu Cuenta de Ahorros No. *1234'],
    ['en tu cuenta corriente terminada en 1234'],
    ['en la cta. *1234'],
    ['en tu cuenta: ***1234'],
  ])('masked account %s', (account) => {
    expect(parseBancolombiaNotice(wrap('$150.000', undefined, account))).toMatchObject({
      destination_account_last4: '1234',
      issues: [],
    });
  });

  it.each([
    ['Te transfirieron $150.000 a tu cuenta *1234 el 08/12/2026 14:32'],
    ['Has recibido $150.000 en tu cuenta *1234. 08/12/2026 14:32'],
    ['Recepción de transferencia por $150.000 en tu cuenta *1234. 08/12/2026 14:32'],
    ['Abono a tu cuenta *1234 por $150.000. 08/12/2026 14:32'],
    ['Recibiste un pago de $150.000 en tu cuenta *1234. 08/12/2026 14:32'],
  ])('wording: %s', (text) => {
    expect(parseBancolombiaNotice(text)).toMatchObject({ amount: 150000, occurred_at: at1432, destination_account_last4: '1234' });
  });

  it('wording only in the subject', () => {
    const body = 'Valor: $150.000. Cuenta *1234. 08/12/2026 14:32.';
    expect(parseBancolombiaNotice(body)).toBeNull();
    expect(parseBancolombiaNotice(body, { subject: 'Transferencia recibida' })).toMatchObject({ amount: 150000 });
  });

  it('ronda 4 P3-1: a subject with another amount, date or time makes it ambiguous; an agreeing one is fine', () => {
    const body = 'Recibiste una transferencia por $50.000 en tu cuenta *1234 el 08/12/2026 a las 14:32';
    expect(parseBancolombiaNotice(body, { subject: 'Recibiste $500.000' })).toBeNull();
    expect(parseBancolombiaNotice(body, { subject: 'Transferencia del 09/12/2026' })).toBeNull();
    expect(parseBancolombiaNotice(body, { subject: 'Transferencia 15:00' })).toBeNull();
    expect(parseBancolombiaNotice(body, { subject: 'Recibiste $50.000 el 08/12/2026 14:32' })).toMatchObject({ amount: 50000 });
    expect(parseBancolombiaNotice(body, { subject: 'Alertas y Notificaciones' })).toMatchObject({ amount: 50000 });
  });

  it('payer and reference by label', () => {
    const parsed = parseBancolombiaNotice(
      'Transferencia recibida. Remitente: Ana Ruiz. Valor: $150.000. Cuenta *1234. 08/12/2026 14:32. Comprobante No. 0012345',
    );
    expect(parsed).toMatchObject({ payer_name: 'ANA RUIZ', reference: '0012345' });
  });

  it.each([
    ['word amount', 'Recibiste una transferencia por 150 mil pesos en tu cuenta *1234. 08/12/2026 14:32'],
    ['amount in millions', 'Recibiste una transferencia por $1,5 millones en tu cuenta *1234. 08/12/2026 14:32'],
    ['two different amounts in different notations', 'Recibiste $150.000 en tu cuenta *1234. Saldo COP 900.000. 08/12/2026 14:32'],
    ['two different times', 'Recibiste $150.000 en tu cuenta *1234. 08/12/2026 14:32. Enviado 15:01'],
    ['time with meridiem out of range', 'Recibiste $150.000 en tu cuenta *1234. 08/12/2026 14:32 p.m.'],
    ['invalid named date', 'Recibiste $150.000 en tu cuenta *1234. 31 de febrero de 2026 14:32'],
    ['no time', 'Recibiste $150.000 en tu cuenta *1234 el 8 de diciembre de 2026'],
    ['outgoing wording', 'Realizaste una transferencia y recibiste $150.000 en tu cuenta *1234. 08/12/2026 14:32'],
  ])('never guesses: %s', (_name, text) => expect(parseBancolombiaNotice(text)).toBeNull());
});

describe('D18 · readBancolombiaNotice (text and HTML parts)', () => {
  const html =
    '<html><head><style>p{}</style></head><body><table><tr><td>Recibiste una transferencia por &#36;150.000</td></tr>' +
    '<tr><td>de JUAN P&Eacute;REZ en tu cuenta&nbsp;**1234</td></tr><tr><td>08/12/2026 a las 02:32&nbsp;p.m.</td></tr></table></body></html>';

  it('decodes entities and tags', () => {
    expect(htmlToText(html)).toContain('$150.000');
    expect(htmlToText(html)).toContain('JUAN PÉREZ');
    expect(htmlToText('<p>a&#x24;b &amp; c</p>')).toContain('a$b & c');
  });

  it('reads the HTML part when the text part is a «ver en el navegador» stub', () => {
    expect(readBancolombiaNotice({ subject: 'Alertas', text: 'Si no ves este correo, ábrelo en tu navegador.', html })).toMatchObject({
      amount: 150000,
      occurred_at: at('2026-12-08T19:32:00.000Z'),
      destination_account_last4: '1234',
      issues: [],
    });
  });

  it('text and HTML agree: one reading', () => {
    const text = 'Recibiste una transferencia por $150.000 de JUAN PEREZ en tu cuenta **1234, el 08/12/2026 a las 14:32';
    expect(readBancolombiaNotice({ text, html })).toMatchObject({ amount: 150000, issues: [] });
  });

  it('prefers the complete reading when one part lacks the account', () => {
    const text = 'Recibiste una transferencia por $150.000 el 08/12/2026 a las 14:32';
    expect(readBancolombiaNotice({ text, html })).toMatchObject({ destination_account_last4: '1234', issues: [] });
  });

  it.each([
    ['amount', 'Recibiste una transferencia por $151.000 en tu cuenta **1234, el 08/12/2026 a las 14:32'],
    ['time', 'Recibiste una transferencia por $150.000 en tu cuenta **1234, el 08/12/2026 a las 14:33'],
    ['account', 'Recibiste una transferencia por $150.000 en tu cuenta **9999, el 08/12/2026 a las 14:32'],
  ])('text and HTML disagree on %s: null (manual review)', (_name, text) => {
    expect(readBancolombiaNotice({ text, html })).toBeNull();
  });

  it.each([
    ['two amounts in the HTML', 'Recibiste una transferencia por $1.500.000 en tu cuenta **1234 el 08/12/2026 a las 14:32. Saldo $2.000.000'],
    ['another date in the HTML', 'Recibiste una transferencia por $150.000 en tu cuenta **1234 el 08/12/2026 a las 14:32 y 09/12/2026 10:00'],
    ['two times in the HTML', 'Recibiste una transferencia por $150.000 en tu cuenta **1234 el 08/12/2026 a las 14:32. Enviado 15:01'],
  ])('ronda 3 P1-1: one part reads and the other is an ambiguous notice (%s): null', (_name, htmlBody) => {
    const text = 'Recibiste una transferencia por $150.000 de JUAN PEREZ en tu cuenta **1234, el 08/12/2026 a las 14:32';
    expect(readBancolombiaNotice({ text, html: `<p>${htmlBody}</p>` })).toBeNull();
    expect(readBancolombiaNotice({ text: htmlBody, html: `<p>${text}</p>` })).toBeNull();
  });

  it('nothing readable: null', () => {
    expect(readBancolombiaNotice({ text: '', html: '' })).toBeNull();
    expect(readBancolombiaNotice({})).toBeNull();
  });
});
