import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { environment } from '../../../../../../../environments/environment';
import { StreamTicketService } from '../../../../../../core/services/stream-ticket.service';
import { VexDesignChatHttpTransport } from '../../../apps/services/vex-design-chat.service';
import type { VexDesignChatCopy } from '../../../apps/page-builder/vex-design-chat-panel.component';

/**
 * QUI-1199 (S9, D78) · Transport of «Diseñar con Vex» in the print template
 * editor: the same HTTP + SSE contract as Apps and WhatsApp, pointed at
 * `store/templates/print/design-chat`. The panel `kind` is the format type
 * (a library template uses the format it belongs to).
 */
@Injectable({ providedIn: 'root' })
export class PrintTemplateDesignChatService extends VexDesignChatHttpTransport {
  constructor() {
    super(
      inject(HttpClient),
      inject(StreamTicketService),
      `${environment.apiUrl}/store/templates/print/design-chat`,
    );
  }
}

/** Copy of the shared panel for the print template editor. */
export const PRINT_TEMPLATE_DESIGN_CHAT_COPY: VexDesignChatCopy = {
  ideas: [
    'Hazme un ticket minimalista con el logo centrado y el QR más grande',
    'Agrega el número de mesa y quita el NIT del cliente',
    'Rediseña este documento con un estilo más moderno y fácil de leer',
  ],
  emptyTitle: 'Cuéntale a Vex cómo quieres este documento',
  emptyHint:
    'Vex usa solo los bloques y las variables válidas de este formato y respeta las reglas fiscales. Cada propuesta se ve primero en la hoja: tú decides si la aplicas o la descartas.',
  placeholder: 'Ej: Pon el logo centrado, el total más grande y un mensaje de agradecimiento al final…',
  notice: 'Al aplicar una propuesta se guarda como una versión nueva; puedes volver atrás desde Historial.',
  toolLabels: {
    vex_print_template_read: 'Leyendo el diseño actual…',
    vex_print_template_apply: 'Validando el diseño con las reglas del formato…',
    vex_print_template_discard: 'Deshaciendo el último cambio…',
  },
};
