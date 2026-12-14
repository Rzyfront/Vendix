import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';

import { NotificationsApiService } from '../../../../../../core/services/notifications.service';
import {
  IMPORT_PROGRESS_EVENT,
  type ImportProgressEvent,
  isImportRunStatus,
} from '../../../../../../shared/constants/imports-contract';

/** Signals of the stream for one import (ODD §13.1). */
export type ImportProgressSignal =
  | { kind: 'open' }
  | { kind: 'event'; event: ImportProgressEvent }
  /** The connection dropped; `failures` counts consecutive drops. */
  | { kind: 'error'; failures: number };

/** Delay before reconnecting, in ms, by consecutive failure (backoff). */
export const IMPORT_SSE_RECONNECT_MS: readonly number[] = [1_000, 3_000, 10_000, 30_000];

/** Opens the browser stream; replaceable in specs. */
export type ImportEventSourceFactory = (url: string) => EventSource;

/**
 * Narrows a message of the store stream to an `import.progress` event of the
 * given import. The stream is shared with the bell and other domains, so
 * anything else is ignored. Partial events (an older publisher) are accepted
 * when the identifying fields are present; missing numbers default to 0.
 */
export function parseImportProgress(raw: unknown, publicId: string): ImportProgressEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  if (data['type'] !== IMPORT_PROGRESS_EVENT || data['public_id'] !== publicId) return null;
  if (!isImportRunStatus(data['status'])) return null;
  const percent = typeof data['percent'] === 'number' && Number.isFinite(data['percent']) ? data['percent'] : 0;
  return {
    ...(data as unknown as ImportProgressEvent),
    percent: Math.min(100, Math.max(0, Math.round(percent))),
    needs_input_reason: (data['needs_input_reason'] as ImportProgressEvent['needs_input_reason']) ?? null,
    eta_range: Array.isArray(data['eta_range']) ? (data['eta_range'] as [number, number]) : null,
    message_key: typeof data['message_key'] === 'string' ? data['message_key'] : '',
  };
}

/**
 * `import.progress` of one import over the store notifications stream
 * (published only to the person who started it). It authenticates with a
 * single-use stream ticket, so it reconnects explicitly with backoff; the
 * consumer polls `GET store/imports/:public_id` while the stream is down
 * (other people who can read the import always poll).
 */
@Injectable({ providedIn: 'root' })
export class ImportProgressSse {
  private readonly notifications = inject(NotificationsApiService);
  private factory: ImportEventSourceFactory = (url) => new EventSource(url);

  /** Specs replace the browser stream. */
  useFactory(factory: ImportEventSourceFactory): void {
    this.factory = factory;
  }

  watch(publicId: string): Observable<ImportProgressSignal> {
    return new Observable<ImportProgressSignal>((observer) => {
      let source: EventSource | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let failures = 0;
      let closed = false;

      const open = async (): Promise<void> => {
        let url: string;
        try {
          url = await this.notifications.getSseUrl();
        } catch {
          fail();
          return;
        }
        if (closed) return;
        let es: EventSource;
        try {
          es = this.factory(url);
        } catch {
          fail();
          return;
        }
        source = es;
        es.onopen = () => {
          if (closed || source !== es) return;
          failures = 0;
          observer.next({ kind: 'open' });
        };
        es.onmessage = (message: MessageEvent) => {
          if (closed || source !== es) return;
          let data: unknown;
          try {
            data = JSON.parse(String(message.data));
          } catch {
            return;
          }
          const event = parseImportProgress(data, publicId);
          if (event) observer.next({ kind: 'event', event });
        };
        es.onerror = () => {
          if (source !== es) return;
          es.close();
          source = null;
          fail();
        };
      };

      const fail = (): void => {
        if (closed) return;
        failures += 1;
        observer.next({ kind: 'error', failures });
        const delay = IMPORT_SSE_RECONNECT_MS[Math.min(failures - 1, IMPORT_SSE_RECONNECT_MS.length - 1)];
        timer = setTimeout(() => void open(), delay);
      };

      void open();

      return () => {
        closed = true;
        if (timer) clearTimeout(timer);
        source?.close();
        source = null;
      };
    });
  }
}
