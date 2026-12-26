import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import { publicApiBaseUrl } from '../../template-flows/email-asset-url.service';

/** Días que sirve el enlace al detalle y el de confirmación. */
export const NOTICE_LINK_DAYS = 7;

/**
 * - `detail`: detalle de un envío (id de `notice_recipient_deliveries`).
 * - `sample`: detalle de ejemplo de «Enviar prueba» (id de `notice_recipients`).
 * - `confirm` / `stop`: confirmar o dejar de recibir (id de `notice_recipients`).
 */
export type NoticeLinkKind = 'detail' | 'sample' | 'confirm' | 'stop';

export interface NoticeLinkPayload {
  kind: NoticeLinkKind;
  store_id: number;
  id: number;
}

/** Página pública de cada enlace, bajo la base pública de la API. */
export const NOTICE_LINK_PATH: Record<NoticeLinkKind, string> = {
  detail: '/public/notices/detail',
  sample: '/public/notices/detail',
  confirm: '/public/notices/confirm',
  stop: '/public/notices/stop',
};

const DEV_SECRET = 'vendix-dev-notices';
const KINDS = Object.keys(NOTICE_LINK_PATH) as NoticeLinkKind[];

/**
 * QUI-1379 · Enlaces firmados de los avisos a destinatarios externos. El token
 * nombra la tienda y el registro, y vence: cambiar cualquiera de los tres rompe
 * la firma. El de baja no vence, para que siempre se pueda dejar de recibir.
 */
@Injectable()
export class NoticeLinksService {
  private readonly logger = new Logger(NoticeLinksService.name);

  constructor(private readonly config: ConfigService) {}

  token(payload: NoticeLinkPayload, now: number = Date.now()): string {
    const expires = payload.kind === 'stop' ? 0 : Math.floor(now / 1000) + NOTICE_LINK_DAYS * 86_400;
    const body = Buffer.from(
      `${payload.kind}.${payload.store_id}.${payload.id}.${expires}`,
    ).toString('base64url');
    return `${body}.${this.sign(body)}`;
  }

  /** `null` si la firma no es válida, el tipo no es el esperado o ya venció. */
  verify(
    token: unknown,
    kinds: readonly NoticeLinkKind[],
    now: number = Date.now(),
  ): NoticeLinkPayload | null {
    if (typeof token !== 'string' || !token || token.length > 300) return null;
    const [body, signature, extra] = token.split('.');
    if (!body || !signature || extra !== undefined) return null;
    const expected = Buffer.from(this.sign(body));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;

    const [kind, store, record, expires] = Buffer.from(body, 'base64url').toString('utf8').split('.');
    const store_id = Number(store);
    const id = Number(record);
    const until = Number(expires);
    if (!KINDS.includes(kind as NoticeLinkKind) || !kinds.includes(kind as NoticeLinkKind)) return null;
    if (!Number.isInteger(store_id) || store_id <= 0 || !Number.isInteger(id) || id <= 0) return null;
    if (kind !== 'stop' && !(until > now / 1000)) return null;
    return { kind: kind as NoticeLinkKind, store_id, id };
  }

  url(payload: NoticeLinkPayload): string {
    return `${this.pageUrl(payload.kind)}${this.token(payload)}`;
  }

  /** Dirección fija hasta `?t=`: la que lleva el botón de una plantilla de WhatsApp. */
  pageUrl(kind: NoticeLinkKind): string {
    return `${publicApiBaseUrl(this.config)}${NOTICE_LINK_PATH[kind]}?t=`;
  }

  private sign(body: string): string {
    return createHmac('sha256', this.secret()).update(`notice:${body}`).digest('base64url');
  }

  /**
   * El secreto de los enlaces públicos que producción ya tiene; la etiqueta
   * `notice:` impide usar aquí una firma hecha para otra cosa, y al revés.
   */
  private secret(): string {
    const secret = this.config.get<string>('CRM_UNSUBSCRIBE_SECRET')?.trim();
    if (secret) return secret;
    if (this.config.get<string>('NODE_ENV') === 'production') {
      throw new Error('CRM_UNSUBSCRIBE_SECRET is required in production');
    }
    this.logger.warn('CRM_UNSUBSCRIBE_SECRET is not set; using the development secret');
    return DEV_SECRET;
  }
}
