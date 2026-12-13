import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { StreamTicketService } from '../../../../../core/services/stream-ticket.service';
import type { CrmLandingDocument } from '../../../../../public/dynamic-landing/blocks/landing-blocks.types';
import type { AppPageDocument, PageAppKind } from '../templates';
import type { WaTemplateBindings, WaTemplateDesign } from '../../../../../shared/constants/whatsapp-templates';
import type { PrintFormatDefinition } from '../../../../../core/models/print-formats.model';

/** Every app the configurator knows, whether or not Vex can design it. */
export type DesignableAppKind = PageAppKind | 'landing' | 'ecommerce';

/** Apps que admiten el chat lateral de diseño con Vex (QUI-1091: también `store_home` y `landing`; nunca `ecommerce`). */
export type DesignChatAppKind = PageAppKind | 'landing';

/**
 * QUI-1132 (S4): the draft Vex edits in the WhatsApp template designer
 * (design + the business data each variable is bound to).
 */
export interface WaTemplateDraftDocument {
  design: WaTemplateDesign;
  variable_bindings: WaTemplateBindings;
}

/** QUI-1199 (S9): the draft Vex edits in the print template editor. */
export interface PrintTemplateDraftDocument {
  definition: PrintFormatDefinition;
}

/** QUI-1199 (S9): the draft Vex edits in the email template designer. */
export interface EmailTemplateDraftDocument {
  subject: string;
  mjml: string;
}

/**
 * The draft Vex edits: a page document, the landing document or a print,
 * email or WhatsApp template.
 */
export type VexDesignDocument =
  | AppPageDocument
  | CrmLandingDocument
  | WaTemplateDraftDocument
  | PrintTemplateDraftDocument
  | EmailTemplateDraftDocument;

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
  app_kind: string;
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
  /** Error code of an `error` frame (e.g. `AI_POOL_001` when the AI balance ran out). */
  error_code?: string;
  /** Summary of a `done` frame: `error_code` says why a failed turn ended (e.g. `AI_POOL_001`). */
  execution?: { outcome?: string; error_code?: string };
  tool?: {
    id?: string;
    name?: string;
    summary?: string;
    failed?: boolean;
  };
  app_kind?: string;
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
  app_kind: string;
  document: VexDesignDocument;
  discarded_summary: string;
  touched_block_id: string | null;
  history_depth: number;
  can_discard: boolean;
}

export interface VexDesignResetResponse {
  ok: true;
  app_kind: string;
  document: VexDesignDocument;
  history_depth: 0;
  can_discard: false;
}

/**
 * What the design chat panel needs from a backend. `kind` is opaque to the
 * panel (a page kind for Apps, `new`/the template id for WhatsApp templates).
 */
export interface VexDesignChatTransport {
  createStreamIntent(
    kind: string,
    payload: {
      content: string;
      draft: VexDesignDocument;
      conversationId?: number | null;
      mediaIds?: number[];
    },
  ): Observable<VexDesignStreamIntentResponse>;
  streamDesign(
    kind: string,
    conversationId: number,
    streamId: string,
    createSource?: (url: string) => EventSource,
  ): Observable<VexDesignStreamChunk>;
  /** The panel keeps its own state: it only needs to know whether the call failed. */
  discardLast(kind: string, conversationId: number): Observable<unknown>;
  resetConversation(kind: string, conversationId: number): Observable<unknown>;
  /** Only the Apps backend proposes the online-store logo. */
  confirmStoreLogo?(
    kind: string,
    conversationId: number,
    proposalId: string,
  ): Observable<VexDesignStoreLogoConfirmResponse>;
}

/**
 * HTTP + SSE client of a design chat backend (`<baseUrl>/:kind/stream-intent`,
 * SSE `/:kind/stream`, `/:kind/conversations/:id/discard|reset`). Reuses the
 * two-step handshake (`stream-intent` → `EventSource`) so the prompt and the
 * draft never travel in the URL. Apps and WhatsApp templates share it.
 */
export class VexDesignChatHttpTransport implements VexDesignChatTransport {
  constructor(
    protected readonly http: HttpClient,
    protected readonly streamTicket: StreamTicketService,
    protected readonly baseUrl: string,
  ) {}

  createStreamIntent(
    kind: string,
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
    kind: string,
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

  discardLast(kind: string, conversationId: number): Observable<VexDesignDiscardResponse> {
    return this.http
      .post<{ data: VexDesignDiscardResponse }>(
        `${this.baseUrl}/${kind}/conversations/${conversationId}/discard`,
        {},
      )
      .pipe(map((res) => res.data));
  }

  resetConversation(kind: string, conversationId: number): Observable<VexDesignResetResponse> {
    return this.http
      .post<{ data: VexDesignResetResponse }>(
        `${this.baseUrl}/${kind}/conversations/${conversationId}/reset`,
        {},
      )
      .pipe(map((res) => res.data));
  }

  getStreamUrl(
    kind: string,
    conversationId: number,
    streamId: string,
  ): Promise<string> {
    return this.streamTicket.streamUrl(`${this.baseUrl}/${kind}/stream`, {
      conversation_id: conversationId,
      stream_id: streamId,
    });
  }
}

/**
 * Cliente del chat lateral de diseño con Vex en el constructor de apps (F4).
 */
@Injectable({ providedIn: 'root' })
export class VexDesignChatService extends VexDesignChatHttpTransport {
  constructor() {
    super(
      inject(HttpClient),
      inject(StreamTicketService),
      `${environment.apiUrl}/store/apps/design-chat`,
    );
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
}
