import { Component, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  StepsLineComponent,
  StepsLineItem,
  TextareaComponent,
  ToastService,
} from '../../../../../../shared/components';
import { CurrencyFormatService, CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmService } from '../shared/crm.service';
import { CrmAdsService } from '../shared/crm-ads.service';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CrmSegment, SegmentGroup, SegmentPreview } from '../shared/crm-segments.interface';
import { adLabel, formatDateOnly } from '../shared/crm.utils';
import { SegmentBuilderComponent } from './segment-builder.component';
import { SegmentConditionsComponent } from './segment-conditions.component';
import {
  ConditionLabels,
  ConditionsDraft,
  SEGMENT_TEMPLATES,
  SegmentPreset,
  SegmentTemplate,
  conditionsFromFilter,
  draftFromTemplate,
  filterFromConditions,
  newCondition,
  segmentSentence,
} from './segment-conditions.utils';
import {
  GroupDraft,
  SelectOption,
  draftFromFilter,
  filterFromDraft,
  newGroup,
  pipelineOptions,
  stageOptions,
} from './segments.utils';

type SegmentType = 'rules' | 'manual';
type ConditionsMode = 'guided' | 'advanced';

const STEPS: StepsLineItem[] = [
  { label: 'Nombre' },
  { label: 'Tipo' },
  { label: 'Condiciones' },
  { label: 'Confirmar' },
];
/** Customers listed under the live count. */
const SAMPLE_SIZE = 8;
/** Wait after the last change before counting again. */
const PREVIEW_DEBOUNCE_MS = 450;

function emptyConditions(): ConditionsDraft {
  return { op: 'and', conditions: [newCondition('orders_at_least')] };
}

/**
 * Create, edit or duplicate a segment with a step-by-step wizard (QUI-1134):
 * name and description, type (rules or manual), conditions in business
 * language with a live summary, count and sample, and a confirmation.
 * Segments the guided conditions cannot show open in the advanced builder;
 * contact data of the sample is masked by the API.
 */
