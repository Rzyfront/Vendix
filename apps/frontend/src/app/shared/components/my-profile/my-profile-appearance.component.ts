import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Actions, ofType } from '@ngrx/effects';
import { Observable, map } from 'rxjs';

import { AuthService } from '../../../core/services/auth.service';
import { PAYMENT_VOICE_PERMISSION } from '../../../core/services/payment-voice/payment-voice.types';
import { ThemeService } from '../../../core/services/theme.service';
import {
  DEFAULT_UI_SCALE,
  UI_SCALE_OPTIONS,
  UiScaleLevel,
  UiScaleService,
  normalizeUiScale,
} from '../../../core/services/ui-scale.service';
import * as AuthActions from '../../../core/store/auth/auth.actions';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../core/store/store-settings/store-settings.facade';
import { ButtonComponent } from '../button/button.component';
import { IconComponent } from '../icon/icon.component';
import { PaymentVoiceDeviceComponent } from '../payment-voice-device/payment-voice-device.component';
import { SpinnerComponent } from '../spinner/spinner.component';
import { MyProfileVoiceComponent } from './my-profile-voice.component';

/** `config` of `GET auth/settings`; it holds more keys than these. */
interface UserConfig {
  preferences?: Record<string, unknown>;
  [key: string]: unknown;
}

interface UserSettingsView {
  config?: UserConfig | null;
  default_panel_ui?: Record<string, Record<string, boolean>> | null;
}

type ThemeMode = 'light' | 'dark' | 'system';

const MODES: readonly { id: ThemeMode; label: string; icon: string }[] = [
  { id: 'light', label: 'Claro', icon: 'sun' },
  { id: 'dark', label: 'Oscuro', icon: 'moon' },
  { id: 'system', label: 'Sistema', icon: 'monitor' },
];

const STYLES: readonly { id: string; label: string; preview: string }[] = [
  { id: 'default', label: 'Default', preview: 'default-preview' },
  { id: 'aura', label: 'Aura', preview: 'aura-preview' },
  { id: 'monocromo', label: 'Mono', preview: 'mono-preview' },
  { id: 'glass', label: 'Glass', preview: 'glass-preview' },
];

interface Theme {
  mode: ThemeMode;
  style: string;
}

function themeOf(config: UserConfig | null | undefined): Theme {
  const { theme_mode, theme } = config?.preferences ?? {};
  return {
    mode: (theme_mode as ThemeMode | undefined) || 'light',
    style: (theme as string | undefined) || 'default',
  };
}

/**
 * «Apariencia»: theme, style, size of the interface and voice. The menu is in
 * «Mi panel».
 *
 * Every choice shows at once as a preview; «Guardar cambios» stores it and
 * leaving without saving takes it back.
 */
