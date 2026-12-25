import {Component, inject, output, signal, DestroyRef, computed, OnInit} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  FormBuilder,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { AuthService } from '../../../core/services/auth.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { finalize } from 'rxjs';
import { ButtonComponent } from '../button/button.component';
import { IconComponent } from '../icon/icon.component';
import { GlobalFacade } from '../../../core/store/global.facade';
import { EnvironmentContextService } from '../../../core/services/environment-context.service';
import { EnvironmentSwitchService } from '../../../core/services/environment-switch.service';
// Rutas directas, no el barrel '../index': este modal lo carga el shell de la
// app y el barrel arrastra al arranque ECharts, marked y decenas de componentes.
import { DialogService } from '../dialog/dialog.service';
import { ToastService } from '../toast/toast.service';
import { PanelUiModulesEditorComponent } from '../panel-ui-modules-editor/panel-ui-modules-editor.component';
import { MyProfileReadingComponent } from '../my-profile/my-profile-reading.component';
import { ThemeService } from '../../../core/services/theme.service';
import {
  DEFAULT_UI_SCALE,
  UI_SCALE_OPTIONS,
  UiScaleLevel,
  UiScaleService,
  normalizeUiScale,
} from '../../../core/services/ui-scale.service';
import { APP_MODULES } from '../../constants/app-modules.constant';
import { getModulesHiddenByIndustries } from '../../constants/industry-modules.constant';

