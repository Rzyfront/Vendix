import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  effect,
  inject,
  input,
  output,
  DestroyRef,
  computed,
  signal,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';

import {
  ReactiveFormsModule,
  FormsModule,
  FormGroup,
  FormControl,
  Validators,
} from '@angular/forms';
import { SettingToggleComponent } from '../../../../../../../shared/components/setting-toggle/setting-toggle.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { AlertBannerComponent } from '../../../../../../../shared/components/alert-banner/alert-banner.component';
import {
  BadgeComponent,
  BadgeVariant,
} from '../../../../../../../shared/components/badge/badge.component';
import { TooltipComponent } from '../../../../../../../shared/components/tooltip/tooltip.component';
import { ExpandableCardComponent } from '../../../../../../../shared/components/expandable-card/expandable-card.component';
import { ToastService } from '../../../../../../../shared/components/index';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../../../shared/components/selector/selector.component';
import { NotificationsApiService } from '../../../../../../../core/services/notifications.service';
import { PushSubscriptionService } from '../../../../../../../core/services/push-subscription.service';
import {
  NotificationSoundsCatalogService,
  NotificationSoundCatalogItem,
} from '../../../../../../../core/services/notification-sounds-catalog.service';
import { NotificationSoundPlayerService } from '../../../../../../../core/services/notification-sound-player.service';

export interface NotificationsSettings {
  email_enabled: boolean;
  sms_enabled: boolean;
  low_stock_alerts: boolean;
  new_order_alerts: boolean;
  low_stock_alerts_email?: string | null;
  new_order_alerts_email?: string | null;
  low_stock_alerts_phone?: string | null;
  new_order_alerts_phone?: string | null;
  sound_id?: string | null;
  sound_volume?: number;
  sound_muted?: boolean;
  /**
   * Anticipación del aviso de vencimiento de cuotas de CxP, en días (0-30).
   * La consume el cron `ApDueNotificationsJob` por tienda.
   */
  ap_due_soon_days?: number;
  /** Días antes del vencimiento de una membresía en que llega «Membresía por vencer» (1-30). */
  membership_expiring_days?: number;
  /** Minutos antes del vencimiento en que se avisa de una tarea del CRM (5-1440). */
  task_due_soon_minutes?: number;
  /** Hora de la tienda (0-23) del resumen diario de tareas del CRM. */
  daily_digest_hour?: number;
}

/**
 * Metadatos de un tipo de suscripción en-la-app. El `trigger` describe el
 * evento REAL que crea la notificación, no el nombre del campo: es lo que el
 * operador necesita para decidir si la quiere encendida.
 */
interface SubscriptionMeta {
  readonly label: string;
  readonly trigger: string;
  readonly icon: string;
}

/**
 * Los tipos que este formulario expone. El backend inicializa más (los de
 * separados/layaway) con `in_app: true` y sin interruptor propio: esos llegan
 * siempre a la campana. Los de vencimientos CxP sí tienen interruptor: el
 * operador decide si quiere campana/web push para cada uno.
 */
