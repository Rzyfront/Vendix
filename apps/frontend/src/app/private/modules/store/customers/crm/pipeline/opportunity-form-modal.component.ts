import { Component, Injector, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  CustomerSelectComponent,
  type CustomerSelectOption,
  IconComponent,
  InputComponent,
  ModalComponent,
  ProductPickerModalComponent,
  SelectorComponent,
  StoreUserMultiSelectComponent,
  StoreUserSelectComponent,
  ToastService,
} from '../../../../../../shared/components';
import type {
  ProductPickerOption,
  SelectorOption,
  StoreUserOption,
} from '../../../../../../shared/components';
import { ProductsService } from '../../../products/services/products.service';
import { ProductState } from '../../../products/interfaces/product.interface';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmService } from '../shared/crm.service';
import {
  CRM_OPPORTUNITY_SOURCE_LABELS,
  CRM_PERSON_TYPE_LABELS,
  CrmOpportunity,
  CrmOpportunitySource,
  CrmPersonType,
  CrmPerson,
  CrmPipeline,
  CrmStage,
  SaveCrmOpportunity,
  personName,
} from '../shared/crm.interface';
import { crmCanSeeAll } from '../shared/crm.utils';

const MAX_PRODUCTS = 20;
const PRODUCT_SEARCH_DEBOUNCE_MS = 300;

export type OpportunityModalAction = 'saved' | 'won' | 'lose';

/**
 * Create or edit an opportunity. The stage is chosen on creation; afterwards
 * it changes by dragging on the board, "Mover a" or the win/lose buttons.
 *
 * Opened from another screen (the customer's CRM tab) it can come prefilled:
 * `presetCustomer` + `lockCustomer` fix the customer, `pipelines` lets the
 * user pick the pipeline here and `presetPipelineId` / `presetStageId` choose
 * where it starts. The title and the rest are always typed by the user.
 */
