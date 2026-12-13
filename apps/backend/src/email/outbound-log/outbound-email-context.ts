import { AsyncLocalStorage } from 'async_hooks';
import type { OutboundEmailLogContext } from '../interfaces/email.interface';

const storage = new AsyncLocalStorage<OutboundEmailLogContext>();

/**
 * QUI-1198: implicit outbound-email context. A caller that wraps a template
 * dispatch (`OutboundEmailContext.run(ctx, () => dispatch())`) refines the
 * inbox context the template sender builds (`buildTemplateOutboundLog`).
 *
 * Opt-in only (r4 H2): `EmailService` never reads it, so an internal email
 * sent inside a `run` is not recorded. Only explicit `options.outbound_log`
 * records a send; the audit spec pins that `buildTemplateOutboundLog` is
 * the only reader of `current()`.
 */
export const OutboundEmailContext = {
  run<T>(context: OutboundEmailLogContext, fn: () => T): T {
    return storage.run(context, fn);
  },
  current(): OutboundEmailLogContext | undefined {
    return storage.getStore();
  },
};
