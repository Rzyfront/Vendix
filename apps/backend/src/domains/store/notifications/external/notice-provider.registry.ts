import { Injectable } from '@nestjs/common';
import type { EmailAttachment } from '../../../../email/interfaces/email.interface';
import type { NoticeWhatsappTemplate } from './notice-whatsapp.channel';

/** Lo que recibe un destinatario, armado por el dueño del aviso con datos reales. */
export interface NoticeContent {
  subject: string;
  /** Resumen que va arriba en el correo (HTML ya escapado). */
  summary_html: string;
  text: string;
  attachments: EmailAttachment[];
  /** Variables del cuerpo de su plantilla de WhatsApp, en orden. */
  whatsapp_variables: string[];
  /** Detalle completo que abre el enlace firmado (HTML ya escapado). */
  detail_html: string;
}

export type NoticeFilters = Record<string, unknown>;
export type NoticePayload = Record<string, unknown>;

/** El registro que originó el aviso, ya leído de ESA tienda. */
export interface NoticeSource {
  /** El destinatario con estos filtros recibe este registro. */
  matches(filters: NoticeFilters): boolean;
}

/**
 * QUI-1379 · Dueño de un aviso que la tienda puede mandar a destinatarios
 * elegidos. El motor (destinatarios, confirmación, baja, cola, enlaces y
 * canales) no conoce los módulos: cada uno registra aquí su contenido.
 */
export interface ExternalNoticeProvider {
  readonly flow_key: string;
  /** Qué se recibe, para la confirmación: «el resumen de cada cierre de caja». */
  readonly what: string;
  readonly whatsapp_template: NoticeWhatsappTemplate;

  /** Filtros válidos para la tienda; lanza si nombran algo de otra. */
  normalizeFilters(store_id: number, raw: unknown): Promise<NoticeFilters>;
  /** Opciones de los filtros para la pantalla. */
  filterOptions(store_id: number): Promise<Record<string, unknown>>;
  /** `null` si el registro no existe en la tienda o todavía no se puede avisar. */
  loadSource(store_id: number, source_id: number): Promise<NoticeSource | null>;
  /** Datos del aviso para un reenvío a mano (los que el evento traía). */
  resendPayload(store_id: number, previous: NoticePayload | null): Promise<NoticePayload>;
  /** El personal que no administra la tienda no debe recibirlo. */
  adminsOnly(payload: NoticePayload): boolean;
  /** Correos que ya reciben este mismo registro por otro aviso automático. */
  coveredEmails(store_id: number, payload: NoticePayload): Promise<string[]>;
  /** Contenido real; `source_id` null = ejemplo para «Enviar prueba». */
  content(store_id: number, source_id: number | null): Promise<NoticeContent>;
}

@Injectable()
export class NoticeProviderRegistry {
  private readonly providers = new Map<string, ExternalNoticeProvider>();

  register(provider: ExternalNoticeProvider): void {
    this.providers.set(provider.flow_key, provider);
  }

  get(flow_key: string): ExternalNoticeProvider | undefined {
    return this.providers.get(flow_key);
  }
}
