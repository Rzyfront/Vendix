import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
  computed,
  effect,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { Observable, finalize, map } from 'rxjs';

import {
  AlertBannerComponent,
  BadgeComponent,
  ButtonComponent,
  ConfirmationModalComponent,
  EmptyStateComponent,
  IconComponent,
  SelectorComponent,
  ToastService,
  ToggleComponent,
  TooltipComponent,
} from '../../../../../../../shared/components/index';
import { SelectorOption } from '../../../../../../../shared/components/selector/selector.component';
import { HighlightPart, highlightTokenParts } from '../../../../../../../shared/utils/highlight-parts';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { MenuFilterService } from '../../../../../../../core/services/menu-filter.service';
import { NotificationSoundsCatalogService } from '../../../../../../../core/services/notification-sounds-catalog.service';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { EmailTemplatesService } from '../../../templates/email/lib/email-templates.service';
import { WhatsappTemplatesService } from '../../../templates/whatsapp/lib/whatsapp-templates.service';
import { WaTemplateRow } from '../../../templates/whatsapp/lib/whatsapp-templates.interface';
import { StoreRolesService } from '../../../roles/services/store-roles.service';
import { GeneralSettingsStore } from '../../services/general-settings.store';
import { NotificationFlowsService } from '../../services/notification-flows.service';
import {
  FlowCriteria,
  FlowGroup,
  flowChannelActive,
  flowGroupCounter,
  flowKeywordHits,
  groupFlows,
  hasFlowCriteria,
  isFlowModuleActive,
} from './notification-flow-finder';
import { NotificationFlowFinderBarComponent } from './notification-flow-finder-bar.component';
import {
  applyReloadedFlows,
  BoundSettingWrite,
  boundSettingWrites,
  bulkConfirmMessage,
  flowPlayedSound,
  bulkFlowScope,
  bulkResultMessage,
  flowAttentionText,
  hasFlowDraft,
  NotificationFlowBulkActionKey,
  NotificationFlowDraft,
  mergeReloadedFlows,
  notificationFlowBulkPatch,
  optimisticFlow,
  protectedFlowKeys,
  pruneFlowDraft,
} from './notification-flow-state';
import {
  FlowRoleOption,
  FlowTemplateOption,
  ForbiddenChoiceLists,
  NotificationFlowDetailComponent,
} from './notification-flow-detail.component';
import {
  FLOW_SOUND_DEFAULT,
  FLOW_SOUND_NONE,
  NotificationFlow,
  NotificationFlowAudience,
  NotificationFlowBulkPatch,
  NotificationFlowPatch,
  NotificationFlowsView,
  NotificationFlowTestChannel,
  NotificationFlowTestResult,
  NotificationFlowWhatsappVariablesPatch,
} from './notification-flows.interface';

type BulkActionKey = NotificationFlowBulkActionKey;
type ChoiceList = 'email' | 'whatsapp' | 'roles';

/**
 * Permissions the API asks to read each list (any of them). Without one the
 * list is not requested: the detail says the person cannot see it instead of
 * an error with a «Reintentar» that would fail again.
 */
const CHOICE_PERMISSIONS: Record<ChoiceList, readonly string[]> = {
  email: ['store:email_templates:read'],
  whatsapp: ['store:social_sales:read', 'store:crm_campaigns:send'],
  roles: ['store:users:read'],
};

interface BulkAction {
  key: BulkActionKey;
  label: string;
  audiences: NotificationFlowAudience[];
}

const BULK_ACTIONS: readonly BulkAction[] = [
  { key: 'enable', label: 'Activar todos', audiences: ['admin', 'customer'] },
  { key: 'disable', label: 'Desactivar todos', audiences: ['admin', 'customer'] },
  { key: 'in_app_on', label: 'Encender la campana en todos', audiences: ['admin'] },
  { key: 'in_app_off', label: 'Apagar la campana en todos', audiences: ['admin'] },
  { key: 'email_on', label: 'Encender el correo en todos', audiences: ['admin', 'customer'] },
  { key: 'email_off', label: 'Apagar el correo en todos', audiences: ['admin', 'customer'] },
  { key: 'whatsapp_off', label: 'Apagar WhatsApp en todos', audiences: ['customer'] },
  { key: 'sound', label: 'Poner el mismo sonido a todos', audiences: ['admin'] },
];

interface BulkDraft {
  action: BulkActionKey | '';
  sound: string;
}

interface PendingBulk {
  module: string;
  patch: NotificationFlowBulkPatch;
  /** Flows of the group whose module is active and that the action changes. */
  flow_keys: string[];
  message: string;
  /** Switching notices off is confirmed with the danger button. */
  danger: boolean;
}

const TEST_STATUS_TEXT: Record<NotificationFlowTestResult['status'], string> = {
  sent: 'Prueba enviada',
  failed: 'No se pudo enviar la prueba',
  no_address: 'Tu usuario no tiene a dónde enviarla',
  store_disabled: 'Los correos de avisos al personal están apagados en Preferencias generales',
};

