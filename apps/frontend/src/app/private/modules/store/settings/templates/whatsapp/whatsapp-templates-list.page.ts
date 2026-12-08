import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { firstValueFrom, map } from 'rxjs';
import { CardComponent } from '../../../../../../shared/components/card/card.component';
import { ConfirmationModalComponent } from '../../../../../../shared/components/confirmation-modal/confirmation-modal.component';
import { EmptyStateComponent } from '../../../../../../shared/components/empty-state/empty-state.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ListSearchBarComponent } from '../../../../../../shared/components/list-search-bar/list-search-bar.component';
import { StatsComponent } from '../../../../../../shared/components/stats/stats.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import type { BadgeVariant } from '../../../../../../shared/components/badge/badge.component';
import type {
  FilterConfig,
  FilterValues,
} from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import { ModuleShellActionsService } from '../../../../../../shared/components/module-tabs-shell/module-shell-actions.service';
import { templatesUrl } from '../../../../../../shared/constants/templates-module.constant';
import {
  WA_TEMPLATE_CATEGORY_LABEL,
  WA_TEMPLATE_EDITABLE_STATUSES,
  WA_TEMPLATE_LANGUAGES,
  WA_TEMPLATE_STATUS_LABEL,
  type WaTemplateCategory,
  type WaTemplateStatus,
  waTemplateRejectionLabel,
} from '../../../../../../shared/constants/whatsapp-templates';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { WhatsappTemplatesService } from '../../../customers/crm/whatsapp-templates/whatsapp-templates.service';
import { WhatsappTemplateEditorModalComponent } from '../../../customers/crm/whatsapp-templates/whatsapp-template-editor-modal.component';
import { WhatsappTemplatePreviewComponent } from '../../../customers/crm/whatsapp-templates/whatsapp-template-preview.component';
import { TemplatesApiService } from '../shared/templates-api.service';
import type { TemplatesWhatsappRow } from '../shared/templates.model';
import {
  TemplateCardComponent,
  type TemplateCardAction,
  type TemplateCardBadge,
} from '../shared/template-card.component';
import { TemplateCardsSkeletonComponent } from '../shared/template-cards-skeleton.component';
import { TemplateDefaultDialogComponent } from '../shared/template-default-dialog.component';
import {
  TemplatePreviewModalComponent,
  type TemplatePreviewRequest,
} from '../shared/template-preview-modal.component';
import { TemplateRemovalComponent } from '../shared/template-removal.component';
import { describeUseKinds } from '../shared/template-uses';
import {
  formatTemplateDate,
  injectCanManageTemplates,
  matchesSearch,
} from '../shared/templates-ui';

/** While a template is under review the list asks Meta for its status this often. */
const SYNC_INTERVAL_MS = 60_000;

/** States from which a template can be sent to Meta for review. */
const SUBMITTABLE: readonly WaTemplateStatus[] = ['DRAFT', 'REJECTED', 'PAUSED'];

const STATUS_BADGE: Readonly<Record<WaTemplateStatus, BadgeVariant>> = {
  DRAFT: 'neutral',
  PENDING: 'warning',
  APPROVED: 'success',
  REJECTED: 'error',
  PAUSED: 'warning',
  DISABLED: 'neutral',
};

const LANGUAGE_LABEL = new Map(WA_TEMPLATE_LANGUAGES.map((language) => [language.code, language.label]));

/** «es_CO» → «es»: the filter groups the variants of a language. */
function baseLanguage(code: string): string {
  return code.split('_')[0].toLowerCase();
}

/** «Español (Colombia)» → «Español». */
function baseLanguageLabel(code: string): string {
  const label = LANGUAGE_LABEL.get(code) ?? LANGUAGE_LABEL.get(baseLanguage(code)) ?? code;
  return label.replace(/\s*\(.*\)$/, '');
}

/**
 * QUI-1199 (S5) · Configuración → Plantillas → WhatsApp: the message
 * templates of the store with their Meta review state. Only approved and
 * active templates are sent. `whatsapp/new` and `whatsapp/:id` open the
 * editor over the list (P11 turns it into a page).
 *
 * Pagination exception (`vendix-frontend-data-display`): Meta caps a WhatsApp
 * account at 250 templates and the API returns them all; search and filters
 * run in the browser.
 */
