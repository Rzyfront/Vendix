import { Injectable, inject } from '@angular/core';
import { Router } from '@angular/router';
import {
  Actions,
  createEffect,
  ofType,
  ROOT_EFFECTS_INIT,
} from '@ngrx/effects';
import { Store } from '@ngrx/store';
import {
  switchMap,
  map,
  catchError,
  mergeMap,
  tap,
  filter,
} from 'rxjs/operators';
import { of, Observable, EMPTY, firstValueFrom, timer } from 'rxjs';
import { Action } from '@ngrx/store';
import { NotificationsApiService } from '../../services/notifications.service';
import { StreamTicketService } from '../../services/stream-ticket.service';
import { PushSubscriptionService } from '../../services/push-subscription.service';
import { NotificationSoundPlayerService } from '../../services/notification-sound-player.service';
import { PaymentVoiceBridgeService } from '../../services/payment-voice/payment-voice-bridge.service';
import { AutoValidatedChargeService } from '../../services/auto-validated-charge.service';
import { NoticeSoundPreferenceService } from '../../services/notice-sound-preference.service';
import { NotificationSoundsCatalogService } from '../../services/notification-sounds-catalog.service';
import * as NotificationsActions from './notifications.actions';
import * as AuthActions from '../auth/auth.actions';
import { AppNotification } from './notifications.actions';
import { AuthFacade } from '../auth/auth.facade';
import { StoreSettingsFacade } from '../store-settings/store-settings.facade';
import { StaffScanApprovalService } from '../../../private/modules/store/restaurant-ops/tables/services/staff-scan-approval.service';
import { ToastService } from '../../../shared/components/toast/toast.service';
import * as SubscriptionActions from '../subscription/subscription.actions';
import { isBellNotificationEvent } from './notification-bell-event';
import { parseNoticeSound, playNoticeSound } from './notification-sound-choice';

/**
 * Public single-purpose apps (booking, landing, store home, product and
 * service pages): a guest signed in there never sees the staff bell, so the
 * store notifications list and stream are not requested.
 */
const PUBLIC_APP_TYPES = new Set<string>([
  'STORE_LANDING',
  'STORE_BOOKING',
  'STORE_HOME',
  'STORE_PRODUCT_PAGE',
  'STORE_SERVICE_PAGE',
]);

@Injectable()
export class NotificationsEffects {
  private actions$ = inject(Actions);
  private notificationsService = inject(NotificationsApiService);
  private streamTicket = inject(StreamTicketService);
  private store = inject(Store);
  private pushService = inject(PushSubscriptionService);
  private authFacade = inject(AuthFacade);
  private soundPlayer = inject(NotificationSoundPlayerService);
  private soundsCatalog = inject(NotificationSoundsCatalogService);
  private soundPreference = inject(NoticeSoundPreferenceService);
  private storeSettingsFacade = inject(StoreSettingsFacade);
  private paymentVoice = inject(PaymentVoiceBridgeService);
  private autoValidated = inject(AutoValidatedChargeService);
  private staffScanApproval = inject(StaffScanApprovalService);
  private toast = inject(ToastService);
  private router = inject(Router);
  private eventSource: EventSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sseGeneration = 0;

  /**
   * Vendix Repartos: la app del transportador (app_type `STORE_DELIVERY`) está
   * confinada al namespace `/store/carrier/*` por el `DomainScopeGuard` del
   * backend. Los endpoints admin `/store/notifications` y `.../stream` le
   * responden 403, así que NO arrancamos el servicio global de notificaciones en
   * ese shell: son llamadas condenadas al fallo (ruido de consola) y el shell
   * carrier no monta campana. El pool de reparto es pull-based. Una campana push
   * para el carrier requeriría endpoints bajo `/store/carrier/*` (follow-up).
   */
  /**
   * QUI-981 — el panel de organización (`ORG_ADMIN`) tampoco tiene
   * notificaciones: el `DomainScopeGuard` rechaza `/store/*` a ese token y no
   * existe un equivalente bajo `/organization/*`. Sin esta exclusión el poll
   * golpeaba `/store/notifications` cada 30 s con 403.
   */
  private notificationsAvailableForApp(): boolean {
    const appType = this.authFacade.selectedAppType();
    return (
      appType !== 'STORE_DELIVERY' &&
      appType !== 'ORG_ADMIN' &&
      // Partner app (Vendix Factura API): org-level token, no store either.
      appType !== 'API_PARTNER_ADMIN' &&
      !PUBLIC_APP_TYPES.has(appType ?? '')
    );
  }

