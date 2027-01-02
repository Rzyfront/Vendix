import { TestBed } from '@angular/core/testing';
import { provideMockActions } from '@ngrx/effects/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { Action } from '@ngrx/store';
import { Router } from '@angular/router';
import { Subject } from 'rxjs';

import { NotificationsEffects } from './notifications.effects';
import * as NotificationsActions from './notifications.actions';
import * as AuthActions from '../auth/auth.actions';
import * as SubscriptionActions from '../subscription/subscription.actions';
import { NotificationsApiService } from '../../services/notifications.service';
import { AutoValidatedChargeService } from '../../services/auto-validated-charge.service';
import { StreamTicketService } from '../../services/stream-ticket.service';
import { PushSubscriptionService } from '../../services/push-subscription.service';
import { PaymentVoiceBridgeService } from '../../services/payment-voice/payment-voice-bridge.service';
import { AuthFacade } from '../auth/auth.facade';
import { NotificationSoundPlayerService } from '../../services/notification-sound-player.service';
import { NotificationSoundsCatalogService } from '../../services/notification-sounds-catalog.service';
import { StoreSettingsFacade } from '../store-settings/store-settings.facade';
import { StaffScanApprovalService } from '../../../private/modules/store/restaurant-ops/tables/services/staff-scan-approval.service';
import { ToastService } from '../../../shared/components/toast/toast.service';