@Component({
  selector: 'app-settings-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ButtonComponent,
    IconComponent,
    PanelUiModulesEditorComponent,
    MyProfileReadingComponent,
  ],
  template: `
    <div class="settings-section">
      @if (!loading()) {
        <form
          [formGroup]="settingsForm"
          (ngSubmit)="onSubmit()"
          class="settings-form"
        >
          <!-- Top Section: App Type & Upgrade -->
          <div class="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <!-- App Type Selection -->
            <div class="lg:col-span-8">
              <h4 class="section-header">
                <app-icon name="app-window" [size]="20"></app-icon>
                Tipo de Aplicación
              </h4>
              <div
                class="app-type-selection"
                [class.read-only]="!canChangeAppType"
              >
                @if (!isSingleStore) {
                  <div
                    class="app-type-card"
                    [class.selected]="currentAppType() === 'ORG_ADMIN'"
                    (click)="selectAppType('ORG_ADMIN')"
                  >
                    <app-icon name="building" [size]="24"></app-icon>
                    <div class="card-content">
                      <h3>Organización</h3>
                      <p>Gestión multi-tienda</p>
                    </div>
                    @if (currentAppType() === 'ORG_ADMIN') {
                      <div class="status-badge">Actual</div>
                    }
                  </div>
                }
                <div
                  class="app-type-card"
                  [class.selected]="currentAppType() === 'STORE_ADMIN'"
                  (click)="selectAppType('STORE_ADMIN')"
                >
                  <app-icon name="store" [size]="24"></app-icon>
                  <div class="card-content">
                    <h3>Tienda</h3>
                    <p>Operaciones locales</p>
                  </div>
                  @if (currentAppType() === 'STORE_ADMIN') {
                    <div class="status-badge">Actual</div>
                  }
                </div>
              </div>
              @if (!canChangeAppType) {
                <p
                  class="text-[10px] text-gray-400 mt-2 flex items-center gap-1"
                >
                  <app-icon name="lock" [size]="10"></app-icon>
                  Cambio restringido a administradores
                </p>
              }
            </div>
            <!-- Preferences (Language & Theme) -->
            <div class="lg:col-span-4" formGroupName="preferences">
              <h4 class="section-header">
                <app-icon name="palette" [size]="20"></app-icon>
                Preferencias
              </h4>
              <div class="flex flex-col gap-4">
                <!-- Eje MODO: claro / oscuro / sistema -->
                <div>
                  <span class="text-[11px] font-medium text-gray-500 mb-1.5 block">
                    Modo
                  </span>
                  <div class="mode-grid">
                    <div
                      class="mode-box"
                      [class.active]="
                        settingsForm.get('preferences.theme_mode')?.value === 'light'
                      "
                      (click)="selectMode('light')"
                      (keydown.enter)="selectMode('light')"
                      (keydown.space)="selectMode('light')"
                      role="button"
                      tabindex="0"
                    >
                      <app-icon name="sun" [size]="18"></app-icon>
                      <span>Claro</span>
                    </div>
                    <div
                      class="mode-box"
                      [class.active]="
                        settingsForm.get('preferences.theme_mode')?.value === 'dark'
                      "
                      (click)="selectMode('dark')"
                      (keydown.enter)="selectMode('dark')"
                      (keydown.space)="selectMode('dark')"
                      role="button"
                      tabindex="0"
                    >
                      <app-icon name="moon" [size]="18"></app-icon>
                      <span>Oscuro</span>
                    </div>
                    <div
                      class="mode-box"
                      [class.active]="
                        settingsForm.get('preferences.theme_mode')?.value === 'system'
                      "
                      (click)="selectMode('system')"
                      (keydown.enter)="selectMode('system')"
                      (keydown.space)="selectMode('system')"
                      role="button"
                      tabindex="0"
                    >
                      <app-icon name="monitor" [size]="18"></app-icon>
                      <span>Sistema</span>
                    </div>
                  </div>
                </div>
                <!-- Eje ESTILO: default / aura / monocromo / glass -->
                <div>
                  <span class="text-[11px] font-medium text-gray-500 mb-1.5 block">
                    Estilo
                  </span>
                  <div class="theme-grid">
                    <div
                      class="theme-box"
                      [class.active]="
                        settingsForm.get('preferences.theme')?.value === 'default'
                      "
                      (click)="selectTheme('default')"
                      (keydown.enter)="selectTheme('default')"
                      (keydown.space)="selectTheme('default')"
                      role="button"
                      tabindex="0"
                    >
                      <div class="theme-preview default-preview"></div>
                      <span>Default</span>
                    </div>
                    <div
                      class="theme-box"
                      [class.active]="
                        settingsForm.get('preferences.theme')?.value === 'aura'
                      "
                      (click)="selectTheme('aura')"
                      (keydown.enter)="selectTheme('aura')"
                      (keydown.space)="selectTheme('aura')"
                      role="button"
                      tabindex="0"
                    >
                      <div class="theme-preview aura-preview"></div>
                      <span>Aura</span>
                    </div>
                    <div
                      class="theme-box"
                      [class.active]="
                        settingsForm.get('preferences.theme')?.value === 'monocromo'
                      "
                      (click)="selectTheme('monocromo')"
                      (keydown.enter)="selectTheme('monocromo')"
                      (keydown.space)="selectTheme('monocromo')"
                      role="button"
                      tabindex="0"
                    >
                      <div class="theme-preview mono-preview"></div>
                      <span>Mono</span>
                    </div>
                    <div
                      class="theme-box"
                      [class.active]="
                        settingsForm.get('preferences.theme')?.value === 'glass'
                      "
                      (click)="selectTheme('glass')"
                      (keydown.enter)="selectTheme('glass')"
                      (keydown.space)="selectTheme('glass')"
                      role="button"
                      tabindex="0"
                    >
                      <div class="theme-preview glass-preview"></div>
                      <span>Glass</span>
                    </div>
                  </div>
                </div>
                <!-- QUI-1229: tamaño de la interfaz (solo de este usuario) -->
                <div>
                  <div class="mb-1.5 flex items-center justify-between gap-2">
                    <span
                      id="ui-scale-label"
                      class="text-[11px] font-medium text-gray-500"
                    >
                      Tamaño de la interfaz
                    </span>
                    <button
                      type="button"
                      class="text-xs font-semibold text-primary-on-tint disabled:opacity-40"
                      data-testid="ui-scale-reset"
                      [disabled]="uiScale() === defaultUiScale"
                      (click)="selectUiScale(defaultUiScale)"
                    >
                      Restablecer
                    </button>
                  </div>
                  <div
                    class="scale-grid"
                    role="group"
                    aria-labelledby="ui-scale-label"
                  >
                    @for (option of uiScaleOptions; track option.level) {
                      <button
                        type="button"
                        class="mode-box"
                        [class.active]="uiScale() === option.level"
                        [attr.aria-pressed]="uiScale() === option.level"
                        [attr.data-testid]="'ui-scale-' + option.level"
                        (click)="selectUiScale(option.level)"
                      >
                        <span
                          class="scale-sample"
                          aria-hidden="true"
                          [style.font-size.px]="16 * option.factor"
                          >Aa</span
                        >
                        <span>{{ option.label }}</span>
                      </button>
                    }
                  </div>
                </div>
              </div>
            </div>
          </div>
          <!-- QUI-1395: guarda solo; no pasa por el botón de este formulario -->
          <app-my-profile-reading class="mt-6"></app-my-profile-reading>
          <hr class="border-gray-100 my-6" />
          <!-- Modules Configuration - delegates to the shared editor -->
          <div class="modules-section">
            <div class="flex items-center justify-between mb-4">
              <h4 class="section-header !mb-0">
                <app-icon name="layout" [size]="20"></app-icon>
                Módulos del Panel: {{ getAppTypeLabel(currentAppType()) }}
              </h4>
              <span class="text-xs text-gray-400">
                @if (canEditModules) {
                  Personaliza la visibilidad de tus herramientas
                } @else {
                  Visibilidad gestionada por tu administrador
                }
              </span>
            </div>
            <app-panel-ui-modules-editor
              [appType]="currentAppType()"
              [value]="editorValue()"
              [hiddenByIndustry]="hiddenByIndustry()"
              [hiddenByStore]="hiddenByStore()"
              [newKeys]="newKeysForActiveApp()"
              [searchable]="true"
              [parentSync]="true"
              [readOnly]="!canEditModules"
              (valueChange)="onEditorValueChange($event)"
            ></app-panel-ui-modules-editor>
            @if (!canEditModules) {
              <p class="text-[10px] text-gray-400 mt-2 flex items-center gap-1">
                <app-icon name="lock" [size]="10"></app-icon>
                Solo un administrador o propietario puede editar la visibilidad de
                los módulos
              </p>
            }
            @if (canEditModules && hasModuleError()) {
              <div class="text-xs text-red-500 mt-4 flex items-center gap-1">
                <app-icon name="alert-circle" [size]="14"></app-icon>
                Debes habilitar al menos un módulo para poder navegar
              </div>
            }
          </div>
          <!-- Upgrade single store if applicable -->
          @if (isSingleStore && isOwner) {
            <div class="mt-8 pt-6 border-t border-gray-100">
              <div class="upgrade-banner">
                <div class="flex items-center gap-4">
                  <div class="p-3 bg-primary/10 rounded-xl text-primary">
                    <app-icon name="zap" [size]="32"></app-icon>
                  </div>
                  <div class="flex-1">
                    <h5 class="font-bold text-gray-900">
                      ¿Necesitas más tiendas?
                    </h5>
                    <p class="text-xs text-gray-500">
                      Convierte tu cuenta en una Organización para gestionar
                      múltiples sucursales y reportes consolidados.
                    </p>
                  </div>
                  <app-button
                    variant="primary"
                    [loading]="upgrading()"
                    (clicked)="upgradeToOrganization()"
                    size="sm"
                  >
                    Ver más
                  </app-button>
                </div>
              </div>
            </div>
          }
        </form>
      } @else {
        <div class="flex items-center justify-center py-12">
          <div
            class="animate-spin rounded-full h-8 w-8 border-b-2 border-[var(--color-primary)]"
          ></div>
        </div>
      }

      <div class="flex justify-end gap-3 mt-6 pt-4 border-t border-border">
        <app-button variant="outline-danger" (clicked)="onClose()"
          >Cancelar</app-button
        >
        <app-button
          variant="primary"
          (clicked)="onSubmit()"
          [loading]="saving()"
          [disabled]="settingsForm.invalid"
          >Guardar Cambios</app-button
        >
      </div>
    </div>
  `,
  styleUrls: ['./settings-modal.component.scss'],
})
export class SettingsModalComponent implements OnInit {
  private destroyRef = inject(DestroyRef);
  /** «Cancelar» and a successful save ask the host («Mi perfil») to close. */
  readonly closeRequested = output<void>();

