import { generateKeyPairSync } from 'crypto';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { redactAuditSecrets } from '@common/audit/audit-redaction.util';
import { CreateIssuerDto, UpdateIssuerDto } from '../dto/loyalty-issuer.dto';
import { colombiaDay, daysLeft, endOfColombiaDay, expiryStage } from './issuer-expiry';
import { assertCanSign, parseServiceAccount } from './issuer-key';
import { PassPlatformError, safeReason } from './pass-platform';
import { fakeServiceAccount } from './pass-platform.fakes-spec';

const errorOf = (run: () => unknown): any => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return null;
};

describe('clave de un emisor (QUI-1492)', () => {
  const account = fakeServiceAccount();

  it('lee el archivo de Google y firma con su clave', () => {
    expect(parseServiceAccount(account.file)).toEqual({
      service_account_email: account.email,
      key_id: 'abc123',
      private_key: account.private_key,
    });
    expect(() => assertCanSign(account.private_key)).not.toThrow();
  });

  it('rechaza lo que no sirve sin repetir nada del archivo', () => {
    const change = (patch: object) => JSON.stringify({ ...JSON.parse(account.file), ...patch });
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    for (const file of [
      'no es json',
      'null',
      '[]',
      account.private_key,
      change({ type: 'authorized_user' }),
      change({ client_email: 'alguien@example.com' }),
      change({ private_key: account.private_key.slice(0, 400) }),
      change({ private_key: ec }),
      fakeServiceAccount('corta', 1024).file,
    ]) {
      const error = errorOf(() => parseServiceAccount(file));
      expect(error).toMatchObject({ errorCode: 'LOYALTY_ISSUER_KEY_INVALID' });
      expect(error.cause).toBeUndefined();
      expect(JSON.stringify(error.getResponse())).not.toMatch(/PRIVATE KEY|example/);
    }
  });

  it('la auditoría general tapa el archivo que viaja en la petición', () => {
    const body = { label: 'Vendix', service_account_secret: account.file };
    expect(redactAuditSecrets(body)).toEqual({
      label: 'Vendix',
      service_account_secret: '[REDACTED]',
    });
  });

  it('un error desconocido se guarda sin su texto', () => {
    const leak = Object.assign(new Error(account.private_key), { code: 'ERR_OSSL' });
    expect(safeReason(leak)).toBe('Falla inesperada (Error, ERR_OSSL)');
    expect(safeReason(account.private_key)).toBe('Falla inesperada');
    expect(safeReason(new PassPlatformError('Google no responde'))).toBe('Google no responde');
  });

  it('valida lo que escribe la persona', () => {
    const fields = (type: any, value: object) =>
      validateSync(plainToInstance(type, value) as object).map((error) => error.property);
    const good = { label: ' Vendix ', issuer_id: '3388000000000000001', service_account_secret: '{}' };
    expect(fields(CreateIssuerDto, { ...good, expires_on: '2028-02-29', organization_id: null })).toEqual([]);
    expect(fields(CreateIssuerDto, { ...good, label: '  ', issuer_id: 'abc', expires_on: '2027-02-31' })).toEqual([
      'label', 'issuer_id', 'expires_on',
    ]);
    expect(fields(UpdateIssuerDto, { expires_on: null })).toEqual([]);
    expect(fields(UpdateIssuerDto, { service_account_secret: 'x'.repeat(10_001) })).toEqual(['service_account_secret']);
  });
});

describe('vencimiento de un emisor (QUI-1492)', () => {
  const expires = endOfColombiaDay('2027-03-10');

  it('cuenta días de calendario en Colombia', () => {
    expect(colombiaDay(expires)).toBe('2027-03-10');
    expect(daysLeft(expires, new Date('2027-03-09T13:00:00Z'))).toBe(1);
    // 8 p. m. del 9 en Colombia: en UTC ya es 10.
    expect(daysLeft(expires, new Date('2027-03-10T01:00:00Z'))).toBe(1);
    expect(daysLeft(expires, new Date('2027-03-11T04:00:00Z'))).toBe(0);
    expect(daysLeft(expires, new Date('2027-03-11T06:00:00Z'))).toBe(-1);
  });

  it('cambia de aviso justo a los 60, 30, 15, 7 y 1 días', () => {
    const changes: Array<[number, unknown]> = [];
    let previous: unknown = null;
    for (let days = 90; days >= -3; days--) {
      const stage = expiryStage(days);
      if (stage !== previous) changes.push([days, stage]);
      previous = stage;
    }
    expect(changes).toEqual([[60, 60], [30, 30], [15, 15], [7, 7], [1, 1], [-1, 'expired']]);
  });
});
