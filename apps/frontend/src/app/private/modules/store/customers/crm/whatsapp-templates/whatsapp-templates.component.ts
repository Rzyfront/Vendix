import { Component, DestroyRef, computed, effect, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { map } from 'rxjs/operators';
import { firstValueFrom } from 'rxjs';
import {
  CardComponent,
  ConfirmationModalComponent,
  EmptyStateComponent,
  ListSearchBarComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  ToastService,
} from '../../../../../../shared/components';
import type { StickyHeaderActionButton } from '../../../../../../shared/components';
import { ModuleShellActionsService } from '../../../../../../shared/components/module-tabs-shell/module-shell-actions.service';
import {
  TEMPLATES_MANAGE_PERMISSIONS,
  templatesUrl,
} from '../../../../../../shared/constants/templates-module.constant';
import type {
  ItemListCardConfig,
  TableAction,
  TableColumn,
} from '../../../../../../shared/components/responsive-data-view/responsive-data-view.component';
import type {
  FilterConfig,
  FilterValues,
} from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import {
  WA_TEMPLATE_CATEGORY_LABEL,
  WA_TEMPLATE_EDITABLE_STATUSES,
  WA_TEMPLATE_LANGUAGES,
  WA_TEMPLATE_STATUS_LABEL,
  WaTemplateStatus,
  waTemplateRejectionLabel,
} from '../../../../../../shared/constants/whatsapp-templates';
import { WaTemplateRow } from './whatsapp-templates.interface';
import { WhatsappTemplatesService } from './whatsapp-templates.service';
import { WhatsappTemplateEditorModalComponent } from './whatsapp-template-editor-modal.component';

/** While a template is under review the list asks Meta for its status this often. */
const SYNC_INTERVAL_MS = 60_000;

const SUBMITTABLE: WaTemplateStatus[] = ['DRAFT', 'REJECTED', 'PAUSED'];

const LANGUAGE_LABEL = new Map(WA_TEMPLATE_LANGUAGES.map((l) => [l.code, l.label]));

/**
 * Configuración → Plantillas → WhatsApp (QUI-1199; before, Clientes →
 * Plantillas WhatsApp): design, submit to Meta and follow the review of the
 * store's message templates. Reading needs `store:templates:read` or
 * `store:social_sales:read`; writing `store:templates:manage` or
 * `store:social_sales:manage` (the API enforces both). Its header buttons go
 * to the module's sticky header; `whatsapp/new` and `whatsapp/:id` open the
 * editor over the list.
 */
@Component({
  selector: 'app-whatsapp-templates',
  standalone: true,
  imports: [
    CardComponent,
    ConfirmationModalComponent,
    EmptyStateComponent,
    ListSearchBarComponent,
    ResponsiveDataViewComponent,
    StatsComponent,
    WhatsappTemplateEditorModalComponent,
  ],
  template: `
    <section class="w-full">
      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Total"
          [value]="stats().total"
          smallText="Plantillas"
          iconName="file-text"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-600"
        ></app-stats>
        <app-stats
          title="Aprobadas"
          [value]="stats().approved"
          smallText="Listas para campañas"
          iconName="check-circle"
          iconBgColor="bg-green-100"
          iconColor="text-green-600"
        ></app-stats>
        <app-stats
          title="En revisión"
          [value]="stats().pending"
          smallText="Meta las está revisando"
          iconName="clock"
          iconBgColor="bg-yellow-100"
          iconColor="text-yellow-600"
        ></app-stats>
        <app-stats
          title="Rechazadas"
          [value]="stats().rejected"
          smallText="Corrígelas y reenvíalas"
          iconName="x-circle"
          iconBgColor="bg-red-100"
          iconColor="text-red-600"
        ></app-stats>
      </div>

      <app-card [responsive]="true" [padding]="false" overflow="visible">
        <app-list-search-bar
          [title]="'Plantillas (' + visibleRows().length + ')'"
          placeholder="Buscar por nombre..."
          [filters]="filterConfigs"
          [filterValues]="filterValues()"
          (searchChange)="search.set($event)"
          (filterChange)="onFilterChange($event)"
        ></app-list-search-bar>

        @if (error()) {
          <div class="p-4">
            <app-empty-state
              icon="alert-triangle"
              title="No pudimos cargar las plantillas"
              [description]="error()"
              [showActionButton]="false"
              [showRefreshButton]="true"
              (refreshClick)="load()"
            ></app-empty-state>
          </div>
        } @else {
          <div class="px-2 pb-2 pt-3 md:p-4">
            <app-responsive-data-view
              [data]="visibleRows()"
              [columns]="columns"
              [cardConfig]="cardConfig"
              [actions]="actions"
              [loading]="loading()"
              emptyIcon="message-circle"
              emptyMessage="Aún no tienes plantillas"
              [emptyTitle]="filtered() ? 'Sin resultados' : 'Aún no tienes plantillas'"
              [emptyDescription]="
                filtered()
                  ? 'Ninguna plantilla coincide con la búsqueda o el filtro.'
                  : 'Las plantillas son los mensajes que Meta aprueba para escribir a tus clientes por WhatsApp. Crea una, envíala a revisión y úsala en tus campañas.'
              "
              emptyActionText="Nueva plantilla"
              emptyActionIcon="plus"
              [showEmptyAction]="canManage() && !filtered()"
              (emptyActionClick)="openNew()"
              (rowClick)="openEditor($event)"
            ></app-responsive-data-view>
          </div>
        }
      </app-card>

      <app-wa-template-editor-modal
        [isOpen]="editorOpen()"
        (isOpenChange)="onEditorOpenChange($event)"
        [template]="editing()"
        (saved)="load(true)"
      ></app-wa-template-editor-modal>

      <app-confirmation-modal
        [isOpen]="deleteOpen()"
        (isOpenChange)="deleteOpen.set($event)"
        title="Eliminar plantilla"
        [message]="'Se eliminará el borrador «' + (deleting()?.name ?? '') + '». Esta acción no se puede deshacer.'"
        confirmText="Eliminar"
        confirmVariant="danger"
        (confirm)="confirmDelete()"
      ></app-confirmation-modal>
    </section>
  `,
})
export class WhatsappTemplatesComponent {
  private readonly api = inject(WhatsappTemplatesService);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthFacade);
  private readonly router = inject(Router);
  private readonly shellActions = inject(ModuleShellActionsService);

  /** `whatsapp/:id` (`'new'` = blank template); absent on the list URL. */
  private readonly routeId = toSignal(
    inject(ActivatedRoute).paramMap.pipe(map((params) => params.get('id'))),
    { initialValue: null },
  );

  protected readonly canManage = computed(
    () =>
      this.auth.isOwner() ||
      TEMPLATES_MANAGE_PERMISSIONS.whatsapp.some((permission) => this.auth.hasPermission(permission)),
  );

  // Pagination exception: the API returns every template of the store (Meta caps them at 250).
  protected readonly rows = signal<WaTemplateRow[]>([]);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly syncing = signal(false);
  protected readonly search = signal('');
  protected readonly filterValues = signal<FilterValues>({});

  protected readonly editorOpen = signal(false);
  protected readonly editing = signal<WaTemplateRow | null>(null);
  protected readonly deleteOpen = signal(false);
  protected readonly deleting = signal<WaTemplateRow | null>(null);

  protected readonly statusFilter = computed(() => String(this.filterValues()['status'] ?? ''));
  protected readonly filtered = computed(() => !!this.search().trim() || !!this.statusFilter());

  protected readonly visibleRows = computed(() => {
    const term = this.search().trim().toLowerCase();
    const status = this.statusFilter();
    return this.rows().filter(
      (row) => (!status || row.status === status) && (!term || row.name.toLowerCase().includes(term)),
    );
  });

  protected readonly stats = computed(() => {
    const rows = this.rows();
    const count = (status: WaTemplateStatus) => rows.filter((r) => r.status === status).length;
    return {
      total: rows.length,
      approved: count('APPROVED'),
      pending: count('PENDING'),
      rejected: count('REJECTED'),
    };
  });

  private readonly hasPending = computed(() => this.rows().some((r) => r.status === 'PENDING'));

  protected readonly headerActions = computed<StickyHeaderActionButton[]>(() =>
    this.canManage()
      ? [
          { id: 'sync', label: 'Actualizar estados', icon: 'refresh-cw', variant: 'outline', loading: this.syncing() },
          { id: 'new', label: 'Nueva plantilla', icon: 'plus', variant: 'primary' },
        ]
      : [],
  );

  protected readonly filterConfigs: FilterConfig[] = [
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      placeholder: 'Todos',
      options: (Object.keys(WA_TEMPLATE_STATUS_LABEL) as WaTemplateStatus[]).map((status) => ({
        value: status,
        label: WA_TEMPLATE_STATUS_LABEL[status],
      })),
    },
  ];

  protected readonly columns: TableColumn[] = [
    { key: 'name', label: 'Nombre', sortable: true, priority: 1 },
    {
      key: 'category',
      label: 'Categoría',
      priority: 2,
      transform: (value) => this.categoryLabel(String(value ?? '')),
    },
    {
      key: 'language',
      label: 'Idioma',
      priority: 3,
      transform: (value) => LANGUAGE_LABEL.get(String(value ?? '')) ?? String(value ?? ''),
    },
    {
      key: 'status',
      label: 'Estado',
      align: 'center',
      priority: 1,
      badge: true,
      badgeConfig: { type: 'status' },
      transform: (value) => this.statusLabel(String(value ?? '')),
    },
    {
      key: 'metrics',
      label: 'Enviados / Entregados / Leídos / Fallidos',
      priority: 3,
      transform: (_value, item) => this.metricsOf(item as WaTemplateRow),
    },
    {
      key: 'rejection_reason',
      label: 'Motivo de Meta',
      priority: 4,
      transform: (_value, item) => this.rejectionOf(item as WaTemplateRow),
    },
    {
      key: 'send_blocker',
      label: 'Aviso',
      priority: 4,
      transform: (_value, item) => this.blockerOf(item as WaTemplateRow),
    },
  ];

  protected readonly cardConfig: ItemListCardConfig = {
    titleKey: 'name',
    subtitleTransform: (item) => {
      const row = item as WaTemplateRow;
      return `${this.categoryLabel(row.category)} · ${LANGUAGE_LABEL.get(row.language) ?? row.language}`;
    },
    noteTransform: (item) => {
      const row = item as WaTemplateRow;
      return [this.rejectionOf(row), this.metricsOf(row), this.blockerOf(row)]
        .filter(Boolean)
        .join(' · ');
    },
    avatarFallbackIcon: 'message-circle',
    badgeKey: 'status',
    badgeConfig: { type: 'status' },
    badgeTransform: (value) => this.statusLabel(String(value ?? '')),
  };

  protected readonly actions: TableAction[] = [
    {
      label: (item) => (this.isEditable(item as WaTemplateRow) && this.canManage() ? 'Editar' : 'Ver'),
      icon: (item) => (this.isEditable(item as WaTemplateRow) && this.canManage() ? 'pencil' : 'eye'),
      variant: 'primary',
      action: (item) => this.openEditor(item as WaTemplateRow),
    },
    {
      label: 'Duplicar',
      icon: 'copy',
      variant: 'secondary',
      show: () => this.canManage(),
      action: (item) => void this.duplicate(item as WaTemplateRow),
    },
    {
      label: 'Enviar a Meta',
      icon: 'send',
      variant: 'success',
      show: (item) =>
        this.canManage() &&
        SUBMITTABLE.includes((item as WaTemplateRow).status) &&
        (item as WaTemplateRow).editable_in_vendix !== false,
      action: (item) => void this.submit(item as WaTemplateRow),
    },
    {
      label: 'Eliminar',
      icon: 'trash-2',
      variant: 'danger',
      show: (item) => this.canManage() && this.isDeletable(item as WaTemplateRow),
      action: (item) => this.askDelete(item as WaTemplateRow),
    },
  ];

  constructor() {
    // The module shell owns the sticky header: publish the buttons there.
    effect(() => {
      this.shellActions.set(
        this.headerActions().map((action) => ({ ...action, run: () => this.onHeaderAction(action.id) })),
      );
    });
    inject(DestroyRef).onDestroy(() => this.shellActions.clear());
    void this.load().then(() => this.openFromRoute());
    // Poll Meta every minute while any template is under review; the effect
    // re-runs only when "has pending" flips, and its cleanup stops the timer
    // (also when the page is destroyed).
    effect((onCleanup) => {
      if (!this.hasPending()) return;
      const timer = setInterval(() => void this.refreshPending(), SYNC_INTERVAL_MS);
      onCleanup(() => clearInterval(timer));
    });
  }

  protected onHeaderAction(id: string): void {
    if (id === 'new') this.openNew();
    if (id === 'sync') void this.syncNow();
  }

  protected onFilterChange(values: FilterValues): void {
    this.filterValues.set(values);
  }

  protected openNew(): void {
    this.editing.set(null);
    this.editorOpen.set(true);
  }

  protected openEditor(row: WaTemplateRow): void {
    this.editing.set(row);
    this.editorOpen.set(true);
  }

  /** Closing the editor opened by URL goes back to the list URL. */
  protected onEditorOpenChange(open: boolean): void {
    this.editorOpen.set(open);
    if (!open && this.routeId()) {
      void this.router.navigateByUrl(templatesUrl('whatsapp'), { replaceUrl: true });
    }
  }

  /** `whatsapp/new` and `whatsapp/:id` (selectors' «Editar plantilla» link). */
  private openFromRoute(): void {
    const id = this.routeId();
    if (!id || this.error()) return;
    if (id === 'new') {
      if (this.canManage()) this.openNew();
      else void this.router.navigateByUrl(templatesUrl('whatsapp'), { replaceUrl: true });
      return;
    }
    const row = this.rows().find((candidate) => String(candidate.id) === id);
    if (row) {
      this.openEditor(row);
      return;
    }
    this.toast.error('No encontramos esa plantilla de WhatsApp. Puede que se haya eliminado.');
    void this.router.navigateByUrl(templatesUrl('whatsapp'), { replaceUrl: true });
  }

  protected askDelete(row: WaTemplateRow): void {
    this.deleting.set(row);
    this.deleteOpen.set(true);
  }

  async load(silent = false): Promise<void> {
    if (!silent) this.loading.set(true);
    this.error.set(null);
    try {
      this.rows.set(await firstValueFrom(this.api.list()));
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.loading.set(false);
    }
  }

  /** Manual «Actualizar estados»: asks Meta, then reloads. */
  protected async syncNow(): Promise<void> {
    if (this.syncing()) return;
    this.syncing.set(true);
    try {
      const result = await firstValueFrom(this.api.sync());
      const changed = result.created + result.updated;
      this.toast.success(changed ? 'Estados actualizados' : 'Tus plantillas ya estaban al día');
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
      await firstValueFrom(this.api.sync());
    } catch {
      // Not connected or Meta unavailable: reload what we have.
    }
    await this.load(true);
  }

  private async duplicate(row: WaTemplateRow): Promise<void> {
    try {
      await firstValueFrom(this.api.duplicate(row.id));
      this.toast.success('Plantilla duplicada como borrador');
      await this.load(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  private async submit(row: WaTemplateRow): Promise<void> {
    try {
      await firstValueFrom(this.api.submit(row.id));
      this.toast.success('Plantilla enviada a Meta. Queda en revisión.');
      await this.load(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  protected async confirmDelete(): Promise<void> {
    const row = this.deleting();
    if (!row) return;
    try {
      await firstValueFrom(this.api.remove(row.id));
      this.toast.success('Borrador eliminado');
      await this.load(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  private isEditable(row: WaTemplateRow): boolean {
    return WA_TEMPLATE_EDITABLE_STATUSES.includes(row.status) && row.editable_in_vendix !== false;
  }

  private isDeletable(row: WaTemplateRow): boolean {
    return row.status === 'DRAFT' && !row.meta_template_id;
  }

  private rejectionOf(row: WaTemplateRow | undefined): string {
    if (row?.status !== 'REJECTED') return '';
    return waTemplateRejectionLabel(row.rejection_reason) || 'Sin motivo informado';
  }

  private metricsOf(row: WaTemplateRow | undefined): string {
    const m = row?.metrics;
    if (!m || m.sent + m.delivered + m.read + m.failed === 0) return '';
    return `Enviados ${m.sent} · Entregados ${m.delivered} · Leídos ${m.read} · Fallidos ${m.failed}`;
  }

  private blockerOf(row: WaTemplateRow | undefined): string {
    const blocker = row?.send_blocker ?? row?.campaign_blocker;
    return blocker ? `Sin envío automático: ${blocker}` : '';
  }

  private statusLabel(status: string): string {
    return WA_TEMPLATE_STATUS_LABEL[status as WaTemplateStatus] ?? status;
  }

  private categoryLabel(category: string): string {
    return (WA_TEMPLATE_CATEGORY_LABEL as Record<string, string>)[category] ?? category;
  }
}