  private fb = inject(FormBuilder);
  private authService = inject(AuthService);
  private authFacade = inject(AuthFacade);
  private globalFacade = inject(GlobalFacade);
  private environmentContextService = inject(EnvironmentContextService);
  private environmentSwitchService = inject(EnvironmentSwitchService);
  private dialogService = inject(DialogService);
  private toastService = inject(ToastService);
  private themeService = inject(ThemeService);
  private uiScaleService = inject(UiScaleService);

  readonly uiScaleOptions = UI_SCALE_OPTIONS;
  readonly defaultUiScale = DEFAULT_UI_SCALE;
  /** Nivel visible: el guardado o el que se está previsualizando. */
  readonly uiScale = this.uiScaleService.level;
  /** Se pulsó «Guardar»: cerrar no revierte la vista previa del tamaño. */
  private uiScaleSubmitted = false;

  settingsForm: FormGroup;
  readonly loading = signal(false);
  readonly saving = signal(false);
  currentSettings: any = null;
  readonly currentAppType = signal<string>('ORG_ADMIN');
  canChangeAppType: boolean = false;
  /** Owner/admin only: editar la visibilidad del propio panel_ui es privilegiado.
   *  El acceso a módulos de un usuario común lo curan owner/admin desde el
   *  módulo de usuarios, no el propio usuario. */
  canEditModules = false;
  isSingleStore = false;
  isOwner = false;
  readonly upgrading = signal(false);
  defaultPanelUi: Record<string, Record<string, boolean>> | null = null;
  /** Per-key new-flag tracker, scoped by `appType::key`. */
  readonly newModuleKeys = signal<Set<string>>(new Set());
  /** Flat store of every form's panel_ui value the editor is currently
   *  showing — kept in sync with the form so the editor sees the resolved
   *  state on app_type switch and external updates. */
  readonly panelUiValues = signal<Record<string, Record<string, boolean>>>({});

