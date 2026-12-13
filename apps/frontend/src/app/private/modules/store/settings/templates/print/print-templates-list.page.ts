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
import { Router, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { CardComponent } from '../../../../../../shared/components/card/card.component';
import { ConfirmationModalComponent } from '../../../../../../shared/components/confirmation-modal/confirmation-modal.component';
import { DirectPrintGuideModalComponent } from '../../../../../../shared/components/direct-print-guide/direct-print-guide-modal.component';
import { EmptyStateComponent } from '../../../../../../shared/components/empty-state/empty-state.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ListSearchBarComponent } from '../../../../../../shared/components/list-search-bar/list-search-bar.component';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { SelectorComponent } from '../../../../../../shared/components/selector/selector.component';
import { StatsComponent } from '../../../../../../shared/components/stats/stats.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import type {
  DropdownAction,
  FilterConfig,
  FilterValues,
} from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import { ModuleShellActionsService } from '../../../../../../shared/components/module-tabs-shell/module-shell-actions.service';
import { PrintGatewayClientService } from '../../../../../../shared/services/print/print-gateway-client.service';
import { MmToPxService } from '../../../../../../shared/services/print/mm-to-px.service';
import { printTemplateEditorUrl } from '../../../../../../shared/constants/templates-module.constant';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import type { PrintFormatType } from '../../../../../../core/models/print-formats.model';
import { PrintFormatsFacade } from '../../print-formats/services/print-formats.facade';
import { loadTemplateList } from '../shared/template-list-load';
import { TemplatesApiService } from '../shared/templates-api.service';
import { hashText } from '../shared/template-cache-key';
import type { TemplatesPrintFormatRow, TemplatesPrintTemplateRow } from '../shared/templates.model';
import {
  TemplateCardComponent,
  type TemplateCardAction,
  type TemplateCardBadge,
} from '../shared/template-card.component';
import { TemplateCardsSkeletonComponent } from '../shared/template-cards-skeleton.component';
import {
  TemplatePreviewModalComponent,
  type TemplatePreviewRequest,
} from '../shared/template-preview-modal.component';
import { TemplateRemovalComponent } from '../shared/template-removal.component';
import {
  TemplateThumbnailComponent,
  type TemplateThumbnailContent,
} from '../shared/template-thumbnail.component';
import { describeUseKinds } from '../shared/template-uses';
import {
  formatTemplateDate,
  injectTemplateTimezone,
  injectCanManageTemplates,
  matchesSearch,
} from '../shared/templates-ui';

type PrintCard =
  | { kind: 'format'; ref: string; row: TemplatesPrintFormatRow }
  | { kind: 'template'; ref: string; row: TemplatesPrintTemplateRow };

/** A switch-off that waits for confirmation. */
type PendingOff =
  | { kind: 'deactivate'; format: TemplatesPrintFormatRow }
  | { kind: 'gateway'; format: TemplatesPrintFormatRow }
  | { kind: 'bulk-gateway'; formats: TemplatesPrintFormatRow[] };

type Origin = 'factory' | 'custom' | 'organization';

const STATUS_FILTER: FilterConfig = {
  key: 'status',
  label: 'Estado',
  type: 'select',
  placeholder: 'Todos',
  options: [
    { value: 'active', label: 'Activos o en uso' },
    { value: 'inactive', label: 'Inactivos o sin asignar' },
  ],
};

const ORIGIN_FILTER: FilterConfig = {
  key: 'origin',
  label: 'Origen',
  type: 'select',
  placeholder: 'Todos',
  options: [
    { value: 'factory', label: 'De fábrica' },
    { value: 'custom', label: 'Personalizado' },
    { value: 'organization', label: 'De la organización' },
  ],
};

/** Store settings that change what a rendered document prints (logo, legal and fiscal data). */
const PRINT_CONFIG_KEYS = ['branding', 'receipts', 'general', 'fiscal', 'fiscal_data'] as const;

/** D17: why a format is listed but not edited here. */
const AVAILABILITY_NOTE: Record<TemplatesPrintFormatRow['availability'], string> = {
  editable: '',
  not_editable_here:
    'Este documento se imprime desde su propio módulo; cambiar esta plantilla no cambia lo que sale impreso.',
  no_current_use: 'Ningún documento de la tienda imprime este formato todavía.',
};

