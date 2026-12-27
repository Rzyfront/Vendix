import { Observable } from 'rxjs';

export interface VexiReplayCursor {
  stream_id: string;
  sequence: number;
  /** First sequence a merged frame covers; absent = only its own. */
  from?: number;
  objective_id?: string;
  checkpoint?: number;
}
export class VexiStreamTransportError extends Error {
  constructor(
    readonly replaySupported: boolean,
    message = 'Se perdió la conexión. Consulta el objetivo o la conversación antes de reintentar.',
  ) {
    super(message);
  }
}

/** A reconnect only reattaches to the SAME consumed intent. No prompt/POST/redispatch. */
export function replayEventSource<
  T extends { type: string; replay?: VexiReplayCursor },
>(
  streamId: string,
  getUrl: (cursor?: VexiReplayCursor) => string | Promise<string>,
  replaySupported = false,
  createSource: (url: string) => EventSource = (url) => new EventSource(url),
  onDiscontinuity: () => void = () => undefined,
  /** Attaches to a turn already running, after this sequence. */
  initial?: VexiReplayCursor,
): Observable<T> {
  return new Observable<T>((subscriber) => {
    let source: EventSource | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let cursor: VexiReplayCursor | undefined = initial;
    let reconnects = 0;
    let connectGen = 0;
    let closed = false;
    const fail = (message?: string) => {
      source?.close();
      subscriber.error(new VexiStreamTransportError(replaySupported, message));
    };
    const isAuthStatus = (err: unknown): boolean => {
      if (typeof err !== 'object' || err === null || !('status' in err)) {
        return false;
      }
      const status = (err as { status?: unknown }).status;
      return status === 401 || status === 403;
    };
    const attach = (url: string) => {
      if (closed || subscriber.closed) return;
      if (!url) {
        fail('Sesión no válida. Vuelve a iniciar sesión.');
        return;
      }
      const connection = createSource(url);
      source = connection;
      connection.addEventListener('ai-chunk', (event) => {
        if (closed || subscriber.closed || source !== connection) return;
        let chunk: T;
        try {
          chunk = JSON.parse((event as MessageEvent).data) as T;
        } catch {
          fail('Respuesta del servidor no válida.');
          return;
        }
        if (chunk.replay) {
          const next = chunk.replay;
          replaySupported = true;
          if (
            next.stream_id !== streamId ||
            !Number.isSafeInteger(next.sequence) ||
            next.sequence < 1
          ) {
            fail();
            return;
          }
          if (next.sequence <= (cursor?.sequence ?? 0)) return;
          // Nothing may be missing in between (a merged frame covers a range).
          if ((next.from ?? next.sequence) > (cursor?.sequence ?? 0) + 1) {
            fail();
            return;
          }
          cursor = next;
        } else if (replaySupported) {
          // A reconciliation error may be emitted before a replay session attaches.
          if (chunk.type !== 'error') {
            fail();
            return;
          }
        }
        subscriber.next(chunk);
        if (chunk.type === 'done' || chunk.type === 'error') {
          source?.close();
          subscriber.complete();
        }
      });
      connection.onerror = () => {
        if (closed || subscriber.closed || source !== connection) return;
        onDiscontinuity();
        connection.close(); // Never allow EventSource's implicit single-use-intent retry.
        source = undefined;
        if (replaySupported && reconnects++ < 2)
          retry = setTimeout(connect, 150);
        else fail();
      };
    };
    const connect = () => {
      if (closed) return;
      const gen = ++connectGen;
      if (reconnects) onDiscontinuity();
      const targetCursor =
        cursor ??
        (reconnects ? { stream_id: streamId, sequence: 0 } : undefined);
      let resolved: string | Promise<string>;
      try {
        resolved = getUrl(targetCursor);
      } catch (err) {
        fail(
          isAuthStatus(err)
            ? 'Sesión no válida. Vuelve a iniciar sesión.'
            : undefined,
        );
        return;
      }
      if (typeof resolved === 'string') {
        attach(resolved);
        return;
      }
      void resolved.then(
        (url) => {
          if (closed || subscriber.closed || gen !== connectGen) return;
          attach(url);
        },
        (err) => {
          if (closed || subscriber.closed || gen !== connectGen) return;
          fail(
            isAuthStatus(err)
              ? 'Sesión no válida. Vuelve a iniciar sesión.'
              : undefined,
          );
        },
      );
    };
    connect();
    return () => {
      closed = true;
      connectGen += 1;
      if (retry) clearTimeout(retry);
      source?.close(); // Only detaches this reader: the turn goes on in the server.
    };
  });
}

/** Opaque cursor fields only. The prompt and tool arguments never enter a URL. */
export function replayStreamUrl(
  url: string,
  cursor?: VexiReplayCursor,
): string {
  if (!url || !cursor) return url;
  const query = new URLSearchParams({
    after_sequence: String(cursor.sequence),
  });
  if (cursor.objective_id) query.set('objective_id', cursor.objective_id);
  if (cursor.checkpoint !== undefined)
    query.set('checkpoint', String(cursor.checkpoint));
  return `${url}&${query.toString()}`;
}

/** A previous assistant message cannot prove THIS interrupted turn completed. */
export function isPersistedStreamReply(
  message: { role?: string; metadata?: unknown } | undefined,
  streamId?: string,
): boolean {
  if (message?.role !== 'assistant') return false;
  if (!streamId) return true; // Legacy OFF reconciliation keeps its old contract.
  return (
    !!message.metadata &&
    typeof message.metadata === 'object' &&
    (message.metadata as Record<string, unknown>)['stream_id'] === streamId
  );
}
