import { Component, computed, effect, inject, linkedSignal, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  IconComponent,
  InputComponent,
  SelectorComponent,
  SpinnerComponent,
  TooltipComponent,
  UserAvatarComponent,
} from '../../../../../../../shared/components';
import type { SelectorOption } from '../../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency';
import { getDocumentTypeLabel } from '../../../../../../../shared/constants/document-types';
import {
  formatDateOnlyUTC,
  formatStoreDate,
  formatPanelDateTime,
} from '../../../../../../../shared/utils/date.util';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { CrmTag } from '../../../crm/shared/crm.interface';
import { CrmTagsManagerModalComponent } from '../../../crm/shared/crm-tags-manager-modal.component';
import { compareCrmTags } from '../../../crm/shared/crm-tags.constants';
import { CRM_SHORT_DATE_TIME, CRM_SOURCE_LABELS, adLabel } from '../../../crm/shared/crm.utils';
import {
  CustomerModalComponent,
  type PendingCustomerAddressEdit,
} from '../../../components/customer-modal/customer-modal.component';
import type { CreateCustomerRequest } from '../../../models/customer.model';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerProfileActionsComponent } from './profile-actions-bar.component';
import { PanelClockPipe } from '../../../../../../../shared/pipes/panel-clock.pipe';

/** Selector value of «Sin etapa» (stage ids start at 1). */
const NO_STAGE = 0;

/** Same chip as the tags of the CRM panel, so every screen matches. */
const TAG_CHIP =
  'inline-flex h-7 max-w-full items-center gap-1 rounded-full border border-border bg-surface px-2.5 text-xs font-semibold text-text-secondary';

/** One indicator of the strip: never wraps, label over value. */
const INDICATOR = 'flex shrink-0 snap-start flex-col';
const INDICATOR_LABEL = 'whitespace-nowrap text-xs font-semibold text-text-secondary';
const INDICATOR_VALUE = 'whitespace-nowrap text-sm font-bold text-text-primary';

/**
 * Header of the customer profile (QUI-1219 S1, rebuilt in QUI-1250): ONE
 * compact card, full width, where the information lives.
 *
 * - Identity: photo or initials in a fixed circle, big name, badges (state
 *   once, person type, RFM segment), document and tags on one line.
 * - Right: follow-up stage and «Editar» (the customer form).
 * - Contact chips and quick actions (`app-customer-profile-actions`, no box
 *   of its own: its two rows are items of this layout).
 * - Indicator strip: only what has data.
 *
 * The layout is one wrapping flex row whose items carry `order`: on a phone
 * identity → contact → indicators (swipeable) → actions. On desktop two row
 * boxes (`contents` below `lg`) fix the lines: identity + stage on top,
 * contact + actions under them.
 *
 * Why the avatar sits in a sized circle: `app-user-avatar` fills its parent
 * (100% × 100%). Placed straight in the row it took the whole width and
 * squeezed the name and the email to 0 px (F1-F3 of QUI-1250).
 */