@Component({
  selector: 'app-whatsapp-templates-list-page',
  standalone: true,
  imports: [
    CardComponent,
    ConfirmationModalComponent,
    EmptyStateComponent,
    IconComponent,
    ListSearchBarComponent,
    StatsComponent,
    TemplateCardComponent,
    TemplateCardsSkeletonComponent,
    TemplateDefaultDialogComponent,
    TemplatePreviewModalComponent,
    TemplateRemovalComponent,
    WhatsappTemplateEditorModalComponent,
    WhatsappTemplatePreviewComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="w-full" data-testid="whatsapp-templates-list">
      <div class="stats-container sticky top-header-tabs z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Plantillas"
          [value]="rows().length"
          smallText="De tu cuenta de WhatsApp"
          iconName="message-circle"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-600"
          [loading]="loading()"
        />
        <app-stats
          title="Aprobadas"
          [value]="stats().approved"
          smallText="Se pueden usar en envíos"
          iconName="check-circle"
          iconBgColor="bg-green-100"
          iconColor="text-green-600"
          [loading]="loading()"
        />
        <app-stats
          title="En revisión"
          [value]="stats().pending"
          smallText="Meta las está revisando"
          iconName="clock"
          iconBgColor="bg-yellow-100"
          iconColor="text-yellow-600"
          [loading]="loading()"
        />
        <app-stats
          title="Rechazadas"
          [value]="stats().rejected"
          smallText="Corrígelas y reenvíalas"
          iconName="x-circle"
          iconBgColor="bg-red-100"
          iconColor="text-red-600"
          [loading]="loading()"
        />
      </div>

      <app-card [responsive]="true" [padding]="false" overflow="visible">
        <app-list-search-bar
          offset="header-tabs"
          [title]="'Plantillas de WhatsApp (' + visibleRows().length + ')'"
          placeholder="Buscar por nombre..."
          [filters]="filterConfigs()"
          [filterValues]="filterValues()"
          (searchChange)="search.set($event)"
          (filterChange)="filterValues.set($event)"
          (clearAllFilters)="clearFilters()"
        />

        <div class="px-2 pb-2 pt-3 md:p-4">
          <p class="mb-3 flex items-start gap-2 rounded-xl bg-surface-secondary px-3 py-2 text-xs text-text-secondary">
            <app-icon name="info" [size]="14" class="mt-0.5 shrink-0" />
            Solo las plantillas aprobadas por Meta y activas se pueden usar en envíos. Al editar una
            aprobada, vuelve a pasar por la revisión de Meta.
          </p>

          @if (loading()) {
            <app-template-cards-skeleton />
          } @else if (error()) {
            <app-empty-state
              mode="error"
              icon="alert-triangle"
              title="No pudimos cargar las plantillas de WhatsApp"
              [description]="error()"
              [showActionButton]="false"
              (retry)="load()"
            />
          } @else if (!visibleRows().length) {
            @if (filtered()) {
              <app-empty-state
                mode="filtered"
                icon="search-x"
                title="Sin resultados"
                description="Ninguna plantilla coincide con la búsqueda o los filtros."
                [showActionButton]="false"
                (clearFilters)="clearFilters()"
              />
            } @else {
              <app-empty-state
                icon="message-circle"
                title="Aún no tienes plantillas de WhatsApp"
                description="Las plantillas son los mensajes que Meta aprueba para escribir a tus clientes por WhatsApp. Crea una, envíala a revisión y úsala en campañas, órdenes y flujos."
                actionButtonText="Nueva plantilla"
                actionButtonIcon="plus"
                [showActionButton]="canManage()"
                (actionClick)="openNew()"
              />
            }
          } @else {
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
              @for (row of visibleRows(); track row.id) {
                <app-template-card
                  [cardId]="row.ref"
                  [title]="row.name"
                  [subtitle]="subtitleOf(row)"
                  [note]="noteOf(row)"
                  [footer]="footerOf(row)"
                  [badges]="badgesOf(row)"
                  [primaryAction]="primaryOf(row)"
                  [menuActions]="menuOf(row)"
                  (opened)="runAction(row, primaryOf(row).id)"
                  (actionClicked)="runAction(row, $event)"
                >
                  <div cardThumbnail class="pointer-events-none h-full w-full overflow-hidden" aria-hidden="true">
                    <div class="w-[161%] origin-top-left scale-[0.62]">
                      <app-wa-template-preview [design]="row.design" [bindings]="row.variable_bindings" />
                    </div>
                  </div>
                </app-template-card>
              }
            </div>
          }
        </div>
      </app-card>
    </section>

    <app-wa-template-editor-modal
      [isOpen]="editorOpen()"
      (isOpenChange)="onEditorOpenChange($event)"
      [template]="editing()"
      (saved)="load(true)"
    />

    <app-template-preview-modal [(isOpen)]="previewOpen" [request]="previewRequest()" />
    <app-template-removal (removed)="load(true)" />
    <app-template-default-dialog channel="whatsapp" (assigned)="load(true)" />

    <app-confirmation-modal
      [isOpen]="!!deactivating()"
      (isOpenChange)="onDeactivateOpenChange($event)"
      title="Desactivar plantilla"
      [message]="deactivateMessage()"
      confirmText="Desactivar"
      confirmVariant="danger"
      (confirm)="confirmDeactivate()"
    />

    <app-confirmation-modal
      [isOpen]="!!undeletable()"
      (isOpenChange)="onUndeletableOpenChange($event)"
      title="No se puede eliminar"
      [message]="undeletableMessage()"
      [confirmText]="undeletable()?.is_active ? 'Desactivar' : 'Entendido'"
      [cancelText]="undeletable()?.is_active ? 'Cancelar' : 'Cerrar'"
      (confirm)="confirmUndeletable()"
    />
  `,
})
export class WhatsappTemplatesListPage {
  private readonly api = inject(TemplatesApiService);
  private readonly whatsapp = inject(WhatsappTemplatesService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly shellActions = inject(ModuleShellActionsService);
  private readonly removal = viewChild(TemplateRemovalComponent);
  private readonly defaultDialog = viewChild(TemplateDefaultDialogComponent);
  private readonly searchBar = viewChild(ListSearchBarComponent);

  /** `whatsapp/:id` (`'new'` = blank template); absent on the list URL. */
  private readonly routeId = toSignal(
    inject(ActivatedRoute).paramMap.pipe(map((params) => params.get('id'))),
    { initialValue: null },
  );

  protected readonly canManage = injectCanManageTemplates('whatsapp');

  protected readonly rows = signal<TemplatesWhatsappRow[]>([]);
  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
  protected readonly syncing = signal(false);
  protected readonly search = signal('');
  protected readonly filterValues = signal<FilterValues>({});

  protected readonly editorOpen = signal(false);
  protected readonly editing = signal<TemplatesWhatsappRow | null>(null);
  protected readonly previewOpen = signal(false);
  protected readonly previewRequest = signal<TemplatePreviewRequest | null>(null);
  protected readonly deactivating = signal<TemplatesWhatsappRow | null>(null);
  protected readonly undeletable = signal<TemplatesWhatsappRow | null>(null);

  protected readonly stats = computed(() => {
    const rows = this.rows();
    const count = (status: WaTemplateStatus) => rows.filter((row) => row.status === status).length;
    return { approved: count('APPROVED'), pending: count('PENDING'), rejected: count('REJECTED') };
  });

  protected readonly filterConfigs = computed<FilterConfig[]>(() => {
    const languages = [...new Set(this.rows().map((row) => baseLanguage(row.language)))]
      .map((code) => ({ value: code, label: baseLanguageLabel(code) }))
      .sort((a, b) => a.label.localeCompare(b.label, 'es'));
    return [
      {
        key: 'category',
        label: 'Categoría',
        type: 'select',
        placeholder: 'Todas',
        options: (Object.keys(WA_TEMPLATE_CATEGORY_LABEL) as WaTemplateCategory[]).map((category) => ({
          value: category,
          label: WA_TEMPLATE_CATEGORY_LABEL[category],
        })),
      },
      {
        key: 'status',
        label: 'Estado en Meta',
        type: 'select',
        placeholder: 'Todos',
        options: (Object.keys(WA_TEMPLATE_STATUS_LABEL) as WaTemplateStatus[]).map((status) => ({
          value: status,
          label: WA_TEMPLATE_STATUS_LABEL[status],
        })),
      },
      { key: 'language', label: 'Idioma', type: 'select', placeholder: 'Todos', options: languages },
      {
        key: 'active',
        label: 'Activación',
        type: 'select',
        placeholder: 'Todas',
        options: [
          { value: 'active', label: 'Activa' },
          { value: 'inactive', label: 'Inactiva' },
        ],
      },
    ];
  });

  protected readonly filtered = computed(
    () => !!this.search().trim() || Object.values(this.filterValues()).some((value) => !!value),
  );

  protected readonly visibleRows = computed(() => {
    const term = this.search();
    const { category, status, language, active } = this.filterValues();
    return this.rows().filter((row) => {
      if (category && row.category !== category) return false;
      if (status && row.status !== status) return false;
      if (language && baseLanguage(row.language) !== language) return false;
      if (active && (row.is_active ? 'active' : 'inactive') !== active) return false;
      return matchesSearch(term, row.name);
    });
  });

  protected readonly deactivateMessage = computed(() => {
    const row = this.deactivating();
    if (!row) return '';
    return `«${row.name}» está en uso en: ${describeUseKinds(row.use_kinds)}. Mientras esté inactiva no se enviará por WhatsApp en esos usos; puedes activarla cuando quieras.`;
  });

  protected readonly undeletableMessage = computed(() => {
    const row = this.undeletable();
    if (!row) return '';
    const reason =
      'Meta no permite borrar desde Vendix una plantilla que ya se envió a revisión; solo se eliminan los borradores.';
    return row.is_active
      ? `${reason} Desactívala para que no se use en ningún envío.`
      : `${reason} Ya está desactivada: no se usa en ningún envío.`;
  });

  private readonly hasPending = computed(() => this.rows().some((row) => row.status === 'PENDING'));

  constructor() {
    // The module shell owns the sticky header: publish the buttons there.
    effect(() => {
      const canManage = this.canManage();
      const syncing = this.syncing();
      untracked(() =>
        this.shellActions.set(
          canManage
            ? [
                {
                  id: 'sync',
                  label: 'Actualizar estados',
                  icon: 'refresh-cw',
                  variant: 'outline',
                  loading: syncing,
                  run: () => void this.syncNow(),
                },
                { id: 'new', label: 'Nueva plantilla', icon: 'plus', variant: 'primary', run: () => this.openNew() },
              ]
            : [],
        ),
      );
    });
    inject(DestroyRef).onDestroy(() => this.shellActions.clear());

    // Poll Meta every minute while a template is under review; the effect
    // re-runs only when «has pending» flips and its cleanup stops the timer.
    effect((onCleanup) => {
      if (!this.hasPending()) return;
      const timer = setInterval(() => void this.refreshPending(), SYNC_INTERVAL_MS);
      onCleanup(() => clearInterval(timer));
    });

    void this.load().then(() => this.openFromRoute());
  }

  async load(silent = false): Promise<void> {
    if (!silent) this.loading.set(true);
    this.error.set(null);
    try {
      const response = await firstValueFrom(this.api.list('whatsapp'));
      this.rows.set(response.whatsapp ?? []);
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.loading.set(false);
    }
  }

  protected clearFilters(): void {
    this.searchBar()?.clearSearch();
    this.search.set('');
    this.filterValues.set({});
  }

  protected openNew(): void {
    this.editing.set(null);
    this.editorOpen.set(true);
  }

  /** Closing the editor opened by URL goes back to the list URL. */
  protected onEditorOpenChange(open: boolean): void {
    this.editorOpen.set(open);
    if (!open && this.routeId()) {
      void this.router.navigateByUrl(templatesUrl('whatsapp'), { replaceUrl: true });
    }
  }

  // ------------------------------------------------------------ card view

  protected subtitleOf(row: TemplatesWhatsappRow): string {
    const category = WA_TEMPLATE_CATEGORY_LABEL[row.category] ?? row.category;
    return `${category} · ${LANGUAGE_LABEL.get(row.language) ?? row.language}`;
  }

  protected noteOf(row: TemplatesWhatsappRow): string {
    const parts: string[] = [];
    if (row.status === 'REJECTED') {
      parts.push(`Motivo de Meta: ${waTemplateRejectionLabel(row.rejection_reason) || 'sin motivo informado'}`);
    }
    const blocker = row.send_blocker ?? row.campaign_blocker;
    if (blocker) parts.push(`Sin envío automático: ${blocker}`);
    const uses = describeUseKinds(row.use_kinds);
    if (uses) parts.push(`En uso: ${uses}`);
    const metrics = row.metrics;
    if (metrics && metrics.sent + metrics.delivered + metrics.read + metrics.failed > 0) {
      parts.push(`Enviados ${metrics.sent} · Leídos ${metrics.read} · Fallidos ${metrics.failed}`);
    }
    return parts.join(' · ');
  }

  protected footerOf(row: TemplatesWhatsappRow): string {
    const updated = formatTemplateDate(row.updated_at);
    return updated ? `Actualizada ${updated}` : '';
  }

  protected badgesOf(row: TemplatesWhatsappRow): TemplateCardBadge[] {
    return [
      { label: WA_TEMPLATE_STATUS_LABEL[row.status] ?? row.status, variant: STATUS_BADGE[row.status] ?? 'neutral' },
      row.is_active ? { label: 'Activa', variant: 'success' } : { label: 'Inactiva', variant: 'neutral' },
      row.in_use ? { label: 'En uso', variant: 'primary' } : { label: 'Sin asignar', variant: 'neutral' },
    ];
  }

  protected primaryOf(row: TemplatesWhatsappRow): TemplateCardAction {
    return this.canManage() && this.isEditable(row)
      ? { id: 'edit', label: 'Editar', icon: 'pencil' }
      : { id: 'view', label: 'Ver', icon: 'eye' };
  }

  protected menuOf(row: TemplatesWhatsappRow): TemplateCardAction[] {
    const actions: TemplateCardAction[] = [{ id: 'preview', label: 'Vista previa', icon: 'eye' }];
    if (!this.canManage()) return actions;
    actions.push({ id: 'duplicate', label: 'Duplicar', icon: 'copy' });
    if (SUBMITTABLE.includes(row.status) && row.editable_in_vendix !== false) {
      actions.push({ id: 'submit', label: 'Enviar a Meta', icon: 'send' });
    }
    if (this.isUsable(row)) {
      actions.push({ id: 'default', label: 'Marcar como predeterminada', icon: 'check-circle' });
    }
    actions.push(
      row.is_active
        ? { id: 'deactivate', label: 'Desactivar', icon: 'power' }
        : { id: 'activate', label: 'Activar', icon: 'power' },
      { id: 'delete', label: 'Eliminar', icon: 'trash-2', danger: true },
    );
    return actions;
  }

  // ------------------------------------------------------------ actions

  protected runAction(row: TemplatesWhatsappRow, id: string): void {
    switch (id) {
      case 'edit':
      case 'view':
        this.editing.set(row);
        this.editorOpen.set(true);
        return;
      case 'preview':
        return this.openPreview(row);
      case 'duplicate':
        void this.duplicate(row);
        return;
      case 'submit':
        void this.submit(row);
        return;
      case 'default':
        this.defaultDialog()?.start({ id: row.id, name: row.name });
        return;
      case 'activate':
        void this.setActive(row, true);
        return;
      case 'deactivate':
        if (row.in_use) this.deactivating.set(row);
        else void this.setActive(row, false);
        return;
      case 'delete':
        // E-W6: Meta keeps what was submitted; only never-sent drafts go.
        if (this.isDeletable(row)) {
          void this.removal()?.start({ channel: 'whatsapp', ref: row.ref, name: row.name });
        } else {
          this.undeletable.set(row);
        }
        return;
    }
  }

  protected onDeactivateOpenChange(open: boolean): void {
    if (!open) this.deactivating.set(null);
  }

  protected async confirmDeactivate(): Promise<void> {
    const row = this.deactivating();
    this.deactivating.set(null);
    if (row) await this.setActive(row, false);
  }

  protected onUndeletableOpenChange(open: boolean): void {
    if (!open) this.undeletable.set(null);
  }

  protected async confirmUndeletable(): Promise<void> {
    const row = this.undeletable();
    this.undeletable.set(null);
    if (row?.is_active) await this.setActive(row, false);
  }

  private openPreview(row: TemplatesWhatsappRow): void {
    const rejection =
      row.status === 'REJECTED'
        ? ` Rechazada por Meta: ${waTemplateRejectionLabel(row.rejection_reason) || 'sin motivo informado'}.`
        : '';
    this.previewRequest.set({
      title: row.name,
      subtitle: `${WA_TEMPLATE_STATUS_LABEL[row.status] ?? row.status} · ${this.subtitleOf(row)}`,
      load: async () => ({
        kind: 'whatsapp',
        design: row.design,
        bindings: row.variable_bindings,
        note: `Así lo verá tu cliente; las variables muestran un valor de ejemplo.${rejection}`,
      }),
    });
    this.previewOpen.set(true);
  }

  /** `whatsapp/new` and `whatsapp/:id` (the selectors' «Editar plantilla» link). */
  private openFromRoute(): void {
    const id = this.routeId();
    if (!id || this.error()) return;
    if (id === 'new') {
      if (this.canManage()) this.openNew();
      else void this.router.navigateByUrl(templatesUrl('whatsapp'), { replaceUrl: true });
      return;
    }
    const row = this.rows().find((candidate) => candidate.ref === id);
    if (row) {
      this.editing.set(row);
      this.editorOpen.set(true);
      return;
    }
    this.toast.error('No encontramos esa plantilla de WhatsApp. Puede que se haya eliminado.');
    void this.router.navigateByUrl(templatesUrl('whatsapp'), { replaceUrl: true });
  }

  /** Manual «Actualizar estados»: asks Meta, then reloads. */
  private async syncNow(): Promise<void> {
    if (this.syncing()) return;
    this.syncing.set(true);
    try {
      const result = await firstValueFrom(this.whatsapp.sync());
      this.toast.success(
        result.created + result.updated ? 'Estados actualizados.' : 'Tus plantillas ya estaban al día.',
      );
      await this.load(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.syncing.set(false);
    }
  }

  /** Timed refresh: failures stay silent, the next tick tries again. */
  private async refreshPending(): Promise<void> {
    try {
      await firstValueFrom(this.whatsapp.sync());
    } catch {
      // Not connected or Meta unavailable: reload what we have.
    }
    await this.load(true);
  }

  private async duplicate(row: TemplatesWhatsappRow): Promise<void> {
    try {
      await firstValueFrom(this.api.duplicate('whatsapp', row.ref));
      this.toast.success('Plantilla duplicada como borrador.');
      await this.load(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  private async submit(row: TemplatesWhatsappRow): Promise<void> {
    try {
      await firstValueFrom(this.whatsapp.submit(row.id));
      this.toast.success('Plantilla enviada a Meta. Queda en revisión.');
      await this.load(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  private async setActive(row: TemplatesWhatsappRow, isActive: boolean): Promise<void> {
    try {
      await firstValueFrom(this.api.setActive('whatsapp', row.ref, isActive));
      this.toast.success(isActive ? 'Plantilla activada.' : 'Plantilla desactivada.');
      await this.load(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  private isEditable(row: TemplatesWhatsappRow): boolean {
    return WA_TEMPLATE_EDITABLE_STATUSES.includes(row.status) && row.editable_in_vendix !== false;
  }

  private isDeletable(row: TemplatesWhatsappRow): boolean {
    return row.status === 'DRAFT' && !row.meta_template_id;
  }

  /** Can be assigned to a send: approved by Meta, active and without a blocker. */
  private isUsable(row: TemplatesWhatsappRow): boolean {
    return row.status === 'APPROVED' && row.is_active && !(row.send_blocker ?? row.campaign_blocker);
  }
}
