import { type GatewayConfig, previousKeysOf } from '../../connectors/payment-gateways';
import type { PaymentEncryptionService } from '../../services/payment-encryption.service';
import type { WompiClient } from './wompi.client';
import type { WompiClientFactory } from './wompi.factory';
import { type WompiConfig, WompiEnvironment, type WompiTransactionData } from './wompi.types';

export interface WompiAccount {
  config: WompiConfig;
  /** When the store connected another account; null for the current one. */
  replaced_at: Date | null;
}

/** Only what it takes to ask for a payment: nothing can be charged with it. */
export type WompiLookup = Pick<WompiClient, 'getTransaction' | 'getTransactionsByReference'>;

/**
 * QUI-1405 · Wompi accounts that may hold a payment of the store: the current one
 * first, then those it had while there are payments or refunds on their way.
 */
export function wompiAccounts(
  customConfig: unknown,
  encryption: Pick<PaymentEncryptionService, 'decryptConfig'>,
): WompiAccount[] {
  const read = (keys: GatewayConfig): WompiConfig => {
    const config = encryption.decryptConfig(keys, 'wompi');
    return {
      public_key: config.public_key || '',
      private_key: config.private_key || '',
      events_secret: config.events_secret || '',
      integrity_secret: config.integrity_secret || '',
      environment: (config.environment as WompiEnvironment) || WompiEnvironment.SANDBOX,
    };
  };
  const raw = (customConfig ?? {}) as GatewayConfig;
  const previous = previousKeysOf(raw).flatMap((keys): WompiAccount[] => {
    try {
      return [{ config: read(keys), replaced_at: new Date(keys.replaced_at) }];
    } catch {
      return []; // Unreadable old keys never stop the current ones.
    }
  });
  return [{ config: read(raw), replaced_at: null }, ...previous];
}

/** Whether a payment of `startedAt` may be alive in an account the store no longer uses. */
export function startedInPreviousAccount(accounts: WompiAccount[], startedAt: Date): boolean {
  return accounts.some(({ replaced_at }) => !!replaced_at && startedAt <= replaced_at);
}

const clientOf = (
  factory: WompiClientFactory,
  cacheKey: string,
  { config }: WompiAccount,
  index: number,
): WompiClient => factory.getClient(index ? `${cacheKey}-previous-${index}` : cacheKey, config);

/** Asks every account. «Not found» only if all of them answered. */
export function wompiLookup(
  factory: WompiClientFactory,
  cacheKey: string,
  accounts: WompiAccount[],
): WompiLookup {
  const clients = accounts.map((account, index) => clientOf(factory, cacheKey, account, index));
  if (clients.length === 1) return clients[0];

  const askAll = async <T>(ask: (client: WompiClient) => Promise<T>) => {
    const answers = await Promise.allSettled(clients.map(ask));
    return {
      answered: answers.flatMap((a) => (a.status === 'fulfilled' ? [a.value] : [])),
      failed: answers.find((a): a is PromiseRejectedResult => a.status === 'rejected'),
    };
  };
  return {
    async getTransaction(id, timeoutMs) {
      const { answered, failed } = await askAll((client) => client.getTransaction(id, timeoutMs));
      const found = answered.find((answer) => answer?.data?.id);
      if (!found && failed) throw failed.reason;
      return found ?? answered[0];
    },
    async getTransactionsByReference(reference, timeoutMs) {
      const { answered, failed } = await askAll((client) =>
        client.getTransactionsByReference(reference, timeoutMs),
      );
      const data: WompiTransactionData[] = answered.flatMap((answer) => answer?.data ?? []);
      if (!data.length && failed) throw failed.reason;
      return { data };
    },
  };
}

/** The account that received a payment, to ask it for the money back. */
export async function wompiOwner(
  factory: WompiClientFactory,
  cacheKey: string,
  accounts: WompiAccount[],
  payment: { transaction_id: string; gateway_reference?: string | null },
  timeoutMs?: number,
): Promise<WompiClient> {
  const clients = accounts.map((account, index) => clientOf(factory, cacheKey, account, index));
  if (clients.length > 1 && payment.gateway_reference) {
    for (const client of clients) {
      // The search by reference only sees the payments of its own account.
      const found = await client
        .getTransactionsByReference(payment.gateway_reference, timeoutMs)
        .catch(() => null);
      if (found?.data?.some(({ id }) => id === payment.transaction_id)) return client;
    }
  }
  return clients[0];
}