@Component({
  selector: 'app-customer-profile-header',
  standalone: true,
  // A real box: the profile page watches it to swap the sticky-bar title.
  host: { class: 'block' },
  imports: [
    PanelClockPipe,
    FormsModule,
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    CurrencyPipe,
    IconComponent,
    InputComponent,
    SelectorComponent,
    SpinnerComponent,
    TooltipComponent,
    UserAvatarComponent,
    CrmTagsManagerModalComponent,
    CustomerModalComponent,
    CustomerProfileActionsComponent,
  ],
  template: `
    <app-card [padding]="false" overflow="visible" shadow="none">
      @if (store.customerLoading() && !store.customer()) {
        <div class="flex justify-center py-6" role="status" aria-label="Cargando cliente">
          <app-spinner></app-spinner>
        </div>
      } @else if (store.customerError() && !store.customer()) {
        <p class="p-4 text-sm text-error" role="alert">{{ store.customerError() }}</p>
      } @else if (store.customer(); as customer) {
        <div class="flex flex-wrap items-start gap-x-4 gap-y-3 p-3 md:p-4" data-testid="profile-header">
          <!--
            Desktop rows are real boxes (lg:flex + basis-full): with every block
            loose in the wrapping row, basis-0 let identity, stage, contact and
            actions fit in ONE line and squeezed the name. On a phone the row
            boxes disappear (contents) and the blocks follow their own order.
          -->
          <div class="contents lg:flex lg:basis-full lg:items-start lg:gap-x-4" data-testid="identity-row">
            <!-- Identity -->
            <div class="order-1 flex min-w-0 basis-full items-start gap-4 lg:flex-1 lg:basis-0" data-testid="identity">
              <div
                class="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-primary/10 text-base font-bold text-primary"
                data-testid="customer-avatar"
              >
                <app-user-avatar
                  [src]="customer.avatar_url"
                  [initials]="store.initials()"
                  [alt]="'Foto de ' + store.displayName()"
                ></app-user-avatar>
              </div>
              <div class="flex min-w-0 flex-1 flex-col gap-1">
                <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <h1
                    class="min-w-0 break-words text-lg font-bold leading-tight text-text-primary md:text-xl"
                    data-testid="customer-name"
                  >
                    {{ store.displayName() }}
                  </h1>
                  <app-badge
                    [variant]="customer.state === 'inactive' ? 'neutral' : 'success'"
                    size="xs"
                    data-testid="customer-state"
                  >
                    {{ customer.state === 'inactive' ? 'Inactivo' : 'Activo' }}
                  </app-badge>
                  <app-badge variant="neutral" size="xs" data-testid="person-type">
                    {{ customer.person_type === 'JURIDICA' ? 'Persona jurídica' : 'Persona natural' }}
                  </app-badge>
                  @if (rfmSegment(); as segment) {
                    <!-- A focusable trigger: the detail also opens by keyboard and by tap -->
                    <app-tooltip [content]="rfmTitle()" position="bottom" color="default">
                      <button
                        type="button"
                        class="flex rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                        data-testid="rfm-segment"
                      >
                        <app-badge [variant]="rfmVariant()" size="xs">{{ segment }}</app-badge>
                      </button>
                    </app-tooltip>
                  }
                </div>

                <!-- Document and tags, one line (wraps only when it truly does not fit) -->
                <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  @if (documentLine(); as document) {
                    <span class="inline-flex items-center gap-1 text-sm text-text-secondary" data-testid="document">
                      <app-icon name="file-text" [size]="14" class="shrink-0"></app-icon>
                      <span class="whitespace-nowrap">{{ document }}</span>
                    </span>
                  }
                  @if (tags().length || store.canUpdate()) {
                    <div class="flex flex-wrap items-center gap-1.5" data-testid="tags">
                      @for (tag of tags(); track tag.id) {
                        <span
                          [class]="tagChip"
                          [attr.title]="tag.description ? 'Cuándo se pone: ' + tag.description : null"
                        >
                          <app-icon name="tag" [size]="12" [style.color]="tag.color"></app-icon>
                          <span class="truncate">{{ tag.name }}</span>
                          @if (store.canUpdate()) {
                            <button
                              type="button"
                              class="rounded-full p-0.5 hover:bg-primary/10"
                              [attr.aria-label]="'Quitar etiqueta ' + tag.name"
                              [disabled]="store.saving()"
                              (click)="store.removeTag(tag.id)"
                            >
                              <app-icon name="x" [size]="12"></app-icon>
                            </button>
                          }
                        </span>
                      }
                      @if (store.canUpdate()) {
                        <button
                          type="button"
                          class="inline-flex h-7 items-center gap-1 rounded-full border border-dashed border-border px-2.5 text-xs font-semibold text-text-secondary hover:bg-primary/5 hover:text-primary"
                          [attr.aria-expanded]="pickerOpen()"
                          (click)="pickerOpen.set(!pickerOpen())"
                        >
                          <app-icon name="plus" [size]="12"></app-icon>
                          Etiqueta
                        </button>
                      }
                      @if (store.canManageSegments()) {
                        <button
                          type="button"
                          class="inline-flex h-7 w-7 items-center justify-center rounded-md text-text-secondary hover:bg-primary/10 hover:text-primary"
                          aria-label="Gestionar etiquetas"
                          title="Gestionar etiquetas"
                          data-testid="manage-tags"
                          (click)="managerOpen.set(true)"
                        >
                          <app-icon name="settings-2" [size]="14"></app-icon>
                        </button>
                      }
                    </div>
                  }
                </div>
              </div>
            </div>

            <!-- Follow-up stage (editable with customers:update + crm_pipeline:read) and «Editar» -->
            <div class="order-1 flex basis-full items-end gap-2 lg:basis-auto lg:shrink-0" data-testid="stage-edit">
              <div class="min-w-0 flex-1 lg:w-56 lg:flex-none">
                @if (canEditStage()) {
                  <app-selector
                    label="Estado de seguimiento"
                    placeholder="Sin etapa"
                    size="sm"
                    [options]="stageSelectOptions()"
                    [disabled]="store.saving()"
                    [ngModel]="stageModel()"
                    (ngModelChange)="onStageChange($event)"
                  ></app-selector>
                } @else {
                  <div class="flex flex-col gap-0.5" data-testid="stage-readonly">
                    <span class="text-xs font-semibold text-text-secondary">Estado de seguimiento</span>
                    <span class="text-sm font-semibold text-text-primary">
                      {{ store.profile()?.stage?.name || 'Sin etapa' }}
                    </span>
                  </div>
                }
              </div>
              @if (store.canUpdate()) {
                <app-button variant="outline" size="sm" data-testid="edit-customer" (clicked)="openEdit()">
                  <app-icon slot="icon" name="pencil" [size]="14"></app-icon>
                  Editar
                </app-button>
              }
            </div>
          </div>

          @if (pickerOpen() && store.canUpdate()) {
            <div
              class="order-1 flex basis-full flex-col gap-2 rounded-xl border border-border p-3 sm:flex-row sm:items-end"
              data-testid="tag-picker"
            >
              <app-selector
                class="flex-1"
                label="Agregar etiqueta existente"
                placeholder="Elige una etiqueta"
                size="sm"
                [options]="availableTagOptions()"
                [disabled]="store.saving() || !availableTagOptions().length"
                [ngModel]="''"
                (ngModelChange)="onTagPick($event)"
              ></app-selector>
              @if (store.canManageSegments()) {
                <app-input
                  class="flex-1"
                  label="Crear etiqueta nueva"
                  placeholder="Nombre de la etiqueta"
                  [maxlength]="60"
                  [ngModel]="newTag()"
                  (ngModelChange)="newTag.set($event)"
                  (keydown.enter)="createTag()"
                ></app-input>
                <app-button
                  variant="outline"
                  size="sm"
                  [disabled]="!newTag().trim()"
                  [loading]="store.saving()"
                  (clicked)="createTag()"
                >
                  Crear y agregar
                </app-button>
              }
            </div>
          }

          @if (store.error()) {
            <div
              class="order-1 flex basis-full items-center justify-between gap-2 rounded-xl border border-error/25 bg-error/5 px-3 py-1.5 text-sm text-error"
              role="alert"
              data-testid="crm-error"
            >
              <span class="truncate">No pudimos cargar el CRM del cliente. {{ store.error() }}</span>
              <app-button variant="ghost" size="sm" [loading]="store.loading()" (clicked)="store.reload()">
                Reintentar
              </app-button>
            </div>
          }

          <!--
            Contact (order-2) and quick actions (order-4). Desktop: their own row
            under the identity; the actions drop below only if they do not fit.
          -->
          <div
            class="contents lg:order-2 lg:flex lg:basis-full lg:flex-wrap lg:items-center lg:gap-x-4 lg:gap-y-2"
            data-testid="contact-row"
          >
            <app-customer-profile-actions (editRequested)="openEdit()"></app-customer-profile-actions>
          </div>

          <!-- Indicators: swipeable on a phone, one or two rows from sm; no data, no item -->
          @if (store.indicators(); as ind) {
            <dl
              class="order-3 flex basis-full snap-x gap-x-6 gap-y-2 overflow-x-auto border-t border-border pt-3 sm:flex-wrap sm:overflow-visible"
              aria-label="Indicadores del cliente"
              data-testid="indicators"
            >
              <div [class]="indicator">
                <dt [class]="indicatorLabel">Total comprado</dt>
                <dd [class]="indicatorValue">{{ ind.total_spend | currency }}</dd>
              </div>
              <div [class]="indicator">
                <dt [class]="indicatorLabel">Pedidos</dt>
                <dd [class]="indicatorValue">{{ ind.total_orders }}</dd>
              </div>
              @if (ind.average_ticket !== null) {
                <div [class]="indicator" data-testid="average-ticket">
                  <dt [class]="indicatorLabel">Ticket promedio</dt>
                  <dd [class]="indicatorValue">{{ ind.average_ticket | currency }}</dd>
                </div>
              }
              <div [class]="indicator">
                <dt [class]="indicatorLabel">Última compra</dt>
                <dd [class]="indicatorValue" data-testid="last-order">
                  @if (ind.last_order_date) {
                    {{ dateOnly(ind.last_order_date) }}
                    @if (ind.last_order_total !== null) {
                      <span class="text-xs font-normal text-text-secondary">· {{ ind.last_order_total | currency }}</span>
                    }
                  } @else {
                    —
                  }
                </dd>
              </div>
              @if (ind.pending_balance !== null) {
                <div [class]="indicator">
                  <dt [class]="indicatorLabel">Saldo pendiente</dt>
                  <dd
                    class="whitespace-nowrap text-sm font-bold"
                    [class.text-error]="ind.pending_balance > 0"
                    [class.text-text-primary]="ind.pending_balance <= 0"
                    data-testid="pending-balance"
                  >
                    {{ ind.pending_balance | currency }}
                  </dd>
                </div>
              }
              @if (store.offersBookings()) {
                <div [class]="indicator">
                  <dt [class]="indicatorLabel">Próxima reserva</dt>
                  <dd [class]="indicatorValue" data-testid="next-booking">
                    @if (ind.next_booking; as booking) {
                      {{ dateOnly(booking.date) }} {{ booking.start_time | panelClock }}
                      @if (booking.product_name) {
                        <span class="text-xs font-normal text-text-secondary">· {{ booking.product_name }}</span>
                      }
                    } @else if (ind.next_booking === null) {
                      Sin reservas
                    } @else {
                      —
                    }
                  </dd>
                </div>
              }
              @if (ind.customer_since) {
                <div [class]="indicator">
                  <dt [class]="indicatorLabel">Cliente desde</dt>
                  <dd [class]="indicatorValue" data-testid="customer-since">{{ storeDate(ind.customer_since) }}</dd>
                </div>
              }
              @if (ind.last_contact_at) {
                <div [class]="indicator">
                  <dt [class]="indicatorLabel">Último contacto</dt>
                  <dd [class]="indicatorValue" data-testid="last-contact">{{ storeDateTime(ind.last_contact_at) }}</dd>
                </div>
              }
              @if (originLabel(); as origin) {
                <div [class]="indicator">
                  <dt [class]="indicatorLabel">Origen</dt>
                  <dd [class]="indicatorValue" [attr.title]="originTitle()" data-testid="origin">{{ origin }}</dd>
                </div>
              }
            </dl>
          }
        </div>
      }
    </app-card>

    @if (editOpen() && store.customer(); as customer) {
      <app-customer-modal
        [isOpen]="true"
        [customer]="customer"
        [loading]="store.customerSaving()"
        [nameOnlyRequired]="true"
        [showPriceTier]="true"
        [deferAddressSave]="true"
        (closed)="closeEdit()"
        (isOpenChange)="onEditOpenChange($event)"
        (addressEdit)="pendingAddressEdit.set($event)"
        (save)="saveEdit($event)"
      ></app-customer-modal>
    }

    @if (store.canManageSegments()) {
      <app-crm-tags-manager-modal
        [isOpen]="managerOpen()"
        (isOpenChange)="onManagerOpenChange($event)"
        (changed)="onTagsChanged($event)"
      ></app-crm-tags-manager-modal>
    }
  `,
})
export class CustomerProfileHeaderComponent {
  protected readonly store = inject(CustomerProfileStore);
  private readonly settings = inject(StoreSettingsFacade);

