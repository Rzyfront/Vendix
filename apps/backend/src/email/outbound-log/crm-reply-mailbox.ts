import { randomBytes } from 'node:crypto';

/**
 * QUI-1198 P6: address rules of the inbox reply mailbox
 * (`bandeja-<32 hex>@<reception domain>`), shared by the Reply-To resolver,
 * the SQS consumer that routes received mail and the reply receiver.
 */
export const CRM_REPLY_MAILBOX_ADDRESS = /^(bandeja-[0-9a-f]{32})@([^@]+)$/;

/** 128 random bits: the address cannot be guessed from the store. */
export function generateCrmReplyLocalPart(): string {
  return `bandeja-${randomBytes(16).toString('hex')}`;
}