@Component({
  selector: 'app-crm-opportunity-form-modal',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    CustomerSelectComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    ProductPickerModalComponent,
    SelectorComponent,
    StoreUserMultiSelectComponent,
    StoreUserSelectComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="opportunity() ? 'Editar oportunidad' : 'Nueva oportunidad'"
      size="md"
    >
      <div class="flex flex-col gap-4">
        @if (opportunity(); as o) {
          <p class="text-sm text-[var(--color-text-secondary)]">
            Cliente: <strong>{{ name(o.customer) }}</strong> · Etapa: <strong>{{ o.stage?.name }}</strong>
            @if (o.status === 'lost' && o.lost_reason) {
              · Motivo: {{ o.lost_reason }}
            }
          </p>
        } @else if (customerLocked()) {
          <p class="text-sm text-[var(--color-text-secondary)]" data-testid="locked-customer">
            Cliente: <strong>{{ name(presetCustomer()) || 'Este cliente' }}</strong>
          </p>
        } @else {
          <app-customer-select
            label="Cliente"
            [allowCreate]="false"
            [selected]="customer()"
            (selectedChange)="onCustomer($event)"
          ></app-customer-select>
        }

        <app-input
          label="Oportunidad"
          placeholder="Ej.: Dotación de uniformes 2027"
          [maxlength]="160"
          [ngModel]="title()"
          (ngModelChange)="title.set($event)"
        ></app-input>

        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <app-input
            label="Valor"
            type="number"
            [min]="0"
            step="0.01"
            [ngModel]="amount()"
            (ngModelChange)="amount.set($event)"
          ></app-input>
          <app-input
            label="Fecha esperada de cierre"
            type="date"
            [ngModel]="expectedDate()"
            (ngModelChange)="expectedDate.set($event)"
          ></app-input>
        </div>

        <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <app-selector
            label="Tipo de persona"
            placeholder="Sin definir"
            [options]="personTypeOptions"
            [ngModel]="personType()"
            (ngModelChange)="personType.set($event || '')"
          ></app-selector>
          <app-selector
            label="Origen"
            placeholder="Automático"
            [options]="sourceOptions"
            [ngModel]="source()"
            (ngModelChange)="source.set($event || '')"
          ></app-selector>
          <app-input
            label="Probabilidad (%)"
            type="number"
            [min]="0"
            [max]="100"
            [placeholder]="stageProbabilityPlaceholder()"
            [error]="probabilityError() ?? undefined"
            [ngModel]="probability()"
            (ngModelChange)="probability.set($event)"
          ></app-input>
        </div>

        @if (!opportunity() && pipelines().length > 1) {
          <app-selector
            label="Pipeline"
            [options]="pipelineOptions()"
            [ngModel]="pipelineId()"
            (ngModelChange)="onPipeline($event)"
          ></app-selector>
        }

        @if (!opportunity()) {
          <app-selector
            label="Etapa"
            [options]="stageOptions()"
            [ngModel]="stageId()"
            (ngModelChange)="stageId.set($event ? +$event : null)"
          ></app-selector>
        }

        @if (canSeeAll()) {
          <div class="flex flex-col gap-1">
            <span class="text-sm font-medium text-[var(--color-text-primary)]">Responsable</span>
            <app-store-user-select
              placeholder="Buscar persona del equipo..."
              lookupMode="staff"
              [value]="ownerId()"
              [valueLabel]="ownerLabel()"
              (valueChange)="onOwner($event)"
            ></app-store-user-select>
          </div>
        }

        <div class="flex flex-col gap-1" data-testid="assignees">
          <span class="text-sm font-medium text-[var(--color-text-primary)]">Responsables auxiliares</span>
          @if (canSeeAll()) {
            <app-store-user-multi-select
              placeholder="Agregar personas del equipo..."
              lookupMode="staff"
              [excludeIds]="ownerExcluded()"
              [knownUsers]="knownAssignees()"
              [ngModel]="assigneeIds()"
              (ngModelChange)="assigneeIds.set($event ?? [])"
            ></app-store-user-multi-select>
          } @else {
            <p class="text-sm text-[var(--color-text-secondary)]" data-testid="assignees-readonly">
              {{ assigneeNames() || 'Sin responsables auxiliares' }}
            </p>
          }
        </div>

        <div class="flex flex-col gap-2" data-testid="products">
          <div class="flex items-center justify-between gap-2">
            <span class="text-sm font-medium text-[var(--color-text-primary)]">Productos de interés</span>
            <app-button variant="outline" size="sm" [disabled]="productsFull()" (clicked)="openProductPicker()">
              <app-icon slot="icon" name="plus" [size]="14"></app-icon> Agregar
            </app-button>
          </div>
          @if (products().length) {
            <ul class="flex flex-wrap gap-2" role="list">
              @for (product of products(); track product.id) {
                <li class="inline-flex items-center gap-1 rounded-full border border-[var(--color-border)] bg-[var(--color-background)] px-2 py-1 text-xs">
                  <span class="max-w-[12rem] truncate">{{ product.name }}</span>
                  <button
                    type="button"
                    class="inline-flex h-5 w-5 items-center justify-center rounded-full hover:bg-[var(--color-error-light)]"
                    [attr.aria-label]="'Quitar ' + product.name"
                    (click)="removeProduct(product.id)"
                  >
                    <app-icon name="x" [size]="12"></app-icon>
                  </button>
                </li>
              }
            </ul>
          } @else {
            <p class="text-xs text-[var(--color-text-muted)]">Sin productos de interés.</p>
          }
          @if (productsFull()) {
            <p class="text-xs text-[var(--color-text-muted)]" data-testid="products-limit">
              Máximo {{ maxProducts }} productos por oportunidad.
            </p>
          }
        </div>

        @if (canReadQuotations()) {
          <app-selector
            label="Cotización vinculada (opcional)"
            placeholder="Sin cotización"
            helpText="Si la cotización se acepta o se convierte en pedido, la oportunidad pasa a ganada."
            [options]="quotationOptions()"
            [disabled]="!customerIdForQuotes()"
            [ngModel]="quotationId() ?? ''"
            (ngModelChange)="quotationId.set($event ? +$event : null)"
          ></app-selector>
        }
      </div>

      <div slot="footer" class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex gap-2">
          @if (opportunity(); as o) {
            @if (o.status !== 'won') {
              <app-button variant="outline-success" size="md" [disabled]="saving()" (clicked)="action.emit('won')">
                Ganada
              </app-button>
            }
            @if (o.status !== 'lost') {
              <app-button variant="outline-danger" size="md" [disabled]="saving()" (clicked)="action.emit('lose')">
                Perdida
              </app-button>
            }
          }
        </div>
        <div class="flex gap-2">
          <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Cancelar</app-button>
          <app-button
            variant="primary"
            size="md"
            [disabled]="!canSave()"
            [loading]="saving()"
            (clicked)="save()"
          >
            Guardar
          </app-button>
        </div>
      </div>
    </app-modal>

    @if (pickerLoaded()) {
      <!-- After the form in the DOM, so it opens on top of it. -->
      <app-product-picker-modal
        mode="multiple"
        [remoteSearch]="true"
        [open]="pickerOpen()"
        [products]="pickerProducts()"
        [disabledIds]="productIds()"
        [loading]="pickerLoading()"
        (confirmed)="onProductsPicked($event)"
        (searchChange)="onPickerSearch($event)"
        (closed)="onPickerClosed()"
      ></app-product-picker-modal>
    }
  `,
})
export class OpportunityFormModalComponent {
  private readonly crm = inject(CrmService);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthFacade);
  private readonly injector = inject(Injector);

  readonly isOpen = model(false);
  readonly opportunity = input<CrmOpportunity | null>(null);
  readonly stages = input<CrmStage[]>([]);
  /** Customer to start with on creation (e.g. from the customer's profile). */
  readonly presetCustomer = input<CrmPerson | null>(null);
  /** With `presetCustomer`: show it as fixed text instead of the picker. */
  readonly lockCustomer = input(false);
  /** Pipelines to choose from here; when empty, `stages` is the only list. */
  readonly pipelines = input<CrmPipeline[]>([]);
  readonly presetPipelineId = input<number | null>(null);
  /** Stage to start with on creation; falls back to the first open stage. */
  readonly presetStageId = input<number | null>(null);
  readonly saved = output<CrmOpportunity>();
  readonly action = output<OpportunityModalAction>();

  protected readonly customer = signal<CustomerSelectOption | null>(null);
  protected readonly title = signal('');
  protected readonly amount = signal<string | number>('');
  protected readonly expectedDate = signal('');
  protected readonly stageId = signal<number | null>(null);
  protected readonly pipelineId = signal<number | null>(null);
  protected readonly ownerId = signal<number | null>(null);
  /** Name of the preset owner, so the picker never shows `Usuario #id`. */
  protected readonly ownerLabel = signal<string | null>(null);
  protected readonly quotationId = signal<number | null>(null);
  protected readonly quotationOptions = signal<SelectorOption[]>([]);
  protected readonly saving = signal(false);
  protected readonly personType = signal<CrmPersonType | ''>('');
  protected readonly source = signal<CrmOpportunitySource | ''>('');
  /** Own probability; empty = the stage's. */
  protected readonly probability = signal<string | number | null>('');
  protected readonly assigneeIds = signal<number[]>([]);
  protected readonly products = signal<{ id: number; name: string }[]>([]);
  protected readonly pickerOpen = signal(false);
  protected readonly pickerLoaded = signal(false);
  protected readonly pickerLoading = signal(false);
  private readonly catalog = signal<ProductPickerOption[]>([]);
  /** Names seen in any search, so a picked product keeps its name. */
  private readonly productNames = new Map<number, string>();
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private searchRequest = 0;
  private lastSearch = '';
  protected readonly maxProducts = MAX_PRODUCTS;

  protected readonly personTypeOptions: SelectorOption[] = Object.entries(
    CRM_PERSON_TYPE_LABELS,
  ).map(([value, label]) => ({ value, label }));
  protected readonly sourceOptions: SelectorOption[] = Object.entries(
    CRM_OPPORTUNITY_SOURCE_LABELS,
  ).map(([value, label]) => ({ value, label }));

  protected readonly name = personName;
  protected readonly canSeeAll = computed(() => crmCanSeeAll(this.auth));
  protected readonly canReadQuotations = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:quotations:read'),
  );
  protected readonly customerLocked = computed(
    () => this.lockCustomer() && !!this.presetCustomer(),
  );
  protected readonly pipelineOptions = computed<SelectorOption[]>(() =>
    this.pipelines().map((pipeline) => ({ value: pipeline.id, label: pipeline.name })),
  );
  /** Stages of the pipeline chosen here, or the `stages` input when there is no choice. */
  private readonly availableStages = computed<CrmStage[]>(() => {
    const pipelines = this.pipelines();
    if (!pipelines.length) return this.stages();
    return pipelines.find((pipeline) => pipeline.id === this.pipelineId())?.stages ?? [];
  });
  protected readonly stageOptions = computed<SelectorOption[]>(() =>
    this.availableStages()
      .filter((stage) => stage.is_active !== false && stage.kind !== 'lost')
      .map((stage) => ({ value: stage.id, label: stage.name })),
  );
  protected readonly productIds = computed(() => this.products().map((product) => product.id));
  protected readonly pickerProducts = computed(() => this.catalog());
  /** The main owner is never listed again as an auxiliary. */
  protected readonly ownerExcluded = computed(() => {
    const id = this.ownerId();
    return id === null ? [] : [id];
  });
  protected readonly knownAssignees = computed<StoreUserOption[]>(() =>
    (this.opportunity()?.assignees ?? []).map((person) => ({
      id: person.id,
      name: personName(person) || `Usuario #${person.id}`,
    })),
  );
  protected readonly assigneeNames = computed(() =>
    (this.opportunity()?.assignees ?? []).map((person) => personName(person)).filter(Boolean).join(', '),
  );
  /** Placeholder shows the probability the stage gives when the field is empty. */
  protected readonly stageProbabilityPlaceholder = computed(() => {
    const o = this.opportunity();
    const stage = o
      ? o.stage
      : this.availableStages().find((candidate) => candidate.id === this.stageId());
    const value = stage?.probability;
    return value === null || value === undefined ? 'Según la etapa' : `Según la etapa: ${value} %`;
  });
  private readonly newCustomerId = computed(() =>
    this.customerLocked() ? this.presetCustomer()!.id : (this.customer()?.id ?? null),
  );
  protected readonly customerIdForQuotes = computed(
    () => this.opportunity()?.customer?.id ?? this.newCustomerId(),
  );
  protected readonly productsFull = computed(() => this.products().length >= MAX_PRODUCTS);
  /** Own probability must be an integer from 0 to 100 (empty = the stage's). */
  protected readonly probabilityError = computed<string | null>(() => {
    const raw = this.probability();
    if (raw === '' || raw === null) return null;
    const value = Number(raw);
    return Number.isInteger(value) && value >= 0 && value <= 100
      ? null
      : 'La probabilidad debe ser un número entero entre 0 y 100.';
  });
  protected readonly canSave = computed(
    () =>
      !this.probabilityError() &&
      !!this.title().trim() &&
      (!!this.opportunity() || (!!this.newCustomerId() && !!this.stageId())),
  );

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      const o = this.opportunity();
      untracked(() => {
        const preset = o ? null : this.presetCustomer();
        this.customer.set(
          preset ? { id: preset.id, name: personName(preset) || 'Este cliente' } : null,
        );
        this.title.set(o?.title ?? '');
        this.amount.set(o?.amount ?? '');
        this.expectedDate.set(o?.expected_close_date ?? '');
        this.pipelineId.set(o ? null : this.initialPipelineId());
        this.stageId.set(o?.stage_id ?? this.initialStageId());
        this.ownerId.set(o ? (o.owner?.id ?? null) : this.auth.userId());
        this.ownerLabel.set(o ? personName(o.owner) || null : this.auth.userName());
        this.quotationId.set(o?.quotation?.id ?? null);
        this.personType.set(o?.person_type ?? '');
        this.source.set(o?.source ?? '');
        this.probability.set(o?.own_probability ?? '');
        this.assigneeIds.set((o?.assignees ?? []).map((person) => person.id));
        this.products.set((o?.products ?? []).map((product) => ({ id: product.id, name: product.name })));
        this.pickerOpen.set(false);
        this.quotationOptions.set(
          o?.quotation
            ? [{ value: o.quotation.id, label: o.quotation.quotation_number }]
            : [],
        );
        const quotesFor = o?.customer?.id ?? preset?.id;
        if (quotesFor) void this.loadQuotations(quotesFor);
      });
    });
  }

  private initialPipelineId(): number | null {
    const pipelines = this.pipelines();
    if (!pipelines.length) return null;
    const preset = this.presetPipelineId();
    return (
      pipelines.find((pipeline) => pipeline.id === preset) ??
      pipelines.find((pipeline) => pipeline.is_default) ??
      pipelines[0]
    ).id;
  }

  /** The preset stage when it can be chosen here, else the first open one. */
  private initialStageId(): number | null {
    const options = this.stageOptions();
    const preset = this.presetStageId();
    if (preset !== null && options.some((option) => option.value === preset)) return preset;
    return (options[0]?.value as number | undefined) ?? null;
  }

  /** The catalog loads the first time the picker opens, never with the form. */
  openProductPicker(): void {
    if (this.productsFull()) return;
    this.pickerLoaded.set(true);
    this.pickerOpen.set(true);
    if (this.catalog().length || this.pickerLoading()) return;
    void this.loadCatalog('');
  }

  /** Searches the whole catalog on the server, debounced while typing. */
  onPickerSearch(term: string): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      void this.loadCatalog(term.trim());
    }, PRODUCT_SEARCH_DEBOUNCE_MS);
  }

  protected onPickerClosed(): void {
    this.pickerOpen.set(false);
    this.resetSearch();
  }

  /** The picker clears its box on close: bring the default list back. */
  private resetSearch(): void {
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    if (this.lastSearch) void this.loadCatalog('');
  }

  private async loadCatalog(search: string): Promise<void> {
    const request = ++this.searchRequest;
    this.lastSearch = search;
    this.pickerLoading.set(true);
    try {
      const response = await firstValueFrom(
        this.injector.get(ProductsService).getProducts({
          limit: search ? 50 : 200,
          state: ProductState.ACTIVE,
          ...(search ? { search } : {}),
        }),
      );
      if (request !== this.searchRequest) return;
      const options = (response.data ?? []).map((product) => ({
        id: product.id,
        name: product.name,
        category: product.category?.name ?? product.categories?.[0]?.name,
        imageUrl: product.image_url,
      }));
      options.forEach((option) => this.productNames.set(option.id, option.name));
      this.catalog.set(options);
    } catch (error) {
      if (request === this.searchRequest) this.toast.error(parseApiError(error).userMessage);
    } finally {
      if (request === this.searchRequest) this.pickerLoading.set(false);
    }
  }

  onProductsPicked(ids: number[]): void {
    const names = this.productNames;
    const current = new Set(this.productIds());
    const added = ids
      .filter((id) => !current.has(id))
      .map((id) => ({ id, name: names.get(id) ?? `Producto #${id}` }));
    this.products.update((list) => [...list, ...added].slice(0, MAX_PRODUCTS));
    this.pickerOpen.set(false);
    this.resetSearch();
  }

  removeProduct(id: number): void {
    this.products.update((list) => list.filter((product) => product.id !== id));
  }

  /** Changing the main owner drops them from the auxiliaries. */
  private dropOwnerFromAssignees(ownerId: number | null): void {
    if (ownerId === null) return;
    this.assigneeIds.update((ids) => ids.filter((id) => id !== ownerId));
  }

  onOwner(ownerId: number | null): void {
    this.ownerId.set(ownerId);
    this.dropOwnerFromAssignees(ownerId);
  }

  onPipeline(value: string | number | null): void {
    this.pipelineId.set(value ? +value : null);
    this.stageId.set((this.stageOptions()[0]?.value as number | undefined) ?? null);
  }

  onCustomer(customer: CustomerSelectOption | null): void {
    this.customer.set(customer);
    this.quotationId.set(null);
    this.quotationOptions.set([]);
    if (customer) void this.loadQuotations(customer.id);
  }

  private async loadQuotations(customerId: number): Promise<void> {
    if (!this.canReadQuotations()) return;
    try {
      const rows = await firstValueFrom(this.crm.customerQuotations(customerId));
      this.quotationOptions.set(
        rows.map((row) => ({
          value: row.id,
          label: `${row.quotation_number} · ${row.status}`,
        })),
      );
    } catch {
      // Linking a quotation is optional.
    }
  }

  async save(): Promise<void> {
    if (!this.canSave() || this.saving()) return;
    this.saving.set(true);
    const o = this.opportunity();
    const rawAmount = this.amount();
    const amount =
      rawAmount === '' || rawAmount === null ? null : Number(rawAmount);
    const body: SaveCrmOpportunity = {
      title: this.title().trim(),
      amount: amount !== null && Number.isFinite(amount) ? amount : null,
      expected_close_date: this.expectedDate() || null,
      quotation_id: this.quotationId(),
      ...(this.canSeeAll() ? { owner_user_id: this.ownerId() } : {}),
    };
    const rawProbability = this.probability();
    const probability =
      rawProbability === '' || rawProbability === null ? null : Number(rawProbability);
    const extras: SaveCrmOpportunity = {
      person_type: this.personType() || null,
      source: this.source() || null,
      probability: probability !== null && Number.isFinite(probability) ? probability : null,
      product_ids: this.productIds(),
      ...(this.canSeeAll() ? { assignee_ids: this.assigneeIds() } : {}),
    };
    if (!o) {
      // On create the backend derives what is left empty.
      if (!extras.person_type) delete extras.person_type;
      if (!extras.source) delete extras.source;
      if (extras.probability === null) delete extras.probability;
      if (!extras.product_ids?.length) delete extras.product_ids;
      if (!extras.assignee_ids?.length) delete extras.assignee_ids;
    }
    Object.assign(body, extras);
    try {
      const result = o
        ? await firstValueFrom(this.crm.updateOpportunity(o.id, body))
        : await firstValueFrom(
            this.crm.createOpportunity({
              ...body,
              customer_id: this.newCustomerId()!,
              stage_id: this.stageId()!,
              amount: body.amount ?? undefined,
              expected_close_date: body.expected_close_date ?? undefined,
              quotation_id: body.quotation_id ?? undefined,
            }),
          );
      this.toast.success(o ? 'Oportunidad actualizada' : 'Oportunidad creada');
      this.saved.emit(result);
      this.isOpen.set(false);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.saving.set(false);
    }
  }
}