/** Why a failed test did not go out (closed set of the API, QUI-1196). */
const TEST_REASON_TEXT: Readonly<Record<string, string>> = {
  no_marketing_consent: 'la plantilla es de marketing y tu número no aceptó mensajes de marketing',
  opted_out: 'tu número pidió no recibir mensajes de WhatsApp de la tienda',
  template_not_sendable: 'la plantilla no está lista para enviarse',
  template_not_found: 'la plantilla ya no existe',
  template_inactive: 'la plantilla está inactiva',
  missing_required_token: 'a la plantilla le falta un dato obligatorio del aviso',
  media_unavailable: 'no se pudo cargar el archivo del encabezado',
  channel_unavailable: 'el canal no está disponible',
  no_default_email: 'este aviso no tiene correo por defecto; elige una plantilla',
};

/** QUI-1379: the channels are those of each recipient the store writes. */
const EXTERNAL_RECIPIENTS_TOOLTIP = 'Por correo o WhatsApp a quien elijas';

/** Highlighted name, description and matching keywords of a shown flow. */
interface FlowSearchMarks {
  name: HighlightPart[];
  description: HighlightPart[];
  keywords: { keyword: string; parts: HighlightPart[] }[];
}

/** What one row of the list renders (see `NotificationFlowsComponent.rowViews`). */
export interface FlowRowView {
  active: boolean;
  unsaved: boolean;
  busy: boolean;
  in_app_on: boolean;
  email_on: boolean;
  whatsapp_on: boolean;
  bell_icon: 'bell' | 'bell-off';
  in_app_tooltip: string;
  email_tooltip: string;
  whatsapp_tooltip: string;
  /** Why the flow «Requiere atención» (same text as its detail). */
  attention_tooltip: string;
  /** The lock's reason, part of `channels_summary`. */
  lock_label: string;
  /** What the row's indicators say, read at its single keyboard stop. */
  channels_summary: string;
}

/**
 * QUI-1196 · One section of Configuración → Notificaciones (administrativas
 * or a clientes): search and filters, groups by module with counter and
 * group actions, and one row per flow that opens its configuration. Every
 * change is saved at once through `store/notification-flows`.
 */
@Component({
  selector: 'app-notification-flows',
  changeDetection: ChangeDetectionStrategy.OnPush,
  standalone: true,
  imports: [
    NgTemplateOutlet,
    AlertBannerComponent,
    BadgeComponent,
    ButtonComponent,
    ConfirmationModalComponent,
    EmptyStateComponent,
    IconComponent,
    SelectorComponent,
    ToggleComponent,
    TooltipComponent,
    NotificationFlowFinderBarComponent,
    NotificationFlowDetailComponent,
  ],
  templateUrl: './notification-flows.component.html',
  host: { '(window:beforeunload)': 'onBeforeUnload($event)' },
})
export class NotificationFlowsComponent implements OnInit {
  private readonly api = inject(NotificationFlowsService);
  private readonly settingsStore = inject(GeneralSettingsStore);
  private readonly menuFilter = inject(MenuFilterService);
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly toast = inject(ToastService);
  private readonly emailTemplatesApi = inject(EmailTemplatesService);
  private readonly whatsappTemplatesApi = inject(WhatsappTemplatesService);
  private readonly rolesApi = inject(StoreRolesService);
  private readonly auth = inject(AuthFacade);
  private readonly destroyRef = inject(DestroyRef);

  readonly audience = input.required<NotificationFlowAudience>();

  readonly view = signal<NotificationFlowsView | null>(null);
  readonly loading = signal(true);
  readonly loadError = signal<string | null>(null);
  readonly criteria = signal<FlowCriteria>({});
  readonly showInactiveModules = signal(false);
  private readonly finderBar = viewChild(NotificationFlowFinderBarComponent);
  private readonly openGroups = signal<ReadonlySet<string>>(new Set());
  /** Groups folded while searching, for the search they were folded in. */
  private readonly foldedInSearch = signal<{ criteria: FlowCriteria; keys: ReadonlySet<string> }>({
    criteria: {},
    keys: new Set(),
  });
  private readonly testingFlows = signal<ReadonlySet<string>>(new Set());
  /** The screen could not be read again after a change: what it shows may be old. */
  readonly stale = signal(false);
  private readonly openFlows = signal<ReadonlySet<string>>(new Set());
  private readonly busyFlows = signal<ReadonlySet<string>>(new Set());
  readonly busyGroup = signal<string | null>(null);
  readonly bulkDrafts = signal<Record<string, BulkDraft>>({});
  readonly flowDrafts = signal<Record<string, NotificationFlowDraft>>({});
  /** Flows whose recipients, params or WhatsApp variables were edited and not saved. */
  readonly unsavedDraftCount = computed(() => {
    const drafts = this.flowDrafts();
    return (this.view()?.flows ?? []).filter((flow) => hasFlowDraft(drafts[flow.key], flow)).length;
  });
  /**
   * «Guardar Cambios» of the page is sending the `notifications` section, bound
   * settings included: a flow write now could be overwritten by it, so flow
   * switches, saves and group actions wait until it ends.
   */
  readonly pageSaving = computed(() => this.settingsStore.isSaving());
  readonly pendingBulk = signal<PendingBulk | null>(null);