  constructor() {
    const orgAdminControls = this.createPanelUiControls('ORG_ADMIN');
    const storeAdminControls = this.createPanelUiControls('STORE_ADMIN');

    this.settingsForm = this.fb.group({
      app: ['ORG_ADMIN', Validators.required],
      panel_ui: this.fb.group({
        ORG_ADMIN: this.fb.group(orgAdminControls),
        STORE_ADMIN: this.fb.group(storeAdminControls),
      }),
      preferences: this.fb.group({
        language: ['es'],
        theme_mode: ['light'],
        theme: ['default'],
        ui_scale: [DEFAULT_UI_SCALE as UiScaleLevel],
      }),
    });

    // Check permissions synchronously
    this.checkPermissions();
  }

  /** `value` for the shared editor — derived from the active app_type's
   *  current form state. Absent keys = allowed (true). */
  readonly editorValue = computed<Record<string, boolean>>(() => {
    const appType = this.currentAppType();
    const v = this.panelUiValues()[appType] || {};
    const result: Record<string, boolean> = {};
    for (const k of Object.keys(v)) {
      result[k] = v[k] !== false;
    }
    return result;
  });

  /** Industry ∩ store_panel ceiling — only applies to `STORE_ADMIN`
   *  (industries are store-scoped; `ORG_ADMIN` is untouched, per the
   *  `vendix-panel-ui` rules). Other app_types see no gating. */
  readonly hiddenByIndustry = computed<string[]>(() => {
    if (this.currentAppType() !== 'STORE_ADMIN') return [];
    return getModulesHiddenByIndustries(this.authFacade.userIndustries());
  });

  readonly hiddenByStore = computed<string[]>(() => {
    if (this.currentAppType() !== 'STORE_ADMIN') return [];
    const storePanelMap: Record<string, boolean> | undefined =
      this.authFacade.storeSettings()?.panel_ui?.STORE_ADMIN;
    if (!storePanelMap) return [];
    return Object.keys(storePanelMap).filter(
      (k) => storePanelMap[k] === false,
    );
  });