  protected readonly tagChip = TAG_CHIP;
  protected readonly indicator = INDICATOR;
  protected readonly indicatorLabel = INDICATOR_LABEL;
  protected readonly indicatorValue = INDICATOR_VALUE;
  protected readonly pickerOpen = signal(false);
  protected readonly managerOpen = signal(false);
  /** «Editar» and «Agregar teléfono / correo»: the customer form over the profile. */
  protected readonly editOpen = signal(false);
  protected readonly pendingAddressEdit = signal<PendingCustomerAddressEdit | null>(null);
  protected readonly newTag = signal('');
  private tagsDirty = false;

  constructor() {
    // Another customer: nothing opened for the previous one stays open.
    effect(() => {
      this.store.customerId();
      untracked(() => {
        this.editOpen.set(false);
        this.pendingAddressEdit.set(null);
        this.pickerOpen.set(false);
      });
    });
  }

  protected readonly tags = computed(() => this.store.profile()?.tags ?? []);

  /** The options come from the pipelines, readable only with `crm_pipeline:read`. */
  protected readonly canEditStage = computed(
    () => this.store.canUpdate() && this.store.canReadPipeline(),
  );
  /** «Sin etapa» (0) is selectable, so the stage can be cleared. */
  protected readonly stageSelectOptions = computed<SelectorOption[]>(() => [
    { value: NO_STAGE, label: 'Sin etapa' },
    ...this.store.stageOptions(),
  ]);
  /**
   * Value shown by the selector. Follows the stored stage and is reset to it
   * after every change, so a rejected change does not stay on screen even
   * when the profile comes back with the same stage.
   */
  protected readonly stageModel = linkedSignal<number>(() => this.storedStage());