  // ── Choices the detail offers ──
  readonly sounds = toSignal(inject(NotificationSoundsCatalogService).getCatalog(), {
    initialValue: [],
  });
  readonly emailTemplates = signal<FlowTemplateOption[]>([]);
  readonly whatsappTemplates = signal<WaTemplateRow[]>([]);
  readonly roles = signal<FlowRoleOption[]>([]);
  /** Lists that could not be read: the detail says so and offers to retry. */
  private readonly failedChoices = signal<ReadonlySet<ChoiceList>>(new Set());
  /** Lists already read once: until then the detail says «Cargando plantillas…». */
  private readonly loadedChoices = signal<ReadonlySet<ChoiceList>>(new Set());
  /** Lists the person has no permission to read (not requested, or answered 403). */
  private readonly forbiddenChoices = signal<ReadonlySet<ChoiceList>>(new Set());

  // ── Preferencias generales: what the bell uses is the SAVED store settings ──
  /**
   * Sound «Sonido por defecto» plays: the SAVED store sound, not a choice of
   * Preferencias generales still unsaved.
   */
  readonly defaultSoundId = computed(
    () => this.storeSettings.notifications()?.sound_id ?? this.view()?.default_sound_id ?? null,
  );
  /** «Escuchar» plays at the SAVED volume, the one the bell uses (as the sound and the mute). */
  readonly soundVolume = computed(() => this.storeSettings.notifications()?.sound_volume ?? 70);
  /**
   * «Silenciar» as SAVED: the row says «Sin sonido» only when the bell
   * really stays silent, not for an unsaved switch of Preferencias generales.
   */
  readonly soundsMuted = computed(() => !!this.storeSettings.notifications()?.sound_muted);

  // ── Visible flows ──
  /** Module the store has active (store panel and industry; never the person's own panel). */
  private readonly isKeyActive = (key: string): boolean => this.menuFilter.isKeyActiveForStore(key);

  /**
   * Keys of the flows whose module the store has active, computed once per
   * list and store layer (each module key is asked to the store layer once),
   * so rows, groups and group actions read a set instead of rebuilding it.
   */
  private readonly activeFlowKeys = computed<ReadonlySet<string>>(() => {
    const known = new Map<string, boolean>();
    const isKeyActive = (key: string): boolean => {
      let active = known.get(key);
      if (active === undefined) {
        active = this.isKeyActive(key);
        known.set(key, active);
      }
      return active;
    };
    return new Set(
      (this.view()?.flows ?? []).filter((flow) => isFlowModuleActive(flow, isKeyActive)).map((flow) => flow.key),
    );
  });

  readonly isFlowActiveInStore = (flow: NotificationFlow): boolean => this.activeFlowKeys().has(flow.key);

  /** Row whose channel summary has keyboard focus: its tooltip shows the summary. */
  readonly focusedChannels = signal<string | null>(null);

  /** Flows on the screen: the active modules, or all with «Mostrar también módulos no activos». */
  readonly screenFlows = computed<NotificationFlow[]>(() => {
    const flows = this.view()?.flows ?? [];
    return this.showInactiveModules() ? flows : flows.filter(this.isFlowActiveInStore);
  });

  readonly groups = computed<FlowGroup[]>(() =>
    groupFlows(
      this.view()?.modules ?? [],
      this.screenFlows(),
      this.criteria(),
      this.isFlowActiveInStore,
      this.whatsappConnected(),
    ),
  );

  /** The store's WhatsApp line is connected: without it the channel never goes out. */
  readonly whatsappConnected = computed(() => this.view()?.whatsapp_connected ?? false);

  readonly hasCriteria = computed(() => hasFlowCriteria(this.criteria()));
  readonly resultCount = computed(() => this.groups().reduce((n, g) => n + g.flows.length, 0));
  readonly attentionCount = computed(() => this.screenFlows().filter((f) => f.needs_attention).length);
  readonly moduleOptions = computed(() => {
    const used = new Set(this.screenFlows().map((f) => f.module));
    return (this.view()?.modules ?? []).filter((m) => used.has(m.key));
  });

  readonly bulkActions = computed(() =>
    BULK_ACTIONS.filter((action) => action.audiences.includes(this.audience())),
  );
  /**
   * Group actions by module: only those that change at least one active flow
   * of the group (a group without sounds is never offered «Poner el mismo
   * sonido», for example).
   */
  private readonly bulkOptionsByModule = computed(() => {
    const flows = this.view()?.flows ?? [];
    const modules = new Set(flows.map((flow) => flow.module));
    const options = new Map<string, SelectorOption[]>();
    for (const module of modules) {
      options.set(
        module,
        this.bulkActions()
          .filter((action) => bulkFlowScope(flows, module, this.isFlowActiveInStore, action.key).flow_keys.length > 0)
          .map((action) => ({ value: action.key, label: action.label })),
      );
    }
    return options;
  });

