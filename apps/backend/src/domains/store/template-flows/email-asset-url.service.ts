import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';

const DEV_SECRET = 'vendix-dev-email-assets';
/**
 * Only images of the public-facing folders of a store are ever served (email
 * uploads, store logos, product and storefront images); never receipts,
 * purchase scans or organization documents, even with a valid signature.
 */
const PUBLIC_KEY_PATTERN =
  /^organizations\/[^/]+\/stores\/[^/]+\/(?:marketing|logos|products|categories|brands|ecommerce)\/(?!.*\.\.)[^?#]+\.(png|jpe?g|gif|webp)$/i;

/** Path of {@link EmailAssetsController} under the public API base. */
export const EMAIL_ASSETS_PATH = '/public/email-assets';

/**
 * Public API base including `/api` (`CRM_PUBLIC_API_URL`, else
 * `FRONTEND_URL` + `/api`), shared with the CRM unsubscribe links and the
 * inbox preview (r6 H2).
 */
export function publicApiBaseUrl(config: Pick<ConfigService, 'get'>): string {
  const configured = config.get<string>('CRM_PUBLIC_API_URL')?.trim();
  const frontend = config.get<string>('FRONTEND_URL')?.trim();
  return (configured || (frontend ? `${frontend.replace(/\/+$/, '')}/api` : '')).replace(
    /\/+$/,
    '',
  );
}

@Injectable()
export class EmailAssetUrlService {
  constructor(private readonly config: ConfigService) {}

  /** Public base including `/api`, shared with the CRM unsubscribe links. */
  baseUrl(): string {
    return publicApiBaseUrl(this.config);
  }

  urlFor(key: string): string {
    return `${this.baseUrl()}${EMAIL_ASSETS_PATH}?k=${encodeURIComponent(key)}&s=${this.sign(key)}`;
  }

  verify(key: string, signature: string): boolean {
    if (typeof key !== 'string' || typeof signature !== 'string') return false;
    if (!PUBLIC_KEY_PATTERN.test(key)) return false;
    if (!this.hasSecret()) return false;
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

  /**
   * `EMAIL_ASSETS_SECRET`, else `CRM_UNSUBSCRIBE_SECRET`. In production one of
   * them is required: with a guessable secret anyone could sign any image key
   * of the bucket. Without it, `verify` refuses every URL (images do not show)
   * instead of serving them.
   */
  private configuredSecret(): string | undefined {
    return (
      this.config.get<string>('EMAIL_ASSETS_SECRET')?.trim() ||
      this.config.get<string>('CRM_UNSUBSCRIBE_SECRET')?.trim() ||
      undefined
    );
  }

  private hasSecret(): boolean {
    return !!this.configuredSecret() || this.config.get<string>('NODE_ENV') !== 'production';
  }

  private secret(): string {
    return this.configuredSecret() || DEV_SECRET;
  }
}
