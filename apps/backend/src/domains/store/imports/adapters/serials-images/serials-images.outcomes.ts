import type { ImportRunItem, LaterActivity, RevertBlockReason, RevertOutcome } from '../../contracts/imports-contract';

/** Outcome of an item that is not undone, as every other target reports it. */
export function blockedOutcome(item: ImportRunItem, reason: RevertBlockReason, ref?: LaterActivity['ref']): RevertOutcome {
  if (reason === 'not_found') {
    return { item_id: item.id, status: 'not_applicable', reason, message_key: 'imports.revert.blocked.not_found' };
  }
  if (reason === 'already_reverted') return { item_id: item.id, status: 'reverted', reason };
  return { item_id: item.id, status: 'blocked', reason, message_key: `imports.revert.blocked.${reason}`, ...(ref ? { ref } : {}) };
}
