import { Logger } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import {
  type GatewayConfig,
  lastStartWith,
  previousKeysOf,
  refusedByGateway,
} from '../../connectors/payment-gateways';
import type { PaymentEncryptionService } from '../../services/payment-encryption.service';
import type { WompiClient } from './wompi.client';
import type { WompiClientFactory } from './wompi.factory';
import { type WompiConfig, WompiEnvironment, type WompiTransactionData } from './wompi.types';

const logger = new Logger('WompiAccounts');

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

/**
 * The only rule of which accounts may hold a payment: the current one and those
 * replaced after it was created (unknown: all). It goes by the creation and not
 * by the last attempt, because each retry may have been made in another account.
 */
function mayHold({ replaced_at }: WompiAccount, startedAt: Date | null | undefined): boolean {
  return !replaced_at || !startedAt || startedAt <= lastStartWith(replaced_at);
}

/** Whether a payment of `startedAt` may be alive in an account the store no longer uses. */
export function startedInPreviousAccount(
  accounts: WompiAccount[],
  startedAt: Date | null | undefined,
): boolean {
  return accounts.some((account) => !!account.replaced_at && mayHold(account, startedAt));
}

/** Somebody is waiting, to charge or to see the payment confirmed. */
const WAITING_TIMEOUT_MS = 10_000;

/**
 * Clients of the accounts that may hold a payment of `startedAt`. A previous
 * account that stopped answering says nothing about what started after it.
 */
const clientsFor = (
  factory: WompiClientFactory,
  cacheKey: string,
  accounts: WompiAccount[],
  startedAt: Date | null | undefined,
): WompiClient[] =>
  accounts.flatMap((account, index) =>
    mayHold(account, startedAt)
      ? [factory.getClient(index ? `${cacheKey}-previous-${index}` : cacheKey, account.config)]
      : [],
  );

/**
 * Asks every account that may hold a payment of `startedAt`. «Not found» only if
 * all of them answered.
 */
export function wompiLookup(
  factory: WompiClientFactory,
  cacheKey: string,
  accounts: WompiAccount[],
  startedAt: Date | null | undefined,
): WompiLookup {
  const clients = clientsFor(factory, cacheKey, accounts, startedAt);
  if (clients.length === 1) return clients[0];

  const askAll = async <T>(
    ask: (client: WompiClient, timeoutMs?: number) => Promise<T>,
    timeoutMs?: number,
  ) => {
    const answers = await Promise.allSettled(
      // The current account goes first; a previous one never holds the answer for long.
      clients.map((client, index) =>
        ask(client, timeoutMs ?? (index ? WAITING_TIMEOUT_MS : undefined)),
      ),
    );
    const failures = answers.filter((a): a is PromiseRejectedResult => a.status === 'rejected');
    return {
      answered: answers.flatMap((a) => (a.status === 'fulfilled' ? [a.value] : [])),
      // The one worth retrying first: it decides what the person is told.
      failed: failures.find(({ reason }) => !refusedByGateway(reason)) ?? failures[0],
    };
  };
  return {
    async getTransaction(id, timeoutMs) {
      const { answered, failed } = await askAll(
        (client, limit) => client.getTransaction(id, limit),
        timeoutMs,
      );
      const found = answered.find((answer) => answer?.data?.id);
      if (!found && failed) throw failed.reason;
      return found ?? answered[0];
    },
    async getTransactionsByReference(reference, timeoutMs) {
      const { answered, failed } = await askAll(
        (client, limit) => client.getTransactionsByReference(reference, limit),
        timeoutMs,
      );
      const data: WompiTransactionData[] = answered.flatMap((answer) => answer?.data ?? []);
      // A declined attempt proves nothing while another account does not answer.
      const alive = data.some(({ status }) => ['PENDING', 'APPROVED'].includes(String(status)));
      if (!alive && failed) throw failed.reason;
      return { data };
    },
  };
}

/**
 * Before charging again a reference issued before the store changed accounts: the
 * new one does not know it, so it would charge what the customer's bank may still
 * approve in the previous one. Not knowing counts as alive.
 */
export async function assertNotPaidInPreviousAccount(
  factory: WompiClientFactory,
  cacheKey: string,
  accounts: WompiAccount[],
  payment: { gateway_reference?: string | null; created_at: Date | null },
): Promise<void> {
  if (
    !payment.gateway_reference ||
    !startedInPreviousAccount(accounts, payment.created_at)
  ) {
    return;
  }

  let statuses: string[];
  try {
    const found = await wompiLookup(
      factory,
      cacheKey,
      accounts,
      payment.created_at,
    ).getTransactionsByReference(payment.gateway_reference, WAITING_TIMEOUT_MS);
    statuses = (found?.data ?? []).map(({ status }) => String(status));
  } catch (error) {
    logger.warn(
      `Could not check ${payment.gateway_reference} in the previous Wompi account: ${(error as Error)?.message}`,
    );
    throw new VendixHttpException(
      ErrorCodes.PAY_GATEWAY_CHARGE_IN_PROGRESS_001,
      refusedByGateway(error)
        ? 'No pudimos verificar el pago anterior: Wompi ya no acepta las llaves de la cuenta donde empezó. Antes de usar otro medio de pago, la tienda debe confirmar en Wompi que ese pago no se hizo.'
        : 'No pudimos verificar si el pago anterior ya se hizo. Vuelve a intentar en un momento.',
    );
  }
  if (statuses.some((status) => ['PENDING', 'APPROVED'].includes(status))) {
    throw new VendixHttpException(ErrorCodes.PAY_GATEWAY_CHARGE_IN_PROGRESS_001);
  }
}

/** The account that received a payment, to ask it for the money back. */
export async function wompiOwner(
  factory: WompiClientFactory,
  cacheKey: string,
  accounts: WompiAccount[],
  payment: {
    transaction_id: string;
    gateway_reference?: string | null;
    created_at: Date | null;
  },
  timeoutMs?: number,
): Promise<WompiClient> {
  const clients = clientsFor(factory, cacheKey, accounts, payment.created_at);
  // Old payments did not save their reference: Wompi says it.
  const reference =
    clients.length > 1
      ? payment.gateway_reference ||
        (
          await wompiLookup(factory, cacheKey, accounts, payment.created_at).getTransaction(
            payment.transaction_id,
            timeoutMs,
          )
        )?.data?.reference
      : null;
  if (reference) {
    // The search by reference only sees the payments of its own account. All at
    // once: one after another would outlast the proxy.
    const found = await Promise.allSettled(
      clients.map((client) => client.getTransactionsByReference(reference, timeoutMs)),
    );
    const owner = found.findIndex(
      (answer) =>
        answer.status === 'fulfilled' &&
        answer.value?.data?.some(({ id }) => id === payment.transaction_id),
    );
    if (owner >= 0) return clients[owner];
    // The current one would refuse it as unknown: say what really happened.
    const failed = found.find((a): a is PromiseRejectedResult => a.status === 'rejected');
    if (failed) throw failed.reason;
  }
  return clients[0];
}
