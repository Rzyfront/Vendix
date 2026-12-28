import { WhatsappSender } from '../links/vendix-whatsapp-links.service';

/**
 * Lo que la persona quiso decir. El texto se interpreta en la entrada y no
 * viaja a la cola ni se guarda, salvo una pregunta (`AssistantInput`); del
 * código solo sigue su huella (S3).
 */
export type InboundIntent =
  | { kind: 'code'; code_hash: string }
  | { kind: 'stop' }
  | { kind: 'start' }
  | { kind: 'unlink' }
  | { kind: 'cancel' }
  | { kind: 'not_me' }
  | { kind: 'other' };

/** Una pregunta: texto, opción que tocó en un botón o lista, audio, o la foto (o el PDF) de un comprobante. */
export type AssistantInput =
  | { type: 'text'; text: string }
  | { type: 'choice'; id: string }
  | { type: 'audio'; media_id: string }
  | { type: 'image'; media_id: string };

export type VendixWhatsappInboundJob =
  | {
      type: 'message';
      message_id: string;
      from: WhatsappSender;
      intent: InboundIntent;
      /**
       * Solo con las consultas encendidas y si no era un código ni una palabra
       * clave. El trabajo se borra al terminar y el texto no se registra.
       */
      input?: AssistantInput;
    }
  | {
      type: 'status';
      message_id: string;
      status: 'sent' | 'delivered' | 'read' | 'failed';
      category: string | null;
      error: string | null;
      /** El fallo es pasajero: vale la pena repetir el envío. */
      retryable: boolean;
      /** Meta la rechazó porque la persona no quiere mensajes. */
      opted_out: boolean;
    }
  | {
      type: 'template';
      name: string;
      language: string;
      status: string | null;
      category: string | null;
      reason?: string | null;
    };