  protected readonly documentLine = computed(() => {
    const customer = this.store.customer();
    if (!customer?.document_number) return '';
    const type = customer.document_type ? getDocumentTypeLabel(customer.document_type) : '';
    const number = customer.verification_digit
      ? `${customer.document_number}-${customer.verification_digit}`
      : customer.document_number;
    return `${type} ${number}`.trim();
  });

  protected readonly availableTagOptions = computed<SelectorOption[]>(() => {
    const assigned = new Set(this.tags().map((tag) => tag.id));
    return this.store
      .tagCatalog()
      .filter((tag) => !assigned.has(tag.id))
      .sort(compareCrmTags)
      .map((tag) => ({
        value: tag.id,
        label: tag.group_name ? `${tag.group_name} · ${tag.name}` : tag.name,
      }));
  });

  /** RFM segment of the customer; null until it has finished purchases in the period. */
  protected readonly rfmSegment = computed(() => this.store.profile()?.rfm?.segment ?? null);

  /** RFM segment tone: same scale the CRM summary used. */
  protected readonly rfmVariant = computed(() => {
    const segment = this.rfmSegment() ?? '';
    if (['Campeones', 'Leales'].includes(segment)) return 'success' as const;
    if (['En riesgo', 'No podemos perderlos', 'Perdidos'].includes(segment)) {
      return 'error' as const;
    }
    if (segment === 'Necesitan atención' || segment === 'Hibernando') return 'warning' as const;
    return 'info' as const;
  });

