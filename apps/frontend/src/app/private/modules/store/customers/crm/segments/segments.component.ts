import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import {
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  ConfirmationModalComponent,
  DropdownComponent,
  EmptyStateComponent,
  IconComponent,
  InputsearchComponent,
  SpinnerComponent,
  StickyHeaderComponent,
  ToastService,
  TooltipComponent,
} from '../../../../../../shared/components';
import type { StickyHeaderActionButton, StickyHeaderTab } from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CrmCampaign, CrmSegment } from '../shared/crm-segments.interface';
import { formatDateTime } from '../shared/crm.utils';
import { CampaignDetailModalComponent } from './campaign-detail-modal.component';
import { CampaignPickerModalComponent } from './campaign-picker-modal.component';
import { CampaignWizardModalComponent } from './campaign-wizard-modal.component';
import { SegmentFormModalComponent } from './segment-form-modal.component';
import { SegmentMembersModalComponent } from './segment-members-modal.component';
import { SegmentNameModalComponent } from './segment-name-modal.component';
import { SegmentRowActionComponent } from './segment-row-action.component';
import { CAMPAIGN_CHANNEL_ICONS, CAMPAIGN_CHANNEL_LABELS, CAMPAIGN_STATUS_META } from './segments.utils';

type SegmentsTab = 'segments' | 'campaigns';

/** Item of a segment row's «⋯» menu. */
const MENU_ITEM =
  'flex w-full min-h-11 items-center gap-2 px-3 py-2 text-left text-sm hover:bg-primary/5 focus-visible:bg-primary/5 focus:outline-none md:min-h-0';

const PAGE_SIZE = 25;

/**
 * Clientes → Segmentos: saved rule-based segments (with a live count) and the
 * marketing campaigns sent to them. Writing needs `store:crm_segments:manage`;
 * campaigns need `store:crm_campaigns:send` (the API enforces both).
 */
