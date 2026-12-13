import { Subject } from 'rxjs';
import { Action } from '@ngrx/store';
import { Actions } from '@ngrx/effects';
import { receivedNotification } from '../../../../../../core/store/notifications/notifications.actions';
import { serviceSessionProgress$, ServiceSessionProgressEvent } from './service-session-progress.util';

describe('D9 serviceSessionProgress$', () => {
  it('solo deja pasar eventos de atención con session_id', () => {
    const source = new Subject<Action>();
    const seen: ServiceSessionProgressEvent[] = [];
    serviceSessionProgress$(new Actions(source)).subscribe((event) => seen.push(event));
    const notify = (type: string, data: unknown) =>
      source.next(receivedNotification({ notification: { id: 1, type, title: '', body: '', data, is_read: false, created_at: '' } as never }));
    notify('new_order', { session_id: 30 });
    notify('service_session.progress', { order_id: 200 });
    notify('service_session.progress', { session_id: 30, event_type: 'cancelled' });
    source.next({ type: '[Other] action' });
    expect(seen).toEqual([{ session_id: 30, event_type: 'cancelled' }]);
  });

  it('sin store de acciones no emite nada', () => {
    const seen: unknown[] = [];
    serviceSessionProgress$(null).subscribe((event) => seen.push(event));
    expect(seen).toEqual([]);
  });
});
