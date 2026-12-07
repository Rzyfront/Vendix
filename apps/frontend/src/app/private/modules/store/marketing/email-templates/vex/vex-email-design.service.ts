import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import { StreamTicketService } from '../../../../../../core/services/stream-ticket.service';

/** Borrador que el diseñador de correos tiene en pantalla. */
export interface EmailDraft {
  subject: string;
  mjml: string;
}

/** `'new'` mientras la plantilla no se haya guardado. */
export type EmailTemplateKey = number | 'new';

/** `POST store/marketing/email-templates/vex-design/:templateId/stream-intent` (QUI-1131). */
export interface VexEmailStreamIntentResponse {
  conversation_id: number;
  stream_id: string;
  replay_enabled?: boolean;
  history_depth: number;
  can_discard: boolean;
}

export interface VexEmailStreamChunk {
  type: string;
  content?: string;
  error?: string;
  code?: string;
  tool?: { id?: string; name?: string; summary?: string; failed?: boolean };
  /** Frame `design_draft`: Vex propone este documento. */
  subject?: string;
  mjml?: string;
  summary?: string | null;
  history_depth?: number;
  can_discard?: boolean;
}

/**
 * QUI-1131 — «Diseñar con Vex» en el diseñador de plantillas de correo:
 * handshake, SSE con ticket y deshacer/reiniciar. Mismo transporte que el chat
 * de diseño del editor de apps y el del editor de flujos.
 */
@Injectable({ providedIn: 'root' })
export class VexEmailDesignService {
  private readonly http = inject(HttpClient);
  private readonly streamTicket = inject(StreamTicketService);
  private readonly baseUrl = `${environment.apiUrl}/store/marketing/email-templates/vex-design`;

  createStreamIntent(
    templateId: EmailTemplateKey,
    payload: { content: string; draft: EmailDraft; conversationId?: number | null },
  ): Observable<VexEmailStreamIntentResponse> {
    return this.http
      .post<{ data: VexEmailStreamIntentResponse }>(`${this.baseUrl}/${templateId}/stream-intent`, {
        content: payload.content,
        draft: payload.draft,
        ...(payload.conversationId ? { conversationId: payload.conversationId } : {}),
      })
      .pipe(map((res) => res.data));
  }

  stream(
    templateId: EmailTemplateKey,
    conversationId: number,
    streamId: string,
    createSource: (url: string) => EventSource = (url) => new EventSource(url),
  ): Observable<VexEmailStreamChunk> {
    return new Observable<VexEmailStreamChunk>((subscriber) => {
      let source: EventSource | null = null;
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        source?.close();
      };

      void this.streamTicket
        .streamUrl(`${this.baseUrl}/${templateId}/stream`, {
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
                const chunk = JSON.parse((event as MessageEvent).data) as VexEmailStreamChunk;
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

  /** `draft` es el borrador al que vuelve la sesión (el anterior a la propuesta de Vex). */
  discard(
    templateId: EmailTemplateKey,
    conversationId: number,
    draft: EmailDraft | null,
  ): Observable<void> {
    return this.http
      .post(`${this.baseUrl}/${templateId}/discard`, {
        conversationId,
        ...(draft ? { draft } : {}),
      })
      .pipe(map(() => undefined));
  }

  reset(templateId: EmailTemplateKey, conversationId: number): Observable<void> {
    return this.http
      .post(`${this.baseUrl}/${templateId}/reset`, { conversationId })
      .pipe(map(() => undefined));
  }
}
