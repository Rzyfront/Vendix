import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import { StreamTicketService } from '../../../../../../core/services/stream-ticket.service';
import {
  VexDesignChatHttpTransport,
  type EmailTemplateDraftDocument,
  type VexDesignChatTransport,
  type VexDesignDocument,
  type VexDesignStreamChunk,
  type VexDesignStreamIntentResponse,
} from '../../../apps/services/vex-design-chat.service';
import type { VexDesignChatCopy } from '../../../apps/page-builder/vex-design-chat-panel.component';

/** `design_draft` frame of the email designer: the document travels as `subject` + `mjml`. */
type EmailDesignStreamChunk = VexDesignStreamChunk & { subject?: string; mjml?: string };

/**
 * QUI-1199 (S9) · Transport of «Diseñar con Vex» in the email template
 * designer, so it uses the same chat panel as print and WhatsApp. The backend
 * of QUI-1131 (`store/marketing/email-templates/vex-design/:templateId`)
 * keeps its routes: `conversationId` in the body, `discard` / `reset` without
 * the `conversations/:id` segment and the draft as `subject` + `mjml`. The
 * panel `kind` is the template id, or `new` before the first save. The SSE
 * leg (`/:kind/stream` with a stream ticket) is the shared one.
 */
@Injectable({ providedIn: 'root' })
export class EmailTemplateDesignChatService implements VexDesignChatTransport {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiUrl}/store/marketing/email-templates/vex-design`;
  private readonly sse = new VexDesignChatHttpTransport(this.http, inject(StreamTicketService), this.baseUrl);

  createStreamIntent(
    kind: string,
    payload: { content: string; draft: VexDesignDocument; conversationId?: number | null },
  ): Observable<VexDesignStreamIntentResponse> {
    const draft = payload.draft as EmailTemplateDraftDocument;
    return this.http
      .post<{ data: Omit<VexDesignStreamIntentResponse, 'draft'> }>(`${this.baseUrl}/${kind}/stream-intent`, {
        content: payload.content,
        draft: { subject: draft.subject, mjml: draft.mjml },
        ...(payload.conversationId ? { conversationId: payload.conversationId } : {}),
      })
      .pipe(map((res) => ({ ...res.data, draft })));
  }

  streamDesign(
    kind: string,
    conversationId: number,
    streamId: string,
    createSource?: (url: string) => EventSource,
  ): Observable<VexDesignStreamChunk> {
    return this.sse.streamDesign(kind, conversationId, streamId, createSource).pipe(
      map((chunk: EmailDesignStreamChunk) =>
        chunk.type === 'design_draft' && typeof chunk.mjml === 'string'
          ? {
              ...chunk,
              document: { subject: chunk.subject ?? '', mjml: chunk.mjml } satisfies EmailTemplateDraftDocument,
              summary: chunk.summary ?? 'Plantilla actualizada',
              touched_block_id: null,
            }
          : chunk,
      ),
    );
  }

  discardLast(kind: string, conversationId: number): Observable<unknown> {
    return this.http.post(`${this.baseUrl}/${kind}/discard`, { conversationId });
  }

  resetConversation(kind: string, conversationId: number): Observable<unknown> {
    return this.http.post(`${this.baseUrl}/${kind}/reset`, { conversationId });
  }
}

/** Panel kind of the template being designed: `new` until it has an id. */
export function emailTemplateDesignKind(templateId: number | null | undefined): string {
  return templateId ? String(templateId) : 'new';
}

/** Copy of the shared panel for the email template designer. */
export const EMAIL_TEMPLATE_DESIGN_CHAT_COPY: VexDesignChatCopy = {
  ideas: [
    'Rediseña este correo con los colores de mi marca',
    'Haz una promo de Navidad con mi logo y un botón a la tienda',
    'Inserta el nombre del cliente en el saludo',
  ],
  emptyTitle: 'Cuéntale a Vex cómo quieres este correo',
  emptyHint:
    'Vex usa solo las variables del catálogo de correo y componentes seguros. Cada propuesta se ve primero en la vista previa: tú decides si la aplicas o la descartas.',
  placeholder: 'Ej: Agrega un bloque de redes sociales y cambia el botón a verde…',
  notice: 'Al aplicar una propuesta se guarda como una versión nueva; puedes volver atrás desde Historial.',
  appliedDiscardTitle: 'Volver al diseño anterior (sin guardar; usa Historial para restaurar)',
  toolLabels: {
    vex_email_read: 'Leyendo la plantilla…',
    vex_email_apply: 'Validando el correo…',
    vex_email_discard: 'Deshaciendo el último cambio…',
  },
};
