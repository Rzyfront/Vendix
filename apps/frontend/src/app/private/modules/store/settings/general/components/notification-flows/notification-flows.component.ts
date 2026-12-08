import { Component, DestroyRef, OnInit, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { Observable, catchError, finalize, map, of } from 'rxjs';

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
import { HighlightPart, highlightParts } from '../../../../../../../shared/utils/highlight-parts';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { MenuFilterService } from '../../../../../../../core/services/menu-filter.service';
import { NotificationSoundsCatalogService } from '../../../../../../../core/services/notification-sounds-catalog.service';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { EmailTemplatesService } from '../../../../marketing/email-templates/email-templates.service';
import { WhatsappTemplatesService } from '../../../../customers/crm/whatsapp-templates/whatsapp-templates.service';
import { WaTemplateRow } from '../../../../customers/crm/whatsapp-templates/whatsapp-templates.interface';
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
import { optimisticFlow } from './notification-flow-state';
import {
  FlowRoleOption,
  FlowTemplateOption,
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

type BulkActionKey =
  | 'enable'
  | 'disable'
  | 'in_app_on'
  | 'in_app_off'
  | 'email_on'
  | 'email_off'
  | 'sound';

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
  { key: 'sound', label: 'Poner el mismo sonido a todos', audiences: ['admin'] },
];

interface BulkDraft {
  action: BulkActionKey | '';
  sound: string;
}

interface PendingBulk {
  module: string;
  patch: NotificationFlowBulkPatch;
  message: string;
}

const TEST_STATUS_TEXT: Record<NotificationFlowTestResult['status'], string> = {
  sent: 'Prueba enviada',
  failed: 'No se pudo enviar la prueba',
  no_address: 'Tu usuario no tiene a dónde enviarla',
  store_disabled: 'Los correos de avisos al personal están apagados en Preferencias generales',
};

/**
 * QUI-1196 · One section of Configuración → Notificaciones (administrativas
 * or a clientes): search and filters, groups by module with counter and
 * group actions, and one row per flow that opens its configuration. Every
 * change is saved at once through `store/notification-flows`.
 */
@Component({
  selector: 'app-notification-flows',
  standalone: true,
  imports: [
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
  private readonly destroyRef = inject(DestroyRef);

  readonly audience = input.required<NotificationFlowAudience>();

  readonly view = signal<NotificationFlowsView | null>(null);
  readonly loading = signal(true);
  readonly loadError = signal<string | null>(null);
  readonly criteria = signal<FlowCriteria>({});
  readonly showInactiveModules = signal(false);
  private readonly openGroups = signal<ReadonlySet<string>>(new Set());
  /** Groups folded while searching, for the search they were folded in (r2 H16). */
  private readonly foldedInSearch = signal<{ criteria: FlowCriteria; keys: ReadonlySet<string> }>({
    criteria: {},
    keys: new Set(),
  });
  private readonly testingFlows = signal<ReadonlySet<string>>(new Set());
  /** The screen could not be read again after a change: what it shows may be old (r2 H8). */
  readonly stale = signal(false);
  private readonly openFlows = signal<ReadonlySet<string>>(new Set());
  private readonly busyFlows = signal<ReadonlySet<string>>(new Set());
  readonly busyGroup = signal<string | null>(null);
  readonly bulkDrafts = signal<Record<string, BulkDraft>>({});
  readonly pendingBulk = signal<PendingBulk | null>(null);

  // ── Choices the detail offers ──
  readonly sounds = toSignal(inject(NotificationSoundsCatalogService).getCatalog(), {
    initialValue: [],
  });
  readonly emailTemplates = signal<FlowTemplateOption[]>([]);
  readonly whatsappTemplates = signal<WaTemplateRow[]>([]);
  readonly roles = signal<FlowRoleOption[]>([]);

  // ── Preferencias generales (store settings being edited on this page) ──
  private readonly notificationSettings = computed(
    () => this.settingsStore.settings().notifications,
  );
  /**
   * Sound «Sonido por defecto» plays: the SAVED store sound, not a choice of
   * Preferencias generales still unsaved (r2 H16).
   */
  readonly defaultSoundId = computed(
    () => this.storeSettings.notifications()?.sound_id ?? this.view()?.default_sound_id ?? null,
  );
  readonly soundVolume = computed(() => this.notificationSettings()?.sound_volume ?? 70);
  readonly soundsMuted = computed(() => !!this.notificationSettings()?.sound_muted);

  // ── Visible flows ──
  /** Module the store has active (store panel and industry; never the person's own panel, r2 H9). */
  private readonly isKeyActive = (key: string): boolean => this.menuFilter.isKeyActiveForStore(key);

  readonly isFlowActiveInStore = (flow: NotificationFlow): boolean =>
    isFlowModuleActive(flow, this.isKeyActive);

  /** Flows on the screen: the active modules, or all with «Mostrar también módulos no activos». */
  readonly screenFlows = computed<NotificationFlow[]>(() => {
    const flows = this.view()?.flows ?? [];
    return this.showInactiveModules() ? flows : flows.filter(this.isFlowActiveInStore);
  });

  readonly groups = computed<FlowGroup[]>(() =>
    groupFlows(this.view()?.modules ?? [], this.screenFlows(), this.criteria(), this.isFlowActiveInStore),
  );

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
  readonly bulkActionOptions = computed<SelectorOption[]>(() =>
    this.bulkActions().map((action) => ({ value: action.key, label: action.label })),
  );
  readonly bulkSoundOptions = computed<SelectorOption[]>(() => [
    { value: FLOW_SOUND_DEFAULT, label: 'Sonido por defecto' },
    { value: FLOW_SOUND_NONE, label: 'Sin sonido' },
    ...this.sounds().map((s) => ({ value: s.id, label: s.name })),
  ]);

  readonly counter = flowGroupCounter;

  ngOnInit(): void {
    this.load();
    this.loadChoices();
  }

  load(): void {
    this.loading.set(true);
    this.loadError.set(null);
    this.api
      .list(this.audience())
      .pipe(
        finalize(() => this.loading.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (view) => this.view.set(view),
        error: (error) => this.loadError.set(parseApiError(error).userMessage),
      });
  }

  /** Lists the detail picks from. A list the person cannot read stays empty. */
  private loadChoices(): void {
    this.choice(
      this.emailTemplatesApi.list().pipe(
        map((res) => (res.data ?? []).filter((t) => t.is_active).map(({ id, name }) => ({ id, name }))),
      ),
      (rows) => this.emailTemplates.set(rows),
    );
    if (this.audience() === 'customer') {
      this.choice(this.whatsappTemplatesApi.list(), (rows) => this.whatsappTemplates.set(rows));
    } else {
      this.choice(
        this.rolesApi.getRoles().pipe(
          // Customers never receive staff notices (D44).
          map((rows) => rows.filter((r) => r.name !== 'customer').map(({ id, name }) => ({ id, name }))),
        ),
        (rows) => this.roles.set(rows),
      );
    }
  }

  private choice<T>(source: Observable<T[]>, apply: (rows: T[]) => void): void {
    source
      .pipe(
        catchError(() => of([] as T[])),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(apply);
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

  toggleFlow(flow: NotificationFlow): void {
    if (!this.isFlowActiveInStore(flow)) return;
    this.openFlows.update((set) => toggled(set, flow.key));
  }

  /** Saving this flow, or a group action on its group is running (r2 H8). */
  isBusy(flow: NotificationFlow): boolean {
    return this.busyFlows().has(flow.key) || this.busyGroup() === flow.module;
  }

  isTesting(flow: NotificationFlow): boolean {
    return this.testingFlows().has(flow.key);
  }

  /** A flow of the group is still saving: the group action waits for it. */
  groupHasBusyFlow(module: string): boolean {
    return (this.view()?.flows ?? []).some((f) => f.module === module && this.busyFlows().has(f.key));
  }

  highlight(text: string): HighlightPart[] {
    return highlightParts(text, this.criteria().search ?? '');
  }

  keywordHits(flow: NotificationFlow): string[] {
    return flowKeywordHits(flow, this.criteria().search);
  }

  channelOn(flow: NotificationFlow, channel: 'in_app' | 'email' | 'whatsapp'): boolean {
    return flowChannelActive(flow, channel);
  }

  inAppTooltip(flow: NotificationFlow): string {
    if (this.audience() === 'customer') {
      return this.channelOn(flow, 'in_app') ? 'En la cuenta del cliente' : 'Aviso en la cuenta apagado';
    }
    if (!this.channelOn(flow, 'in_app')) return 'Campana apagada';
    return this.silent(flow) ? 'Campana, sin sonido' : 'Campana con sonido';
  }

  /** «Sin sonido» shown on the row only when the bell rings for this notice. */
  silent(flow: NotificationFlow): boolean {
    return flow.sound === FLOW_SOUND_NONE || (flow.sound === FLOW_SOUND_DEFAULT && !this.defaultSoundId());
  }

  // ── Saving one flow ──
  setEnabled(flow: NotificationFlow, enabled: boolean): void {
    this.save(flow, { enabled });
  }

  save(flow: NotificationFlow, patch: NotificationFlowPatch): void {
    this.persist(flow, optimisticFlow(flow, patch), this.api.update(flow.key, patch), 'Aviso actualizado');
  }

  /** «Qué dato del aviso va en cada variable» of its WhatsApp template (r2 H6). */
  assignWhatsappVariables(flow: NotificationFlow, patch: NotificationFlowWhatsappVariablesPatch): void {
    this.persist(flow, flow, this.api.assignWhatsappVariables(flow.key, patch), 'Variables de WhatsApp guardadas');
  }

  /**
   * Shows `shown` at once and saves. The server answer replaces it; on error
   * the flow is read again from the server instead of restoring the copy
   * taken before, which a group action may have made old (r2 H8).
   */
  private persist(
    flow: NotificationFlow,
    shown: NotificationFlow,
    request: Observable<NotificationFlow>,
    success: string,
  ): void {
    if (this.isBusy(flow)) return;
    this.busyFlows.update((set) => toggled(set, flow.key));
    this.replaceFlow(shown);
    request
      .pipe(
        finalize(() => this.busyFlows.update((set) => toggled(set, flow.key))),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (saved) => {
          this.replaceFlow(saved);
          this.syncBoundSettings(saved);
          this.toast.success(success);
        },
        error: (error) => {
          this.toast.error(parseApiError(error).userMessage);
          this.refreshFlow(flow);
        },
      });
  }

  /** The flow as the server has it; if it cannot be read, the screen says so. */
  private refreshFlow(previous: NotificationFlow): void {
    this.api
      .list(this.audience())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (view) => {
          const fresh = view.flows.find((f) => f.key === previous.key);
          this.replaceFlow(fresh ?? previous);
        },
        error: () => {
          this.replaceFlow(previous);
          this.stale.set(true);
        },
      });
  }

  sendTest(flow: NotificationFlow, channel: NotificationFlowTestChannel): void {
    if (this.isTesting(flow)) return;
    this.testingFlows.update((set) => toggled(set, flow.key));
    this.api
      .test(flow.key, channel)
      .pipe(
        finalize(() => this.testingFlows.update((set) => toggled(set, flow.key))),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (result) => {
          const text = TEST_STATUS_TEXT[result.status];
          if (result.status === 'sent') {
            this.toast.success(result.to ? `${text} a ${result.to}` : text);
          } else {
            this.toast.warning(text);
          }
        },
        error: (error) => this.toast.error(parseApiError(error).userMessage),
      });
  }

  private replaceFlow(flow: NotificationFlow): void {
    this.view.update((view) =>
      view ? { ...view, flows: view.flows.map((f) => (f.key === flow.key ? flow : f)) } : view,
    );
  }

  /**
   * Values the flow keeps in the store settings (D3) are copied to the page
   * copy, so «Guardar Cambios» does not send the old value back.
   */
  private syncBoundSettings(flow: NotificationFlow): void {
    if (flow.enabled_setting) this.settingsStore.syncPersistedSetting(flow.enabled_setting, flow.enabled);
    for (const param of flow.params) this.settingsStore.syncPersistedSetting(param.setting, param.value);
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
    const total = (this.view()?.flows ?? []).filter((f) => f.module === group.key).length;
    const sound =
      action.key === 'sound'
        ? this.bulkSoundOptions().find((o) => o.value === draft.sound)?.label ?? ''
        : '';
    this.pendingBulk.set({
      module: group.key,
      patch: bulkPatch(action.key, draft.sound),
      message:
        `Se aplicará «${action.label}${sound ? `: ${sound}` : ''}» a los ${total} avisos de ` +
        `«${group.label}», también a los que no se ven por la búsqueda o los filtros. ` +
        'Los avisos con candado no se apagan y los que no tienen ese canal no cambian.',
    });
  }

  applyBulk(pending: PendingBulk): void {
    this.busyGroup.set(pending.module);
    this.api
      .bulk(this.audience(), pending.module, pending.patch)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.toast.success(
            result.skipped.length
              ? `${result.updated.length} avisos actualizados; ${result.skipped.length} sin cambio (candado o sin ese canal)`
              : `${result.updated.length} avisos actualizados`,
          );
          this.setBulkDraft(pending.module, { action: '' });
          this.reloadAfterBulk(pending.module, new Set(result.updated));
        },
        error: (error) => {
          this.busyGroup.set(null);
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }

  /** The group rows stay disabled until the screen shows what the server saved (r2 H8). */
  private reloadAfterBulk(module: string, updated: ReadonlySet<string>): void {
    this.busyGroup.set(module);
    this.api
      .list(this.audience())
      .pipe(
        finalize(() => this.busyGroup.set(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (view) => {
          this.view.set(view);
          this.stale.set(false);
          view.flows.filter((f) => updated.has(f.key)).forEach((f) => this.syncBoundSettings(f));
        },
        error: () => this.stale.set(true),
      });
  }

  /** «Volver a cargar» after a failed reload. */
  reload(): void {
    this.stale.set(false);
    this.load();
  }
}

function toggled(set: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
}

function bulkPatch(action: BulkActionKey, sound: string): NotificationFlowBulkPatch {
  switch (action) {
    case 'enable':
      return { enabled: true };
    case 'disable':
      return { enabled: false };
    case 'in_app_on':
      return { in_app: true };
    case 'in_app_off':
      return { in_app: false };
    case 'email_on':
      return { email_enabled: true };
    case 'email_off':
      return { email_enabled: false };
    case 'sound':
      return { sound };
  }
}