@Component({
  selector: 'app-crm-segment-form-modal',
  standalone: true,
  imports: [
    FormsModule,
    CurrencyPipe,
    ButtonComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    SegmentBuilderComponent,
    SegmentConditionsComponent,
    StepsLineComponent,
    TextareaComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="title()"
      subtitle="Agrupa a tus clientes en cuatro pasos y mira a quién incluye mientras lo armas."
      size="lg"
      [fullScreenOnMobile]="true"
    >
      @if (isOpen()) {
        <div class="flex flex-col gap-4">
          <app-steps-line
            [steps]="steps"
            [currentStep]="step()"
            size="sm"
            [clickable]="true"
            (stepClicked)="goTo($event)"
          ></app-steps-line>

          @switch (step()) {
            @case (0) {
              @if (!editing()) {
                <div class="flex flex-col gap-2">
                  <span class="flex items-center gap-2 text-sm font-medium text-text-primary">
                    <app-icon name="sparkles" [size]="16"></app-icon>
                    Empieza con una plantilla
                  </span>
                  <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    @for (template of templates; track template.key) {
                      <button
                        type="button"
                        class="flex items-start gap-3 rounded-xl border border-border p-3 text-left transition-colors hover:border-primary hover:bg-primary/5"
                        [attr.data-template]="template.key"
                        (click)="useTemplate(template)"
                      >
                        <span class="mt-0.5 text-primary">
                          <app-icon [name]="template.icon" [size]="18"></app-icon>
                        </span>
                        <span class="flex flex-col gap-0.5">
                          <span class="text-sm font-medium text-text-primary">{{ template.name }}</span>
                          <span class="text-xs text-text-secondary">{{ template.description }}</span>
                        </span>
                      </button>
                    }
                  </div>
                  <p class="text-xs text-text-secondary">O ponle nombre y arma las condiciones tú mismo.</p>
                </div>
              }
              <app-input
                label="Nombre del segmento"
                placeholder="Ej.: Clientes inactivos"
                [maxlength]="120"
                [ngModel]="name()"
                (ngModelChange)="name.set($event)"
              ></app-input>
              <app-textarea
                label="Descripción (opcional)"
                [rows]="2"
                [ngModel]="description()"
                (ngModelChange)="description.set($event)"
              ></app-textarea>
            }

            @case (1) {
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2" role="radiogroup" aria-label="Tipo de segmento">
                <button
                  type="button"
                  role="radio"
                  [attr.aria-checked]="type() === 'rules'"
                  class="flex flex-col gap-1 rounded-xl border p-4 text-left transition-colors"
                  [class]="type() === 'rules' ? 'border-primary bg-primary/5' : 'border-border hover:border-primary'"
                  (click)="type.set('rules')"
                >
                  <span class="flex items-center gap-2 text-sm font-medium text-text-primary">
                    <app-icon name="filter" [size]="16"></app-icon>
                    Con condiciones
                  </span>
                  <span class="text-xs text-text-secondary">
                    Los clientes entran y salen solos según las condiciones que elijas.
                  </span>
                </button>
                <button
                  type="button"
                  role="radio"
                  [attr.aria-checked]="type() === 'manual'"
                  [disabled]="!canBeManual()"
                  class="flex flex-col gap-1 rounded-xl border p-4 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50"
                  [class]="type() === 'manual' ? 'border-primary bg-primary/5' : 'border-border hover:border-primary'"
                  (click)="type.set('manual')"
                >
                  <span class="flex items-center gap-2 text-sm font-medium text-text-primary">
                    <app-icon name="user-check" [size]="16"></app-icon>
                    Manual
                  </span>
                  <span class="text-xs text-text-secondary">
                    Tú eliges a los clientes, uno por uno, desde su ficha.
                  </span>
                </button>
              </div>
              @if (!canBeManual()) {
                <p class="text-xs text-text-secondary">Un segmento con condiciones no se puede volver manual.</p>
              }
            }

            @case (2) {
              @if (type() === 'manual') {
                <p class="rounded-xl border border-primary/25 bg-primary/5 p-3 text-sm text-text-secondary">
                  Los segmentos manuales no tienen condiciones: agrega clientes desde su ficha, desde la lista
                  de clientes («Agregar a segmento») o importando un archivo. Si quieres
                  que los clientes entren solos, vuelve al paso anterior y elige «Con condiciones».
                </p>
              } @else if (unsupported()) {
                <p class="rounded-xl border border-border p-3 text-sm text-text-secondary">
                  Este segmento usa reglas que el editor no puede mostrar. Puedes cambiar su nombre y
                  descripción; las reglas se conservan tal como están.
                </p>
              } @else {
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span class="text-sm font-medium text-text-primary">
                    {{ mode() === 'guided' ? '¿Qué clientes quieres agrupar?' : 'Reglas avanzadas' }}
                  </span>
                  <app-button variant="ghost" size="sm" (clicked)="toggleMode()">
                    <app-icon [name]="mode() === 'guided' ? 'layers' : 'list-checks'" [size]="14" slot="icon"></app-icon>
                    {{ mode() === 'guided' ? 'Opciones avanzadas' : 'Volver a condiciones simples' }}
                  </app-button>
                </div>
                @if (mode() === 'guided') {
                  <app-crm-segment-conditions
                    [(draft)]="conditions"
                    [tags]="tags()"
                    [pipelines]="pipelines()"
                    [stages]="stages()"
                    [cities]="cities()"
                    [ads]="ads()"
                    [adCampaigns]="adCampaigns()"
                  ></app-crm-segment-conditions>
                } @else {
                  <app-crm-segment-builder [(draft)]="advanced"></app-crm-segment-builder>
                }
              }
            }

            @case (3) {
              <dl class="flex flex-col gap-2 rounded-2xl border border-border p-3 text-sm">
                <div class="flex flex-wrap gap-x-2">
                  <dt class="text-text-secondary">Nombre:</dt>
                  <dd class="font-medium text-text-primary">{{ name().trim() }}</dd>
                </div>
                @if (description().trim()) {
                  <div class="flex flex-wrap gap-x-2">
                    <dt class="text-text-secondary">Descripción:</dt>
                    <dd class="text-text-primary">{{ description().trim() }}</dd>
                  </div>
                }
                <div class="flex flex-wrap gap-x-2">
                  <dt class="text-text-secondary">Tipo:</dt>
                  <dd class="text-text-primary">
                    {{ type() === 'manual' ? 'Manual (clientes que agregas desde su ficha)' : 'Con condiciones' }}
                  </dd>
                </div>
              </dl>
            }
          }

          @if (showPreview()) {
            <div class="flex flex-col gap-3 rounded-2xl border border-border p-3" data-testid="segment-preview">
              <p class="flex items-start gap-2 text-sm font-medium text-text-primary" data-testid="segment-sentence">
                <app-icon name="users" [size]="16" class="mt-0.5 shrink-0"></app-icon>
                {{ sentence() }}
              </p>
              @if (previewError()) {
                <div class="flex flex-wrap items-center gap-2">
                  <p class="text-sm text-error">{{ previewError() }}</p>
                  <app-button variant="outline" size="sm" (clicked)="runPreview()">
                    <app-icon name="refresh-cw" [size]="14" slot="icon"></app-icon>
                    Reintentar
                  </app-button>
                </div>
              } @else if (previewing() && !preview()) {
                <p class="text-sm text-text-secondary" aria-live="polite">Contando clientes…</p>
              } @else if (preview(); as result) {
                <p class="text-sm text-text-primary" aria-live="polite">
                  <strong>{{ result.count }}</strong>
                  {{ result.count === 1 ? 'cliente cumple' : 'clientes cumplen' }} hoy estas condiciones.
                  @if (previewing()) {
                    <span class="text-xs text-text-secondary">Actualizando…</span>
                  }
                </p>
                @if (sample().length) {
                  <ul class="flex flex-col divide-y divide-border" role="list">
                    @for (customer of sample(); track customer.id) {
                      <li class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2 text-sm">
                        <span class="font-medium text-text-primary">
                          {{ customer.first_name }} {{ customer.last_name }}
                        </span>
                        <span class="text-xs text-text-secondary">
                          {{ customer.email || customer.phone || 'Sin contacto' }}
                        </span>
                        <span class="text-xs text-text-secondary">
                          {{ customer.orders_count }} compras · {{ +customer.total_spent | currency }}
                          @if (customer.last_order_at) {
                            · última {{ lastOrder(customer.last_order_at) }}
                          }
                        </span>
                      </li>
                    }
                  </ul>
                  @if (result.count > sample().length) {
                    <p class="text-xs text-muted">Muestra de {{ sample().length }} de {{ result.count }}.</p>
                  }
                }
              } @else {
                <p class="text-sm text-text-secondary">Completa las condiciones para ver cuántos clientes cumplen.</p>
              }
            </div>
          }
        </div>
      }

      <div slot="footer" class="flex flex-wrap justify-end gap-3">
        @if (step() === 0) {
          <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Cancelar</app-button>
        } @else {
          <app-button variant="outline" size="md" (clicked)="back()">
            <app-icon name="chevron-left" [size]="16" slot="icon"></app-icon>
            Atrás
          </app-button>
        }
        @if (step() < lastStep) {
          <app-button variant="primary" size="md" [disabled]="!stepValid(step())" (clicked)="next()">
            Siguiente
          </app-button>
        } @else {
          <app-button
            variant="primary"
            size="md"
            [disabled]="!canSave()"
            [loading]="saving()"
            (clicked)="save()"
          >
            Guardar segmento
          </app-button>
        }
      </div>
    </app-modal>
  `,
})
export class SegmentFormModalComponent {
  private readonly api = inject(CrmSegmentsService);
  private readonly crm = inject(CrmService);
  private readonly adsApi = inject(CrmAdsService);
  private readonly toast = inject(ToastService);
  private readonly currency = inject(CurrencyFormatService);

  readonly isOpen = model(false);
  /** Segment to edit or to copy; null creates a new one. */
  readonly segment = input<CrmSegment | null>(null);
  readonly duplicate = input(false);
  /** New segment that opens on its conditions, already filled in (QUI-1480). */
  readonly preset = input<SegmentPreset | null>(null);
  readonly saved = output<CrmSegment>();

  protected readonly steps = STEPS;
  protected readonly lastStep = STEPS.length - 1;
  protected readonly templates = SEGMENT_TEMPLATES;

  protected readonly step = signal(0);
  protected readonly name = signal('');
  protected readonly description = signal('');
  protected readonly type = signal<SegmentType>('rules');
  protected readonly mode = signal<ConditionsMode>('guided');
  protected readonly conditions = signal<ConditionsDraft>(emptyConditions());
  protected readonly advanced = signal<GroupDraft>(newGroup());
  protected readonly unsupported = signal(false);
  protected readonly preview = signal<SegmentPreview | null>(null);
  protected readonly previewError = signal<string | null>(null);
  protected readonly previewing = signal(false);
  protected readonly saving = signal(false);

  protected readonly tags = signal<SelectOption[]>([]);
  protected readonly pipelines = signal<SelectOption[]>([]);
  protected readonly stages = signal<SelectOption[]>([]);
  protected readonly cities = signal<string[]>([]);
  protected readonly ads = signal<SelectOption[]>([]);
  protected readonly adCampaigns = signal<SelectOption[]>([]);
  private lookupsLoaded = false;
  private previewToken = 0;
  private previewTimer: ReturnType<typeof setTimeout> | null = null;

  protected readonly editing = computed(() => !!this.segment() && !this.duplicate());
  protected readonly title = computed(() =>
    this.duplicate() ? 'Duplicar segmento' : this.segment() ? 'Editar segmento' : 'Nuevo segmento',
  );
  /** The API cannot turn a rule segment back into a manual one. */
  protected readonly canBeManual = computed(
    () => !this.editing() || this.segment()?.is_dynamic === false,
  );

  /** The API filter being built; null for a manual segment or while incomplete. */
  protected readonly filter = computed<SegmentGroup | null>(() => {
    if (this.type() === 'manual' || this.unsupported()) return null;
    return this.mode() === 'guided'
      ? filterFromConditions(this.conditions())
      : filterFromDraft(this.advanced());
  });

  private readonly labels = computed<ConditionLabels>(() => ({
    tags: new Map(this.tags().map((option) => [option.value, option.label])),
    pipelines: new Map(this.pipelines().map((option) => [option.value, option.label])),
    stages: new Map(this.stages().map((option) => [option.value, option.chipLabel ?? option.label])),
    ads: new Map(this.ads().map((option) => [option.value, option.label])),
    adCampaigns: new Map(this.adCampaigns().map((option) => [option.value, option.label])),
    money: (amount) => this.currency.format(amount, 0),
  }));

  protected readonly sentence = computed(() => {
    if (this.mode() === 'guided') return segmentSentence(this.conditions(), this.labels());
    const filter = this.filter();
    const guided = filter ? conditionsFromFilter(filter) : null;
    if (guided) return segmentSentence(guided, this.labels());
    return filter
      ? 'Clientes que cumplen las reglas avanzadas de abajo.'
      : 'Completa todas las reglas para ver a quién incluye.';
  });

  protected readonly showPreview = computed(
    () => this.type() === 'rules' && !this.unsupported() && this.step() >= 2,
  );
  protected readonly sample = computed(() => this.preview()?.sample.slice(0, SAMPLE_SIZE) ?? []);
  protected readonly lastOrder = formatDateOnly;

  protected readonly canSave = computed(() => [0, 1, 2].every((step) => this.stepValid(step)));

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      const segment = this.segment();
      const duplicate = this.duplicate();
      const preset = this.preset();
      untracked(() => this.reset(segment, duplicate, preset));
    });
    // Live count: any change to the conditions recounts after a short pause.
    effect((onCleanup) => {
      const filter = this.filter();
      const open = this.isOpen();
      untracked(() => {
        this.previewToken += 1;
        this.preview.set(null);
        this.previewError.set(null);
        this.previewing.set(false);
        if (!open || !filter) return;
        this.previewing.set(true);
        this.previewTimer = setTimeout(() => void this.runPreview(), PREVIEW_DEBOUNCE_MS);
      });
      onCleanup(() => this.clearTimer());
    });
  }

  protected stepValid(step: number): boolean {
    switch (step) {
      case 0:
        return !!this.name().trim();
      case 1:
        return this.type() === 'rules' || this.canBeManual();
      case 2:
        if (this.type() === 'manual') return true;
        return this.unsupported() ? this.editing() : !!this.filter();
      default:
        return true;
    }
  }

  protected goTo(target: number): void {
    if (target < this.step()) {
      this.step.set(target);
      return;
    }
    for (let step = this.step(); step < target; step += 1) {
      if (!this.stepValid(step)) return;
    }
    this.step.set(target);
  }

  protected next(): void {
    if (this.step() < this.lastStep && this.stepValid(this.step())) this.step.update((step) => step + 1);
  }

  protected back(): void {
    if (this.step() > 0) this.step.update((step) => step - 1);
  }

  protected useTemplate(template: SegmentTemplate): void {
    this.name.set(template.name);
    this.description.set(template.description);
    this.type.set('rules');
    this.mode.set('guided');
    this.unsupported.set(false);
    this.conditions.set(draftFromTemplate(template));
    this.step.set(2);
  }

  protected toggleMode(): void {
    if (this.mode() === 'guided') {
      const filter = filterFromConditions(this.conditions());
      if (!filter) {
        this.toast.warning('Completa las condiciones antes de pasar a las opciones avanzadas.');
        return;
      }
      const draft = draftFromFilter(filter);
      if (!draft) {
        this.toast.warning('Ciudad, cumpleaños y carrito abandonado solo están en las condiciones simples.');
        return;
      }
      this.advanced.set(draft);
      this.mode.set('advanced');
      return;
    }
    const filter = filterFromDraft(this.advanced());
    const guided = filter ? conditionsFromFilter(filter) : null;
    if (!guided) {
      this.toast.warning('Estas reglas usan grupos o campos que las condiciones simples no muestran.');
      return;
    }
    this.conditions.set(guided);
    this.mode.set('guided');
  }

  async runPreview(): Promise<void> {
    this.clearTimer();
    const filter = this.filter();
    if (!filter) return;
    const token = ++this.previewToken;
    this.previewing.set(true);
    this.previewError.set(null);
    try {
      const result = await firstValueFrom(this.api.previewSegment(filter));
      if (token === this.previewToken) this.preview.set(result);
    } catch (error) {
      if (token === this.previewToken) this.previewError.set(parseApiError(error).userMessage);
    } finally {
      if (token === this.previewToken) this.previewing.set(false);
    }
  }

  async save(): Promise<void> {
    if (!this.canSave() || this.saving()) return;
    this.saving.set(true);
    const segment = this.segment();
    const body = {
      name: this.name().trim(),
      description: this.description().trim() || null,
    };
    const filter = this.filter();
    try {
      let result: CrmSegment;
      if (this.editing() && segment) {
        result = await firstValueFrom(
          this.api.updateSegment(segment.id, filter ? { ...body, filter } : body),
        );
      } else if (this.type() === 'manual') {
        result = await firstValueFrom(this.api.createSegment({ ...body, is_dynamic: false }));
      } else {
        if (!filter) return;
        result = await firstValueFrom(this.api.createSegment({ ...body, filter }));
      }
      this.toast.success(this.editing() ? 'Segmento actualizado' : 'Segmento creado');
      this.saved.emit(result);
      this.isOpen.set(false);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.saving.set(false);
    }
  }

  private reset(segment: CrmSegment | null, duplicate: boolean, preset: SegmentPreset | null): void {
    this.step.set(0);
    this.preview.set(null);
    this.previewError.set(null);
    this.name.set(segment ? (duplicate ? `Copia de ${segment.name}`.slice(0, 120) : segment.name) : '');
    this.description.set(segment?.description ?? '');
    this.type.set(segment?.is_dynamic === false ? 'manual' : 'rules');
    this.mode.set('guided');
    this.unsupported.set(false);
    this.conditions.set(emptyConditions());
    this.advanced.set(newGroup());
    if (segment?.is_dynamic) {
      const guided = conditionsFromFilter(segment.filter);
      if (guided) {
        this.conditions.set(guided);
      } else {
        const draft = draftFromFilter(segment.filter);
        this.mode.set('advanced');
        this.unsupported.set(!draft);
        this.advanced.set(draft ?? newGroup());
      }
    }
    if (!segment && preset) {
      this.name.set(preset.name);
      this.conditions.set(conditionsFromFilter(preset.filter) ?? emptyConditions());
      this.step.set(2);
      // The stage may have been created after the options were read.
      this.lookupsLoaded = false;
    }
    void this.loadLookups();
  }

  private clearTimer(): void {
    if (this.previewTimer !== null) {
      clearTimeout(this.previewTimer);
      this.previewTimer = null;
    }
  }

  /** Store values of the guided conditions; a failed lookup only hides its condition. */
  private async loadLookups(): Promise<void> {
    if (this.lookupsLoaded) return;
    this.lookupsLoaded = true;
    await Promise.all([
      firstValueFrom(this.crm.tags())
        .then((tags) => this.tags.set(tags.map((tag) => ({ value: String(tag.id), label: tag.name }))))
        .catch(() => undefined),
      firstValueFrom(this.crm.pipelines())
        .then((pipelines) => {
          this.pipelines.set(pipelineOptions(pipelines));
          this.stages.set(stageOptions(pipelines));
        })
        .catch(() => undefined),
      firstValueFrom(this.adsApi.ads())
        .then((ads) => this.ads.set(ads.map((ad) => ({ value: String(ad.id), label: adLabel(ad) }))))
        .catch(() => undefined),
      firstValueFrom(this.adsApi.campaigns())
        .then((list) => this.adCampaigns.set(list.map((c) => ({ value: String(c.id), label: c.name }))))
        .catch(() => undefined),
      firstValueFrom(this.api.segmentCities())
        .then((cities) => this.cities.set(cities))
        .catch(() => undefined),
    ]);
  }
}