/** Subtitle of the preview of a format, by what the store really prints with it. */
const PREVIEW_SUBTITLE: Record<TemplatesPrintFormatRow['availability'], string> = {
  editable: 'Así se imprime hoy, con datos de ejemplo de tu tienda.',
  not_editable_here: 'Ejemplo del documento con datos de muestra. Sale impreso desde su propio módulo, no con esta plantilla.',
  no_current_use: 'Ejemplo con datos de muestra. Ningún documento de la tienda imprime este formato todavía.',
};

/** Module that prints each format the editor does not drive (D17). */
const FORMAT_MODULE_ROUTE: Partial<Record<string, string>> = {
  dispatch_route: '/admin/orders/rutas',
  withholding_practiced: '/admin/accounting/taxes/withholding/certificates',
  withholding_suffered: '/admin/accounting/taxes/withholding/received-certificates',
  withholding_employee_certificate: '/admin/accounting/taxes/withholding/certificates',
};

/**
 * QUI-1199 (S5) · Configuración → Plantillas → Formatos de impresión. One
 * card per format the store prints (17) and per template saved in the
 * library (of the organization or of the store). «Editar» opens the editor
 * of its own route (`print/:formatType`, `print/library/:id`, P9).
 *
 * Pagination exception (`vendix-frontend-data-display`): the formats are a
 * fixed catalog and the library is small; the search and filters run in the
 * browser over the whole list.
 */
