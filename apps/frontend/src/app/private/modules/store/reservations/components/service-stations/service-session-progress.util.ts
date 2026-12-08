import { Actions, ofType } from '@ngrx/effects';
import { EMPTY, filter, map, Observable } from 'rxjs';
import { receivedNotification } from '../../../../../../core/store/notifications/notifications.actions';

/** Live event of an attention as the store stream delivers it (`ServiceSessionsService.emit`). */
export interface ServiceSessionProgressEvent {
  session_id: number;
  event_type: string;
}

/** A burst of live events (several deliveries in a row) reloads once, after the burst. */
export const LIVE_EVENT_DEBOUNCE_MS = 400;

/**
 * D9 — the attention changes outside its screen (cancelled from Órdenes, closed elsewhere): the store notification
 * stream already carries `service_session.progress`; the board and the attention page listen to it here.
 */
export function serviceSessionProgress$(actions: Actions | null): Observable<ServiceSessionProgressEvent> {
  if (!actions) return EMPTY;
  return actions.pipe(
    ofType(receivedNotification),
    map(({ notification }) => notification),
    filter((notification) => notification?.type === 'service_session.progress'),
    map((notification) => notification.data as Partial<ServiceSessionProgressEvent> | undefined),
    filter((data): data is ServiceSessionProgressEvent => typeof data?.session_id === 'number'),
  );
}
