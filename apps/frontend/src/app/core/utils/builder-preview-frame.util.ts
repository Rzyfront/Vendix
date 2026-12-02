import type { CanDeactivateFn } from '@angular/router';

/**
 * QUI-1091 — the builders' preview frames (`/admin/apps/page-preview/:kind`
 * and `/admin/apps/landing/preview-frame`) paint the public page inside an
 * iframe of the admin panel. They must behave as an anonymous visitor: they
 * never leave their route (a public link would open the panel, or another
 * page, with the admin's session) and the public storefront API is called
 * without the admin's token.
 */
const PREVIEW_FRAME_PATH = /^\/admin\/apps\/(page-preview\/[^/]+|landing\/preview-frame)\/?$/;

/** True when this window is a builder preview frame embedded in the editor. */
export function isBuilderPreviewFrame(win: Window | null | undefined = typeof window === 'undefined' ? null : window): boolean {
  if (!win) return false;
  let framed: boolean;
  try {
    framed = win.parent !== win;
  } catch {
    framed = true;
  }
  return framed && PREVIEW_FRAME_PATH.test(win.location.pathname);
}

/**
 * Whether the admin token may go on a request. Inside a preview frame the
 * public storefront API (`<api>/ecommerce`) is called as an anonymous visitor.
 */
export function mayAttachAuthToken(url: string, apiUrl: string, inPreviewFrame: boolean): boolean {
  if (!url.startsWith(apiUrl)) return false;
  if (!inPreviewFrame) return true;
  const path = url.slice(apiUrl.length);
  return !/^\/ecommerce(\/|\?|$)/.test(path);
}

/** The preview frame never navigates away from its route (links are a picture there). */
export const stayInBuilderPreviewFrame: CanDeactivateFn<unknown> = () => !isBuilderPreviewFrame();