@Component({
  selector: 'app-print-templates-list-page',
  standalone: true,
  imports: [
    ButtonComponent,
    CardComponent,
    ConfirmationModalComponent,
    DirectPrintGuideModalComponent,
    EmptyStateComponent,
    IconComponent,
    ListSearchBarComponent,
    ModalComponent,
    RouterLink,
    SelectorComponent,
    StatsComponent,
    TemplateCardComponent,
    TemplateCardsSkeletonComponent,
    TemplatePreviewModalComponent,
    TemplateRemovalComponent,
    TemplateThumbnailComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="w-full" data-testid="print-templates-list">
      <div class="stats-container sticky top-header-tabs z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Formatos"
          [value]="formats().length"
          smallText="Documentos que imprime la tienda"
          iconName="printer"
          iconBgColor="bg-primary/10"
          iconColor="text-primary"
          [loading]="loading()"
        />
        <app-stats
          title="Activos"
          [value]="stats().active"
          smallText="Se imprimen al usarlos"
          iconName="check-circle"
          iconBgColor="bg-success/10"
          iconColor="text-success"
          [loading]="loading()"
        />
        <app-stats
          title="Personalizados"
          [value]="stats().customized"
          smallText="Con cambios de la tienda"
          iconName="palette"
          iconBgColor="bg-info/10"
          iconColor="text-info"
          [loading]="loading()"
        />
        <app-stats
          title="Plantillas guardadas"
          [value]="templates().length"
          smallText="De la tienda y la organización"
          iconName="layout-template"
          iconBgColor="bg-primary/10"
          iconColor="text-primary"
          [loading]="loading()"
        />
      </div>

      <app-card [responsive]="true" [padding]="false" overflow="visible">
        <app-list-search-bar
          offset="header-tabs"
          [title]="'Formatos y plantillas (' + visibleCards().length + ')'"
          placeholder="Buscar por nombre o documento..."
          [filters]="filterConfigs()"
          [filterValues]="filterValues()"
          [actions]="bulkActions()"
          (searchChange)="search.set($event)"
          (filterChange)="filterValues.set($event)"
          (clearAllFilters)="clearFilters()"
          (actionClick)="runBulkAction($event)"
        />

        <div class="px-2 pb-2 pt-3 md:p-4">
          @if (showDocumentsHint()) {
            <p class="mb-3 flex items-center gap-2 rounded-xl bg-surface-secondary px-3 py-2 text-xs text-text-secondary">
              <app-icon name="info" [size]="14" />
              ¿Buscas las plantillas de documentos de Flujos (contratos, constancias)?
              <a routerLink="/admin/documents/templates" class="font-semibold text-primary hover:underline">
                Ir a Plantillas de documentos
              </a>
            </p>
          }

          @if (loading()) {
            <app-template-cards-skeleton />
          } @else if (error()) {
            <app-empty-state
              mode="error"
              icon="alert-triangle"
              title="No pudimos cargar las plantillas de impresión"
              [description]="error()"
              [showActionButton]="false"
              (retry)="load()"
            />
          } @else if (!visibleCards().length) {
            @if (filtered()) {
              <app-empty-state
                mode="filtered"
                icon="search-x"
                title="Sin resultados"
                description="Ningún formato ni plantilla coincide con la búsqueda o los filtros."
                [showActionButton]="false"
                (clearFilters)="clearFilters()"
              />
            } @else {
              <app-empty-state
                icon="printer"
                title="Aún no hay formatos de impresión"
                description="Los formatos aparecen cuando la tienda tiene documentos para imprimir. Recarga para intentarlo de nuevo."
                [showActionButton]="false"
                [showRefreshButton]="true"
                (refreshClick)="load()"
              />
            }
          } @else {
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
              @for (card of visibleCards(); track card.ref) {
                <app-template-card
                  [cardId]="card.ref"
                  [title]="card.row.name"
                  [subtitle]="subtitleOf(card)"
                  [note]="noteOf(card)"
                  [footer]="footerOf(card)"
                  [badges]="badgesOf(card)"
                  [primaryAction]="primaryOf(card)"
                  [menuActions]="menuOf(card)"
                  (opened)="runAction(card, primaryOf(card).id)"
                  (actionClicked)="runAction(card, $event)"
                >
                  <app-template-thumbnail
                    cardThumbnail
                    fallbackIcon="printer"
                    [cacheKey]="thumbnailKey(card)"
                    [render]="thumbnailOf(card)"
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

    <app-confirmation-modal
      [isOpen]="!!pendingOff()"
      (isOpenChange)="onPendingOffOpenChange($event)"
      [title]="pendingOffTitle()"
      [message]="pendingOffMessage()"
      [confirmText]="pendingOffConfirmText()"
      confirmVariant="danger"
      (confirm)="confirmPendingOff()"
    />

    <app-confirmation-modal
      [isOpen]="!!assigning()"
      (isOpenChange)="onAssignOpenChange($event)"
      title="Usar esta plantilla"
      [message]="assignMessage()"
      confirmText="Usar plantilla"
      (confirm)="confirmAssign()"
    />

    <app-modal
      [isOpen]="createOpen()"
      (isOpenChange)="createOpen.set($event)"
      title="Nueva plantilla de impresión"
      subtitle="Parte de lo que hoy imprime un documento y guárdala como plantilla de la tienda."
      size="sm"
    >
      <app-selector
        label="Documento"
        placeholder="Elige el documento"
        [options]="createOptions()"
        [value]="createFormat()"
        [searchable]="true"
        (valueChange)="onCreateFormatChange($event)"
      />
      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="outline" (clicked)="createOpen.set(false)">Cancelar</app-button>
        <app-button [disabled]="!createFormat()" [loading]="creating()" (clicked)="confirmCreate()">
          Crear plantilla
        </app-button>
      </div>
    </app-modal>

    @if (directPrintGuideOpen()) {
      <app-direct-print-guide-modal [(isOpen)]="directPrintGuideOpen" />
    }
  `,
})
export class PrintTemplatesListPage {
  protected readonly facade = inject(PrintFormatsFacade);
  private readonly router = inject(Router);
  private readonly mmToPx = inject(MmToPxService);
  private readonly api = inject(TemplatesApiService);
  private readonly printClient = inject(PrintGatewayClientService);
  private readonly toast = inject(ToastService);
  private readonly shellActions = inject(ModuleShellActionsService);
  private readonly menuFilter = inject(MenuFilterService);
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly timezone = injectTemplateTimezone();

  /** Version of the store print config (branding, receipts, fiscal data) from data already loaded. */
  private readonly printConfigVersion = computed(() => {
    const settings = this.storeSettings.settings() as Record<string, unknown> | null;
    if (!settings) return '0';
    const picked = PRINT_CONFIG_KEYS.map((key) => settings[key] ?? null);
    return hashText(JSON.stringify(picked));
  });
  private readonly removal = viewChild(TemplateRemovalComponent);
  private readonly searchBar = viewChild(ListSearchBarComponent);

  protected readonly canManage = injectCanManageTemplates('print');

  protected readonly formats = signal<TemplatesPrintFormatRow[]>([]);
  protected readonly templates = signal<TemplatesPrintTemplateRow[]>([]);
  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
  protected readonly search = signal('');
  protected readonly filterValues = signal<FilterValues>({});

  protected readonly previewOpen = signal(false);
  protected readonly previewRequest = signal<TemplatePreviewRequest | null>(null);
  protected readonly assigning = signal<TemplatesPrintTemplateRow | null>(null);
  /** A switch-off waiting for the person to confirm: it changes what the cash register prints. */
  protected readonly pendingOff = signal<PendingOff | null>(null);
  protected readonly createOpen = signal(false);
  protected readonly createFormat = signal<PrintFormatType | null>(null);
  protected readonly creating = signal(false);
  protected readonly directPrintGuideOpen = signal(false);
  protected readonly bulkBusy = signal(false);

  protected readonly pendingOffTitle = computed(() => {
    const pending = this.pendingOff();
    return pending?.kind === 'deactivate' ? 'Desactivar formato' : 'Desactivar Print Gateway';
  });

  protected readonly pendingOffConfirmText = computed(() =>
    this.pendingOff()?.kind === 'deactivate' ? 'Desactivar' : 'Desactivar Print Gateway',
  );

  protected readonly pendingOffMessage = computed(() => {
    const pending = this.pendingOff();
    if (!pending) return '';
    switch (pending.kind) {
      case 'deactivate':
        return pending.format.format_type.startsWith('pos_')
          ? `La caja dejará de imprimir con «${pending.format.name}». Puedes volver a activarlo cuando quieras.`
          : `Los documentos de tipo «${pending.format.name}» dejarán de imprimirse con este formato. Puedes volver a activarlo cuando quieras.`;
      case 'gateway':
        return `«${pending.format.name}» dejará de imprimir con el Print Gateway y volverá al emisor estándar, también en la caja.`;
      case 'bulk-gateway':
        return pending.formats.length === 1
          ? `«${pending.formats[0].name}» dejará de imprimir con el Print Gateway y volverá al emisor estándar.`
          : `${pending.formats.length} formatos de la lista dejarán de imprimir con el Print Gateway y volverán al emisor estándar, la caja incluida.`;
    }
  });

  protected readonly stats = computed(() => ({
    active: this.formats().filter((format) => format.is_active).length,
    customized: this.formats().filter((format) => format.is_customized).length,
  }));

  /** «Uso» = the business area of the document (the format category). */
  protected readonly filterConfigs = computed<FilterConfig[]>(() => {
    const categories = [...new Set(this.formats().map((format) => format.category))].sort((a, b) =>
      a.localeCompare(b, 'es'),
    );
    return [
      {
        key: 'use',
        label: 'Uso',
        type: 'select',
        placeholder: 'Todos',
        options: categories.map((category) => ({ value: category, label: category })),
      },
      STATUS_FILTER,
      ORIGIN_FILTER,
    ];
  });

  private readonly cards = computed<PrintCard[]>(() => [
    ...this.formats().map((row) => ({ kind: 'format' as const, ref: row.ref, row })),
    ...this.templates().map((row) => ({ kind: 'template' as const, ref: row.ref, row })),
  ]);

  protected readonly filtered = computed(
    () => !!this.search().trim() || Object.values(this.filterValues()).some((value) => !!value),
  );

  protected readonly visibleCards = computed(() => {
    const term = this.search();
    const { use, status, origin } = this.filterValues();
    return this.cards().filter((card) => {
      const category = card.kind === 'format' ? card.row.category : this.categoryOf(card.row.format_type);
      if (use && category !== use) return false;
      if (status && (this.isLive(card) ? 'active' : 'inactive') !== status) return false;
      if (origin && this.originOf(card) !== origin) return false;
      return card.kind === 'format'
        ? matchesSearch(term, card.row.name, card.row.category, card.row.template_name)
        : matchesSearch(term, card.row.name, card.row.description, card.row.format_name);
    });
  });

  /** Formats in the list whose Print Gateway can be switched (bulk action). */
  private readonly gatewayTargets = computed(() =>
    this.visibleCards().flatMap((card) => (card.kind === 'format' && !card.row.always_active ? [card.row] : [])),
  );

  /** The old hub switched the gateway of a whole category; now it is «the formats listed». */
  protected readonly bulkActions = computed<DropdownAction[]>(() => {
    if (!this.canManage()) return [];
    const targets = this.gatewayTargets();
    return [
      {
        label: 'Activar Print Gateway en la lista',
        icon: 'zap',
        action: 'gateway-on',
        disabled: this.bulkBusy() || !targets.some((format) => !format.gateway_enabled),
      },
      {
        label: 'Desactivar Print Gateway en la lista',
        icon: 'zap-off',
        action: 'gateway-off',
        disabled: this.bulkBusy() || !targets.some((format) => format.gateway_enabled),
      },
    ];
  });

  protected readonly createOptions = computed(() =>
    this.formats()
      .filter((format) => format.availability !== 'not_editable_here')
      .map((format) => ({ value: format.format_type, label: format.name, description: format.category })),
  );

  protected readonly assignMessage = computed(() => {
    const template = this.assigning();
    if (!template) return '';
    return `«${template.name}» pasará a ser lo que la tienda imprime en ${template.format_name}. Lo que tenía ese formato queda guardado en su historial y puedes restaurarlo.`;
  });

  protected readonly showDocumentsHint = computed(
    () =>
      this.menuFilter.isPanelPathVisible([['documents'], ['documents_templates']]) &&
      this.menuFilter.diagnose({ label: '', icon: '', permissionAnyOf: ['store:documents:read'] }).visible,
  );

  constructor() {
    // The module shell owns the sticky header: publish the buttons there.
    effect(() => {
      const canManage = this.canManage();
      untracked(() =>
        this.shellActions.set([
          {
            id: 'direct-print',
            label: 'Imprimir sin diálogo',
            icon: 'monitor',
            variant: 'outline',
            run: () => this.directPrintGuideOpen.set(true),
          },
          ...(canManage
            ? [
                {
                  id: 'new',
                  label: 'Nueva plantilla',
                  icon: 'plus',
                  variant: 'primary' as const,
                  run: () => this.openCreate(),
                },
              ]
            : []),
        ]),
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
      hasData: () => this.templates().length > 0 || this.formats().length > 0,
      request: () => firstValueFrom(this.api.list('print')),
      apply: (response) => {
        this.formats.set(response.print?.formats ?? []);
        this.templates.set(response.print?.templates ?? []);
      },
    });
  }

  protected clearFilters(): void {
    this.searchBar()?.clearSearch();
    this.search.set('');
    this.filterValues.set({});
  }

  protected async runBulkAction(action: string): Promise<void> {
    if ((action !== 'gateway-on' && action !== 'gateway-off') || this.bulkBusy()) return;
    if (action === 'gateway-off') {
      // Turning it off changes what every listed format prints: confirm first.
      const formats = this.gatewayTargets().filter((format) => format.gateway_enabled);
      if (formats.length > 0) this.pendingOff.set({ kind: 'bulk-gateway', formats });
      return;
    }
    await this.applyBulkGateway(true);
  }

  private async applyBulkGateway(enable: boolean): Promise<void> {
    if (this.bulkBusy()) return;
    this.bulkBusy.set(true);
    try {
      await this.facade.bulkToggleGateway(this.gatewayTargets(), enable);
      await this.load(true);
    } finally {
      this.bulkBusy.set(false);
    }
  }

  // ------------------------------------------------------------ card view

  protected subtitleOf(card: PrintCard): string {
    return card.kind === 'format'
      ? `${card.row.category} · ${card.row.template_name}`
      : `${card.row.format_name} · ${card.row.origin === 'store' ? 'De la tienda' : 'De la organización'}`;
  }

  protected noteOf(card: PrintCard): string {
    if (card.kind === 'format') return AVAILABILITY_NOTE[card.row.availability];
    const uses = describeUseKinds(card.row.use_kinds);
    return [card.row.description, uses && `En uso: ${uses}`].filter(Boolean).join(' · ');
  }

  protected footerOf(card: PrintCard): string {
    if (card.kind === 'format') {
      const updated = formatTemplateDate(card.row.updated_at, this.timezone());
      return updated ? `Actualizado ${updated}` : 'Sin cambios de la tienda';
    }
    const updated = formatTemplateDate(card.row.updated_at, this.timezone());
    return [card.row.author && `Por ${card.row.author}`, updated].filter(Boolean).join(' · ');
  }

  protected badgesOf(card: PrintCard): TemplateCardBadge[] {
    if (card.kind === 'template') {
      const row = card.row;
      return [
        row.in_use ? { label: 'En uso', variant: 'success' } : { label: 'Sin asignar', variant: 'neutral' },
        row.origin === 'store'
          ? { label: 'De la tienda', variant: 'primary' }
          : { label: 'De la organización', variant: 'neutral' },
        ...(row.origin === 'organization' && row.is_shared
          ? [{ label: 'Compartida', variant: 'info' as const }]
          : []),
      ];
    }
    const row = card.row;
    const badges: TemplateCardBadge[] = [
      row.always_active
        ? { label: 'Siempre activo', variant: 'success' }
        : row.is_active
          ? { label: 'Activo', variant: 'success' }
          : { label: 'Inactivo', variant: 'neutral' },
      row.is_customized
        ? { label: 'Personalizado', variant: 'primary' }
        : { label: 'De fábrica', variant: 'neutral' },
    ];
    if (row.availability === 'not_editable_here') badges.push({ label: 'No editable aquí', variant: 'warning' });
    if (row.availability === 'no_current_use') badges.push({ label: 'Sin uso actual', variant: 'neutral' });
    if (row.gateway_enabled) badges.push({ label: 'Print Gateway', variant: 'info' });
    return badges;
  }

  protected primaryOf(card: PrintCard): TemplateCardAction {
    const editable =
      card.kind === 'format' ? card.row.availability !== 'not_editable_here' : card.row.editable;
    if (this.canManage() && editable) {
      return { id: 'edit', label: 'Editar', icon: 'pencil' };
    }
    return { id: 'preview', label: 'Vista previa', icon: 'eye' };
  }

  protected menuOf(card: PrintCard): TemplateCardAction[] {
    const actions: TemplateCardAction[] = [];
    if (this.primaryOf(card).id !== 'preview') actions.push({ id: 'preview', label: 'Vista previa', icon: 'eye' });
    if (card.kind === 'format' && card.row.availability === 'not_editable_here' && FORMAT_MODULE_ROUTE[card.row.format_type]) {
      actions.push({ id: 'module', label: 'Ir al módulo', icon: 'external-link' });
    }
    if (!this.canManage()) return actions;

    if (card.kind === 'format') {
      const row = card.row;
      if (row.availability !== 'not_editable_here') {
        actions.push({ id: 'duplicate', label: 'Guardar como plantilla', icon: 'copy' });
      }
      if (!row.always_active) {
        actions.push(
          row.is_active
            ? { id: 'deactivate', label: 'Desactivar', icon: 'toggle-left' }
            : { id: 'activate', label: 'Activar', icon: 'toggle-right' },
          row.gateway_enabled
            ? { id: 'gateway', label: 'Usar el emisor estándar', icon: 'zap-off' }
            : { id: 'gateway', label: 'Usar Print Gateway', icon: 'zap' },
        );
      }
      return actions;
    }

    actions.push(
      { id: 'assign', label: 'Usar en el formato', icon: 'check-circle' },
      { id: 'duplicate', label: 'Duplicar en la tienda', icon: 'copy' },
    );
    if (card.row.editable) actions.push({ id: 'delete', label: 'Eliminar', icon: 'trash-2', danger: true });
    return actions;
  }

  // ------------------------------------------------------------ actions

  protected runAction(card: PrintCard, id: string): void {
    switch (id) {
      case 'edit':
        void this.router.navigateByUrl(printTemplateEditorUrl(card.ref));
        return;
      case 'preview':
        return this.openPreview(card);
      case 'module': {
        const route = card.kind === 'format' ? FORMAT_MODULE_ROUTE[card.row.format_type] : undefined;
        if (route) void this.router.navigateByUrl(route);
        return;
      }
      case 'duplicate':
        void this.duplicate(card);
        return;
      case 'activate':
        void this.setActive(card, true);
        return;
      case 'deactivate':
        if (card.kind === 'format') this.pendingOff.set({ kind: 'deactivate', format: card.row });
        else void this.setActive(card, false);
        return;
      case 'gateway':
        if (card.kind !== 'format') return;
        if (card.row.gateway_enabled) this.pendingOff.set({ kind: 'gateway', format: card.row });
        else void this.toggleGateway(card.row);
        return;
      case 'assign':
        if (card.kind === 'template') this.assigning.set(card.row);
        return;
      case 'delete':
        if (card.kind === 'template') {
          void this.removal()?.start({ channel: 'print', ref: card.ref, name: card.row.name });
        }
        return;
    }
  }

  /** What the format prints, or would print with this template: the backend render. */
  private async renderPrint(card: PrintCard): Promise<{ html: string; widthMm: number }> {
    const templateId = card.kind === 'template' ? card.row.id : undefined;
    const preview = await firstValueFrom(
      this.printClient.previewFormat(card.row.format_type, undefined, undefined, undefined, templateId),
    );
    return { html: preview.html, widthMm: preview.width_mm };
  }

  /**
   * Cache key of a thumbnail: the template's own version plus a fingerprint of
   * the store data every render prints (logo, fiscal data), so changing them
   * refreshes the thumbnails of the session and a null `updated_at` (a factory
   * format) does not freeze them.
   */
  protected thumbnailKey(card: PrintCard): string {
    return `print:${card.ref}:${card.row.updated_at ?? 'sin-version'}:${this.printConfigVersion()}`;
  }

  protected thumbnailOf(card: PrintCard): () => Promise<TemplateThumbnailContent> {
    return async () => {
      const { html, widthMm } = await this.renderPrint(card);
      return { html, widthPx: this.mmToPx.mmToPx(widthMm) };
    };
  }

  private openPreview(card: PrintCard): void {
    this.previewRequest.set({
      title: card.row.name,
      subtitle:
        card.kind === 'format'
          ? PREVIEW_SUBTITLE[card.row.availability]
          : `Así se imprimiría ${card.row.format_name} con esta plantilla.`,
      load: async () => ({
        kind: 'html',
        ...(await this.renderPrint(card)),
        note: 'Vista previa con el mismo motor que imprime; los datos son de ejemplo.',
      }),
    });
    this.previewOpen.set(true);
  }

  private async duplicate(card: PrintCard): Promise<void> {
    try {
      await firstValueFrom(this.api.duplicate('print', card.ref));
      this.toast.success('Plantilla guardada en la tienda.');
      await this.load(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  protected onPendingOffOpenChange(open: boolean): void {
    if (!open) this.pendingOff.set(null);
  }

  protected async confirmPendingOff(): Promise<void> {
    const pending = this.pendingOff();
    this.pendingOff.set(null);
    if (!pending) return;
    switch (pending.kind) {
      case 'deactivate':
        await this.setActive({ kind: 'format', ref: pending.format.format_type, row: pending.format }, false);
        return;
      case 'gateway':
        await this.toggleGateway(pending.format);
        return;
      case 'bulk-gateway':
        await this.applyBulkGateway(false);
        return;
    }
  }

  private async toggleGateway(row: TemplatesPrintFormatRow): Promise<void> {
    await this.facade.toggleGateway(row.format_type, row.gateway_enabled);
    await this.load(true);
  }

  private async setActive(card: PrintCard, isActive: boolean): Promise<void> {
    try {
      await firstValueFrom(this.api.setActive('print', card.ref, isActive));
      this.toast.success(isActive ? 'Formato activado.' : 'Formato desactivado.');
      await this.load(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  protected async confirmAssign(): Promise<void> {
    const template = this.assigning();
    if (!template) return;
    this.assigning.set(null);
    try {
      await firstValueFrom(this.printClient.cloneLibraryTemplate(template.id));
      this.toast.success(`Ahora ${template.format_name} usa «${template.name}».`);
      await this.load(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  protected onAssignOpenChange(open: boolean): void {
    if (!open) this.assigning.set(null);
  }

  protected onCreateFormatChange(value: string | number | null): void {
    const format = this.formats().find((row) => row.format_type === value);
    this.createFormat.set(format?.format_type ?? null);
  }

  private openCreate(): void {
    this.createFormat.set(null);
    this.createOpen.set(true);
  }

  protected async confirmCreate(): Promise<void> {
    const formatType = this.createFormat();
    if (!formatType || this.creating()) return;
    this.creating.set(true);
    try {
      const copy = await firstValueFrom(this.api.duplicate('print', formatType));
      this.toast.success('Plantilla creada en la tienda a partir de lo que imprime ese documento.');
      this.createOpen.set(false);
      await this.router.navigateByUrl(printTemplateEditorUrl(`lib:${copy.id}`));
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.creating.set(false);
    }
  }

  // ------------------------------------------------------------ helpers

  private isLive(card: PrintCard): boolean {
    return card.kind === 'format' ? card.row.is_active : card.row.in_use;
  }

  private originOf(card: PrintCard): Origin {
    if (card.kind === 'template') return card.row.origin === 'organization' ? 'organization' : 'custom';
    return card.row.is_customized ? 'custom' : 'factory';
  }

  private categoryOf(formatType: PrintFormatType): string {
    return this.formats().find((format) => format.format_type === formatType)?.category ?? '';
  }
}