  /**
   * QUI-854 — el Web Push solo aplica a paneles staff (admin). En el
   * storefront (STORE_ECOMMERCE/CUSTOMER) el bell es solo in-app (SSE/poll);
   * registrar un service worker push desde ahí golpearía
   * /store/notifications/push/* que el DomainScopeGuard ya 403a al customer.
   */
  private isStaffApp(): boolean {
    const appType = this.authFacade.selectedAppType();
    return (
      appType === 'STORE_ADMIN' ||
      appType === 'ORG_ADMIN' ||
      appType === 'VENDIX_ADMIN'
    );
  }

  /**
   * Fires once when NgRx effects initialize.
   * Covers page-reload where hydrateAuthState() already populated auth
   * but no login action was dispatched.
   */
  init$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ROOT_EFFECTS_INIT),
      switchMap(() => {
        const isAuth = this.authFacade.isAuthenticated();
        if (!isAuth || !this.notificationsAvailableForApp()) return EMPTY;
        return [
          NotificationsActions.loadNotifications(),
          NotificationsActions.connectSse(),
        ];
      }),
    ),
  );

  load$ = createEffect(() =>
    this.actions$.pipe(
      ofType(NotificationsActions.loadNotifications),
      switchMap(() =>
        this.notificationsService.getAll({ limit: 15 }).pipe(
          map((response: any) =>
            NotificationsActions.loadNotificationsSuccess({
              items: response.data || [],
              unread_count: response.meta?.unread_count ?? 0,
            }),
          ),
          catchError((error) =>
            of(
              NotificationsActions.loadNotificationsFailure({
                error: error.message,
              }),
            ),
          ),
        ),
      ),
    ),
  );

  connectSse$ = createEffect(() =>
    this.actions$.pipe(
      ofType(NotificationsActions.connectSse),
      switchMap(() => {
        return new Observable<Action>((observer) => {
          const generation = ++this.sseGeneration;
          let closed = false;
          let reconnectAttempt = 0;

          const clearReconnect = () => {
            if (this.reconnectTimer) {
              clearTimeout(this.reconnectTimer);
              this.reconnectTimer = null;
            }
          };

          const closeCurrent = () => {
            if (this.eventSource) {
              this.eventSource.close();
              this.eventSource = null;
            }
          };

          const scheduleReconnect = () => {
            if (closed || generation !== this.sseGeneration) return;
            clearReconnect();
            reconnectAttempt += 1;
            const delay = Math.min(2_000 * 2 ** (reconnectAttempt - 1), 30_000);
            this.reconnectTimer = setTimeout(() => {
              this.reconnectTimer = null;
              void openStream();
            }, delay);
          };

          const openStream = async () => {
            if (closed || generation !== this.sseGeneration) return;
            closeCurrent();

            let url: string;
            try {
              url = await this.notificationsService.getSseUrl();
            } catch (error) {
              if (closed || generation !== this.sseGeneration) return;
              observer.next(NotificationsActions.sseDisconnected());
              if (!this.streamTicket.isAuthError(error)) {
                scheduleReconnect();
              }
              return;
            }

            if (closed || generation !== this.sseGeneration) return;
            if (!url) {
              observer.next(NotificationsActions.sseDisconnected());
              return;
            }

            const es = new EventSource(url);
            this.eventSource = es;

            es.onopen = () => {
              if (closed || this.eventSource !== es) return;
              reconnectAttempt = 0;
              observer.next(NotificationsActions.sseConnected());
            };

            es.onmessage = (event: MessageEvent) => {
              if (closed || this.eventSource !== es) return;
              try {
                const data = JSON.parse(event.data);
                // Single connection per tab: the subscription banner listens on
                // this same stream instead of opening a second EventSource.
                if (data?.type === 'subscription.updated') {
                  observer.next(
                    SubscriptionActions.subscriptionUpdated({
                      subscription: data.data ?? data.subscription ?? {},
                    }),
                  );
                  return;
                }
                // QUI-1484: llega al conectar y cada vez que la tienda guarda ajustes.
                if (data?.type === 'settings.updated') {
                  if (data.kitchen) {
                    observer.next(AuthActions.storeKitchenSettingsSynced({ kitchen: data.kitchen }));
                  }
                  return;
                }
                // QUI-1465: «entró un pago» va a la voz, no a la campana.
                if (this.paymentVoice.receive(data)) return;
                if (this.autoValidated.receive(data)) return;
                // El hub SSE por tienda es compartido: además de notificaciones
                // del bell multiplexa eventos de otros dominios ('membership-access',
                // la telemetría `order.*` y los ecos de mesa para el comensal).
                // Esos no son notificaciones: no entran a la campana ni suenan.
                if (!isBellNotificationEvent(data)) {
                  return;
                }
                const notification: AppNotification = {
                  id: data.id,
                  type: data.type,
                  title: data.title,
                  body: data.body,
                  data: data.data,
                  is_read: false,
                  created_at: data.created_at,
                  sound: parseNoticeSound(data.sound),
                };
                observer.next(
                  NotificationsActions.receivedNotification({ notification }),
                );
              } catch {
                // Ignore malformed SSE messages
              }
            };

            es.onerror = () => {
              // Single-use stream tickets cannot be reused by EventSource's
              // native auto-reconnect: close and reconnect explicitly with backoff.
              try {
                es.close();
              } catch {
                // ignore
              }
              if (this.eventSource === es) {
                this.eventSource = null;
              }
              if (closed || generation !== this.sseGeneration) return;
              observer.next(NotificationsActions.sseDisconnected());
              scheduleReconnect();
            };
          };

          void openStream();

          return () => {
            closed = true;
            if (generation === this.sseGeneration) {
              this.sseGeneration += 1;
            }
            clearReconnect();
            closeCurrent();
          };
        });
      }),
    ),
  );

  disconnectSse$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(NotificationsActions.disconnectSse, AuthActions.logoutSuccess),
        tap(() => {
          this.sseGeneration += 1;
          if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
          }
          if (this.eventSource) {
            this.eventSource.close();
            this.eventSource = null;
          }
        }),
      ),
    { dispatch: false },
  );

  /**
   * Polling fallback — re-fetches notifications every 30s regardless of
   * the SSE state. Reasons:
   *   1. `init$` only fires once at NgRx startup; if `restoreAuthState`
   *      didn't dispatch (e.g. user was already in session at page load),
   *      the bell stays empty until the next login/logout cycle.
   *   2. SSE reconnects drop a few events during the brief gap; the
   *      poll catches up the missed notifications.
   *
   * Cost: 1 cheap SELECT per user per 30s. Negligible vs the cost of a
   * stale bell that operators stop trusting.
   */
  poll$ = createEffect(() =>
    timer(5_000, 30_000).pipe(
      // Same guard as init$ — skip the carrier shell (403 noise).
      filter(() => this.notificationsAvailableForApp()),
      // Don't hammer while the user is unauthenticated.
      filter(() => this.authFacade.isAuthenticated()),
      map(() => NotificationsActions.loadNotifications()),
    ),
  );

  initAfterLogin$ = createEffect(() =>
    this.actions$.pipe(
      ofType(
        AuthActions.loginSuccess,
        AuthActions.loginCustomerSuccess,
        AuthActions.restoreAuthState,
      ),
      // Repartos, apps públicas y panel de organización: no arrancar
      // notificaciones de tienda (403). Si se llega desde un contexto que sí
      // las tenía (cambio tienda → organización), se cierra el stream heredado
      // para no seguir recibiendo eventos de la tienda anterior (QUI-981).
      switchMap(() =>
        this.notificationsAvailableForApp()
          ? [
              NotificationsActions.loadNotifications(),
              NotificationsActions.connectSse(),
            ]
          : [NotificationsActions.disconnectSse()],
      ),
    ),
  );

  /**
   * After SSE connects, silently register push SW and refresh subscription
   * if the user has already granted notification permission.
   */
  registerPushSw$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(NotificationsActions.sseConnected),
        // QUI-854: Web Push es staff-only; el customer no registra push SW.
        filter(() => this.isStaffApp()),
        tap(() => {
          if (
            this.pushService.isSupported &&
            this.pushService.permissionState === 'granted'
          ) {
            this.pushService.refreshSubscription();
          }
        }),
      ),
    { dispatch: false },
  );

  /** QUI-1465 — prepara la voz de los pagos si la tienda la tiene encendida. */
  armPaymentVoice$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(NotificationsActions.sseConnected),
        filter(() => this.isStaffApp()),
        tap(() => this.paymentVoice.arm()),
      ),
    { dispatch: false },
  );

  refreshAuthOnFiscalScopeChange$ = createEffect(() =>
    this.actions$.pipe(
      ofType(NotificationsActions.receivedNotification),
      filter(({ notification }) => notification.type === 'fiscal_scope_changed'),
      map(() => AuthActions.refreshUser()),
    ),
  );

  /**
   * Plays the sound of the notice flow (QUI-1196, S1.4): the one the event
   * carries, or the store default when the event has none. Never plays when
   * the store muted every sound or the flow is silent. A flow sound removed
   * from the catalog falls back to the store default. The person's sound on
   * this device applies on top (QUI-1395).
   */
  playSound$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(NotificationsActions.receivedNotification),
        tap(({ notification }) =>
          playNoticeSound(
            notification,
            this.storeSettingsFacade.notifications(),
            {
              loadCatalog: () => firstValueFrom(this.soundsCatalog.getCatalog()),
              play: (id, url, volume) => this.soundPlayer.play(id, url, volume),
            },
            this.soundPreference.current(),
          ),
        ),
      ),
    { dispatch: false },
  );

  /**
   * Step 10 (QR-mesa `require_staff`) — open the staff approval modal
   * whenever a `qr_table_scan` notification arrives.
   *
   * The notification's `data` row carries the `public_token` +
   * `table_id` (Step 4b), so the modal can call
   * `POST /ecommerce/tables/:token/confirm` directly without an extra
   * table lookup. Per-user delivery (Step 3) guarantees only the
   * assigned mesero sees the bell row, so this effect only fires for
   * the right waiter.
   *
   * The `StaffScanApprovalService` is the bridge: it's a signal-based
   * service that mounts a standalone `StaffScanApprovalModalComponent`
   * on `document.body` and tears it down when the modal closes.
   */
  openStaffScanApproval$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(NotificationsActions.receivedNotification),
        filter(({ notification }) => notification.type === 'qr_table_scan'),
        tap(({ notification }) => {
          this.staffScanApproval.show(notification);
        }),
      ),
    { dispatch: false },
  );

  /**
   * Llamado al mesero (QR) — toast interruptivo además de la campana.
   * El `body` ya trae `Mesa X solicita atención`; se reconstruye desde
   * `data.table_name` y se anexa `data.note` cuando existe.
   */
  showWaiterCallToast$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(NotificationsActions.receivedNotification),
        filter(({ notification }) => notification.type === 'table_call_waiter'),
        tap(({ notification }) => {
          const tableName = notification.data?.table_name as string | undefined;
          const note = notification.data?.note as string | undefined | null;
          const base =
            tableName != null && tableName !== ''
              ? `Mesa ${tableName} solicita atención`
              : (notification.body ?? 'Mesa solicita atención');
          this.toast.warning(note ? `${base}: ${note}` : base);
        }),
      ),
    { dispatch: false },
  );

  /**
   * Importación inteligente (ODD §14.4 «Listo»): the load ended while the
   * person was on another screen of the panel. On the import itself the
   * screen already says it, and one that ended halfway only rings the bell.
   */
  showImportCompletedToast$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(NotificationsActions.receivedNotification),
        filter(
          ({ notification: { type, data } }) =>
            type === 'import_completed' &&
            data?.status === 'completed' &&
            !this.router.url.startsWith(`/admin/settings/imports/${data.public_id}`),
        ),
        tap(({ notification }) => this.toast.success(notification.body, notification.title, 5_000)),
      ),
    { dispatch: false },
  );

  markRead$ = createEffect(() =>
    this.actions$.pipe(
      ofType(NotificationsActions.markRead),
      mergeMap(({ id }) =>
        this.notificationsService.markRead(id).pipe(
          map(() => NotificationsActions.markReadSuccess({ id })),
          catchError(() => EMPTY),
        ),
      ),
    ),
  );

  markAllRead$ = createEffect(() =>
    this.actions$.pipe(
      ofType(NotificationsActions.markAllRead),
      mergeMap(() =>
        this.notificationsService.markAllRead().pipe(
          map(() => NotificationsActions.markAllReadSuccess()),
          catchError(() => EMPTY),
        ),
      ),
    ),
  );
}
