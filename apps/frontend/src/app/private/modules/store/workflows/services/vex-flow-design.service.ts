import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { StreamTicketService } from '../../../../../core/services/stream-ticket.service';
import type { WorkflowDefinitionV1 } from '../../../../../shared/workflows/contract/workflow-contract';

/** `POST store/workflows/vex-design/:id/stream-intent` (QUI-1094). */
export interface VexFlowStreamIntentResponse {
  conversation_id: number;
  stream_id: string;
  replay_enabled?: boolean;
  history_depth: number;
  can_discard: boolean;
}

/** Frame `flow_draft`: Vex applied (or undid) a validated change. */
export interface VexFlowDraftFrame {
  type: 'flow_draft';
  op: 'apply' | 'discard';
  definition_id: number;
  definition: WorkflowDefinitionV1;
  summary: string | null;
  history_depth: number;
  can_discard: boolean;
}

export interface VexFlowStreamChunk {
  type: string;
  content?: string;
  error?: string;
  code?: string;
  tool?: { id?: string; name?: string; summary?: string; failed?: boolean };
  op?: 'apply' | 'discard';
  definition_id?: number;
  definition?: WorkflowDefinitionV1;
  summary?: string | null;
  history_depth?: number;
  can_discard?: boolean;
}

export interface VexFlowDiscardResponse {
  ok: true;
  /** The editor had manual edits after Vex's last change: they were kept. */
  kept_editor_draft?: true;
  definition_id: number;
  definition: WorkflowDefinitionV1;
  summary: string | null;
  history_depth: number;
  can_discard: boolean;
}

/**
 * QUI-1094 — «Diseñar con Vex» en el editor de flujos: handshake, SSE y
 * deshacer. Mismo transporte que el chat de diseño del editor de apps.
 */
@Injectable({ providedIn: 'root' })
export class VexFlowDesignService {
  private readonly http = inject(HttpClient);
  private readonly streamTicket = inject(StreamTicketService);
  private readonly baseUrl = `${environment.apiUrl}/store/workflows/vex-design`;

  createStreamIntent(
    definitionId: number,
    payload: { content: string; draft: WorkflowDefinitionV1 | null; conversationId?: number | null },
  ): Observable<VexFlowStreamIntentResponse> {
    return this.http
      .post<{ data: VexFlowStreamIntentResponse }>(`${this.baseUrl}/${definitionId}/stream-intent`, {
        content: payload.content,
        ...(payload.draft ? { draft: payload.draft } : {}),
        ...(payload.conversationId ? { conversation_id: payload.conversationId } : {}),
      })
      .pipe(map((res) => res.data));
  }

  stream(
    definitionId: number,
    conversationId: number,
    streamId: string,
    createSource: (url: string) => EventSource = (url) => new EventSource(url),
  ): Observable<VexFlowStreamChunk> {
    return new Observable<VexFlowStreamChunk>((subscriber) => {
      let source: EventSource | null = null;
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        source?.close();
      };

      void this.streamTicket
        .streamUrl(`${this.baseUrl}/${definitionId}/stream`, {
          conversation_id: conversationId,
          stream_id: streamId,
        })
        .then(
          (url) => {
            if (closed || subscriber.closed) return;
            if (!url) {
              subscriber.error(new Error('Sesión no válida. Vuelve a iniciar sesión.'));
              return;
            }
            source = createSource(url);
            source.addEventListener('ai-chunk', (event) => {
              if (closed || subscriber.closed) return;
              try {
                const chunk = JSON.parse((event as MessageEvent).data) as VexFlowStreamChunk;
                subscriber.next(chunk);
                if (chunk.type === 'done' || chunk.type === 'error') {
                  close();
                  subscriber.complete();
                }
              } catch {
                close();
                subscriber.error(new Error('Respuesta del servidor no válida.'));
              }
            });
            source.onerror = () => {
              if (closed || subscriber.closed) return;
              close();
              subscriber.error(new Error('Se interrumpió la conexión con Vex. Intenta nuevamente.'));
            };
          },
          (err) => {
            if (closed || subscriber.closed) return;
            subscriber.error(
              new Error(
                this.streamTicket.isAuthError(err)
                  ? 'Sesión no válida. Vuelve a iniciar sesión.'
                  : 'Se interrumpió la conexión con Vex. Intenta nuevamente.',
              ),
            );
          },
        );

      return () => close();
    });
  }

  /** `draft` is the editor's current draft: manual edits are never overwritten. */
  discardLast(
    definitionId: number,
    conversationId: number,
    draft: WorkflowDefinitionV1 | null,
  ): Observable<VexFlowDiscardResponse> {
    return this.http
      .post<{ data: VexFlowDiscardResponse }>(
        `${this.baseUrl}/${definitionId}/conversations/${conversationId}/discard`,
        draft ? { draft } : {},
      )
      .pipe(map((res) => res.data));
  }
}
