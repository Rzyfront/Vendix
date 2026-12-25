import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  linkedSignal,
  signal,
} from '@angular/core';

import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { GlobalFacade } from '../../../core/store/global.facade';
import { APP_MODULES, type AppModule } from '../../constants/app-modules.constant';
import { getModulesHiddenByIndustries } from '../../constants/industry-modules.constant';
import { PanelUiModulesEditorComponent } from '../panel-ui-modules-editor/panel-ui-modules-editor.component';

type PanelApp = 'ORG_ADMIN' | 'STORE_ADMIN';
type ModuleMap = Record<string, boolean>;

/** `config` of `GET auth/settings`; it holds more keys than these. */
export interface UserConfig {
  panel_ui?: Record<string, ModuleMap | undefined>;
  preferences?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface UserSettingsView {
  config?: UserConfig | null;
  default_panel_ui?: Record<string, ModuleMap> | null;
}

const PANELS: readonly { id: PanelApp; label: string }[] = [
  { id: 'ORG_ADMIN', label: 'Organización' },
  { id: 'STORE_ADMIN', label: 'Tienda' },
];

function modulesOf(app: PanelApp): AppModule[] {
  return APP_MODULES[app].flatMap((module) => [module, ...(module.children ?? [])]);
}

/**
 * Which modules the person sees in their own menu (`panel_ui`). It does not
 * save by itself: its host asks for `mergeInto(config)`, so everything on the
 * screen goes in one save. It moves to «Mi panel» with QUI-1392.
 */
@Component({
  selector: 'app-my-profile-modules',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PanelUiModulesEditorComponent],
  host: { class: 'block' },
  template: `
    <div class="mb-3 flex flex-wrap items-center justify-between gap-3">
      <div class="min-w-0">
        <h2 class="text-base font-semibold text-text-primary">Módulos de tu menú</h2>
        @if (!canEdit()) {
          <p class="text-xs text-text-secondary">Los elige tu administrador</p>
        }
      </div>
      @if (canEdit() && !singleStore()) {
        <div class="flex rounded-xl border border-border bg-background p-1" role="group" aria-label="Panel">
          @for (panel of panels; track panel.id) {
            <button
              type="button"
              class="min-h-11 rounded-lg px-4 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              [class]="app() === panel.id ? 'bg-primary/10 text-primary-on-tint' : 'text-text-secondary'"
              [attr.aria-pressed]="app() === panel.id"
              [attr.data-testid]="'modules-panel-' + panel.id"
              (click)="app.set(panel.id)"
            >
              {{ panel.label }}
            </button>
          }
        </div>
      }
    </div>
    <app-panel-ui-modules-editor
      [appType]="app()"
      [value]="values()[app()]"
      [hiddenByIndustry]="hiddenByIndustry()"
      [hiddenByStore]="hiddenByStore()"
      [newKeys]="newKeys()"
      [searchable]="true"
      [parentSync]="true"
      [readOnly]="!canEdit() || locked()"
      (valueChange)="onChange($event)"
    />
    @if (none()) {
      <p class="mt-3 text-sm font-medium text-error" role="alert">Deja al menos un módulo encendido{{ emptyElsewhere() }}.</p>
    }
  `,
})
export class MyProfileModulesComponent {
  private readonly auth = inject(AuthFacade);
  private readonly global = inject(GlobalFacade);

  /** Not `required`: the host asks `dirty()` before the first binding. */
  readonly settings = input<UserSettingsView>({});
  /** While the host is saving. */
  readonly locked = input(false);

  protected readonly panels = PANELS;
  /** Same rule as always: everyone else's menu is set by the owner or an admin. */
  protected readonly canEdit = computed(() => this.auth.ownerFlag() || this.auth.adminFlag());
  protected readonly singleStore = computed(() => {
    const context = this.global.userContext();
    const own = context?.user?.organizations;
    const organization = context?.organization ?? (Array.isArray(own) ? own[0] : own);
    return organization?.account_type === 'SINGLE_STORE';
  });

  /** Menu being edited: the one of the panel the person is in. */
  protected readonly app = signal<PanelApp>(
    this.auth.userSettings()?.app_type === 'ORG_ADMIN' ? 'ORG_ADMIN' : 'STORE_ADMIN',
  );