  /** `newKeys` for the shared editor — scoped to the active app_type. */
  readonly newKeysForActiveApp = computed<string[]>(() => {
    const appType = this.currentAppType();
    const prefix = appType + '::';
    return Array.from(this.newModuleKeys())
      .filter((k) => k.startsWith(prefix))
      .map((k) => k.slice(prefix.length));
  });

  /**
   * Embedded as the Preferencias tab: load settings when the tab shows, and
   * revert an unsaved theme preview when it goes away (other tab or «Mi
   * perfil» closed). `restoreTheme` is a no-op after a save.
   */
  ngOnInit(): void {
    this.onOpen();
    this.destroyRef.onDestroy(() => {
      // Tras «Guardar» la vista previa sigue hasta que responda el servidor.
      if (!this.uiScaleSubmitted) this.uiScaleService.cancelPreview();
      void this.themeService.restoreTheme();
    });
  }

  onOpen() {
    // Capturar el (modo, estilo) persistido ANTES de cualquier preview, para
    // poder revertir al cancelar. El effect de auth ya aplicó el tema al
    // login/restore, así que el estado vivo == persistido.
    this.themeService.snapshotTheme();
    this.loadSettings();

    const context = this.globalFacade.getUserContext();

    // Robust account_type detection (handles objects and arrays)
    const userOrg = context?.user?.organizations;
    const accountType =
      context?.organization?.account_type ||
      (Array.isArray(userOrg)
        ? userOrg[0]?.account_type
        : userOrg?.account_type);

    this.isSingleStore = accountType === 'SINGLE_STORE';
    this.isOwner = this.authFacade.isOwner();

    // Forzar STORE_ADMIN si es SINGLE_STORE
    if (this.isSingleStore && this.currentAppType() === 'ORG_ADMIN') {
      this.currentAppType.set('STORE_ADMIN');
      this.settingsForm.patchValue({ app: 'STORE_ADMIN' });
    }
  }

  onClose() {
    this.closeModal();
  }

  async closeModal() {
    // Revertir el preview de tema si el usuario cancela (no Guardar).
    // restoreTheme no-op si no hay snapshot.
    if (!this.uiScaleSubmitted) this.uiScaleService.cancelPreview();
    await this.themeService.restoreTheme();
    this.closeRequested.emit();
    this.settingsForm.reset();
  }

  checkPermissions() {
    // Use synchronous methods from AuthFacade
    this.canChangeAppType =
      this.authFacade.isOwner() || this.authFacade.isAdmin();
    // Editar la visibilidad de módulos es solo owner/admin (misma regla que el
    // cambio de tipo de aplicación). Un rol no privilegiado no puede tocarla.
    this.canEditModules = this.canChangeAppType;
  }

  // ===== Form population helpers =====

  private createPanelUiControls(appType: string): Record<string, [boolean]> {
    const controls: Record<string, [boolean]> = {};
    this.getAllModulesForAppType(appType).forEach((module: any) => {
      controls[module.key] = [false];
    });
    return controls;
  }

  private buildPanelUiPatch(appType: string, config: any): Record<string, boolean> {
    const defaults = this.defaultPanelUi?.[appType] || {};
    const patch: Record<string, boolean> = {};

    this.getAllModulesForAppType(appType).forEach((module: any) => {
      const isNewKey =
        !config.panel_ui?.[appType]?.hasOwnProperty(module.key) &&
        !config.panel_ui?.hasOwnProperty(module.key);
      const defaultValue = defaults[module.key] ?? false;
      patch[module.key] = isNewKey
        ? defaultValue
        : (config.panel_ui?.[appType]?.[module.key] ??
          config.panel_ui?.[module.key] ??
          false);
    });

    return patch;
  }

  private getAllModulesForAppType(appType: string): any[] {
    const modules: any[] = [];
    const appModules = APP_MODULES[appType as keyof typeof APP_MODULES] || [];

    appModules.forEach((module: any) => {
      modules.push(module);
      if (module.isParent && module.children) {
        modules.push(...module.children);
      }
    });

    return modules;
  }