const SUBSCRIPTION_META: Readonly<Record<string, SubscriptionMeta>> = {
  new_order: {
    label: 'Nuevas órdenes',
    trigger: 'Cuando entra un pedido nuevo, venga del POS o de la tienda.',
    icon: 'shopping-bag',
  },
  order_status_change: {
    label: 'Cambios de estado de orden',
    trigger:
      'Cuando una orden avanza o retrocede: confirmada, despachada, entregada, anulada.',
    icon: 'arrow-left-right',
  },
  low_stock: {
    label: 'Stock bajo',
    trigger:
      'Cuando un producto baja del mínimo que definiste en Inventario.',
    icon: 'package',
  },
  new_customer: {
    label: 'Nuevos clientes',
    trigger: 'Cuando se registra un cliente nuevo en la tienda.',
    icon: 'user-plus',
  },
  payment_received: {
    label: 'Pagos recibidos',
    trigger: 'Cuando se registra un pago sobre una orden o una cuenta.',
    icon: 'banknote',
  },
  new_review: {
    label: 'Nuevas reseñas',
    trigger: 'Cuando un cliente califica un producto o la tienda.',
    icon: 'star',
  },
  credit_installment_reminder: {
    label: 'Cuota de crédito por vencer',
    trigger:
      'Cuando una cuota de una venta a crédito entra en un recordatorio de Configuración → Venta → Ventas a crédito.',
    icon: 'calendar-clock',
  },
  ap_installment_due_soon: {
    label: 'Pago a proveedor por vencer',
    trigger:
      'Cuando una cuota de Cuentas por Pagar entra en la ventana de anticipación que definiste en los ajustes de la tienda.',
    icon: 'calendar-clock',
  },
  ap_installment_overdue: {
    label: 'Pago a proveedor vencido',
    trigger:
      'Cuando una cuota de Cuentas por Pagar pasó su fecha de vencimiento sin pagarse.',
    icon: 'alert-triangle',
  },
};

/**
 * QUI-1196 · «Preferencias generales» de Notificaciones: lo que aplica a todos
 * los avisos (sonido por defecto, silencio y volumen, correo al personal) y
 * las preferencias personales de quien mira la pantalla. Lo propio de cada
 * aviso (stock bajo, días de anticipación, tareas) vive en su flujo.
 */
