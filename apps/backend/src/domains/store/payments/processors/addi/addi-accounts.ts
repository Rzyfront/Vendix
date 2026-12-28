import { createHash, timingSafeEqual } from 'crypto';
import {
  DISCONNECTED_AT_KEY,
  type GatewayConfig,
  previousKeysOf,
} from '../../connectors/payment-gateways';
import type { PaymentEncryptionService } from '../../services/payment-encryption.service';
import { type AddiConfig, AddiEnvironment } from './addi.types';

type Decrypt = Pick<PaymentEncryptionService, 'decryptConfig'>;

export interface AddiAccount {
  /** Mark that ties a payment to the account it was asked to (never a key). */
  id: string;
  config: AddiConfig;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

function readAccount(keys: GatewayConfig, encryption: Decrypt): AddiAccount {
  const saved = encryption.decryptConfig(keys, 'addi');
  const config: AddiConfig = {
    client_id: text(saved.client_id),
    client_secret: text(saved.client_secret),
    ally_slug: text(saved.ally_slug),
    callback_user: text(saved.callback_user),
    callback_password: text(saved.callback_password),
    environment:
      saved.environment === AddiEnvironment.PRODUCTION
        ? AddiEnvironment.PRODUCTION
        : AddiEnvironment.SANDBOX,
  };
  const id = createHash('sha256')
    .update(`${config.environment}:${config.client_id}`)
    .digest('hex')
    .slice(0, 16);
  return { id, config };
}

/** The account that can charge now, or null while Addi is not connected. */
export function currentAddiAccount(customConfig: unknown, encryption: Decrypt): AddiAccount | null {
  const raw = customConfig as GatewayConfig | null;
  if (!raw || raw[DISCONNECTED_AT_KEY]) return null;
  const account = readAccount(raw, encryption);
  const { client_id, client_secret, ally_slug, callback_user, callback_password } = account.config;
  return client_id && client_secret && ally_slug && callback_user && callback_password
    ? account
    : null;
}

/**
 * The account a payment was asked to. The store may have connected another one, or
 * disconnected Addi: those keys only confirm or return what was already asked.
 */
export function addiAccountOf(
  customConfig: unknown,
  encryption: Decrypt,
  accountId: string,
): AddiAccount | null {
  const raw = customConfig as GatewayConfig | null;
  if (!raw || !accountId) return null;
  for (const keys of [raw, ...previousKeysOf(raw)]) {
    try {
      const account = readAccount(keys, encryption);
      if (account.id === accountId) return account;
    } catch {
      // Unreadable old keys never stop the others.
    }
  }
  return null;
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/** Whether the `Authorization` header carries this account's notice credentials. */
export function isNoticeOf(account: AddiAccount, authorization: string | undefined): boolean {
  const { callback_user, callback_password } = account.config;
  if (!callback_user || !callback_password) return false;
  const [scheme, value] = (authorization ?? '').split(' ');
  if (scheme?.toLowerCase() !== 'basic' || !value) return false;
  const given = Buffer.from(value, 'base64').toString('utf8');
  return timingSafeEqual(digest(given), digest(`${callback_user}:${callback_password}`));
}