  // ===== App Type & Theme selection =====

  getAppTypeLabel(appType: string): string {
    const labels: Record<string, string> = {
      ORG_ADMIN: 'Organización',
      STORE_ADMIN: 'Tienda',
    };
    return labels[appType] || appType;
  }

  selectAppType(appType: string) {
    if (!this.canChangeAppType) return;
    this.currentAppType.set(appType);
    this.settingsForm.patchValue({ app: appType });
  }

  selectTheme(theme: string) {
    this.settingsForm.patchValue({
      preferences: { theme },
    });
    // Preview inmediato del eje estilo (sin revert: al Guardar se persiste,
    // al Cancelar restoreTheme() revierte al snapshot capturado en onOpen).
    this.themeService.applyStylePreset(theme);
  }

  selectMode(mode: 'light' | 'dark' | 'system') {
    this.settingsForm.patchValue({
      preferences: { theme_mode: mode },
    });
    // Preview inmediato del eje modo.
    this.themeService.applyMode(mode);
  }

  selectUiScale(level: UiScaleLevel): void {
    this.settingsForm.patchValue({ preferences: { ui_scale: level } });
    // Vista previa inmediata; Cancelar la revierte y Guardar la persiste.
    this.uiScaleService.setPreview(level);
  }

  // ===== Editor integration =====

  /** Patch the form's `panel_ui.{appType}` group with the editor's emitted
   *  map. Gated keys are not in the emission (the editor filters them
   *  out), so their stored value is preserved untouched. The local
   *  `panelUiValues` mirror is kept in sync so the editor sees the
   *  resolved state on app_type switch. */
  onEditorValueChange(next: Record<string, boolean>): void {
    const appType = this.currentAppType();
    const group = this.settingsForm.get(`panel_ui.${appType}`);
    if (!group) return;
    group.patchValue(next, { emitEvent: false });
    group.markAsTouched();
    this.panelUiValues.update((prev) => ({
      ...prev,
      [appType]: { ...(prev[appType] || {}), ...next },
    }));
  }

  // ===== New module badge =====

  private computeNewModuleKeys(config: any): void {
    const set = new Set<string>();
    if (!this.defaultPanelUi) {
      this.newModuleKeys.set(set);
      return;
    }
    // Only check editable app types (not STORE_ECOMMERCE or VENDIX_LANDING)
    const editableAppTypes = ['ORG_ADMIN', 'STORE_ADMIN'];
    for (const appType of editableAppTypes) {
      const userKeys = config.panel_ui?.[appType] || {};
      const defaultKeys = this.defaultPanelUi[appType] || {};
      for (const key of Object.keys(defaultKeys)) {
        if (!userKeys.hasOwnProperty(key)) {
          set.add(appType + '::' + key);
        }
      }
    }
    this.newModuleKeys.set(set);
  }

  // ===== Save / Validation =====

  hasModuleError(): boolean {
    const panelUiGroup = this.settingsForm.get(
      'panel_ui.' + this.currentAppType(),
    );
    if (!panelUiGroup) return false;
    const values = Object.values(panelUiGroup.value);
    const hasEnabled = values.some((v: any) => v === true);
    return !hasEnabled && panelUiGroup.touched;
  }

