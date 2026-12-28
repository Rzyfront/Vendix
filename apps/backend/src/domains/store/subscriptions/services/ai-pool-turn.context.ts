import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * QUI-1473 — the message being answered right now. While it is open, every AI
 * call made on its behalf (steps, verifier, sub-agents, tools) may finish it
 * even if a window of the store's AI pool filled meanwhile, up to the maximum
 * overrun (`aiPoolMayFinishMessage`). It carries no credentials or authority.
 */
export interface AiPoolTurn {
  /** Store whose pool let this message in; `null` until a check passes. */
  admittedStoreId: number | null;
  /** False once the message ended: work left behind gets no overrun. */
  open: boolean;
}

export const aiPoolTurnContext = new AsyncLocalStorage<AiPoolTurn>();

/**
 * Runs an agent turn as one message for the AI pool. `continuesStoreId` marks
 * a turn that goes on with a message the pool already let in. An async
 * generator resumes in its consumer's context, so every step re-enters it.
 */
export async function* runAsAiPoolTurn<T, R>(
  source: AsyncGenerator<T, R>,
  continuesStoreId: number | null = null,
): AsyncGenerator<T, R> {
  const parent = aiPoolTurnContext.getStore();
  // An agent inside another one belongs to the same message.
  if (parent?.open) return yield* source;
  const turn: AiPoolTurn = { admittedStoreId: continuesStoreId, open: true };
  const inTurn = <V>(work: () => V): V => aiPoolTurnContext.run(turn, work);
  let completed = false;
  try {
    let step = await inTurn(() => source.next());
    while (!step.done) {
      let input: unknown;
      try {
        input = yield step.value;
      } catch (error) {
        step = await inTurn(() => source.throw(error));
        continue;
      }
      step = await inTurn(() => source.next(input));
    }
    completed = true;
    return step.value;
  } finally {
    try {
      if (!completed) await inTurn(() => source.return(undefined as never));
    } finally {
      turn.open = false;
    }
  }
}
