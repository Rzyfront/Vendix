import { InjectionToken } from '@angular/core';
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

/**
 * Whether this window is a builder preview frame, injectable so the HTTP
 * layer can be tested inside and outside a frame.
 */
export const IN_BUILDER_PREVIEW_FRAME = new InjectionToken<() => boolean>('IN_BUILDER_PREVIEW_FRAME', {
  providedIn: 'root',
  factory: () => () => isBuilderPreviewFrame(),
});

/**
 * Channel and type of the message a preview frame sends to its editor when
 * the shared session answered 401: only the editor renews the session.
 */
export const BUILDER_PREVIEW_SESSION_CHANNEL = 'vendix-page-builder-preview';
export const BUILDER_PREVIEW_SESSION_EXPIRED = 'session-expired';

export interface BuilderPreviewSessionExpired {
  channel: typeof BUILDER_PREVIEW_SESSION_CHANNEL;
  type: typeof BUILDER_PREVIEW_SESSION_EXPIRED;
}

/** Tells the editor (same origin only) that the frame's session answered 401. */
export function notifyEditorSessionExpired(win: Window | null | undefined = typeof window === 'undefined' ? null : window): void {
  if (!win) return;
  try {
    const message: BuilderPreviewSessionExpired = {
      channel: BUILDER_PREVIEW_SESSION_CHANNEL,
      type: BUILDER_PREVIEW_SESSION_EXPIRED,
    };
    win.parent?.postMessage(message, win.location.origin);
  } catch {
    // A detached or cross-origin parent: nothing to tell.
  }
}
