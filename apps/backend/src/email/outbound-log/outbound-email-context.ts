import { AsyncLocalStorage } from 'async_hooks';
import type { OutboundEmailLogContext } from '../interfaces/email.interface';

const storage = new AsyncLocalStorage<OutboundEmailLogContext>();

/**
 * QUI-1198: implicit outbound-email context. A caller that wraps a whole send
 * (a flow sender, a template dispatcher) can record it without changing every
 * `EmailService` call: `OutboundEmailContext.run(ctx, () => send())`.
 * The explicit `options.outbound_log` of a send always wins over this one.
 */
export const OutboundEmailContext = {
  run<T>(context: OutboundEmailLogContext, fn: () => T): T {
    return storage.run(context, fn);
  },
  current(): OutboundEmailLogContext | undefined {
    return storage.getStore();
  },
};