  /**
   * Build the panel_ui diff for the current app_type. For `STORE_ADMIN`,
   * modules gated by industry or the store panel UI are excluded: their
   * stored user value is preserved untouched, so if the ceiling later
   * re-allows the module the user's previous preference resurfaces.
   * For `ORG_ADMIN`, every form value is forwarded (no ceiling applies).
   */
  private buildPanelUiDiff(
    appType: string,
    formValue: any,
    currentConfig: any,
  ): Record<string, boolean> {
    const formValues: Record<string, boolean> =
      formValue?.panel_ui?.[appType] || {};
    const storedValues: Record<string, boolean> =
      currentConfig?.panel_ui?.[appType] || {};

    if (appType !== 'STORE_ADMIN') {
      return { ...formValues };
    }

    const diff: Record<string, boolean> = {};
    const hiddenI = getModulesHiddenByIndustries(
      this.authFacade.userIndustries(),
    );
    const storePanelMap: Record<string, boolean> | undefined =
      this.authFacade.storeSettings()?.panel_ui?.STORE_ADMIN;
    const isStorePanelHidden = (k: string) =>
      storePanelMap?.[k] === false;
    const isIndustryHidden = (k: string) => hiddenI.includes(k);
    const isGated = (k: string) =>
      isIndustryHidden(k) || isStorePanelHidden(k);

    for (const module of this.getAllModulesForAppType(appType)) {
      if (isGated(module.key)) {
        if (Object.prototype.hasOwnProperty.call(storedValues, module.key)) {
          diff[module.key] = storedValues[module.key];
        }
        // else: omit from the diff (absent = allowed = default).
      } else {
        diff[module.key] = formValues[module.key] ?? false;
      }
    }
    return diff;
  }

  // ===== Load + save flow =====