@Component({
  selector: 'app-my-profile-appearance',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ButtonComponent,
    IconComponent,
    SpinnerComponent,
    MyProfileVoiceComponent,
    PaymentVoiceDeviceComponent,
  ],
  template: `
    @if (failed()) {
      <div
        class="flex flex-wrap items-center gap-3 rounded-2xl border border-border bg-surface p-4 shadow-sm"
        role="alert"
      >
        <p class="min-w-0 flex-1 text-sm text-text-primary">No pudimos cargar tus preferencias.</p>
        <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
      </div>
    } @else if (settings()) {
      <div class="space-y-4">
        <fieldset
          class="m-0 min-w-0 space-y-6 rounded-2xl border border-border bg-surface p-4 shadow-sm md:p-6"
          [disabled]="saving()"
        >
          <legend class="sr-only">Tema y tamaño</legend>
          <div role="group" aria-labelledby="mode-label">
            <h2 id="mode-label" class="mb-2 text-sm font-semibold text-text-primary">Modo</h2>
            <div class="mode-grid">
              @for (option of modes; track option.id) {
                <button
                  type="button"
                  class="mode-box"
                  [class.active]="theme().mode === option.id"
                  [attr.aria-pressed]="theme().mode === option.id"
                  [attr.data-testid]="'theme-mode-' + option.id"
                  (click)="selectMode(option.id)"
                >
                  <app-icon [name]="option.icon" [size]="18"></app-icon>
                  <span>{{ option.label }}</span>
                </button>
              }
            </div>
          </div>
          <div role="group" aria-labelledby="style-label">
            <h2 id="style-label" class="mb-2 text-sm font-semibold text-text-primary">Estilo</h2>
            <div class="theme-grid">
              @for (option of styles; track option.id) {
                <button
                  type="button"
                  class="theme-box"
                  [class.active]="theme().style === option.id"
                  [attr.aria-pressed]="theme().style === option.id"
                  [attr.data-testid]="'theme-style-' + option.id"
                  (click)="selectStyle(option.id)"
                >
                  <div class="theme-preview" [class]="option.preview"></div>
                  <span>{{ option.label }}</span>
                </button>
              }
            </div>
          </div>
          <!-- QUI-1229: tamaño de la interfaz (solo de este usuario) -->
          <div role="group" aria-labelledby="ui-scale-label">
            <div class="mb-2 flex items-center justify-between gap-2">
              <h2 id="ui-scale-label" class="text-sm font-semibold text-text-primary">Tamaño</h2>
              <button
                type="button"
                class="min-h-11 text-sm font-semibold text-primary-on-tint disabled:opacity-40"
                data-testid="ui-scale-reset"
                [disabled]="uiScale() === defaultUiScale"
                (click)="selectUiScale(defaultUiScale)"
              >
                Restablecer
              </button>
            </div>
            <div class="scale-grid">
              @for (option of uiScaleOptions; track option.level) {
                <button
                  type="button"
                  class="mode-box"
                  [class.active]="uiScale() === option.level"
                  [attr.aria-pressed]="uiScale() === option.level"
                  [attr.data-testid]="'ui-scale-' + option.level"
                  (click)="selectUiScale(option.level)"
                >
                  <span class="scale-sample" aria-hidden="true" [style.font-size.px]="16 * option.factor">Aa</span>
                  <span>{{ option.label }}</span>
                </button>
              }
            </div>
          </div>
        </fieldset>

        @if (hasVoice()) {
          @defer (on viewport) {
            <app-my-profile-voice
              class="rounded-2xl border border-border bg-surface p-4 shadow-sm md:p-6"
              data-testid="my-profile-voice"
            />
          } @placeholder {
            <div class="h-24"></div>
          }
        }

        <!-- QUI-1465: el cajero ajusta o calla aquí los pagos en su equipo -->
        @if (hasPaymentVoice()) {
          @defer (on viewport) {
            <section
              class="rounded-2xl border border-border bg-surface p-4 shadow-sm md:p-6"
              aria-label="Pagos en voz alta"
              data-testid="my-profile-payment-voice"
            >
              <p class="mb-1 text-xs font-semibold text-text-secondary">Pagos en voz alta</p>
              <app-payment-voice-device />
            </section>
          } @placeholder {
            <div class="h-24"></div>
          }
        }

        <div
          class="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-2 rounded-2xl border border-border bg-surface p-3 shadow-sm"
        >
          @if (saveFailed()) {
            <p class="min-w-0 flex-1 basis-60 text-sm text-text-primary" role="alert">
              No pudimos cargar tus preferencias. Lo que elegiste sigue aquí, sin guardar.
            </p>
          }
          @if (hasUnsavedChanges()) {
            <app-button variant="outline" [disabled]="saving()" (clicked)="discard()">Descartar</app-button>
          }
          <app-button variant="primary" [loading]="saving()" [disabled]="!canSave()" (clicked)="save()">
            {{ saveFailed() ? 'Reintentar' : 'Guardar cambios' }}
          </app-button>
        </div>
      </div>
    } @else {
      <div class="flex justify-center p-10"><app-spinner size="md" /></div>
    }
  `,
  styleUrls: ['./my-profile-appearance.component.scss'],
})
export class MyProfileAppearanceComponent {
  private readonly authService = inject(AuthService);
  private readonly authFacade = inject(AuthFacade);
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly themeService = inject(ThemeService);
  private readonly uiScaleService = inject(UiScaleService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly modes = MODES;
  protected readonly styles = STYLES;
  protected readonly uiScaleOptions = UI_SCALE_OPTIONS;
  protected readonly defaultUiScale = DEFAULT_UI_SCALE;
  /** The stored level or the one in preview; the photo menu changes it too. */
  protected readonly uiScale = this.uiScaleService.level;

  /** `null` until they are read. */
  protected readonly settings = signal<UserSettingsView | null>(null);
  protected readonly failed = signal(false);
  /** The read before saving failed: nothing was sent, what was chosen stays. */
  protected readonly saveFailed = signal(false);
  protected readonly saving = signal(false);
  /** The save already left: closing the page no longer loses it. */
  private readonly sent = signal(false);

  protected readonly theme = signal<Theme>(themeOf(null));
  private readonly savedTheme = computed(() => themeOf(this.settings()?.config));
  private readonly themeDirty = computed(
    () =>
      this.theme().mode !== this.savedTheme().mode || this.theme().style !== this.savedTheme().style,
  );
  /** Level picked here and not stored yet. */
  private readonly pickedScale = signal<UiScaleLevel | null>(null);
  private readonly savedScale = signal<UiScaleLevel>(DEFAULT_UI_SCALE);
  private readonly scaleDirty = computed(
    () =>
      this.pickedScale() !== null &&
      this.pickedScale() === this.uiScale() &&
      this.pickedScale() !== this.savedScale(),
  );

  private readonly appType = computed(() => this.authFacade.userSettings()?.app_type);
  /** Only Vex speaks in the panel: for whoever can open it (`vexAccessGuard`). */
  protected readonly hasVoice = computed(
    () =>
      this.appType() === 'STORE_ADMIN' &&
      (this.authFacade.ownerFlag() || this.authFacade.adminFlag()) &&
      this.storeSettings.vexEnabled(),
  );

  /** Para quien puede oír pagos (cocina no). Ajusta solo este equipo; se guarda al elegirlo. */
  protected readonly hasPaymentVoice = computed(
    () =>
      this.appType() === 'STORE_ADMIN' &&
      this.storeSettings.settings()?.payment_voice?.enabled === true &&
      this.authFacade.hasPermission(PAYMENT_VOICE_PERMISSION),
  );

  protected readonly canSave = computed(() => !this.saving() && this.hasUnsavedChanges());

  constructor() {
    // The theme in use, before any preview.
    this.themeService.snapshotTheme();
    this.load();
    inject(Actions)
      .pipe(
        ofType(AuthActions.updateUserSettingsSuccess, AuthActions.updateUserSettingsFailure),
        takeUntilDestroyed(),
      )
      // After the auth effects, which repaint the stored theme and size.
      .subscribe((action) =>
        queueMicrotask(() =>
          action.type === AuthActions.updateUserSettingsSuccess.type
            ? this.onStored(action.user_settings?.config, action.silent === true)
            : this.onNotStored(),
        ),
      );
    // Leaving without saving takes the preview back. While a save is on its
    // way the preview stays: the auth effects settle it with the answer.
    this.destroyRef.onDestroy(() => {
      if (this.sent()) {
        this.themeService.clearThemeSnapshot();
        return;
      }
      if (this.scaleDirty()) this.uiScaleService.cancelPreview();
      void this.themeService.restoreTheme();
    });
  }

  hasUnsavedChanges(): boolean {
    return !this.sent() && (this.themeDirty() || this.scaleDirty());
  }

  /** The server answers HTTP 200 with `success: false` when it fails. */
  private readSettings(): Observable<UserSettingsView> {
    return this.authService.getSettings().pipe(
      map((response) => {
        if (response?.success === false) throw new Error(response.message);
        return response.data || response;
      }),
      takeUntilDestroyed(this.destroyRef),
    );
  }

  protected load(): void {
    this.failed.set(false);
    this.readSettings().subscribe({
      next: (settings) => {
        if (settings.default_panel_ui) {
          this.authFacade.setDefaultPanelUi(settings.default_panel_ui);
        }
        this.settings.set(settings);
        this.savedScale.set(normalizeUiScale(settings.config?.preferences?.['ui_scale']));
        this.theme.set(this.savedTheme());
      },
      error: () => this.failed.set(true),
    });
  }

  protected selectMode(mode: ThemeMode): void {
    this.theme.update((theme) => ({ ...theme, mode }));
    void this.themeService.applyMode(mode);
  }

  protected selectStyle(style: string): void {
    this.theme.update((theme) => ({ ...theme, style }));
    void this.themeService.applyStylePreset(style);
  }

  protected selectUiScale(level: UiScaleLevel): void {
    this.pickedScale.set(level);
    this.uiScaleService.setPreview(level);
  }

  protected discard(): void {
    this.saveFailed.set(false);
    if (this.scaleDirty()) this.uiScaleService.cancelPreview();
    this.pickedScale.set(null);
    this.theme.set(this.savedTheme());
    void this.themeService.restoreTheme().then(() => this.themeService.snapshotTheme());
  }

  save(): void {
    if (this.saving()) return;
    this.saving.set(true);
    this.saveFailed.set(false);
    // `PUT auth/settings` replaces the whole `config`: it goes over a fresh one.
    this.readSettings().subscribe({
      next: (settings) => {
        const config: UserConfig = settings.config ?? {};
        const merged: UserConfig = {
          ...config,
          preferences: {
            ...config.preferences,
            language: config.preferences?.['language'] ?? 'es',
            theme_mode: this.theme().mode,
            theme: this.theme().style,
            ui_scale: this.scaleDirty()
              ? this.uiScale()
              : normalizeUiScale(config.preferences?.['ui_scale']),
          },
        };
        this.sent.set(true);
        this.authFacade.updateUserSettings({ config: merged });
      },
      error: () => {
        this.saving.set(false);
        this.saveFailed.set(true);
      },
    });
  }

  /** `silent`: another preference was stored meanwhile (size of the photo menu). */
  private onStored(config: UserConfig | null | undefined, silent: boolean): void {
    this.savedScale.set(normalizeUiScale(config?.preferences?.['ui_scale']));
    if (silent || !this.sent()) {
      // Its effect repainted the stored theme over what is being tried here.
      if (this.themeDirty()) {
        void this.themeService.applyMode(this.theme().mode);
        void this.themeService.applyStylePreset(this.theme().style);
      }
      return;
    }
    this.saving.set(false);
    this.sent.set(false);
    this.pickedScale.set(null);
    this.settings.update((settings) => settings && { ...settings, config });
    this.theme.set(this.savedTheme());
    this.themeService.snapshotTheme();
  }

  /** The effect already said why; what was chosen stays, still unsaved. */
  private onNotStored(): void {
    if (!this.sent()) return;
    this.saving.set(false);
    this.sent.set(false);
    const picked = this.pickedScale();
    if (picked) this.uiScaleService.setPreview(picked);
  }
}