  /** Tooltip of the RFM badge: what it means and against what period. */
  protected readonly rfmTitle = computed(() => {
    const rfm = this.store.profile()?.rfm;
    if (!rfm?.segment) return '';
    const scores = rfm.scores ? `R ${rfm.scores.r} · F ${rfm.scores.f} · M ${rfm.scores.m} (de 5). ` : '';
    const description = rfm.description ? `${rfm.description} ` : '';
    return `${description}${scores}Comparado con los clientes que compraron en los últimos ${rfm.period_days} días.`;
  });

  /** Channel the customer came from: the CRM source, else the ad that brought them. */
  protected readonly originLabel = computed(() => {
    const profile = this.store.profile();
    if (!profile) return '';
    if (profile.source) return CRM_SOURCE_LABELS[profile.source] ?? '';
    return profile.ad_origin ? adLabel(profile.ad_origin) : '';
  });

  protected readonly originTitle = computed(() => {
    const ad = this.store.profile()?.ad_origin;
    if (!ad) return null;
    return ad.campaign_name ? `Anuncio ${adLabel(ad)} · Campaña: ${ad.campaign_name}` : `Anuncio ${adLabel(ad)}`;
  });

  protected dateOnly(value: string): string {
    return formatDateOnlyUTC(value);
  }

