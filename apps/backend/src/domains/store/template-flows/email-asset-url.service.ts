import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';

const DEV_SECRET = 'vendix-dev-email-assets';

/**
 * QUI-1131 · Permanent public URLs for the images of a sent email.
 *
 * Templates store their own uploads as S3 keys, and presigned URLs expire (a
 * campaign opened a week later would show broken images). A sent email
 * points to `/api/public/email-assets?k=<key>&s=<hmac>` instead: the HMAC
 * proves Vendix issued that exact key, and the endpoint redirects to a fresh
 * short-lived presigned URL. Nobody can turn the endpoint into a reader of
 * arbitrary bucket objects: only signed keys of image files are served.
 */
@Injectable()
export class EmailAssetUrlService {
  constructor(private readonly config: ConfigService) {}

  /** Public base including `/api`, shared with the CRM unsubscribe links. */
  baseUrl(): string {
    const configured = this.config.get<string>('CRM_PUBLIC_API_URL')?.trim();
    const frontend = this.config.get<string>('FRONTEND_URL')?.trim();
    return (configured || (frontend ? `${frontend.replace(/\/+$/, '')}/api` : '')).replace(
      /\/+$/,
      '',
    );
  }

  urlFor(key: string): string {
    return `${this.baseUrl()}/public/email-assets?k=${encodeURIComponent(key)}&s=${this.sign(key)}`;
  }

  verify(key: string, signature: string): boolean {
    if (!key || !signature || !/\.(png|jpe?g|gif|webp)$/i.test(key)) return false;
    const expected = Buffer.from(this.sign(key));
    const given = Buffer.from(String(signature));
    return expected.length === given.length && timingSafeEqual(expected, given);
  }

  /**
   * Replaces every `src="organizations/…"` S3 key of the store folder with its
   * public URL. `ownKey` limits it to the keys of the sending store.
   */
  publishImageKeys(html: string, ownKey: RegExp | null): string {
    if (!ownKey) return html;
    return (html ?? '').replace(
      /(\b(?:src|background)\s*=\s*)(["'])(organizations\/[^"']+)\2/gi,
      (match, prefix: string, quote: string, key: string) =>
        ownKey.test(key) ? `${prefix}${quote}${this.urlFor(key)}${quote}` : match,
    );
  }

  private sign(key: string): string {
    return createHmac('sha256', this.secret()).update(`email-asset:${key}`).digest('base64url');
  }

  private secret(): string {
    return (
      this.config.get<string>('EMAIL_ASSETS_SECRET')?.trim() ||
      this.config.get<string>('CRM_UNSUBSCRIBE_SECRET')?.trim() ||
      DEV_SECRET
    );
  }
}
