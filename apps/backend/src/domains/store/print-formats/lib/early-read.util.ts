/**
 * Starts a read-only query now so its result is ready when the document needs
 * it, instead of one trip after another (QUI-1396). The caller still awaits it
 * in the usual place: a failure surfaces there, never as an unhandled
 * rejection when an earlier step ends the render first.
 */
export function startEarly<T>(read: () => Promise<T>): Promise<T> {
  const pending = (async (): Promise<T> => read())();
  pending.catch(() => undefined);
  return pending;
}