@Component({
  selector: 'app-crm-segments',
  standalone: true,
  imports: [
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    ConfirmationModalComponent,
    DropdownComponent,
    EmptyStateComponent,
    IconComponent,
    InputsearchComponent,
    SpinnerComponent,
    StickyHeaderComponent,
    TooltipComponent,
    CampaignDetailModalComponent,
    CampaignPickerModalComponent,
    CampaignWizardModalComponent,
    SegmentFormModalComponent,
    SegmentMembersModalComponent,
    SegmentNameModalComponent,
    SegmentRowActionComponent,
  ],
  template: `
    <section class="w-full">
      <app-sticky-header
        title="Segmentos"
        subtitle="Agrupa clientes con reglas o a mano y envíales campañas por WhatsApp, SMS o correo."
        icon="users"
        [actions]="headerActions()"
        [tabs]="headerTabs()"
        [activeTab]="tab()"
        tabsAriaLabel="Segmentos o campañas"
        (actionClicked)="onHeaderAction($event)"
        (tabChanged)="tab.set($any($event))"
      ></app-sticky-header>

      <!-- visible: the rows' «⋯» menu must not be clipped on the last rows. -->
      <app-card overflow="visible">
        @if (tab() === 'segments') {
          <div class="mb-4 flex flex-col gap-3 md:flex-row md:items-center md:justify-end">
            <app-inputsearch
              placeholder="Buscar segmento..."
              [debounceTime]="250"
              (searchChange)="search.set($event)"
            ></app-inputsearch>
          </div>
        }

        @if (tab() === 'segments') {
          @if (segmentsError()) {
            <app-empty-state
              icon="alert-triangle"
              title="No pudimos cargar los segmentos"
              [description]="segmentsError()!"
              [showActionButton]="false"
              [showRefreshButton]="true"
              (refreshClick)="loadSegments()"
            ></app-empty-state>
          } @else if (segmentsLoading() && !segments().length) {
            <div class="flex justify-center py-10"><app-spinner></app-spinner></div>
          } @else if (!visibleSegments().length) {
            <app-empty-state
              icon="users"
              [title]="search() ? 'Sin resultados' : 'Aún no tienes segmentos'"
              [description]="
                search()
                  ? 'Ningún segmento coincide con la búsqueda.'
                  : 'Crea uno con reglas como etiqueta, gasto o última compra y envíale una campaña.'
              "
              actionButtonText="Nuevo segmento"
              [showActionButton]="canManage() && !search()"
              (actionClick)="openNew()"
            ></app-empty-state>
          } @else {
            <ul class="flex flex-col divide-y divide-[var(--color-border)]" role="list">
              @for (segment of visibleSegments(); track segment.id) {
                <li class="flex flex-col gap-2 py-3 md:flex-row md:items-center md:justify-between md:gap-4">
                  <div class="min-w-0 md:flex-1">
                    <p class="flex flex-wrap items-center gap-2 text-sm font-semibold text-[var(--color-text-primary)]">
                      {{ segment.name }}
                      @if (!segment.is_dynamic) {
                        <app-badge variant="neutral" size="xs">Manual</app-badge>
                      }
                    </p>
                    @if (segment.description) {
                      <p class="text-xs text-[var(--color-text-secondary)]">{{ segment.description }}</p>
                    }
                    <p class="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs text-[var(--color-text-secondary)]">
                      <span class="inline-flex items-center gap-1">
                        <app-icon name="users" [size]="12"></app-icon>
                        {{ segment.last_count ?? 0 }} {{ segment.last_count === 1 ? 'cliente' : 'clientes' }}
                      </span>
                      @if (segment.last_counted_at) {
                        <span>Actualizado {{ dateTime(segment.last_counted_at) }}</span>
                      }
                    </p>
                  </div>
                  <div class="flex shrink-0 items-center justify-end gap-1.5" data-testid="segment-actions">
                    @if (canSend()) {
                      <app-crm-segment-row-action
                        icon="send"
                        variant="primary"
                        [label]="'Enviar campaña a ' + segment.name"
                        hint="Enviar campaña: usa una guardada o crea una nueva"
                        (pressed)="openCampaign(segment)"
                      ></app-crm-segment-row-action>
                    }
                    <app-crm-segment-row-action
                      icon="users"
                      [label]="'Clientes de ' + segment.name"
                      [hint]="
                        canManage() && !segment.is_dynamic
                          ? 'Clientes: ver, agregar o quitar clientes del segmento'
                          : 'Clientes: ver quiénes están en el segmento'
                      "
                      (pressed)="openMembers(segment)"
                    ></app-crm-segment-row-action>
                    @if (canManage()) {
                      <app-crm-segment-row-action
                        icon="pencil"
                        [label]="'Editar ' + segment.name"
                        [hint]="segment.is_dynamic ? 'Editar el nombre y las reglas' : 'Editar el nombre y la descripción'"
                        (pressed)="openEdit(segment, false)"
                      ></app-crm-segment-row-action>
                      <app-tooltip
                        content="Más acciones: congelar, duplicar o eliminar"
                        position="top"
                        color="default"
                        [visible]="menu.open() ? false : undefined"
                      >
                      <app-dropdown #menu align="right">
                        <!-- The trigger is the dropdown's real <button>: its name comes from this text. -->
                        <span dropdown-trigger class="-mx-0.5 inline-flex items-center">
                          <app-icon name="more-horizontal" [size]="16" aria-hidden="true"></app-icon>
                          <span class="sr-only">Más acciones de {{ segment.name }}</span>
                        </span>
                        @if (segment.is_dynamic) {
                          <button
                            dropdown-item
                            type="button"
                            role="menuitem"
                            [class]="menuItem + ' text-text-primary'"
                            (click)="menu.close(true); openFreeze(segment)"
                          >
                            <app-icon name="lock" [size]="15"></app-icon>
                            <span class="flex flex-col">
                              Congelar
                              <span class="text-xs text-[var(--color-text-secondary)]">Copia sus clientes de hoy a un segmento manual</span>
                            </span>
                          </button>
                        }
                        <button
                          dropdown-item
                          type="button"
                          role="menuitem"
                          [class]="menuItem + ' text-text-primary'"
                          (click)="menu.close(true); openEdit(segment, true)"
                        >
                          <app-icon name="copy" [size]="15"></app-icon>
                          Duplicar
                        </button>
                        <button
                          dropdown-item
                          type="button"
                          role="menuitem"
                          [class]="menuItem + ' text-error'"
                          (click)="menu.close(true); askDelete(segment)"
                        >
                          <app-icon name="trash-2" [size]="15"></app-icon>
                          Eliminar
                        </button>
                      </app-dropdown>
                      </app-tooltip>
                    }
                  </div>
                </li>
              }
            </ul>
          }
        } @else {
          @if (campaignsError()) {
            <app-empty-state
              icon="alert-triangle"
              title="No pudimos cargar las campañas"
              [description]="campaignsError()!"
              [showActionButton]="false"
              [showRefreshButton]="true"
              (refreshClick)="loadCampaigns(true)"
            ></app-empty-state>
          } @else if (campaignsLoading() && !campaigns().length) {
            <div class="flex justify-center py-10"><app-spinner></app-spinner></div>
          } @else if (!campaigns().length) {
            <app-empty-state
              icon="send"
              title="Aún no hay campañas"
              description="Crea una desde un segmento, o prediseña una para enviarla cuando quieras a uno o varios segmentos."
              actionButtonText="Nueva campaña prediseñada"
              [showActionButton]="true"
              (actionClick)="openPrepared()"
            ></app-empty-state>
          } @else {
            <ul class="flex flex-col divide-y divide-[var(--color-border)]" role="list">
              @for (campaign of campaigns(); track campaign.id) {
                <li class="flex flex-col gap-2 py-3 md:flex-row md:items-center md:gap-4">
                  <button
                    type="button"
                    class="flex min-h-11 w-full min-w-0 flex-col gap-1 rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)] md:flex-1 md:flex-row md:items-center md:justify-between"
                    (click)="openDetail(campaign)"
                  >
                    <span class="min-w-0">
                      <span class="block break-words text-sm font-semibold text-[var(--color-text-primary)]">{{ campaign.name }}</span>
                      <span class="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs text-[var(--color-text-secondary)]">
                        <span class="inline-flex items-center gap-1">
                          <app-icon [name]="channelIcons[campaign.channel]" [size]="12"></app-icon>
                          {{ channelLabels[campaign.channel] }}
                        </span>
                        @if (segmentLabel(campaign)) {
                          <span>{{ campaign.is_prepared ? 'Para: ' : '' }}{{ segmentLabel(campaign) }}</span>
                        }
                        @if (campaign.is_prepared) {
                          <span>{{ campaign._count?.launches ?? 0 }} {{ campaign._count?.launches === 1 ? 'envío' : 'envíos' }}</span>
                        }
                        @if (campaign.launched_from) {
                          <span class="inline-flex items-center gap-1">
                            <app-icon name="layers" [size]="12"></app-icon>
                            Envío de «{{ campaign.launched_from.name }}»
                          </span>
                        }
                        <span>{{ campaign.status === 'scheduled' ? 'Sale el ' : '' }}{{ dateTime(campaign.scheduled_at || campaign.created_at) }}</span>
                      </span>
                      @if (campaign.failure_reason) {
                        <span class="mt-0.5 block text-xs text-[var(--color-error)]">No salió: {{ campaign.failure_reason }}</span>
                      }
                    </span>
                    <span class="flex shrink-0 flex-wrap items-center gap-3 text-xs text-[var(--color-text-secondary)]">
                      @if (campaign.is_prepared) {
                        <app-badge [variant]="campaign.status === 'draft' ? 'info' : 'neutral'">
                          {{ campaign.status === 'draft' ? 'Prediseñada' : 'Archivada' }}
                        </app-badge>
                      } @else {
                        <span>{{ campaign.recipients_total }} {{ campaign.recipients_total === 1 ? 'destinatario' : 'destinatarios' }}</span>
                        <span>{{ campaign.recipients_sent }} enviados</span>
                        @if (campaign.recipients_pending) {
                          <span>{{ campaign.recipients_pending }} en proceso</span>
                        }
                        @if (campaign.recipients_failed) {
                          <span class="text-[var(--color-error)]">{{ campaign.recipients_failed }} fallidos</span>
                        }
                        <app-badge [variant]="statusMeta[campaign.status].variant">{{ statusMeta[campaign.status].label }}</app-badge>
                      }
                    </span>
                  </button>
                  @if (canSend() && (campaign.is_prepared || campaign.status === 'draft')) {
                    <div class="flex shrink-0 items-center justify-end gap-1.5" data-testid="campaign-actions">
                      @if (campaign.is_prepared && campaign.status === 'draft') {
                        <app-button variant="primary" size="sm" customClasses="!h-11 md:!h-9" (clicked)="openSend(campaign, false)">
                          <app-icon name="send" [size]="16" slot="icon"></app-icon>
                          Enviar<span class="sr-only"> {{ campaign.name }}</span>
                        </app-button>
                      }
                      @if (campaign.status === 'draft') {
                        <app-crm-segment-row-action
                          icon="pencil"
                          [label]="'Editar ' + campaign.name"
                          hint="Editar el mensaje y los segmentos"
                          (pressed)="openEditCampaign(campaign)"
                        ></app-crm-segment-row-action>
                      }
                      @if (campaign.is_prepared) {
                        <app-crm-segment-row-action
                          icon="copy"
                          [label]="'Duplicar ' + campaign.name"
                          hint="Duplicar: crea otra igual para cambiarla"
                          (pressed)="duplicateCampaign(campaign)"
                        ></app-crm-segment-row-action>
                      }
                      @if (campaign.is_prepared && campaign.status === 'draft') {
                        <app-crm-segment-row-action
                          icon="archive"
                          [label]="'Archivar ' + campaign.name"
                          hint="Archivar: deja de ofrecerse y conserva su historial"
                          (pressed)="askArchive(campaign)"
                        ></app-crm-segment-row-action>
                      }
                    </div>
                  }
                </li>
              }
            </ul>
            @if (campaignsPage() < campaignsTotalPages()) {
              <div class="mt-4 flex justify-center">
                <app-button variant="outline" size="sm" [loading]="campaignsLoading()" (clicked)="loadCampaigns(false)">
                  Cargar más
                </app-button>
              </div>
            }
          }
        }
      </app-card>

      <app-crm-segment-form-modal
        [isOpen]="formOpen()"
        (isOpenChange)="formOpen.set($event)"
        [segment]="editing()"
        [duplicate]="duplicating()"
        (saved)="loadSegments()"
      ></app-crm-segment-form-modal>

      <app-crm-segment-name-modal
        [isOpen]="nameOpen()"
        (isOpenChange)="nameOpen.set($event)"
        [source]="freezing()"
        (saved)="loadSegments()"
      ></app-crm-segment-name-modal>

      <app-crm-segment-members-modal
        [isOpen]="membersOpen()"
        (isOpenChange)="membersOpen.set($event)"
        [segment]="membersSegment()"
        [canManage]="canManage()"
        (changed)="loadSegments()"
      ></app-crm-segment-members-modal>

      <app-crm-campaign-wizard-modal
        [isOpen]="wizardOpen()"
        (isOpenChange)="wizardOpen.set($event)"
        [segment]="campaignSegment()"
        [campaign]="editingCampaign()"
        [segments]="segments()"
        (created)="onCampaignCreated()"
        (sendRequested)="openSend($event.campaign, $event.schedule)"
      ></app-crm-campaign-wizard-modal>

      <app-crm-campaign-picker-modal
        [isOpen]="pickerOpen()"
        (isOpenChange)="pickerOpen.set($event)"
        [segment]="campaignSegment()"
        [segments]="segments()"
        (createNew)="openNewFromSegment()"
        (launched)="onPickerLaunched($event)"
      ></app-crm-campaign-picker-modal>

      <app-crm-campaign-detail-modal
        [isOpen]="detailOpen()"
        (isOpenChange)="detailOpen.set($event)"
        [campaignId]="detailId()"
        [segments]="segments()"
        [mode]="detailMode()"
        [scheduleFirst]="scheduleFirst()"
        (changed)="loadCampaigns(true)"
        (openCampaign)="detailMode.set('detail'); detailId.set($event)"
        (editCampaign)="openEditCampaign($event)"
        (duplicateCampaign)="duplicateCampaign($event)"
      ></app-crm-campaign-detail-modal>

      <app-confirmation-modal
        [isOpen]="deleteOpen()"
        (isOpenChange)="deleteOpen.set($event)"
        title="Eliminar segmento"
        [message]="'Se eliminará «' + (deleting()?.name ?? '') + '». Las campañas ya enviadas conservan su historial.'"
        confirmText="Eliminar"
        confirmVariant="danger"
        (confirm)="confirmDelete()"
      ></app-confirmation-modal>

      <app-confirmation-modal
        [isOpen]="archiveOpen()"
        (isOpenChange)="archiveOpen.set($event)"
        title="Archivar campaña"
        [message]="
          '«' + (archiving()?.name ?? '') + '» no se podrá enviar de nuevo. Su historial se conserva y los envíos ya programados siguen en pie: para detenerlos, cancélalos en su historial.'
        "
        confirmText="Archivar"
        cancelText="Volver"
        confirmVariant="danger"
        (confirm)="confirmArchive()"
      ></app-confirmation-modal>
    </section>
  `,
})
export class SegmentsComponent {
  /** Fija mientras está abierta: «Cargar más» sigue con la misma cantidad. */
  private readonly pageSize = initialPageSize(PAGE_SIZE);
  private readonly api = inject(CrmSegmentsService);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthFacade);

  private readonly tabs: StickyHeaderTab[] = [
    { id: 'segments', label: 'Segmentos', icon: 'users' },
    { id: 'campaigns', label: 'Campañas', icon: 'send' },
  ];
  protected readonly channelIcons = CAMPAIGN_CHANNEL_ICONS;
  protected readonly channelLabels = CAMPAIGN_CHANNEL_LABELS;
  protected readonly statusMeta = CAMPAIGN_STATUS_META;
  protected readonly dateTime = formatDateTime;
  protected readonly menuItem = MENU_ITEM;

  protected readonly canManage = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_segments:manage'),
  );
  protected readonly canSend = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_campaigns:send'),
  );
  /** Tabs only for users who can send campaigns; others see no tab row. */
  protected readonly headerTabs = computed<StickyHeaderTab[]>(() =>
    this.canSend() ? this.tabs : [],
  );
  protected readonly headerActions = computed<StickyHeaderActionButton[]>(() => {
    if (this.tab() === 'campaigns') {
      return this.canSend()
        ? [{ id: 'new-prepared', label: 'Nueva campaña prediseñada', icon: 'plus', variant: 'primary' }]
        : [];
    }
    return this.canManage()
      ? [{ id: 'new', label: 'Nuevo segmento', icon: 'plus', variant: 'primary' }]
      : [];
  });

  protected readonly tab = signal<SegmentsTab>('segments');
  protected readonly search = signal('');

  // Pagination exception: the segments API returns every saved segment of the store.
  protected readonly segments = signal<CrmSegment[]>([]);
  protected readonly segmentsLoading = signal(false);
  protected readonly segmentsError = signal<string | null>(null);
  protected readonly visibleSegments = computed(() => {
    const term = this.search().trim().toLowerCase();
    return term
      ? this.segments().filter((s) => s.name.toLowerCase().includes(term))
      : this.segments();
  });

  protected readonly campaigns = signal<CrmCampaign[]>([]);
  protected readonly campaignsLoading = signal(false);
  protected readonly campaignsError = signal<string | null>(null);
  protected readonly campaignsPage = signal(1);
  protected readonly campaignsTotalPages = signal(1);

  protected readonly formOpen = signal(false);
  protected readonly editing = signal<CrmSegment | null>(null);
  protected readonly duplicating = signal(false);
  protected readonly wizardOpen = signal(false);
  protected readonly campaignSegment = signal<CrmSegment | null>(null);
  protected readonly detailOpen = signal(false);
  protected readonly detailId = signal<number | null>(null);
  protected readonly detailMode = signal<'detail' | 'send'>('detail');
  protected readonly scheduleFirst = signal(false);
  protected readonly editingCampaign = signal<CrmCampaign | null>(null);
  protected readonly pickerOpen = signal(false);
  protected readonly archiveOpen = signal(false);
  protected readonly archiving = signal<CrmCampaign | null>(null);
  /** One duplicate at a time: a double tap does not create two. */
  private duplicatingCampaign = false;
  protected readonly nameOpen = signal(false);
  /** Segment being frozen; null when the name modal creates a manual one. */
  protected readonly freezing = signal<CrmSegment | null>(null);
  protected readonly membersOpen = signal(false);
  protected readonly membersSegment = signal<CrmSegment | null>(null);
  protected readonly deleteOpen = signal(false);
  protected readonly deleting = signal<CrmSegment | null>(null);

  constructor() {
    void this.loadSegments();
    effect(() => {
      if (this.tab() === 'campaigns') untracked(() => void this.loadCampaigns(true));
    });
  }

  onHeaderAction(id: string): void {
    if (id === 'new-prepared') this.openPrepared();
    else this.openNew();
  }

  /** The wizard without a segment saves a prepared campaign (QUI-1133). */
  openPrepared(): void {
    this.editingCampaign.set(null);
    this.campaignSegment.set(null);
    this.wizardOpen.set(true);
  }

  protected segmentLabel(campaign: CrmCampaign): string {
    const segments = campaign.segments?.length
      ? campaign.segments
      : campaign.segment
        ? [campaign.segment]
        : [];
    return segments.map((segment) => segment.name).join(', ');
  }

  openNew(): void {
    this.editing.set(null);
    this.duplicating.set(false);
    this.formOpen.set(true);
  }

  openFreeze(segment: CrmSegment): void {
    this.freezing.set(segment);
    this.nameOpen.set(true);
  }

  openMembers(segment: CrmSegment): void {
    this.membersSegment.set(segment);
    this.membersOpen.set(true);
  }

  openEdit(segment: CrmSegment, duplicate: boolean): void {
    this.editing.set(segment);
    this.duplicating.set(duplicate);
    this.formOpen.set(true);
  }

  /** «Enviar campaña»: a saved one or a new one (QUI-1482). */
  openCampaign(segment: CrmSegment): void {
    this.campaignSegment.set(segment);
    this.pickerOpen.set(true);
  }

  openNewFromSegment(): void {
    this.pickerOpen.set(false);
    this.editingCampaign.set(null);
    this.wizardOpen.set(true);
  }

  openEditCampaign(campaign: CrmCampaign): void {
    this.detailOpen.set(false);
    this.campaignSegment.set(null);
    this.editingCampaign.set(campaign);
    this.wizardOpen.set(true);
  }

  openDetail(campaign: CrmCampaign): void {
    this.showCampaign(campaign.id, 'detail', false);
  }

  openSend(campaign: CrmCampaign, schedule: boolean): void {
    this.showCampaign(campaign.id, 'send', schedule);
  }

  private showCampaign(id: number, mode: 'detail' | 'send', schedule: boolean): void {
    this.detailMode.set(mode);
    this.scheduleFirst.set(schedule);
    this.detailId.set(id);
    this.detailOpen.set(true);
  }

  onPickerLaunched(sent: CrmCampaign): void {
    this.onCampaignCreated();
    this.openDetail(sent);
  }

  /** The copy opens to be edited: that is why it was duplicated. */
  async duplicateCampaign(campaign: CrmCampaign): Promise<void> {
    if (this.duplicatingCampaign) return;
    this.duplicatingCampaign = true;
    try {
      const copy = await firstValueFrom(this.api.duplicateCampaign(campaign.id));
      this.toast.success('Campaña duplicada');
      void this.loadCampaigns(true);
      this.openEditCampaign(copy);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.duplicatingCampaign = false;
    }
  }

  askArchive(campaign: CrmCampaign): void {
    this.archiving.set(campaign);
    this.archiveOpen.set(true);
  }

  async confirmArchive(): Promise<void> {
    const campaign = this.archiving();
    if (!campaign) return;
    try {
      await firstValueFrom(this.api.cancelCampaign(campaign.id));
      this.toast.success('Campaña archivada');
      void this.loadCampaigns(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  askDelete(segment: CrmSegment): void {
    this.deleting.set(segment);
    this.deleteOpen.set(true);
  }

  onCampaignCreated(): void {
    this.tab.set('campaigns');
    void this.loadCampaigns(true);
  }

  async confirmDelete(): Promise<void> {
    const segment = this.deleting();
    if (!segment) return;
    try {
      await firstValueFrom(this.api.deleteSegment(segment.id));
      this.toast.success('Segmento eliminado');
      void this.loadSegments();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  async loadSegments(): Promise<void> {
    this.segmentsLoading.set(true);
    this.segmentsError.set(null);
    try {
      this.segments.set(await firstValueFrom(this.api.segments()));
    } catch (error) {
      this.segmentsError.set(parseApiError(error).userMessage);
    } finally {
      this.segmentsLoading.set(false);
    }
  }

  async loadCampaigns(reset: boolean): Promise<void> {
    this.campaignsLoading.set(true);
    this.campaignsError.set(null);
    try {
      const page = reset ? 1 : this.campaignsPage() + 1;
      const result = await firstValueFrom(this.api.campaigns({ page, limit: this.pageSize }));
      this.campaigns.update((rows) => (reset ? result.data : [...rows, ...result.data]));
      this.campaignsPage.set(result.page);
      this.campaignsTotalPages.set(result.totalPages);
    } catch (error) {
      this.campaignsError.set(parseApiError(error).userMessage);
    } finally {
      this.campaignsLoading.set(false);
    }
  }
}
