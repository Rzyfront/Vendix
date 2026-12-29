/**
 * Fixes `Date` at `iso` for a spec whose code depends on the time of day (the
 * legal hours of advertising, QUI-1495). Timers and promises stay real.
 */
export function freezeDate(iso: string): void {
  jest.useFakeTimers({
    now: new Date(iso),
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  });
}
