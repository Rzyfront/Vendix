import { looksLikeTransferNotice, parseBancolombiaNotice, parseMoney } from './bancolombia-notice.parser';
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
  it('(a) Transferencia recibida, US amount, 24 h time, from fixture', async () => {
    expect(parseBancolombiaNotice(await fixtureText('bancolombia-a-text.eml'))).toEqual({
      amount: 150000,
      currency: 'COP',
      occurred_at: at('2026-12-08T19:32:00.000Z'),
      destination_account_last4: '1234',
      payer_name: 'JUAN PEREZ GOMEZ',
      reference: null,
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
    expect(parsed).toMatchObject({ amount: 50000, destination_account_last4: null, payer_name: null, reference: null });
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
    expect(parsed).toMatchObject({ amount: 150000, destination_account_last4: null });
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
