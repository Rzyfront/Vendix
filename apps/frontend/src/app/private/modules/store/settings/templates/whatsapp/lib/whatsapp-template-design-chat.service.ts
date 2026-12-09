import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { environment } from '../../../../../../../../environments/environment';
import { StreamTicketService } from '../../../../../../../core/services/stream-ticket.service';
import { VexDesignChatHttpTransport } from '../../../../apps/services/vex-design-chat.service';
import type { VexDesignChatCopy } from '../../../../apps/page-builder/vex-design-chat-panel.component';

/**
 * QUI-1132 (S4) — transport of «Diseñar con Vex» in the WhatsApp template
 * designer. Same HTTP + SSE contract as the Apps design chat, pointed at
 * `store/customers/crm/whatsapp-templates/design-chat`. The panel `kind` is
 * `new` (template not saved yet) or the template id.
 */
@Injectable({ providedIn: 'root' })
export class WhatsappTemplateDesignChatService extends VexDesignChatHttpTransport {
  constructor() {
    super(
      inject(HttpClient),
      inject(StreamTicketService),
      `${environment.apiUrl}/store/customers/crm/whatsapp-templates/design-chat`,
    );
  }
}

/** Panel kind of the template being designed: `new` until it has an id. */
export function whatsappTemplateDesignKind(templateId: number | null | undefined): string {
  return templateId ? String(templateId) : 'new';
}

/** Copy of the shared panel for the WhatsApp template designer. */
export const WHATSAPP_TEMPLATE_DESIGN_CHAT_COPY: VexDesignChatCopy = {
  ideas: [
    'Diséñame una plantilla de confirmación de pedido que Meta apruebe',
    'Crea una plantilla de promoción navideña con el nombre del cliente',
    'Hazme un recordatorio de cita con fecha y hora',
  ],
  emptyTitle: 'Cuéntale a Vex qué mensaje quieres enviar',
  emptyHint:
    'Vex conoce los límites y las reglas de Meta y propone plantillas listas para aprobación. Cada propuesta solo cambia tu borrador: tú decides si la aplicas, la guardas y la envías a Meta.',
  placeholder: 'Ej: Una plantilla para avisar que el pedido ya salió, con la guía de envío…',
  toolLabels: {
    vex_wa_template_read: 'Leyendo la plantilla actual…',
    vex_wa_template_apply: 'Validando la plantilla con las reglas de Meta…',
    vex_wa_template_discard: 'Deshaciendo el último cambio…',
  },
};