  /** Store time zone, like the rest of the profile (r5 H6). */
  protected storeDate(value: string): string {
    return formatStoreDate(value, this.settings.timezone());
  }

  protected storeDateTime(value: string): string {
    return formatPanelDateTime(value, this.settings.timezone(), CRM_SHORT_DATE_TIME);
  }

  protected openEdit(): void {
    if (this.store.canUpdate()) {
      this.pendingAddressEdit.set(null);
      this.editOpen.set(true);
    }
  }

  protected closeEdit(): void {
    this.editOpen.set(false);
    this.pendingAddressEdit.set(null);
  }

  protected onEditOpenChange(open: boolean): void {
    this.editOpen.set(open);
    if (!open) this.pendingAddressEdit.set(null);
  }

  /** Same save as the fiscal pencil: closes only when the customer was saved. */
  protected async saveEdit(payload: CreateCustomerRequest): Promise<void> {
    const addressEdit = this.pendingAddressEdit();
    this.pendingAddressEdit.set(null);
    const saved = addressEdit
      ? await this.store.updateCustomer(payload, addressEdit)
      : await this.store.updateCustomer(payload);
    if (saved) this.editOpen.set(false);
  }

  protected async onStageChange(value: string | number | null): Promise<void> {
    const stageId = value ? +value : null;
    this.stageModel.set(stageId ?? NO_STAGE);
    await this.store.setStage(stageId);
    this.stageModel.set(this.storedStage());
  }

  private storedStage(): number {
    return this.store.profile()?.stage?.id ?? NO_STAGE;
  }

  protected async onTagPick(value: string | number | null): Promise<void> {
    if (!value) return;
    await this.store.addTag(+value);
  }

  protected async createTag(): Promise<void> {
    const name = this.newTag().trim();
    if (!name) return;
    if (await this.store.createTag(name)) this.newTag.set('');
  }

  protected onManagerOpenChange(open: boolean): void {
    this.managerOpen.set(open);
    // Server truth once the manager closes after changing something.
    if (!open && this.tagsDirty) {
      this.tagsDirty = false;
      this.store.afterTagsManaged();
    }
  }

  protected onTagsChanged(catalog: CrmTag[]): void {
    this.tagsDirty = true;
    this.store.applyTagCatalog(catalog);
  }
}
