import { randomBytes } from 'node:crypto';

/**
 * QUI-1198 P6: address rules of the inbox reply mailbox
 * (`bandeja-<32 hex>@<reception domain>`), shared by the Reply-To resolver,
 * the SQS consumer that routes received mail and the reply receiver.
 */
export const CRM_REPLY_MAILBOX_ADDRESS = /^(bandeja-[0-9a-f]{32})@([^@]+)$/;

/** Same approved domains as the document inbox (`facturas-`) and flows (`flujos-`). */
const APPROVED_RECEPTION_DOMAINS = {
  production: 'recepcion.vendix.online',
  staging: 'recepcion-stg.vendix.online',
} as const;

type ConfigReader = { get<T = string>(key: string, fallback?: T): T | undefined };

/** `true` only when the environment receives email (`EMAIL_RECEPTION_ENABLED=true`). */
export function emailReceptionEnabled(config: ConfigReader): boolean {
  return config.get<string>('EMAIL_RECEPTION_ENABLED', 'false') === 'true';
}

/** Reception domain of the SES pipeline, or `null` when it is not an approved one. */
export function crmReplyReceptionDomain(config: ConfigReader): string | null {
  const environment = config.get<string>('EMAIL_RECEPTION_ENVIRONMENT', 'staging');
  if (environment !== 'production' && environment !== 'staging') return null;
  const domain = config.get<string>(
    'EMAIL_RECEPTION_DOMAIN',
    APPROVED_RECEPTION_DOMAINS[environment],
  );
  return domain === APPROVED_RECEPTION_DOMAINS[environment] ? domain : null;
}

/** 128 random bits: the address cannot be guessed from the store. */
export function generateCrmReplyLocalPart(): string {
  return `bandeja-${randomBytes(16).toString('hex')}`;
}
