import { Component, computed, inject, linkedSignal, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  IconComponent,
  InputComponent,
  SelectorComponent,
  SpinnerComponent,
  UserAvatarComponent,
} from '../../../../../../../shared/components';
import type { SelectorOption } from '../../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency';
import { getDocumentTypeLabel } from '../../../../../../../shared/constants/document-types';
import { formatDateOnlyUTC } from '../../../../../../../shared/utils/date.util';
import { CrmTag } from '../../../crm/shared/crm.interface';
import { CrmTagsManagerModalComponent } from '../../../crm/shared/crm-tags-manager-modal.component';
import { compareCrmTags } from '../../../crm/shared/crm-tags.constants';
import { CustomerProfileStore } from '../customer-profile.store';

/** Selector value of «Sin etapa» (stage ids start at 1). */
const NO_STAGE = 0;

/** Same chip as the tags of the CRM panel, so every screen matches. */
const TAG_CHIP =
  'inline-flex h-8 max-w-full items-center gap-1 rounded-full border border-border bg-surface px-3 text-xs font-semibold text-text-secondary';

/**
 * Compact header of the customer profile (QUI-1219 S1): who the customer is,
 * tags, editable follow-up stage and the key indicators in one line. Reads
 * everything from the `CustomerProfileStore` provided by the profile page.
 */
