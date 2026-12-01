import { Injectable, OnDestroy, inject, signal } from '@angular/core';
import { Subject } from 'rxjs';
import { StreamTicketService } from '../../../../../../core/services/stream-ticket.service';
import { CrmInboxService } from './crm-inbox.service';
import { CrmInboxEvent } from './crm-inbox.interface';

export type CrmStreamState = 'idle' | 'connecting' | 'open' | 'reconnecting';

/** What the inbox should do: apply one event, or re-read everything. */
export type CrmStreamSignal =
  | { kind: 'event'; event: CrmInboxEvent }
  | { kind: 'resync' };

const EVENT_TYPES = ['crm.message', 'crm.conversation'] as const;
const MAX_BACKOFF_MS = 30_000;

/**
 * SSE of the inbox (`GET …/conversations/stream`). Provided by the inbox page,
 * so it lives and dies with it.
 *
 * The server sends named events (`event: crm.message`) with ids and states
 * only; the page re-reads through REST. EventSource cannot send headers, so it
 * uses an ephemeral single-use `?stream_ticket=` via `StreamTicketService`.
 * Reconnection is explicit with backoff, and every reconnection emits `resync`
 * because events published while disconnected are lost.
 */
@Injectable()
export class CrmInboxStreamService implements OnDestroy {
  private readonly inbox = inject(CrmInboxService);
  private readonly streamTicket = inject(StreamTicketService);
  private source: EventSource | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private generation = 0;
  private stopped = true;

  readonly state = signal<CrmStreamState>('idle');
  private readonly signals$ = new Subject<CrmStreamSignal>();
  readonly signals = this.signals$.asObservable();

  connect(): void {
    this.stopped = false;
    void this.open();
  }

  disconnect(): void {
    this.stopped = true;
    this.generation += 1;
    this.clearRetry();
    this.source?.close();
    this.source = null;
    this.state.set('idle');
  }

  ngOnDestroy(): void {
    this.disconnect();
    this.signals$.complete();
  }

  private async open(): Promise<void> {
    if (this.stopped) return;
    const generation = ++this.generation;
    this.state.set(this.attempt > 0 ? 'reconnecting' : 'connecting');

    let url: string;
    try {
      url = await this.streamTicket.streamUrl(`${this.inbox.baseUrl}/stream`);
    } catch (err) {
      if (generation !== this.generation || this.stopped) return;
      if (this.streamTicket.isAuthError(err)) {
        this.state.set('idle');
        return;
      }
      this.scheduleRetry();
      return;
    }

    if (generation !== this.generation || this.stopped) return;

    const source = new EventSource(url);
    this.source = source;

    source.onopen = () => {
      if (this.source !== source) return;
      const wasRetry = this.attempt > 0;
      this.attempt = 0;
      this.state.set('open');
      if (wasRetry) this.signals$.next({ kind: 'resync' });
    };
    for (const type of EVENT_TYPES) {
      source.addEventListener(type, (message) => {
        if (this.source !== source) return;
        this.handle((message as MessageEvent).data);
      });
    }
    source.onerror = () => {
      source.close();
      if (this.source === source) this.source = null;
      if (!this.stopped && generation === this.generation) this.scheduleRetry();
    };
  }

  private handle(data: unknown): void {
    if (typeof data !== 'string') return;
    try {
      const event = JSON.parse(data) as CrmInboxEvent;
      if (typeof event?.conversation_id === 'number') {
        this.signals$.next({ kind: 'event', event });
      }
    } catch {
      // Malformed payload: ignore, the next resync covers it.
    }
  }

  private scheduleRetry(): void {
    this.clearRetry();
    this.attempt += 1;
    this.state.set('reconnecting');
    const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (this.attempt - 1));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped) void this.open();
    }, delay);
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }
}
