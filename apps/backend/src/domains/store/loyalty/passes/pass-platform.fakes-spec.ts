import { generateKeyPairSync } from 'crypto';
import type { IssuerCredentials, PassNotice, PassPlatform, PassToSync } from './pass-platform';

/** Billetera de prueba: anota lo que recibe y falla cuando se le pide. */
export class FakePassPlatform implements PassPlatform {
  readonly platform = 'google' as const;
  readonly checked: IssuerCredentials[] = [];
  readonly synced: PassToSync[] = [];
  readonly notified: PassNotice[] = [];
  onCheck: (issuer: IssuerCredentials) => void | Promise<void> = () => undefined;
  onSync: (pass: PassToSync) => void | Promise<void> = () => undefined;

  async check(issuer: IssuerCredentials): Promise<void> {
    this.checked.push(issuer);
    await this.onCheck(issuer);
  }

  async sync(pass: PassToSync): Promise<void> {
    this.synced.push(pass);
    await this.onSync(pass);
  }

  async notify(_pass: { id: number }, _issuer: IssuerCredentials, notice: PassNotice) {
    this.notified.push(notice);
    return 'sent' as const;
  }
}

/** Archivo de cuenta de servicio con una clave creada en el momento. */
export function fakeServiceAccount(name = 'prueba', modulusLength = 2048) {
  const private_key = generateKeyPairSync('rsa', { modulusLength })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  const email = `${name}@example-project.iam.gserviceaccount.com`;
  return {
    private_key,
    email,
    file: JSON.stringify({
      type: 'service_account',
      client_email: email,
      private_key_id: 'abc123',
      private_key,
    }),
  };
}