/** Captures the EventSource the effect opens so the test can push messages. */
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
  }
  emit(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

describe('NotificationsEffects (demo hotel/canchas S14, S15)', () => {
  let actions$: Subject<Action>;
  let effects: NotificationsEffects;
  let appType: string;
  const originalEventSource = (window as any).EventSource;

  let ticketCounter = 0;
  let toast: jasmine.SpyObj<ToastService>;
  const router = { url: '/admin/products' };
  let getSseUrlMock: jasmine.Spy;
  let paymentVoice: { arm: jasmine.Spy; receive: jasmine.Spy };

  beforeEach(() => {
    actions$ = new Subject<Action>();
    appType = 'STORE_ADMIN';
    ticketCounter = 0;
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success']);
    router.url = '/admin/products';
    FakeEventSource.instances = [];
    (window as any).EventSource = FakeEventSource;
    getSseUrlMock = jasmine
      .createSpy('getSseUrl')
      .and.callFake(() =>
        Promise.resolve(
          `https://api.test/store/notifications/stream?stream_ticket=ticket-${++ticketCounter}`,
        ),
      );

    paymentVoice = {
      arm: jasmine.createSpy('arm'),
      receive: jasmine
        .createSpy('receive')
        .and.callFake((data: { type?: string }) => data.type === 'order.payment_voice'),
    };

    TestBed.configureTestingModule({
      providers: [
        NotificationsEffects,
        provideMockActions(() => actions$),
        provideMockStore({}),
        {
          provide: NotificationsApiService,
          useValue: { getSseUrl: getSseUrlMock },
        },
        {
          provide: StreamTicketService,
          useValue: {
            isAuthError: (err: unknown) =>
              typeof err === 'object' &&
              err !== null &&
              'status' in err &&
              ((err as { status?: unknown }).status === 401 ||
                (err as { status?: unknown }).status === 403),
          },
        },
        { provide: PushSubscriptionService, useValue: {} },
        {
          provide: AuthFacade,
          useValue: { selectedAppType: () => appType, isAuthenticated: () => true },
        },
        { provide: NotificationSoundPlayerService, useValue: {} },
        { provide: NotificationSoundsCatalogService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: {} },
        { provide: StaffScanApprovalService, useValue: {} },
        { provide: ToastService, useValue: toast },
        { provide: Router, useValue: router },
        { provide: PaymentVoiceBridgeService, useValue: paymentVoice },
      ],
    });
    effects = TestBed.inject(NotificationsEffects);
  });

  afterEach(() => {
    (window as any).EventSource = originalEventSource;
  });

  function afterLogin(): Action[] {
    const emitted: Action[] = [];
    const sub = effects.initAfterLogin$.subscribe((a) => emitted.push(a));
    actions$.next(AuthActions.restoreAuthState({} as any));
    sub.unsubscribe();
    return emitted;
  }

  for (const publicApp of [
    'STORE_BOOKING',
    'STORE_LANDING',
    'STORE_HOME',
    'STORE_PRODUCT_PAGE',
    'STORE_SERVICE_PAGE',
  ]) {
    it(`does not load staff notifications on the public app ${publicApp}`, () => {
      appType = publicApp;
      expect(afterLogin()).toEqual([NotificationsActions.disconnectSse()]);
    });
  }

  // QUI-981: el backend rechaza /store/* a un token ORG_ADMIN (DomainScopeGuard).
  it('does not request store notifications in the organization panel and closes the inherited stream', () => {
    appType = 'ORG_ADMIN';
    expect(afterLogin()).toEqual([NotificationsActions.disconnectSse()]);
  });

  it('does not poll store notifications in the organization panel', () => {
    jasmine.clock().install();
    try {
      const emitted: Action[] = [];
      appType = 'ORG_ADMIN';
      const sub = effects.poll$.subscribe((a) => emitted.push(a));
      jasmine.clock().tick(35_000);
      expect(emitted).toEqual([]);

      appType = 'STORE_ADMIN';
      jasmine.clock().tick(30_000);
      expect(emitted).toEqual([NotificationsActions.loadNotifications()]);
      sub.unsubscribe();
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('does not request nor poll store notifications in the partner app', () => {
    appType = 'API_PARTNER_ADMIN';
    expect(afterLogin()).toEqual([NotificationsActions.disconnectSse()]);

    jasmine.clock().install();
    try {
      const emitted: Action[] = [];
      const sub = effects.poll$.subscribe((a) => emitted.push(a));
      jasmine.clock().tick(35_000);
      expect(emitted).toEqual([]);
      sub.unsubscribe();
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('keeps loading notifications and the stream in the admin and the ecommerce', () => {
    for (const app of ['STORE_ADMIN', 'STORE_ECOMMERCE']) {
      appType = app;
      expect(afterLogin().map((a) => a.type)).toEqual([
        NotificationsActions.loadNotifications().type,
        NotificationsActions.connectSse().type,
      ]);
    }
  });

  it('keeps skipping the carrier app', () => {
    appType = 'STORE_DELIVERY';
    expect(afterLogin()).toEqual([NotificationsActions.disconnectSse()]);
  });

  it('forwards subscription.updated from the shared stream instead of a second connection', async () => {
    const emitted: Action[] = [];
    const sub = effects.connectSse$.subscribe((a) => emitted.push(a));
    actions$.next(NotificationsActions.connectSse());
    await Promise.resolve();

    expect(FakeEventSource.instances.length).toBe(1);
    expect(FakeEventSource.instances[0].url).toContain('stream_ticket=ticket-1');
    expect(FakeEventSource.instances[0].url).not.toContain('token=');
    FakeEventSource.instances[0].emit({ type: 'subscription.updated', data: { state: 'active' } });

    expect(emitted).toContain(
      SubscriptionActions.subscriptionUpdated({ subscription: { state: 'active' } as any }),
    );
    expect(emitted.some((a) => a.type === NotificationsActions.receivedNotification.type)).toBe(
      false,
    );
    sub.unsubscribe();
  });

  // PR #1468 r2 P1: el chip de producción del detalle de orden viaja por el
  // mismo hub SSE de la tienda; no es una notificación de persona y no debe
  // entrar a la campana (ni sumar no leídas ni sonar).
  it('ignores order.production_status_changed (order telemetry) in the bell', async () => {
    const emitted: Action[] = [];
    const sub = effects.connectSse$.subscribe((a) => emitted.push(a));
    actions$.next(NotificationsActions.connectSse());
    await Promise.resolve();

    FakeEventSource.instances[0].emit({
      id: 7,
      type: 'order.production_status_changed',
      title: 'order.production_status_changed',
      body: 'order.production_status_changed',
      data: { order_id: 914, kind: 'order.production_status_changed', status: 'completed' },
      created_at: '2026-12-01T12:00:00.000Z',
    });
    expect(emitted.some((a) => a.type === NotificationsActions.receivedNotification.type)).toBe(
      false,
    );

    // Control: una notificación real del mismo hub sí entra a la campana.
    FakeEventSource.instances[0].emit({
      id: 8,
      type: 'new_order',
      title: 'Nuevo pedido',
      body: 'Pedido #914',
      data: {},
      created_at: '2026-12-01T12:00:01.000Z',
    });
    expect(emitted.some((a) => a.type === NotificationsActions.receivedNotification.type)).toBe(
      true,
    );
    sub.unsubscribe();
  });

  // QUI-1465: «entró un pago» se dice en voz alta; no es un aviso de la campana.
  it('sends the payment announcement to the voice and not to the bell', async () => {
    const emitted: Action[] = [];
    const sub = effects.connectSse$.subscribe((a) => emitted.push(a));
    actions$.next(NotificationsActions.connectSse());
    await Promise.resolve();

    const signal = { type: 'order.payment_voice', event_id: 'confirmed:order_payment:10:manual' };
    FakeEventSource.instances[0].emit(signal);
    expect(paymentVoice.receive).toHaveBeenCalledOnceWith(signal);
    expect(emitted.some((a) => a.type === NotificationsActions.receivedNotification.type)).toBe(false);
    sub.unsubscribe();
  });

  it('avisa qué transferencia validó el asistente, para su ticket, y no la muestra en la campana', async () => {
    const emitted: Action[] = [];
    const charged: unknown[] = [];
    TestBed.inject(AutoValidatedChargeService).charges$.subscribe((ticket) => charged.push(ticket));
    const sub = effects.connectSse$.subscribe((a) => emitted.push(a));
    actions$.next(NotificationsActions.connectSse());
    await Promise.resolve();

    FakeEventSource.instances[0].emit({ type: 'payment.auto_validated', ticket: { order_id: 7, payment_id: 10 } });
    expect(charged).toEqual([{ order_id: 7, payment_id: 10 }]);
    expect(emitted.some((a) => a.type === NotificationsActions.receivedNotification.type)).toBe(false);
    sub.unsubscribe();
  });

  // QUI-1484: un panel abierto recibe los ajustes de cocina; no es un aviso.
  it('applies the kitchen settings of the store and keeps them out of the bell', async () => {
    const emitted: Action[] = [];
    const sub = effects.connectSse$.subscribe((a) => emitted.push(a));
    actions$.next(NotificationsActions.connectSse());
    await Promise.resolve();

    const kitchen = { kitchen_mode: 'physical' as const, kitchen_auto_fire: { enabled: true } };
    FakeEventSource.instances[0].emit({ type: 'settings.updated', kitchen });
    FakeEventSource.instances[0].emit({ type: 'settings.updated', kitchen: null });
    expect(emitted.filter((a) => a.type === AuthActions.storeKitchenSettingsSynced.type)).toEqual([
      AuthActions.storeKitchenSettingsSynced({ kitchen }),
    ]);
    expect(emitted.some((a) => a.type === NotificationsActions.receivedNotification.type)).toBe(false);
    sub.unsubscribe();
  });

  it('prepares the payment voice only in staff apps', () => {
    const sub = effects.armPaymentVoice$.subscribe();
    appType = 'STORE_ECOMMERCE';
    actions$.next(NotificationsActions.sseConnected());
    expect(paymentVoice.arm).not.toHaveBeenCalled();
    appType = 'STORE_ADMIN';
    actions$.next(NotificationsActions.sseConnected());
    expect(paymentVoice.arm).toHaveBeenCalledTimes(1);
    sub.unsubscribe();
  });

  it('la carga de una importación terminó: lo dice en otra pantalla del panel, no en la de esa importación', () => {
    const sub = effects.showImportCompletedToast$.subscribe();
    const ring = (patch: Partial<NotificationsActions.AppNotification>): void =>
      actions$.next(
        NotificationsActions.receivedNotification({
          notification: {
            id: 9,
            type: 'import_completed',
            title: 'Importación #12 terminada',
            body: 'Se cargaron 639 registros.',
            data: { public_id: 'abc', status: 'completed' },
            is_read: false,
            created_at: '2026-12-27T12:00:00.000Z',
            ...patch,
          },
        }),
      );
    ring({});
    expect(toast.success).toHaveBeenCalledOnceWith('Se cargaron 639 registros.', 'Importación #12 terminada', 5_000);
    toast.success.calls.reset();
    ring({ data: { public_id: 'abc', status: 'partial' } });
    ring({ type: 'new_order' });
    router.url = '/admin/settings/imports/abc?return=%2Fadmin%2Fproducts';
    ring({});
    expect(toast.success).not.toHaveBeenCalled();
    router.url = '/admin/settings/imports/otra';
    ring({});
    expect(toast.success).toHaveBeenCalledTimes(1);
    sub.unsubscribe();
  });

  it('closes EventSource on error and reconnects with backoff using a fresh stream ticket', async () => {
    jasmine.clock().install();
    try {
      const emitted: Action[] = [];
      const sub = effects.connectSse$.subscribe((a) => emitted.push(a));
      actions$.next(NotificationsActions.connectSse());
      await Promise.resolve();

      expect(FakeEventSource.instances.length).toBe(1);
      FakeEventSource.instances[0].onerror?.();
      expect(FakeEventSource.instances[0].closed).toBe(true);
      expect(emitted).toContain(NotificationsActions.sseDisconnected());

      jasmine.clock().tick(2_000);
      await Promise.resolve();

      expect(FakeEventSource.instances.length).toBe(2);
      expect(FakeEventSource.instances[1].url).toContain('stream_ticket=ticket-2');
      sub.unsubscribe();
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('stops retrying when requesting the stream ticket fails with 401', async () => {
    jasmine.clock().install();
    try {
      getSseUrlMock.and.returnValue(Promise.reject({ status: 401 }));
      const emitted: Action[] = [];
      const sub = effects.connectSse$.subscribe((a) => emitted.push(a));
      actions$.next(NotificationsActions.connectSse());
      await Promise.resolve();
      await Promise.resolve();

      expect(FakeEventSource.instances.length).toBe(0);
      expect(emitted).toContain(NotificationsActions.sseDisconnected());

      jasmine.clock().tick(60_000);
      await Promise.resolve();
      expect(getSseUrlMock).toHaveBeenCalledTimes(1);
      sub.unsubscribe();
    } finally {
      jasmine.clock().uninstall();
    }
  });
});
