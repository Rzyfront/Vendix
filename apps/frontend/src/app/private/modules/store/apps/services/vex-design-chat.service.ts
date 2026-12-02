import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { StreamTicketService } from '../../../../../core/services/stream-ticket.service';
import type { CrmLandingDocument } from '../../../../../public/dynamic-landing/blocks/landing-blocks.types';
import type { AppPageDocument, PageAppKind } from '../templates';

/** Every app the configurator knows, whether or not Vex can design it. */
export type DesignableAppKind = PageAppKind | 'landing' | 'ecommerce';

/** Apps que admiten el chat lateral de diseño con Vex (QUI-1091: también `store_home` y `landing`; nunca `ecommerce`). */
export type DesignChatAppKind = PageAppKind | 'landing';

/** The draft Vex edits: a page document, or the landing document for `landing`. */
export type VexDesignDocument = AppPageDocument | CrmLandingDocument;

export function supportsVexDesignChat(kind: DesignableAppKind): kind is DesignChatAppKind {
  return (['product_page', 'service_page', 'booking', 'store_home', 'landing'] as readonly string[]).includes(kind);
}

/** Deep copy of a design draft (plain JSON documents). */
export function cloneDesignDocument<T extends VexDesignDocument>(doc: T): T {
  return JSON.parse(JSON.stringify(doc)) as T;
}

/** QUI-1091: el dueño confirmó el logo de la tienda en línea que propuso Vex. */
export interface VexDesignStoreLogoConfirmResponse {
  ok: true;
  media_id: number;
  summary: string;
}

export interface VexDesignStreamIntentResponse {
  conversation_id: number;
  stream_id: string;
  replay_enabled?: boolean;
  draft: VexDesignDocument;
  history_depth: number;
  can_discard: boolean;
}

export interface VexDesignDraftFrame {
  type: 'design_draft';
  app_kind: DesignChatAppKind;
  op: string;
  document: VexDesignDocument;
  summary: string;
  touched_block_id: string | null;
  history_depth: number;
  can_discard: boolean;
}

export interface VexDesignStreamChunk {
  type: string;
  content?: string;
  error?: string;
  tool?: {
    id?: string;
    name?: string;
    summary?: string;
    failed?: boolean;
  };
  app_kind?: DesignChatAppKind;
  op?: string;
  document?: VexDesignDocument;
  summary?: string;
  touched_block_id?: string | null;
  history_depth?: number;
  can_discard?: boolean;
  /** QUI-1091: frame `design_store_logo_proposal` (logo de la tienda en línea por confirmar). */
  proposal_id?: string;
  media_id?: number;
  preview_url?: string | null;
}

export interface VexDesignDiscardResponse {
  ok: true;
  app_kind: DesignChatAppKind;
  document: VexDesignDocument;
  discarded_summary: string;
  touched_block_id: string | null;
  history_depth: number;
  can_discard: boolean;
}

export interface VexDesignResetResponse {
  ok: true;
  app_kind: DesignChatAppKind;
  document: VexDesignDocument;
  history_depth: 0;
  can_discard: false;
}

/**
 * Cliente HTTP + SSE del chat lateral de diseño con Vex en el constructor de
 * apps (F4). Reutiliza el handshake de dos pasos (`stream-intent` → `EventSource`)
 * para que el prompt y el borrador nunca viajen en la URL.
 */
@Injectable({ providedIn: 'root' })
export class VexDesignChatService {
  private readonly http = inject(HttpClient);
  private readonly streamTicket = inject(StreamTicketService);
  private readonly baseUrl = `${environment.apiUrl}/store/apps/design-chat`;

  createStreamIntent(
    kind: DesignChatAppKind,
    payload: {
      content: string;
      draft: VexDesignDocument;
      conversationId?: number | null;
      /** Fotos recién subidas a la galería de la tienda (máx. 6) para este turno. */
      mediaIds?: number[];
    },
  ): Observable<VexDesignStreamIntentResponse> {
    return this.http
      .post<{ data: VexDesignStreamIntentResponse }>(`${this.baseUrl}/${kind}/stream-intent`, {
        content: payload.content,
        draft: payload.draft,
        ...(payload.conversationId ? { conversation_id: payload.conversationId } : {}),
        ...(payload.mediaIds?.length ? { media_ids: payload.mediaIds } : {}),
      })
      .pipe(map((res) => res.data));
  }

  /**
   * Abre el stream SSE de diseño y cierra el `EventSource` al terminar, fallar
   * o desuscribirse (botón «Detener» o destrucción del componente).
   */
  streamDesign(
    kind: DesignChatAppKind,
    conversationId: number,
    streamId: string,
    createSource: (url: string) => EventSource = (url) => new EventSource(url),
  ): Observable<VexDesignStreamChunk> {
    return new Observable<VexDesignStreamChunk>((subscriber) => {
      let source: EventSource | null = null;
      let closed = false;

      const close = () => {
        if (closed) return;
        closed = true;
        source?.close();
      };

      void this.getStreamUrl(kind, conversationId, streamId).then(
        (url) => {
          if (closed || subscriber.closed) return;
          if (!url) {
            subscriber.error(
              new Error('Sesión no válida. Vuelve a iniciar sesión.'),
            );
            return;
          }

          source = createSource(url);

          source.addEventListener('ai-chunk', (event) => {
            if (closed || subscriber.closed) return;
            try {
              const chunk = JSON.parse(
                (event as MessageEvent).data,
              ) as VexDesignStreamChunk;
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
            subscriber.error(
              new Error(
                'Se interrumpió la conexión con Vex. Intenta nuevamente.',
              ),
            );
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

      return () => {
        close();
      };
    });
  }

  discardLast(kind: DesignChatAppKind, conversationId: number): Observable<VexDesignDiscardResponse> {
    return this.http
      .post<{ data: VexDesignDiscardResponse }>(
        `${this.baseUrl}/${kind}/conversations/${conversationId}/discard`,
        {},
      )
      .pipe(map((res) => res.data));
  }

  resetConversation(kind: DesignChatAppKind, conversationId: number): Observable<VexDesignResetResponse> {
    return this.http
      .post<{ data: VexDesignResetResponse }>(
        `${this.baseUrl}/${kind}/conversations/${conversationId}/reset`,
        {},
      )
      .pipe(map((res) => res.data));
  }

  /** QUI-1091: confirma el logo de la tienda en línea que Vex propuso en esta conversación. */
  confirmStoreLogo(
    kind: DesignChatAppKind,
    conversationId: number,
    proposalId: string,
  ): Observable<VexDesignStoreLogoConfirmResponse> {
    return this.http
      .post<{ data: VexDesignStoreLogoConfirmResponse }>(
        `${this.baseUrl}/${kind}/conversations/${conversationId}/store-logo/confirm`,
        { proposal_id: proposalId },
      )
      .pipe(map((res) => res.data));
  }

  getStreamUrl(
    kind: DesignChatAppKind,
    conversationId: number,
    streamId: string,
  ): Promise<string> {
    return this.streamTicket.streamUrl(`${this.baseUrl}/${kind}/stream`, {
      conversation_id: conversationId,
      stream_id: streamId,
    });
  }
}
