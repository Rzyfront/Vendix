import { Injectable, inject } from '@angular/core';

import { ToastService } from '../../shared/components/toast/toast.service';

/** `ai_pool_notice` of the chat `done` frame (QUI-1473). */
export interface AiPoolNotice {
  /** Same window, renewal and level = same notice. */
  key: string;
  message: string;
}

/** Long enough to read the cap, the pace and when it renews. */
const NOTICE_DURATION_MS = 12_000;

/**
 * QUI-1473 — tells the person, right where they are chatting with Vex or
 * Vexi, that the store's AI is about to pause (or just did) and when it is
 * back. Each notice shows once, whichever chat brings it.
 */
@Injectable({ providedIn: 'root' })
export class AiPoolNoticeService {
  private readonly toast = inject(ToastService);
  private readonly shown = new Set<string>();

  show(notice: AiPoolNotice | null | undefined): void {
    if (!notice?.key || !notice.message || this.shown.has(notice.key)) return;
    this.shown.add(notice.key);
    this.toast.warning(notice.message, 'Uso de IA', NOTICE_DURATION_MS);
  }
}
