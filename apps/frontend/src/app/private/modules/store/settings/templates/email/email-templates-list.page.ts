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
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { CardComponent } from '../../../../../../shared/components/card/card.component';
import { ConfirmationModalComponent } from '../../../../../../shared/components/confirmation-modal/confirmation-modal.component';
import { EmptyStateComponent } from '../../../../../../shared/components/empty-state/empty-state.component';
import { ListSearchBarComponent } from '../../../../../../shared/components/list-search-bar/list-search-bar.component';
import { StatsComponent } from '../../../../../../shared/components/stats/stats.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import type {
  FilterConfig,
  FilterValues,
} from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import { ModuleShellActionsService } from '../../../../../../shared/components/module-tabs-shell/module-shell-actions.service';
import { templatesUrl } from '../../../../../../shared/constants/templates-module.constant';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { loadTemplateList } from '../shared/template-list-load';
import { TemplatesApiService } from '../shared/templates-api.service';
import { hashText } from '../shared/template-cache-key';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import type { TemplateEmailPreview, TemplatesEmailRow } from '../shared/templates.model';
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
import {
  TemplateThumbnailComponent,
  type TemplateThumbnailContent,
} from '../shared/template-thumbnail.component';
import { TEMPLATE_USE_KIND_LABEL, describeUseKinds } from '../shared/template-uses';
import {
  formatTemplateDate,
  injectTemplateTimezone,
  injectCanManageTemplates,
  matchesSearch,
} from '../shared/templates-ui';
import type { TemplateUseKind } from '../shared/templates.model';

/** Width of an email in the desktop preview (S6). */
const EMAIL_WIDTH_PX = 600;

/** Uses an email template can have (D7); `none` = not assigned anywhere. */
const EMAIL_USE_KINDS: TemplateUseKind[] = [
  'automatic_email',
  'order_event',
  'product',
  'campaign',
  'workflow_node',
];

const FILTERS: FilterConfig[] = [
  {
    key: 'use',
    label: 'Uso',
    type: 'select',
    placeholder: 'Todos',
    options: [
      ...EMAIL_USE_KINDS.map((kind) => ({ value: kind, label: TEMPLATE_USE_KIND_LABEL[kind] })),
      { value: 'none', label: 'Sin asignar' },
    ],
  },
  {
    key: 'status',
    label: 'Estado',
    type: 'select',
    placeholder: 'Todos',
    options: [
      { value: 'active', label: 'Activa' },
      { value: 'inactive', label: 'Inactiva' },
    ],
  },
];

/**
 * QUI-1199 (S5) · Configuración → Plantillas → Correo: the email templates
 * of the store with where they are used. Deactivating one that a flow uses
 * warns first (E-C2): that flow goes back to the standard Vendix email.
 *
 * Pagination exception (`vendix-frontend-data-display`): the API returns the
 * whole library of the store (a few dozen at most); search and filters run
 * in the browser.
 */
