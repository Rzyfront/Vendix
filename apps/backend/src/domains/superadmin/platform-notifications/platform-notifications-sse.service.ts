import { Injectable } from '@nestjs/common';
import { Subject } from 'rxjs';
import { SseNotificationPayload } from '../../store/notifications/interfaces/notification-events.interface';

/**
 * QUI-658 — live delivery of platform notifications to super-admins.
 *
 * One Subject per user (no store), with a refcount so several tabs/devices of
 * the same super-admin share it: only the LAST disconnect completes and
 * removes the Subject (same pattern as
 * `NotificationsSseService.getOrCreateForUser` / `unsubscribeUser`).
 */
@Injectable()
export class PlatformNotificationsSseService {
  private readonly subjects = new Map<number, Subject<SseNotificationPayload>>();
  private readonly counts = new Map<number, number>();

  getOrCreateForUser(user_id: number): Subject<SseNotificationPayload> {
    let subject = this.subjects.get(user_id);
    if (!subject) {
      subject = new Subject();
      this.subjects.set(user_id, subject);
    }
    this.counts.set(user_id, (this.counts.get(user_id) ?? 0) + 1);
    return subject;
  }

  /** Targeted push; silently ignored when the user has no open stream. */
  pushToUser(user_id: number, payload: SseNotificationPayload): void {
    const subject = this.subjects.get(user_id);
    if (subject && !subject.closed) {
      subject.next(payload);
    }
  }

  unsubscribeUser(user_id: number): void {
    const remaining = (this.counts.get(user_id) ?? 1) - 1;
    if (remaining > 0) {
      this.counts.set(user_id, remaining);
      return;
    }
    this.counts.delete(user_id);
    const subject = this.subjects.get(user_id);
    if (subject) {
      subject.complete();
      this.subjects.delete(user_id);
    }
  }
}