  bulkActionOptions(module: string): SelectorOption[] {
    return this.bulkOptionsByModule().get(module) ?? [];
  }
  readonly bulkSoundOptions = computed<SelectorOption[]>(() => [
    { value: FLOW_SOUND_DEFAULT, label: 'Sonido por defecto' },
    { value: FLOW_SOUND_NONE, label: 'Sin sonido' },
    ...this.sounds().map((s) => ({ value: s.id, label: s.name })),
  ]);

  readonly counter = flowGroupCounter;

  constructor() {
    // «Guardar Cambios» of the page waits while this list may be old.
    effect(() => this.settingsStore.setFlowsStale(this.audience(), this.stale()));
    this.destroyRef.onDestroy(() => this.settingsStore.setFlowsStale(this.audience(), false));
    // Leaving the screen asks before dropping unsaved drafts of a flow.
    effect(() => this.settingsStore.setFlowDraftCount(this.audience(), this.unsavedDraftCount()));
    this.destroyRef.onDestroy(() => this.settingsStore.setFlowDraftCount(this.audience(), 0));
  }

  ngOnInit(): void {
    this.load();
    this.loadChoices();
  }

  /** Order of the list reads: an older answer never replaces a newer one. */
  private listRead = 0;
  /**
   * One monotonic counter for read starts and save answers: a read that
   * started before a flow's save answer never overwrites that flow.
   */
  private clock = 0;
  private readonly savedAt = new Map<string, number>();

  private markSaved(keys: Iterable<string>): void {
    const tick = ++this.clock;
    for (const key of keys) this.savedAt.set(key, tick);
  }