  loadSettings() {
    this.loading.set(true);
    this.authService
      .getSettings()
      .pipe(finalize(() => this.loading.set(false)))
      .pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: (response) => {
          const settings = response.data || response;
          this.currentSettings = settings;
          this.currentAppType.set(settings.app_type || 'ORG_ADMIN');

          // Extract and dispatch default_panel_ui for new module detection
          if (settings.default_panel_ui) {
            this.defaultPanelUi = settings.default_panel_ui;
            this.authFacade.setDefaultPanelUi(settings.default_panel_ui);
            this.computeNewModuleKeys(settings.config || {});
          }

          this.initializeForm(settings.config || {});
        },
        error: (err) => {
          console.error('Error loading settings', err);
          // Initialize with defaults even on error
          this.currentAppType.set('ORG_ADMIN');
          this.initializeForm({});
        },
      });
  }

  initializeForm(config: any) {
    // Build patch object efficiently
    const patchObj: any = {
      app: this.currentAppType(),
      panel_ui: {
        ORG_ADMIN: {},
        STORE_ADMIN: {},
      },
      preferences: {
        language: 'es',
        theme_mode: 'light',
        theme: 'default',
        ui_scale: DEFAULT_UI_SCALE,
      },
    };

    const orgAdminPatch = this.buildPanelUiPatch('ORG_ADMIN', config);
    const storeAdminPatch = this.buildPanelUiPatch('STORE_ADMIN', config);
    patchObj.panel_ui.ORG_ADMIN = orgAdminPatch;
    patchObj.panel_ui.STORE_ADMIN = storeAdminPatch;

    // Update preferences (legacy sin theme_mode → 'light', sin theme → 'default')
    const prefs = config.preferences || { language: 'es', theme_mode: 'light', theme: 'default' };
    patchObj.preferences.language = prefs.language;
    patchObj.preferences.theme_mode = prefs.theme_mode || 'light';
    patchObj.preferences.theme = prefs.theme || 'default';
    patchObj.preferences.ui_scale = normalizeUiScale(prefs.ui_scale);

    // Apply all patches at once
    this.settingsForm.patchValue(patchObj);

    // Mirror the resolved state so the editor sees the same values.
    this.panelUiValues.set({
      ORG_ADMIN: { ...orgAdminPatch },
      STORE_ADMIN: { ...storeAdminPatch },
    });
  }

  onSubmit() {
    if (this.settingsForm.invalid) return;

    this.saving.set(true);
    const formValue = this.settingsForm.getRawValue();

    // Preservar datos existentes con deep merge
    this.authService.getSettings().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (response) => {
        const currentConfig = response.data?.config || response.config || {};

        // NO modificar el campo 'app'. Preferences siempre; panel_ui solo si el rol puede.
        const configObj: any = {
          ...currentConfig, // preserva panel_ui existente intacto por defecto

          // Merge preferences: preservar preferencias existentes
          preferences: {
            ...currentConfig.preferences,
            language: formValue.preferences.language,
            theme_mode: formValue.preferences.theme_mode,
            theme: formValue.preferences.theme,
            ui_scale: formValue.preferences.ui_scale,
          },
        };

        // Editar la visibilidad de módulos es solo owner/admin. Un usuario no
        // privilegiado nunca persiste auto-ediciones: su panel_ui queda intacto
        // (lo curan owner/admin desde el módulo de usuarios).
        if (this.canEditModules) {
          // Merge panel_ui: preservar app types no editados y actualizar solo el actual.
          // For STORE_ADMIN, the diff excludes modules gated by industry or the
          // store panel UI (their stored user value is preserved untouched).
          configObj.panel_ui = {
            ...currentConfig.panel_ui, // Preservar todos los app types existentes
            [this.currentAppType()]: this.buildPanelUiDiff(
              this.currentAppType(),
              formValue,
              currentConfig,
            ),
          };
        }

        const dto = { config: configObj };

        // Use AuthFacade to update settings through NgRx
        this.authFacade.updateUserSettings(dto);
        // El effect de auth re-aplicará el tema nuevo desde las prefs persistidas.
        // Descartar el snapshot para que el cierre del modal NO lo revierta.
        this.themeService.clearThemeSnapshot();
        // El tamaño queda en vista previa: el effect de auth lo fija al
        // confirmarse el guardado y lo revierte si falla.
        this.uiScaleSubmitted = true;
        this.saving.set(false);

        // Close modal after a short delay to allow store to update
        setTimeout(() => {
          this.closeRequested.emit();
        }, 100);
      },
      error: (err) => {
        console.error('Error loading current config for merge', err);
        this.saving.set(false);
      },
    });
  }

  async upgradeToOrganization(): Promise<void> {
    const confirmed = await this.dialogService.confirm({
      title: 'Convertir en Organización',
      message: `
        <div style="display: flex; flex-direction: column; gap: 1rem; color: var(--color-text-primary);">
          <p style="font-size: var(--fs-base);">¿Estás seguro de convertir tu cuenta en una organización multi-tienda?</p>

          <div style="background-color: var(--color-muted); padding: 1.25rem; border-radius: var(--radius-md); border: 1px solid var(--color-border);">
            <p style="font-weight: var(--fw-medium); font-size: var(--fs-sm); margin-bottom: 0.75rem; color: var(--color-text-primary);">Esto te permitirá:</p>
            <ul style="list-style-type: disc; list-style-position: inside; font-size: var(--fs-sm); color: var(--color-text-secondary); display: flex; flex-direction: column; gap: 0.5rem;">
              <li>Administrar múltiples tiendas desde un solo lugar</li>
              <li>Gestionar usuarios y permisos centralizados</li>
              <li>Ver reportes consolidados de todas tus sucursales</li>
            </ul>
          </div>

          <p style="font-size: var(--fs-xs); color: var(--color-text-muted); font-style: italic;">
            * Esta acción actualizará tu tipo de cuenta y generará automáticamente el panel de organización.
          </p>
        </div>
      `,
      confirmText: 'Convertir ahora',
      cancelText: 'Cancelar',
      confirmVariant: 'primary',
    });

    if (!confirmed) return;

    this.upgrading.set(true);

    try {
      const response = await this.environmentContextService
        .upgradeAccountType()
        .toPromise();

      this.toastService.success(
        'Tu cuenta ha sido actualizada a organización multi-tienda.',
      );

      this.upgrading.set(false);

      setTimeout(async () => {
        try {
          const success =
            await this.environmentSwitchService.performEnvironmentSwitch(
              'ORG_ADMIN',
            );
          if (success) {
            this.closeModal();
          } else {
            window.location.reload();
          }
        } catch (switchError: any) {
          console.error('❌ Error en switch automático:', switchError);
          window.location.reload();
        }
      }, 500);
    } catch (error: any) {
      this.upgrading.set(false);
      console.error('❌ Error al actualizar tipo de cuenta:', error);
      this.toastService.error(
        error.error?.message ||
          'Error al actualizar el tipo de cuenta. Por favor, intenta de nuevo.',
      );
    }
  }
}