@Component({
  selector: 'app-notifications-settings-form',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    FormsModule,
    SettingToggleComponent,
    IconComponent,
    ButtonComponent,
    AlertBannerComponent,
    BadgeComponent,
    TooltipComponent,
    ExpandableCardComponent,
    SelectorComponent,
  ],
  templateUrl: './notifications-settings-form.component.html',
  styleUrls: ['./notifications-settings-form.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NotificationsSettingsForm implements OnInit {
  private destroyRef = inject(DestroyRef);
  readonly settings = input.required<NotificationsSettings>();
  /**
   * The page shows «Notificaciones administrativas» right below: the hint
   * links to it. Elsewhere (the organization store modal) there is no such
   * section, so the hint names where to find it instead.
   */
  readonly teamNoticesOnPage = input(true);
  /**
   * Without `store:settings:update` the store-wide preferences (sound, mute,
   * volume, staff e-mail) are shown but cannot change; the personal ones
   * (this device, my notices) stay editable, they are per person.
   */
  readonly readOnly = input(false);
  readonly settingsChange = output<NotificationsSettings>();

  private notificationsApi = inject(NotificationsApiService);
  private toast = inject(ToastService);
  pushService = inject(PushSubscriptionService);
  private catalogService = inject(NotificationSoundsCatalogService);
  private soundPlayer = inject(NotificationSoundPlayerService);

  protected catalog = toSignal(this.catalogService.getCatalog(), {
    initialValue: [] as NotificationSoundCatalogItem[],
  });

  protected soundOptions = computed<SelectorOption[]>(() =>
    this.catalog().map((sound) => ({ value: sound.id, label: sound.name })),
  );

  constructor() {
    this.syncSoundSignals();
    effect(() => {
      const current = this.settings();
      if (current) {
        this.form.patchValue(current, { emitEvent: false });
        this.syncSoundIdDisabledState();
        this.syncSoundSignals();
      }
    });
    effect(() => {
      this.readOnly();
      this.syncSoundIdDisabledState();
    });

    this.destroyRef.onDestroy(() => this.soundPlayer.stopPreview());
  }

  /**
   * Era un campo plano. En zoneless, `initDevicePushState()` y
   * `onDevicePushToggle()` lo escriben DESPUÉS de un `await`: fuera del turno
   * del evento de plantilla, así que nada marcaba la vista sucia y el toggle se
   * quedaba pintado en el estado anterior. Como señal, el repintado es propio.
   */
  readonly devicePushEnabled = signal(false);

  /**
   * Espejo del permiso del navegador. `pushService.permissionState` lee
   * `Notification.permission`, que no es reactivo: se refresca a mano cada vez
   * que el permiso pudo haber cambiado.
   */
  readonly pushPermission = signal<NotificationPermission>('default');

  /**
   * Mismo motivo que `devicePushEnabled`: `loadSubscriptions()` escribe este
   * mapa desde el callback de un observable, sin evento de plantilla detrás.
   */
  readonly subscriptions = signal<Record<string, boolean>>({
    new_order: true,
    order_status_change: true,
    low_stock: true,
    new_customer: true,
    payment_received: true,
    new_review: true,
    credit_installment_reminder: true,
    ap_installment_due_soon: true,
    ap_installment_overdue: true,
  });

  readonly subscriptionMeta = SUBSCRIPTION_META;

  /** Panel colapsable con el diagnóstico de «no me llegan las notificaciones». */
  readonly troubleshootOpen = signal(false);
  /** «Mis preferencias personales»: folded, so it is not taken for the team switches. */
  readonly personalOpen = signal(false);

  /** Scrolls to the team notices, which hold the switch for everyone. */
  protected goToTeamNotices(event: Event): void {
    event.preventDefault();
    document.getElementById('avisos-administrativos')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /** Espejo en señal de `sound_muted` para las partes reactivas de la plantilla. */
  readonly soundMuted = signal(false);
  /** Signal mirrors of `sound_id` and `sound_volume`: the OnPush template reads these, never `control.value`. */
  readonly soundId = signal<string | null>(null);
  readonly soundVolume = signal(0);

  /** Copies the sound controls into their signals after any change to the form. */
  private syncSoundSignals(): void {
    this.soundMuted.set(this.isSoundMuted);
    this.soundId.set(this.form.controls.sound_id.value);
    this.soundVolume.set(this.form.controls.sound_volume.value);
  }

  /**
   * Estado del canal de dispositivo, resumido en una insignia. Es la causa
   * número uno de «no me llegan las notificaciones»: si el navegador bloqueó el
   * permiso, ningún ajuste de esta pantalla lo puede reactivar.
   */
  readonly pushStatus = computed<{
    text: string;
    variant: BadgeVariant;
  }>(() => {
    if (!this.pushService.isSupported) {
      return { text: 'No compatible con este navegador', variant: 'neutral' };
    }
    if (this.pushPermission() === 'denied') {
      return { text: 'Bloqueado por el navegador', variant: 'error' };
    }
    if (this.devicePushEnabled()) {
      return { text: 'Activo en este dispositivo', variant: 'success' };
    }
    return { text: 'Requiere permisos del navegador', variant: 'warning' };
  });

  /**
   * Solo los campos de esta pantalla. El resto de la sección (los que edita
   * cada aviso y los que ya no se muestran, como SMS) viaja intacto en
   * `onFieldChange`: el guardado reemplaza la sección entera.
   */
  readonly form = new FormGroup({
    email_enabled: new FormControl(true, { nonNullable: true }),
    sound_muted: new FormControl(false, { nonNullable: true }),
    sound_id: new FormControl<string | null>(null),
    sound_volume: new FormControl(70, {
      nonNullable: true,
      validators: [Validators.min(0), Validators.max(100)],
    }),
  });

  get emailEnabledControl(): FormControl<boolean> {
    return this.form.controls.email_enabled;
  }

  get soundMutedControl(): FormControl<boolean> {
    return this.form.controls.sound_muted;
  }

  get soundIdControl(): FormControl<string | null> {
    return this.form.controls.sound_id;
  }

  get soundVolumeControl(): FormControl<number> {
    return this.form.controls.sound_volume;
  }

  get isSoundMuted(): boolean {
    return this.form.controls.sound_muted.value;
  }

  playPreview(): void {
    const soundId = this.form.controls.sound_id.value;
    const muted = this.form.controls.sound_muted.value;
    const volume = this.form.controls.sound_volume.value;
    if (!soundId || muted) return;

    const sound = this.catalog().find((s) => s.id === soundId);
    if (!sound) return;
    this.soundPlayer.preview(sound.url, volume);
  }

  ngOnInit() {
    this.loadSubscriptions();
    this.initDevicePushState();
  }

  private async initDevicePushState() {
    if (!this.pushService.isSupported) return;
    this.pushPermission.set(this.pushService.permissionState);
    if (this.pushService.permissionState === 'granted') {
      const reg = await navigator.serviceWorker.getRegistration('/');
      const sub = await reg?.pushManager?.getSubscription();
      this.devicePushEnabled.set(!!sub);
    }
  }

  onFieldChange() {
    if (this.readOnly()) return;
    this.syncSoundIdDisabledState();
    this.syncSoundSignals();
    if (this.form.valid) {
      // `getRawValue` keeps `sound_id` while it is disabled by the mute switch.
      this.settingsChange.emit({ ...this.settings(), ...this.form.getRawValue() });
    }
  }

  /**
   * Gobierna el disabled de sound_id desde el control reactivo (fuente de
   * verdad), no vía [disabled] en el template — que la directiva reactiva
   * intercepta y dispara la advertencia "disabled attribute with a reactive
   * form directive". Al silenciar sonidos, el selector queda deshabilitado.
   */
  private syncSoundIdDisabledState(): void {
    if (this.readOnly()) {
      this.form.disable({ emitEvent: false });
      return;
    }
    if (this.form.disabled) this.form.enable({ emitEvent: false });
    // The volume follows the same switch, from the control and not from
    // `[attr.disabled]` in the template.
    for (const control of [this.soundIdControl, this.soundVolumeControl]) {
      if (this.isSoundMuted) control.disable({ emitEvent: false });
      else control.enable({ emitEvent: false });
    }
  }

  readonly subscriptionTypes = computed(() =>
    Object.keys(this.subscriptions()),
  );

  loadSubscriptions() {
    this.notificationsApi
      .getSubscriptions()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: { data?: { type: string; in_app: boolean }[] } | null) => {
          const subs = response?.data ?? [];
          this.subscriptions.update((current) => {
            const next = { ...current };
            for (const sub of subs) {
              if (sub.type in next) {
                next[sub.type] = sub.in_app;
              }
            }
            return next;
          });
        },
        error: () => {
          // Silently fail — subscriptions will use defaults
        },
      });
  }

  readonly devicePushDescription = computed(() => {
    if (!this.pushService.isSupported) {
      return 'Este navegador no admite avisos en el dispositivo';
    }
    if (this.pushPermission() === 'denied') {
      return 'Bloqueado por el navegador — habilita las notificaciones del sitio en la configuración del navegador y vuelve a intentarlo';
    }
    return this.devicePushEnabled()
      ? 'Recibirás alertas en este dispositivo aunque la app esté cerrada'
      : 'Al activarlo, el navegador te pedirá permiso para enviar notificaciones';
  });

  onSubscriptionToggle(type: string) {
    let nextValue = false;
    this.subscriptions.update((current) => {
      nextValue = !current[type];
      return { ...current, [type]: nextValue };
    });
    this.notificationsApi
      .updateSubscription({ type, in_app: nextValue })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        // The switch goes back to what the server kept and says why.
        error: (error) => {
          this.subscriptions.update((current) => ({ ...current, [type]: !nextValue }));
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }

  async onDevicePushToggle() {
    if (!this.devicePushEnabled()) {
      // Turning ON — request permission and subscribe
      const success = await this.pushService.requestPermissionAndSubscribe();
      this.devicePushEnabled.set(success);
    } else {
      // Turning OFF — unsubscribe
      await this.pushService.unsubscribe();
      this.devicePushEnabled.set(false);
    }
    // El permiso pudo cambiar dentro del diálogo del navegador (concedido o
    // bloqueado): refrescar el espejo para que la insignia diga la verdad.
    this.pushPermission.set(this.pushService.permissionState);
  }
}