  /** What the editor shows; starts over every time the settings are read. */
  protected readonly values = linkedSignal<Record<PanelApp, ModuleMap>>(() => ({
    ORG_ADMIN: this.stored('ORG_ADMIN'),
    STORE_ADMIN: this.stored('STORE_ADMIN'),
  }));
  private readonly touched = linkedSignal<ReadonlySet<PanelApp>>(() => {
    this.settings();
    return new Set<PanelApp>();
  });

  readonly dirty = computed(() => this.touched().size > 0);
  /** The new modules stop being marked as new once the menu is saved. */
  readonly hasNew = computed(() => {
    if (!this.canEdit()) return false;
    // Modules hidden by the industry or the store are not saved: nothing to keep.
    const app = this.app();
    const next = this.toSave(app, this.settings().config?.panel_ui?.[app] ?? {});
    return this.newKeys().some((key) => key in next);
  });
  /** Without a single module there would be nowhere to go. */
  readonly none = computed(() => this.emptyPanels().length > 0);
  /** Every edited panel is saved, not only the one on screen. */
  private readonly emptyPanels = computed(() =>
    PANELS.filter(({ id }) => this.touched().has(id) && !Object.values(this.values()[id]).includes(true)),
  );
  /** « en Organización» when the empty panel is not the one on screen. */
  protected readonly emptyElsewhere = computed(() => {
    const empty = this.emptyPanels();
    return empty.length === 0 || empty.some(({ id }) => id === this.app()) ? '' : ` en ${empty[0].label}`;
  });

  /** Industry and store ceilings: only for the store panel. */
  protected readonly hiddenByIndustry = computed(() =>
    this.app() === 'STORE_ADMIN' ? getModulesHiddenByIndustries(this.auth.userIndustries()) : [],
  );
  protected readonly hiddenByStore = computed(() => {
    if (this.app() !== 'STORE_ADMIN') return [];
    const store: ModuleMap = this.auth.storeSettings()?.panel_ui?.STORE_ADMIN ?? {};
    return Object.keys(store).filter((key) => store[key] === false);
  });
  protected readonly newKeys = computed(() => {
    const saved = this.settings().config?.panel_ui?.[this.app()] ?? {};
    return Object.keys(this.settings().default_panel_ui?.[this.app()] ?? {}).filter(
      (key) => !(key in saved),
    );
  });

  /** Gated keys do not come in `next`, so what they had stays. */
  protected onChange(next: ModuleMap): void {
    const app = this.app();
    this.values.update((all) => ({ ...all, [app]: { ...all[app], ...next } }));
    this.touched.update((apps) => new Set([...apps, app]));
  }

  /** `config` with the menus of the person; untouched if they may not edit it. */
  mergeInto(config: UserConfig): UserConfig {
    if (!this.canEdit()) return config;
    const panel_ui = { ...config.panel_ui };
    for (const app of new Set([...this.touched(), this.app()])) {
      panel_ui[app] = this.toSave(app, config.panel_ui?.[app] ?? {});
    }
    return { ...config, panel_ui };
  }

  /**
   * Store modules hidden by the industry or by the store keep the person's
   * stored value: if they come back, so does the previous choice.
   */
  private toSave(app: PanelApp, saved: ModuleMap): ModuleMap {
    const values = this.values()[app];
    if (app !== 'STORE_ADMIN') return { ...values };
    const store: ModuleMap = this.auth.storeSettings()?.panel_ui?.STORE_ADMIN ?? {};
    const hidden = new Set([
      ...getModulesHiddenByIndustries(this.auth.userIndustries()),
      ...Object.keys(store).filter((key) => store[key] === false),
    ]);
    const result: ModuleMap = {};
    for (const { key } of modulesOf(app)) {
      if (!hidden.has(key)) result[key] = values[key] ?? false;
      else if (key in saved) result[key] = saved[key];
    }
    return result;
  }

  private stored(app: PanelApp): ModuleMap {
    const { config, default_panel_ui } = this.settings();
    const saved = config?.panel_ui?.[app] ?? {};
    // Accounts from before the panels were split keep one flat map.
    const flat = (config?.panel_ui ?? {}) as Record<string, unknown>;
    const defaults = default_panel_ui?.[app] ?? {};
    return Object.fromEntries(
      modulesOf(app).map(({ key }) => {
        const value = saved[key] ?? flat[key];
        return [key, typeof value === 'boolean' ? value : (defaults[key] ?? false)];
      }),
    );
  }
}
