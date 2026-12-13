import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { environment } from '../../../../../../../environments/environment';
import { StreamTicketService } from '../../../../../../core/services/stream-ticket.service';
import { map, type Observable } from 'rxjs';
import { PrintFormatsFacade } from '../../print-formats/services/print-formats.facade';
import {
  VexDesignChatHttpTransport,
  type VexDesignDocument,
  type VexDesignStreamIntentResponse,
} from '../../../apps/services/vex-design-chat.service';
import type { VexDesignChatCopy } from '../../../apps/page-builder/vex-design-chat-panel.component';

/**
 * QUI-1199 (S9, D78) · Transport of «Diseñar con Vex» in the print template
 * editor: the same HTTP + SSE contract as Apps and WhatsApp, pointed at
 * `store/templates/print/design-chat`. The panel `kind` is the format type
 * (a library template uses the format it belongs to).
 */
@Injectable({ providedIn: 'root' })
export class PrintTemplateDesignChatService extends VexDesignChatHttpTransport {
  private readonly facade = inject(PrintFormatsFacade);

  constructor() {
    super(
      inject(HttpClient),
      inject(StreamTicketService),
      `${environment.apiUrl}/store/templates/print/design-chat`,
    );
  }

  /**
   * QUI-1199 (D101): with a library template open (`print/library/:id`)
   * the intent carries its `template_id`, so the backend treats the draft as
   * that template and not as overrides of the store format. A format of the
   * store sends no `template_id`.
   */
  override createStreamIntent(
    kind: string,
    payload: {
      content: string;
      draft: VexDesignDocument;
      conversationId?: number | null;
      mediaIds?: number[];
    },
  ): Observable<VexDesignStreamIntentResponse> {
    const templateId = this.facade.editingTemplate()?.id;
    return this.http
      .post<{ data: VexDesignStreamIntentResponse }>(`${this.baseUrl}/${kind}/stream-intent`, {
        content: payload.content,
        draft: payload.draft,
        ...(payload.conversationId ? { conversation_id: payload.conversationId } : {}),
        ...(payload.mediaIds?.length ? { media_ids: payload.mediaIds } : {}),
        ...(templateId && templateId >= 1 ? { template_id: templateId } : {}),
      })
      .pipe(map((res) => res.data));
  }
}

/** Copy of the shared panel for the print template editor. */
export const PRINT_TEMPLATE_DESIGN_CHAT_COPY: VexDesignChatCopy = {
  ideas: [
    'Hazme un ticket minimalista con el logo centrado y el QR más grande',
    'Agrega el número de mesa y quita el NIT del cliente',
    'Rediseña este documento con un estilo más moderno y fácil de leer',
    'Pon la firma al pie',
    'Agrega una contramarca con el logo al 10 %',
  ],
  emptyTitle: 'Cuéntale a Vex cómo quieres este documento',
  emptyHint:
    'Vex usa solo los bloques y las variables válidas de este formato, solo las imágenes que ya subiste a la galería de la tienda, y respeta las reglas fiscales. Cada propuesta se ve primero en la hoja: tú decides si la aplicas o la descartas.',
  placeholder: 'Ej: Pon el logo centrado, el total más grande y un mensaje de agradecimiento al final…',
  notice: 'Al aplicar una propuesta se guarda como una versión nueva; puedes volver atrás desde Historial.',
  appliedDiscardTitle: 'Volver al diseño anterior (sin guardar; usa Historial para restaurar)',
  toolLabels: {
    vex_print_template_read: 'Leyendo el diseño actual…',
    vex_print_template_apply: 'Validando el diseño con las reglas del formato…',
    vex_print_template_discard: 'Deshaciendo el último cambio…',
    vex_print_template_list_images: 'Revisando las imágenes de la tienda…',
  },
};