@Component({
  selector: 'app-customer-profile-header',
  standalone: true,
  imports: [
    FormsModule,
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    CurrencyPipe,
    IconComponent,
    InputComponent,
    SelectorComponent,
    SpinnerComponent,
    UserAvatarComponent,
    CrmTagsManagerModalComponent,
  ],
  template: `
    <app-card>
      @if (store.customerLoading() && !store.customer()) {
        <div class="flex justify-center py-6" role="status" aria-label="Cargando cliente">
          <app-spinner></app-spinner>
        </div>
      } @else if (store.customerError() && !store.customer()) {
        <p class="text-sm text-error" role="alert">{{ store.customerError() }}</p>
      } @else if (store.customer(); as customer) {
        <div class="flex flex-col gap-4">
          <div class="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
            <!-- Identity -->
            <div class="flex min-w-0 items-start gap-3">
              <app-user-avatar
                class="shrink-0"
                [src]="customer.avatar_url"
                [initials]="store.initials()"
                [alt]="'Foto de ' + store.displayName()"
              ></app-user-avatar>
              <div class="min-w-0 flex flex-col gap-1">
                <div class="flex flex-wrap items-center gap-2">
                  <h1 class="truncate text-lg font-bold text-text-primary" data-testid="customer-name">
                    {{ store.displayName() }}
                  </h1>
                  <app-badge [variant]="customer.state === 'inactive' ? 'neutral' : 'success'" size="xs">
                    {{ customer.state === 'inactive' ? 'Inactivo' : 'Activo' }}
                  </app-badge>
                  <span class="text-xs text-text-secondary" data-testid="person-type">
                    {{ customer.person_type === 'JURIDICA' ? 'Persona jurídica' : 'Persona natural' }}
                  </span>
                </div>
                <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-text-secondary">
                  @if (customer.phone) {
                    <span class="inline-flex items-center gap-1">
                      <app-icon name="phone" [size]="14"></app-icon>
                      {{ customer.phone }}
                    </span>
                  }
                  @if (customer.email) {
                    <span class="inline-flex min-w-0 items-center gap-1">
                      <app-icon name="mail" [size]="14"></app-icon>
                      <span class="truncate">{{ customer.email }}</span>
                    </span>
                  }
                  @if (documentLine(); as document) {
                    <span class="inline-flex items-center gap-1" data-testid="document">
                      <app-icon name="file-text" [size]="14"></app-icon>
                      {{ document }}
                    </span>
                  }
                </div>
              </div>
            </div>

            <!-- Follow-up stage: editable with customers:update + crm_pipeline:read (the options) -->
            <div class="w-full lg:w-64 lg:shrink-0">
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
                <div class="flex flex-col gap-1" data-testid="stage-readonly">
                  <span class="text-xs font-semibold text-text-secondary">Estado de seguimiento</span>
                  <span class="text-sm font-semibold text-text-primary">
                    {{ store.profile()?.stage?.name || 'Sin etapa' }}
                  </span>
                </div>
              }
            </div>
          </div>

          @if (store.error()) {
            <div
              class="flex items-center justify-between gap-2 rounded-xl border border-error/30 bg-error/5 px-3 py-1.5 text-sm text-error"
              role="alert"
              data-testid="crm-error"
            >
              <span class="truncate">No pudimos cargar el CRM del cliente. {{ store.error() }}</span>
              <app-button variant="ghost" size="sm" [loading]="store.loading()" (clicked)="store.reload()">
                Reintentar
              </app-button>
            </div>
          }

          <!-- Tags -->
          <div class="flex flex-col gap-2">
            <div class="flex flex-wrap items-center gap-2">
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
              } @empty {
                <span class="text-xs text-text-secondary">Sin etiquetas</span>
              }
              @if (store.canUpdate()) {
                <button
                  type="button"
                  class="inline-flex h-8 items-center gap-1 rounded-full border border-dashed border-border px-3 text-xs font-semibold text-text-secondary hover:bg-primary/5"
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
                  class="inline-flex h-8 items-center gap-1 rounded-full px-2 text-xs font-semibold text-primary hover:underline"
                  (click)="managerOpen.set(true)"
                >
                  <app-icon name="settings-2" [size]="12"></app-icon>
                  Gestionar etiquetas
                </button>
              }
            </div>

            @if (pickerOpen() && store.canUpdate()) {
              <div class="flex flex-col gap-2 rounded-xl border border-border p-3 sm:flex-row sm:items-end">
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
          </div>

          <!-- Indicators: one line on desktop, 2 columns on mobile -->
          <dl
            class="grid grid-cols-2 gap-3 border-t border-border pt-4 sm:grid-cols-3 lg:grid-cols-5"
            data-testid="indicators"
          >
            @if (store.indicators(); as ind) {
              <div class="flex min-w-0 flex-col gap-0.5">
                <dt class="text-xs font-semibold text-text-secondary">Total comprado</dt>
                <dd class="truncate text-sm font-bold text-text-primary">{{ ind.total_spend | currency }}</dd>
              </div>
              <div class="flex min-w-0 flex-col gap-0.5">
                <dt class="text-xs font-semibold text-text-secondary">Última compra</dt>
                <dd class="truncate text-sm font-bold text-text-primary">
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
              <div class="flex min-w-0 flex-col gap-0.5">
                <dt class="text-xs font-semibold text-text-secondary">Pedidos</dt>
                <dd class="text-sm font-bold text-text-primary">{{ ind.total_orders }}</dd>
              </div>
              @if (ind.pending_balance !== null) {
                <div class="flex min-w-0 flex-col gap-0.5">
                  <dt class="text-xs font-semibold text-text-secondary">Saldo pendiente</dt>
                  <dd
                    class="truncate text-sm font-bold"
                    [class.text-error]="ind.pending_balance > 0"
                    [class.text-text-primary]="ind.pending_balance <= 0"
                    data-testid="pending-balance"
                  >
                    {{ ind.pending_balance | currency }}
                  </dd>
                </div>
              }
              <div class="col-span-2 flex min-w-0 flex-col gap-0.5 sm:col-span-1">
                <dt class="text-xs font-semibold text-text-secondary">Próxima reserva</dt>
                <dd class="truncate text-sm font-bold text-text-primary" data-testid="next-booking">
                  @if (ind.next_booking; as booking) {
                    {{ dateOnly(booking.date) }} {{ booking.start_time }}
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
          </dl>
        </div>
      }
    </app-card>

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

  protected readonly tagChip = TAG_CHIP;
  protected readonly pickerOpen = signal(false);
  protected readonly managerOpen = signal(false);
  protected readonly newTag = signal('');
  private tagsDirty = false;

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

  protected dateOnly(value: string): string {
    return formatDateOnlyUTC(value);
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
