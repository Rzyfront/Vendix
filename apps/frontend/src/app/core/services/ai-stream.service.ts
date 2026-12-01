import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from '../../../environments/environment';
import { StreamTicketService } from './stream-ticket.service';

export interface AIStreamEvent {
  type: 'text' | 'done' | 'error';
  content?: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  error?: string;
}

@Injectable({ providedIn: 'root' })
export class AIStreamService {
  private readonly apiUrl = environment.apiUrl;
  private readonly streamTicket = inject(StreamTicketService);

  streamRun(
    appKey: string,
    variables?: Record<string, string>,
    _token?: string,
  ): Observable<AIStreamEvent> {
    return new Observable<AIStreamEvent>((subscriber) => {
      let closed = false;
      let eventSource: EventSource | null = null;

      const extraParams: Record<string, string> = {};
      if (variables) {
        Object.entries(variables).forEach(([key, value]) => {
          if (value) extraParams[key] = value;
        });
      }

      void this.streamTicket
        .streamUrl(`${this.apiUrl}/store/ai/stream/${appKey}`, extraParams)
        .then(
          (url) => {
            if (closed) return;
            eventSource = new EventSource(url);

            eventSource.addEventListener('ai-chunk', (event: MessageEvent) => {
              if (closed) return;
              try {
                const data: AIStreamEvent = JSON.parse(event.data);
                subscriber.next(data);

                if (data.type === 'done' || data.type === 'error') {
                  eventSource?.close();
                  subscriber.complete();
                }
              } catch {
                subscriber.next({
                  type: 'error',
                  error: 'Failed to parse stream data',
                });
                eventSource?.close();
                subscriber.complete();
              }
            });

            eventSource.onerror = () => {
              if (closed) return;
              subscriber.next({
                type: 'error',
                error: 'Stream connection lost',
              });
              eventSource?.close();
              subscriber.complete();
            };
          },
          () => {
            if (closed) return;
            subscriber.next({ type: 'error', error: 'Stream connection lost' });
            subscriber.complete();
          },
        );

      // Cleanup on unsubscribe
      return () => {
        closed = true;
        eventSource?.close();
      };
    });
  }
}