@Component({
  selector: 'app-email-templates-list-page',
  standalone: true,
  imports: [
    CardComponent,
    ConfirmationModalComponent,
    EmptyStateComponent,
    ListSearchBarComponent,
    StatsComponent,
    TemplateCardComponent,
    TemplateCardsSkeletonComponent,
    TemplateDefaultDialogComponent,
    TemplatePreviewModalComponent,
    TemplateRemovalComponent,
    TemplateThumbnailComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="w-full" data-testid="email-templates-list">
      <div class="stats-container sticky top-header-tabs z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Plantillas"
          [value]="rows().length"
          smallText="Diseñadas en tu tienda"
          iconName="mail"
          iconBgColor="bg-primary/10"
          iconColor="text-primary"
          [loading]="loading()"
        />
        <app-stats
          title="Activas"
          [value]="stats().active"
          smallText="Disponibles para enviar"
          iconName="check-circle"
          iconBgColor="bg-success/10"
          iconColor="text-success"
          [loading]="loading()"
        />
        <app-stats
          title="En uso"
          [value]="stats().inUse"
          smallText="Asignadas a un envío"
          iconName="send"
          iconBgColor="bg-info/10"
          iconColor="text-info"
          [loading]="loading()"
        />
        <app-stats
          title="Inactivas"
          [value]="stats().inactive"
          smallText="No se envían"
          iconName="power"
          iconBgColor="bg-surface-secondary"
          iconColor="text-text-secondary"
          [loading]="loading()"
        />
      </div>

      <app-card [responsive]="true" [padding]="false" overflow="visible">
        <app-list-search-bar
          offset="header-tabs"
          [title]="'Plantillas de correo (' + visibleRows().length + ')'"
          placeholder="Buscar por nombre o asunto..."
          [filters]="filters"
          [filterValues]="filterValues()"
          (searchChange)="search.set($event)"
          (filterChange)="filterValues.set($event)"
          (clearAllFilters)="clearFilters()"
        />

        <div class="px-2 pb-2 pt-3 md:p-4">
          @if (loading()) {
            <app-template-cards-skeleton />
          } @else if (error()) {
            <app-empty-state
              mode="error"
              icon="alert-triangle"
              title="No pudimos cargar las plantillas de correo"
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
                icon="mail"
                title="Aún no tienes plantillas de correo"
                description="Diseña correos con tu logo, imágenes y los datos de tus clientes, y úsalos en notificaciones, campañas y flujos."
                actionButtonText="Crear plantilla"
                actionButtonIcon="plus"
                [showActionButton]="canManage()"
                (actionClick)="create()"
              />
            }
          } @else {
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
              @for (row of visibleRows(); track row.id) {
                <app-template-card
                  [cardId]="row.ref"
                  [title]="row.name"
                  [subtitle]="row.subject"
                  [note]="noteOf(row)"
                  [footer]="footerOf(row)"
                  [badges]="badgesOf(row)"
                  [primaryAction]="primaryOf()"
                  [menuActions]="menuOf(row)"
                  (opened)="runAction(row, primaryOf().id)"
                  (actionClicked)="runAction(row, $event)"
                >
                  <app-template-thumbnail
                    cardThumbnail
                    fallbackIcon="mail"
                    [cacheKey]="thumbnailKey(row)"
                    [render]="thumbnailOf(row)"
                  />
                </app-template-card>
              }
            </div>
          }
        </div>
      </app-card>
    </section>

    <app-template-preview-modal [(isOpen)]="previewOpen" [request]="previewRequest()" />
    <app-template-removal (removed)="load(true)" />
    <app-template-default-dialog channel="email" (assigned)="load(true)" />

    <app-confirmation-modal
      [isOpen]="!!deactivating()"
      (isOpenChange)="onDeactivateOpenChange($event)"
      title="Desactivar plantilla"
      [message]="deactivateMessage()"
      confirmText="Desactivar"
      confirmVariant="danger"
      (confirm)="confirmDeactivate()"
    />
  `,
})
export class EmailTemplatesListPage {
  private readonly api = inject(TemplatesApiService);
  private readonly timezone = injectTemplateTimezone();
  private readonly storeSettings = inject(StoreSettingsFacade);
  /** The rendered email prints the store branding (logo, colors, name): a change must refresh the thumbnails. */
  private readonly brandingVersion = computed(() => {
    const settings = this.storeSettings.settings() as Record<string, unknown> | null;
    return hashText(JSON.stringify(settings?.['branding'] ?? null));
  });
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly shellActions = inject(ModuleShellActionsService);
  private readonly removal = viewChild(TemplateRemovalComponent);
  private readonly searchBar = viewChild(ListSearchBarComponent);
  private readonly defaultDialog = viewChild(TemplateDefaultDialogComponent);

  protected readonly canManage = injectCanManageTemplates('email');
  protected readonly filters = FILTERS;

  protected readonly rows = signal<TemplatesEmailRow[]>([]);
  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
  protected readonly search = signal('');
  protected readonly filterValues = signal<FilterValues>({});
  protected readonly previewOpen = signal(false);
  protected readonly previewRequest = signal<TemplatePreviewRequest | null>(null);
  protected readonly deactivating = signal<TemplatesEmailRow | null>(null);

  protected readonly stats = computed(() => {
    const rows = this.rows();
    const active = rows.filter((row) => row.is_active).length;
    return { active, inactive: rows.length - active, inUse: rows.filter((row) => row.in_use).length };
  });

  protected readonly filtered = computed(
    () => !!this.search().trim() || Object.values(this.filterValues()).some((value) => !!value),
  );

  protected readonly visibleRows = computed(() => {
    const term = this.search();
    const { use, status } = this.filterValues();
    return this.rows().filter((row) => {
      if (status && (row.is_active ? 'active' : 'inactive') !== status) return false;
      if (use === 'none' && row.use_kinds.length) return false;
      if (use && use !== 'none' && !row.use_kinds.includes(use as TemplateUseKind)) return false;
      return matchesSearch(term, row.name, row.subject);
    });
  });

  protected readonly deactivateMessage = computed(() => {
    const row = this.deactivating();
    if (!row) return '';
    const uses = row.active_uses === 1 ? '1 envío la usa' : `${row.active_uses} envíos la usan`;
    return `${uses}. Mientras esté inactiva, esos envíos mandarán el correo estándar de Vendix en lugar de «${row.name}».`;
  });

  constructor() {
    effect(() => {
      const canManage = this.canManage();
      untracked(() =>
        this.shellActions.set(
          canManage
            ? [{ id: 'new', label: 'Nueva plantilla', icon: 'plus', variant: 'primary', run: () => this.create() }]
            : [],
        ),
      );
    });
    inject(DestroyRef).onDestroy(() => this.shellActions.clear());
    void this.load();
  }

  async load(silent = false): Promise<void> {
    await loadTemplateList({
      silent,
      loading: this.loading,
      error: this.error,
      toast: this.toast,
      hasData: () => this.rows().length > 0,
      request: () => firstValueFrom(this.api.list('email')),
      apply: (response) => {
        this.rows.set(response.email ?? []);
      },
    });
  }

  protected clearFilters(): void {
    this.searchBar()?.clearSearch();
    this.search.set('');
    this.filterValues.set({});
  }

  protected create(): void {
    void this.router.navigateByUrl(templatesUrl('email', 'new'));
  }

  // ------------------------------------------------------------ card view

  protected noteOf(row: TemplatesEmailRow): string {
    const uses = describeUseKinds(row.use_kinds);
    return uses ? `En uso: ${uses}` : 'No está asignada a ningún envío.';
  }

  protected footerOf(row: TemplatesEmailRow): string {
    const updated = formatTemplateDate(row.updated_at, this.timezone());
    return updated ? `Actualizada ${updated}` : '';
  }

  protected badgesOf(row: TemplatesEmailRow): TemplateCardBadge[] {
    return [
      row.is_active ? { label: 'Activa', variant: 'success' } : { label: 'Inactiva', variant: 'neutral' },
      row.in_use ? { label: 'En uso', variant: 'primary' } : { label: 'Sin asignar', variant: 'neutral' },
      row.has_design ? { label: 'Diseño visual', variant: 'info' } : { label: 'HTML', variant: 'neutral' },
    ];
  }

  protected primaryOf(): TemplateCardAction {
    return this.canManage()
      ? { id: 'edit', label: 'Editar', icon: 'pencil' }
      : { id: 'preview', label: 'Vista previa', icon: 'eye' };
  }

  protected menuOf(row: TemplatesEmailRow): TemplateCardAction[] {
    const actions: TemplateCardAction[] = [];
    if (this.canManage()) actions.push({ id: 'preview', label: 'Vista previa', icon: 'eye' });
    if (!this.canManage()) return actions;
    actions.push({ id: 'duplicate', label: 'Duplicar', icon: 'copy' });
    if (row.is_active) actions.push({ id: 'default', label: 'Marcar como predeterminada', icon: 'check-circle' });
    actions.push(
      row.is_active
        ? { id: 'deactivate', label: 'Desactivar', icon: 'toggle-left' }
        : { id: 'activate', label: 'Activar', icon: 'toggle-right' },
      { id: 'delete', label: 'Eliminar', icon: 'trash-2', danger: true },
    );
    return actions;
  }

  // ------------------------------------------------------------ actions

  protected runAction(row: TemplatesEmailRow, id: string): void {
    switch (id) {
      case 'edit':
        void this.router.navigateByUrl(templatesUrl('email', row.id));
        return;
      case 'preview':
        return this.openPreview(row);
      case 'duplicate':
        void this.duplicate(row);
        return;
      case 'default':
        this.defaultDialog()?.start({ id: row.id, name: row.name });
        return;
      case 'activate':
        void this.setActive(row, true);
        return;
      case 'deactivate':
        // E-C2: switching off a template a flow sends asks first.
        if (row.active_uses > 0) this.deactivating.set(row);
        else void this.setActive(row, false);
        return;
      case 'delete':
        void this.removal()?.start({ channel: 'email', ref: row.ref, name: row.name });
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

  /** The saved template rendered by the backend with the sample data (same renderer that sends). */
  private renderEmail(row: TemplatesEmailRow): Promise<TemplateEmailPreview> {
    return firstValueFrom(this.api.emailPreview(row.id));
  }

  protected thumbnailKey(row: TemplatesEmailRow): string {
    return `email:${row.ref}:${row.updated_at}:${this.brandingVersion()}`;
  }

  protected thumbnailOf(row: TemplatesEmailRow): () => Promise<TemplateThumbnailContent> {
    return async () => ({ html: (await this.renderEmail(row)).body_html, widthPx: EMAIL_WIDTH_PX });
  }

  private openPreview(row: TemplatesEmailRow): void {
    this.previewRequest.set({
      title: row.name,
      subtitle: 'Con datos de ejemplo de tu tienda.',
      load: async () => {
        const preview = await this.renderEmail(row);
        return {
          kind: 'html',
          html: preview.body_html,
          subject: preview.subject,
          preheader: preview.preheader,
          note: 'Al enviarse, cada destinatario ve sus propios datos; si falta alguno, se muestra el valor por defecto.',
        };
      },
    });
    this.previewOpen.set(true);
  }

  private async duplicate(row: TemplatesEmailRow): Promise<void> {
    try {
      await firstValueFrom(this.api.duplicate('email', row.ref));
      this.toast.success('Plantilla duplicada.');
      await this.load(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  private async setActive(row: TemplatesEmailRow, isActive: boolean): Promise<void> {
    try {
      await firstValueFrom(this.api.setActive('email', row.ref, isActive));
      this.toast.success(isActive ? 'Plantilla activada.' : 'Plantilla desactivada.');
      await this.load(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }
}
