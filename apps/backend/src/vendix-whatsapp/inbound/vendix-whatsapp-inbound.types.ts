import { WhatsappSender } from '../links/vendix-whatsapp-links.service';

/**
 * Lo que la persona quiso decir. El texto se interpreta en la entrada y no
 * viaja a la cola ni se guarda; del código solo sigue su huella (S3).
 */
export type InboundIntent =
  | { kind: 'code'; code_hash: string }
  | { kind: 'stop' }
  | { kind: 'start' }
  | { kind: 'unlink' }
  | { kind: 'cancel' }
  | { kind: 'not_me' }
  | { kind: 'other' };

export type VendixWhatsappInboundJob =
  | { type: 'message'; message_id: string; from: WhatsappSender; intent: InboundIntent }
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