  load(): void {
    const read = ++this.listRead;
    const startedAt = ++this.clock;
    this.loading.set(true);
    this.loadError.set(null);
    this.api
      .list(this.audience())
      .pipe(
        finalize(() => {
          if (read === this.listRead) this.loading.set(false);
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (view) => {
          if (read !== this.listRead) return;
          // Flows still saving keep what the screen shows.
          // The rest copy their bound settings to the page and only a read
          // that answered clears «stale».
          const applied = applyReloadedFlows(
            this.view(),
            view,
            protectedFlowKeys(this.busyFlows(), this.savedAt, startedAt),
          );
          this.view.set(applied.view);
          this.writeBoundSettings(applied.bound);
          this.stale.set(false);
        },
        error: (error) => {
          if (read === this.listRead) this.loadError.set(parseApiError(error).userMessage);
        },
      });
  }

  /**
   * Lists the detail picks from. Inactive email templates come too, so a
   * saved one shows as «(inactiva)» instead of an empty selector.
   */
  private loadChoices(only?: ReadonlySet<ChoiceList>): void {
    const wanted = (list: ChoiceList) => !only || only.has(list);
    if (wanted('email')) {
      this.choice('email', () =>
        this.emailTemplatesApi.list().pipe(
          map((res) => (res.data ?? []).map(({ id, name, is_active }) => ({ id, name, active: is_active }))),
        ),
        (rows) => this.emailTemplates.set(rows),
      );
    }
    if (this.audience() === 'customer') {
      if (wanted('whatsapp')) {
        this.choice('whatsapp', () => this.whatsappTemplatesApi.list(), (rows) => this.whatsappTemplates.set(rows));
      }
    } else if (wanted('roles')) {
      this.choice('roles', () =>
        this.rolesApi.listRoles().pipe(
          // Customers never receive staff notices (D44).
          map((rows) => rows.filter((r) => r.name !== 'customer').map(({ id, name }) => ({ id, name }))),
        ),
        (rows) => this.roles.set(rows),
      );
    }
  }

  /** `read` builds the request only when the person may read the list. */
  private choice<T>(list: ChoiceList, read: () => Observable<T[]>, apply: (rows: T[]) => void): void {
    if (!this.canReadChoice(list)) {
      this.forbiddenChoices.update((set) => withKey(set, list));
      return;
    }
    read().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (rows) => {
        apply(rows);
        this.loadedChoices.update((set) => withKey(set, list));
        this.failedChoices.update((set) => withoutKey(set, list));
      },
      error: (error: unknown) => {
        // A 403 will not change by retrying: the detail says so, without «Reintentar».
        if ((error as { status?: number } | null)?.status === 403) {
          this.forbiddenChoices.update((set) => withKey(set, list));
          this.failedChoices.update((set) => withoutKey(set, list));
        } else {
          this.failedChoices.update((set) => withKey(set, list));
        }
      },
    });
  }

  /**
   * Every change of this screen (switches, group actions, «Enviar prueba»)
   * needs `store:settings:update`: without it the controls are read only
   * instead of answering with a 403.
   */
  protected readonly externalRecipientsTooltip = EXTERNAL_RECIPIENTS_TOOLTIP;
  readonly canEdit = computed(() => this.auth.isOwner() || this.auth.hasAnyPermission(['store:settings:update']));

  /** The owner reads everything; anyone else needs one of the list's permissions. */
  private canReadChoice(list: ChoiceList): boolean {
    return this.auth.isOwner() || this.auth.hasAnyPermission([...CHOICE_PERMISSIONS[list]]);
  }

  /** The list did not load (error or no permission): the detail does not trust it. */
  choiceFailed(list: ChoiceList): boolean {
    return this.failedChoices().has(list) || this.forbiddenChoices().has(list);
  }

  /** Lists the person cannot read, for the detail (one object, stable between reads). */
  readonly forbiddenLists = computed<ForbiddenChoiceLists>(() => {
    const forbidden = this.forbiddenChoices();
    return { email: forbidden.has('email'), whatsapp: forbidden.has('whatsapp'), roles: forbidden.has('roles') };
  });

  choiceLoaded(list: ChoiceList): boolean {
    return this.loadedChoices().has(list);
  }

  /** «Reintentar» in the detail: reads again only the lists that failed. */
  retryChoices(): void {
    if (!this.failedChoices().size) return;
    this.loadChoices(new Set(this.failedChoices()));
  }

  /**
   * «Mostrar también módulos no activos». Hiding them again drops a module
   * filter on one of them: its option leaves the bar, and a filter nobody
   * can see or clear would only show «Sin resultados».
   */
  setShowInactiveModules(show: boolean): void {
    this.showInactiveModules.set(show);
    const { module, ...rest } = this.criteria();
    if (module && !this.moduleOptions().some((m) => m.key === module)) this.criteria.set(rest);
  }

  /** «Limpiar filtros» of the empty result: same path as the bar's «Limpiar», so the search box is emptied too. */
  clearCriteria(): void {
    const bar = this.finderBar();
    if (bar) bar.clear();
    else this.criteria.set({});
  }

  // ── Groups and rows ──
  /** While searching every group opens with its results, unless folded in this same search. */
  isGroupOpen(key: string): boolean {
    if (!this.hasCriteria()) return this.openGroups().has(key);
    const folded = this.foldedInSearch();
    return !(folded.criteria === this.criteria() && folded.keys.has(key));
  }

  toggleGroup(key: string): void {
    if (!this.hasCriteria()) {
      this.openGroups.update((set) => toggled(set, key));
      return;
    }
    const criteria = this.criteria();
    const folded = this.foldedInSearch();
    const keys = folded.criteria === criteria ? folded.keys : new Set<string>();
    this.foldedInSearch.set({ criteria, keys: toggled(keys, key) });
  }

  expandAll(): void {
    this.openGroups.set(new Set(this.groups().map((g) => g.key)));
    this.foldedInSearch.set({ criteria: {}, keys: new Set() });
  }

  collapseAll(): void {
    this.openGroups.set(new Set());
    this.openFlows.set(new Set());
    if (this.hasCriteria()) {
      this.foldedInSearch.set({ criteria: this.criteria(), keys: new Set(this.groups().map((g) => g.key)) });
    }
  }

  isFlowOpen(key: string): boolean {
    return this.openFlows().has(key);
  }

  flowDraft(key: string): NotificationFlowDraft | null {
    return this.flowDrafts()[key] ?? null;
  }

  setFlowDraft(key: string, draft: NotificationFlowDraft | null): void {
    this.flowDrafts.update((drafts) => {
      if (!draft) {
        if (!(key in drafts)) return drafts;
        const { [key]: _removed, ...rest } = drafts;
        return rest;
      }
      return { ...drafts, [key]: draft };
    });
  }

  /** Closing or reloading the tab with unsaved flow drafts: the browser asks first. */
  onBeforeUnload(event: BeforeUnloadEvent): void {
    if (this.unsavedDraftCount() === 0) return;
    event.preventDefault();
    // Older Chromium asks only when `returnValue` is set.
    event.returnValue = '';
  }

  hasUnsavedDraft(flow: NotificationFlow): boolean {
    return hasFlowDraft(this.flowDrafts()[flow.key], flow);
  }

  toggleFlow(flow: NotificationFlow): void {
    if (!this.isFlowActiveInStore(flow)) return;
    this.openFlows.update((set) => toggled(set, flow.key));
  }

  /** Saving this flow, or a group action on its group is running. */
  isBusy(flow: NotificationFlow): boolean {
    return this.busyFlows().has(flow.key) || this.busyGroup() === flow.module || this.pageSaving();
  }

  isTesting(flow: NotificationFlow): boolean {
    return this.testingFlows().has(flow.key);
  }

  /** Modules with a flow saving on its own. */
  private readonly busyModules = computed<ReadonlySet<string>>(() => {
    const busy = this.busyFlows();
    return new Set((this.view()?.flows ?? []).filter((f) => busy.has(f.key)).map((f) => f.module));
  });

  groupHasBusyFlow(module: string): boolean {
    return this.busyModules().has(module);
  }

  /**
   * Search marks of every shown flow, worked out once per search or list
   * change instead of on every render of a row. Each word of the search is
   * highlighted apart, as the finder matches them.
   */
  readonly searchMarks = computed<ReadonlyMap<string, FlowSearchMarks>>(() => {
    const search = this.criteria().search ?? '';
    const marks = new Map<string, FlowSearchMarks>();
    for (const group of this.groups()) {
      for (const flow of group.flows) {
        marks.set(flow.key, {
          name: highlightTokenParts(flow.name, search),
          description: highlightTokenParts(flow.description, search),
          keywords: flowKeywordHits(flow, search).map((keyword) => ({
            keyword,
            parts: highlightTokenParts(keyword, search),
          })),
        });
      }
    }
    return marks;
  });

  /**
   * What each shown row renders (state, indicators, tooltips), worked out
   * once per change of the list, drafts, busy state or sounds instead of
   * several calls per row on every render.
   */
  readonly rowViews = computed<ReadonlyMap<string, FlowRowView>>(() => {
    const rows = new Map<string, FlowRowView>();
    const admin = this.audience() === 'admin';
    for (const group of this.groups()) {
      for (const flow of group.flows) {
        const in_app_on = this.channelOn(flow, 'in_app');
        const email_on = this.channelOn(flow, 'email');
        const in_app_tooltip = this.inAppTooltip(flow);
        const email_tooltip = email_on
          ? flow.email_template?.enabled
            ? 'Correo con plantilla de la tienda'
            : 'Correo por defecto'
          : 'Correo apagado';
        const whatsapp_tooltip = this.whatsappTooltip(flow);
        const lock_label = flow.lock ? `No se puede apagar: ${flow.lock.reason}` : '';
        rows.set(flow.key, {
          active: this.isFlowActiveInStore(flow),
          unsaved: this.hasUnsavedDraft(flow),
          busy: this.isBusy(flow),
          in_app_on,
          email_on,
          whatsapp_on: this.channelOn(flow, 'whatsapp'),
          bell_icon: in_app_on && admin && this.silent(flow) ? 'bell-off' : 'bell',
          in_app_tooltip,
          email_tooltip,
          whatsapp_tooltip,
          attention_tooltip: flowAttentionText(flow.attention_reason),
          lock_label,
          channels_summary: [
            flow.channels.in_app ? in_app_tooltip : '',
            flow.channels.email ? email_tooltip : '',
            flow.channels.whatsapp ? whatsapp_tooltip : '',
            flow.external_recipients ? EXTERNAL_RECIPIENTS_TOOLTIP : '',
            lock_label,
          ]
            .filter(Boolean)
            .join('. '),
        });
      }
    }
    return rows;
  });

  channelOn(flow: NotificationFlow, channel: 'in_app' | 'email' | 'whatsapp'): boolean {
    return flowChannelActive(flow, channel, this.whatsappConnected());
  }

  inAppTooltip(flow: NotificationFlow): string {
    if (this.audience() === 'customer') {
      return this.channelOn(flow, 'in_app') ? 'En la cuenta del cliente' : 'Aviso en la cuenta apagado';
    }
    if (!this.channelOn(flow, 'in_app')) return 'Campana apagada';
    return this.silent(flow) ? 'Campana, sin sonido' : 'Campana con sonido';
  }

  /** Why the WhatsApp indicator of the row is off, when the flow has it on. */
  whatsappTooltip(flow: NotificationFlow): string {
    if (this.channelOn(flow, 'whatsapp')) return 'WhatsApp activo';
    if (flow.enabled && flow.whatsapp_enabled && !this.whatsappConnected()) return 'WhatsApp no conectado';
    return 'WhatsApp apagado';
  }

  /** «Sin sonido» shown on the row only when the bell rings for this notice. */
  silent(flow: NotificationFlow): boolean {
    if (this.soundsMuted() || flow.sound === FLOW_SOUND_NONE) return true;
    if (flow.sound === FLOW_SOUND_DEFAULT && !this.defaultSoundId()) return true;
    // With the catalog in memory, what the bell really plays (a sound gone
    // from the catalog falls back to the default, as in the bell).
    return this.sounds().length > 0 && !flowPlayedSound(flow.sound, this.defaultSoundId(), this.sounds());
  }

  // ── Saving one flow ──
  setEnabled(flow: NotificationFlow, enabled: boolean): void {
    this.save(flow, { enabled });
  }

  save(flow: NotificationFlow, patch: NotificationFlowPatch): void {
    this.persist(flow, optimisticFlow(flow, patch), () => this.api.update(flow.key, patch), 'Aviso actualizado');
  }

  /** «Qué dato del aviso va en cada variable» of its WhatsApp template. */
  assignWhatsappVariables(flow: NotificationFlow, patch: NotificationFlowWhatsappVariablesPatch): void {
    this.persist(flow, flow, () => this.api.assignWhatsappVariables(flow.key, patch), 'Variables de WhatsApp guardadas');
  }

  /**
   * Shows `shown` at once and saves. The server answer replaces it; on error
   * the flow is read again from the server instead of restoring the copy
   * taken before, which a group action may have made old. The row
   * stays busy until that read ends, so a new change never races an old
   * read.
   */
  private persist(
    flow: NotificationFlow,
    shown: NotificationFlow,
    // Built only once the flow is free: a busy row never starts a request.
    request: () => Observable<NotificationFlow>,
    success: string,
  ): void {
    if (this.isBusy(flow)) return;
    this.busyFlows.update((set) => withKey(set, flow.key));
    // «Guardar Cambios» of the page waits until this save and its re-read end.
    this.settingsStore.beginFlowSave();
    const release = () => {
      this.busyFlows.update((set) => withoutKey(set, flow.key));
      this.settingsStore.endFlowSave();
    };
    // What the person typed and has not saved: if this save fails it comes back.
    const draft = this.flowDrafts()[flow.key] ?? null;
    this.replaceFlow(shown);
    // A write is never cancelled by leaving the page: it finishes and syncs the
    // page settings; only reads are cancelled on destroy.
    request().subscribe({
      next: (saved) => {
        this.markSaved([saved.key]);
        this.replaceFlow(saved);
        this.syncBoundSettings(saved);
        this.toast.success(success);
        release();
      },
      error: (error) => {
        this.toast.error(parseApiError(error).userMessage);
        this.refreshFlow(flow, release, draft);
      },
    });
  }

  /**
   * The flow as the server has it; if it cannot be read, the screen says so.
   * `draft` (the unsaved edits before a failed save) is put back over it,
   * minus what the server already has.
   */
  private refreshFlow(
    previous: NotificationFlow,
    done: () => void,
    draft: NotificationFlowDraft | null = null,
  ): void {
    this.api
      .list(this.audience())
      .pipe(
        finalize(done),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (view) => {
          const fresh = view.flows.find((f) => f.key === previous.key);
          this.replaceFlow(fresh ?? previous);
          this.restoreFlowDraft(fresh ?? previous, draft);
          // The save may have landed although it answered an error.
          if (fresh) this.syncBoundSettings(fresh);
        },
        error: () => {
          this.replaceFlow(previous);
          this.restoreFlowDraft(previous, draft);
          this.stale.set(true);
        },
      });
  }

  private restoreFlowDraft(flow: NotificationFlow, draft: NotificationFlowDraft | null): void {
    const kept = pruneFlowDraft(draft, flow);
    if (kept) this.setFlowDraft(flow.key, kept);
  }

  sendTest(flow: NotificationFlow, channel: NotificationFlowTestChannel): void {
    if (this.isTesting(flow)) return;
    this.testingFlows.update((set) => withKey(set, flow.key));
    this.api
      .test(flow.key, channel)
      .pipe(
        finalize(() => this.testingFlows.update((set) => withoutKey(set, flow.key))),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (result) => {
          const text = TEST_STATUS_TEXT[result.status];
          if (result.status === 'sent') {
            this.toast.success(result.to ? `${text} a ${result.to}` : text);
          } else {
            const reason = result.status === 'failed' && result.reason ? TEST_REASON_TEXT[result.reason] : undefined;
            this.toast.warning(reason ? `${text}: ${reason}` : text);
          }
        },
        error: (error) => this.toast.error(parseApiError(error).userMessage),
      });
  }

  private replaceFlow(flow: NotificationFlow): void {
    this.view.update((view) =>
      view ? { ...view, flows: view.flows.map((f) => (f.key === flow.key ? flow : f)) } : view,
    );
    const existing = this.flowDrafts()[flow.key];
    if (existing) this.setFlowDraft(flow.key, pruneFlowDraft(existing, flow));
  }

  /**
   * Values the flow keeps in the store settings (D3) are copied to the page
   * copy, so «Guardar Cambios» does not send the old value back.
   */
  private syncBoundSettings(flow: NotificationFlow): void {
    this.writeBoundSettings(boundSettingWrites(flow));
  }

  private writeBoundSettings(writes: readonly BoundSettingWrite[]): void {
    for (const [setting, value] of writes) this.settingsStore.syncPersistedSetting(setting, value);
  }

  // ── Group actions (S1.12) ──
  bulkDraft(module: string): BulkDraft {
    return this.bulkDrafts()[module] ?? { action: '', sound: FLOW_SOUND_DEFAULT };
  }

  setBulkAction(module: string, value: string | number | null): void {
    const action = this.bulkActions().find((a) => a.key === value)?.key ?? '';
    this.setBulkDraft(module, { action });
  }

  setBulkSound(module: string, value: string | number | null): void {
    if (typeof value === 'string') this.setBulkDraft(module, { sound: value });
  }

  private setBulkDraft(module: string, change: Partial<BulkDraft>): void {
    this.bulkDrafts.update((drafts) => ({ ...drafts, [module]: { ...this.bulkDraft(module), ...change } }));
  }

  askBulk(group: FlowGroup): void {
    if (this.busyGroup() || this.groupHasBusyFlow(group.key)) return;
    const draft = this.bulkDraft(group.key);
    const action = this.bulkActions().find((a) => a.key === draft.action);
    if (!action) return;
    const targetSound = action.key === 'sound' ? draft.sound : undefined;
    // The action changes what the person sees: the flows of the group that
    // pass the search and filters. Without them, that is the whole module
    // (S1.12); the hidden ones are named in the confirmation and do not change.
    const whole = bulkFlowScope(this.view()?.flows ?? [], group.key, this.isFlowActiveInStore, action.key, targetSound);
    const scope = bulkFlowScope(group.flows, group.key, this.isFlowActiveInStore, action.key, targetSound);
    const hiddenActiveCount = Math.max(0, whole.flow_keys.length - scope.flow_keys.length);
    if (!scope.flow_keys.length) {
      this.toast.info(
        hiddenActiveCount > 0
          ? `Ningún aviso visible de «${group.label}» cambia con esta acción. Limpia la búsqueda o los filtros para aplicarla al resto.`
          : `Ningún aviso de «${group.label}» cambia con esta acción: ya están así.`,
      );
      return;
    }
    const sound =
      action.key === 'sound'
        ? this.bulkSoundOptions().find((o) => o.value === draft.sound)?.label ?? ''
        : '';
    this.pendingBulk.set({
      module: group.key,
      patch: notificationFlowBulkPatch(action.key, draft.sound),
      flow_keys: scope.flow_keys,
      danger: action.key === 'disable' ||
        action.key === 'in_app_off' ||
        action.key === 'email_off' ||
        action.key === 'whatsapp_off',
      message: bulkConfirmMessage({
        actionLabel: action.label,
        soundLabel: sound || undefined,
        groupLabel: group.label,
        activeCount: scope.flow_keys.length,
        hiddenActiveCount,
        inactiveCount: whole.inactive,
        unaffectedCount: scope.unaffected,
      }),
    });
  }

  applyBulk(pending: PendingBulk): void {
    if (this.pageSaving()) {
      this.toast.error('Espera a que termine «Guardar Cambios» y vuelve a aplicar la acción.');
      return;
    }
    this.busyGroup.set(pending.module);
    this.settingsStore.beginFlowSave();
    this.api
      .bulk(this.audience(), pending.module, pending.patch, pending.flow_keys)
      .subscribe({
        next: (result) => {
          this.markSaved(result.updated);
          this.toast.success(bulkResultMessage(result.updated.length, result.skipped.length));
          this.setBulkDraft(pending.module, { action: '' });
          this.reloadAfterBulk(pending.module, new Set(result.updated));
        },
        error: (error) => {
          this.busyGroup.set(null);
          this.settingsStore.endFlowSave();
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }

  /** The group rows stay disabled until the screen shows what the server saved. */
  private reloadAfterBulk(module: string, updated: ReadonlySet<string>): void {
    const read = ++this.listRead;
    const startedAt = ++this.clock;
    this.busyGroup.set(module);
    // Not cancelled on destroy: it copies the bound settings the page would
    // otherwise send back with «Guardar Cambios».
    this.api
      .list(this.audience())
      .pipe(
        finalize(() => {
          this.busyGroup.set(null);
          this.settingsStore.endFlowSave();
          // This read superseded a «Volver a cargar» in flight: that one no
          // longer turns its spinner off, so this one does.
          if (read === this.listRead) this.loading.set(false);
        }),
      )
      .subscribe({
        next: (view) => {
          const keep = protectedFlowKeys(this.busyFlows(), this.savedAt, startedAt);
          // Flows saving, or saved after this read started, keep what the screen shows.
          // A read superseded by a newer one is not applied and does not clear «stale».
          if (read === this.listRead) {
            this.view.set(mergeReloadedFlows(this.view(), view, keep));
            this.stale.set(false);
            this.loadError.set(null);
          }
          view.flows
            .filter((f) => updated.has(f.key) && !keep.has(f.key))
            .forEach((f) => this.syncBoundSettings(f));
        },
        error: () => this.stale.set(true),
      });
  }
}

function toggled(set: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
}

function withKey<T>(set: ReadonlySet<T>, key: T): ReadonlySet<T> {
  return new Set(set).add(key);
}

function withoutKey<T>(set: ReadonlySet<T>, key: T): ReadonlySet<T> {
  const next = new Set(set);
  next.delete(key);
  return next;
}
