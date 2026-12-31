import { Component, computed, inject, input, model } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  MultiSelectorComponent,
  SelectorComponent,
} from '../../../../../../shared/components';
import { AccessGateService } from '../../../../../../core/services/access-gate.service';
import { OpportunityStatus } from '../shared/crm-segments.interface';
import {
  BIRTHDAY_OPTIONS,
  CONDITIONS,
  ConditionDef,
  ConditionDraft,
  ConditionInput,
  ConditionKind,
  ConditionsDraft,
  MAX_CONDITIONS,
  MAX_LIST_VALUES,
  RFM_GROUPS,
  conditionDef,
  newCondition,
  picksFromList,
  ruleFromCondition,
} from './segment-conditions.utils';
import { SegmentStatusesComponent } from './segment-statuses.component';
import { SelectOption, offeredOptions } from './segments.utils';

const CONTROL =
  'h-10 rounded-xl border border-border bg-surface px-3 text-sm text-text-primary focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20';

/** Texts of each list of values, and what an id that no longer exists is called. */
const LISTS: Partial<Record<ConditionInput, { name: string; placeholder: string; missing: string }>> = {
  tag: { name: 'Etiqueta', placeholder: 'Elige una o varias etiquetas', missing: '(etiqueta eliminada)' },
  pipeline: { name: 'Pipeline', placeholder: 'Elige uno o varios pipelines', missing: '(pipeline eliminado)' },
  stage: { name: 'Etapa del pipeline', placeholder: 'Elige una o varias etapas', missing: '(etapa eliminada)' },
  ad: { name: 'Anuncio', placeholder: 'Elige uno o varios anuncios', missing: '(anuncio eliminado)' },
  ad_campaign: { name: 'Campaña de anuncios', placeholder: 'Elige una o varias campañas', missing: '(campaña eliminada)' },
  city: { name: 'Ciudad', placeholder: 'Elige una o varias ciudades', missing: '' },
  birthday: { name: 'Cuándo cumple años', placeholder: 'Elige cuándo', missing: '' },
  rfm: { name: 'Tipo de cliente', placeholder: 'Elige uno o varios grupos', missing: '' },
};

/**
 * Guided conditions of a segment (QUI-1134): one row per business condition
 * («Compró al menos [3] veces»), each with its own guided input. Tags,
 * pipelines, stages and cities come from the store; a condition whose options
 * could not be loaded is not offered. Every list can be searched and takes
 * several values (QUI-1480).
 */
@Component({
  selector: 'app-crm-segment-conditions',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    IconComponent,
    InputComponent,
    MultiSelectorComponent,
    SelectorComponent,
    SegmentStatusesComponent,
  ],
  template: `
    <div class="flex flex-col gap-3">
      <div class="flex flex-wrap items-center gap-2 text-sm text-text-secondary">
        <span>Incluir a los clientes que cumplan</span>
        <select
          [class]="control"
          aria-label="Cómo combinar las condiciones"
          [ngModel]="draft().op"
          (ngModelChange)="setOp($event)"
        >
          <option value="and">todas las condiciones</option>
          <option value="or">al menos una condición</option>
        </select>
      </div>

      @for (condition of draft().conditions; track condition.uid; let i = $index) {
        @let def = defOf(condition);
        <div
          class="flex flex-col gap-2 rounded-xl border p-3 md:flex-row md:flex-wrap md:items-center"
          [class.border-border]="isComplete(condition)"
          [class.border-warning]="!isComplete(condition)"
        >
          <div class="w-full md:w-72">
            <app-selector
              size="sm"
              [searchable]="true"
              searchPlaceholder="Buscar condición..."
              [ariaLabel]="'Condición ' + (i + 1)"
              [options]="kindOptions()"
              [value]="condition.kind"
              (valueChange)="setKind(condition.uid, $event)"
            ></app-selector>
          </div>

          <div class="flex min-w-0 flex-wrap items-center gap-2 text-sm text-text-primary md:flex-1">
            @if (def.before) {
              <span>{{ def.before }}</span>
            }
            @switch (def.input) {
              @case ('count') {
                <input
                  type="number"
                  min="1"
                  step="1"
                  inputmode="numeric"
                  [class]="control + ' w-24'"
                  [attr.aria-label]="def.counts ?? 'Número de compras'"
                  [ngModel]="condition.value"
                  (ngModelChange)="setValue(condition.uid, $event)"
                />
              }
              @case ('days') {
                <input
                  type="number"
                  min="1"
                  max="3650"
                  step="1"
                  inputmode="numeric"
                  [class]="control + ' w-24'"
                  aria-label="Días"
                  [ngModel]="condition.value"
                  (ngModelChange)="setValue(condition.uid, $event)"
                />
              }
              @case ('amount') {
                <div class="w-44">
                  <app-input
                    [currency]="true"
                    placeholder="Monto"
                    [ngModel]="condition.value ? +condition.value : null"
                    (ngModelChange)="setValue(condition.uid, $event)"
                  ></app-input>
                </div>
              }
            }
            @if (listOf(def.input); as list) {
              <div class="w-full md:min-w-64 md:flex-1">
                <app-multi-selector
                  size="sm"
                  [ariaLabel]="list.name"
                  [placeholder]="list.placeholder"
                  [maxSelected]="maxValues"
                  [options]="options()[def.input] ?? []"
                  [ngModel]="condition.values"
                  (ngModelChange)="setValues(condition.uid, $event)"
                ></app-multi-selector>
              </div>
            }
            @if (def.after) {
              <span>{{ def.after }}</span>
            }
          </div>

          <button
            type="button"
            class="ml-auto inline-flex h-8 w-8 items-center justify-center rounded-md text-text-secondary hover:bg-border disabled:opacity-40"
            aria-label="Quitar condición"
            [disabled]="draft().conditions.length <= 1"
            (click)="remove(condition.uid)"
          >
            <app-icon name="x" [size]="16"></app-icon>
          </button>
          @if (def.input === 'pipeline') {
            <app-crm-segment-statuses
              class="w-full"
              [statuses]="condition.statuses"
              (statusesChange)="setStatuses(condition.uid, $event)"
            ></app-crm-segment-statuses>
          }
          @if (def.kind === 'birthday') {
            <p class="w-full text-xs text-text-secondary">
              Usa la fecha de nacimiento registrada en el perfil de miembro del cliente.
            </p>
          }
        </div>
      }

      <div>
        <app-button variant="outline" size="sm" [disabled]="!canAdd()" (clicked)="add()">
          <app-icon name="plus" [size]="14" slot="icon"></app-icon>
          Agregar condición
        </app-button>
      </div>
    </div>
  `,
})
export class SegmentConditionsComponent {
  readonly draft = model.required<ConditionsDraft>();
  /** Store values; an empty list hides the condition that needs it. */
  readonly tags = input<SelectOption[]>([]);
  readonly pipelines = input<SelectOption[]>([]);
  readonly stages = input<SelectOption[]>([]);
  readonly cities = input<string[]>([]);
  readonly ads = input<SelectOption[]>([]);
  readonly adCampaigns = input<SelectOption[]>([]);

  protected readonly control = CONTROL;
  protected readonly maxValues = MAX_LIST_VALUES;

  private readonly gate = inject(AccessGateService);
  protected readonly available = computed<ConditionDef[]>(() => {
    const used = new Set(this.draft().conditions.map((condition) => condition.kind));
    return CONDITIONS.filter((def) => used.has(def.kind) || this.hasOptions(def));
  });
  protected readonly kindOptions = computed(() =>
    this.available().map((def) => ({ value: def.kind, label: def.label })),
  );
  /** Options of each list; what a saved rule uses stays even if it was deleted or turned off. */
  protected readonly options = computed<Partial<Record<ConditionInput, SelectOption[]>>>(() => {
    const cities = this.cities().map((city) => ({ value: city, label: city }));
    // A saved city may no longer be in any address: it keeps its own name.
    const known = new Set(this.cities());
    for (const city of this.usedValues('city')) {
      if (!known.has(city)) cities.push({ value: city, label: city });
      known.add(city);
    }
    return {
      tag: this.offered('tag', this.tags()),
      pipeline: this.offered('pipeline', this.pipelines()),
      stage: this.offered('stage', this.stages()),
      ad: this.offered('ad', this.ads()),
      ad_campaign: this.offered('ad_campaign', this.adCampaigns()),
      city: cities,
      birthday: BIRTHDAY_OPTIONS.map(({ value, label }) => ({ value, label })),
      rfm: RFM_GROUPS.map((group) => ({ value: group, label: group })),
    };
  });
  protected readonly canAdd = computed(() => this.draft().conditions.length < MAX_CONDITIONS);

  protected defOf(condition: ConditionDraft): ConditionDef {
    return conditionDef(condition.kind);
  }

  protected isComplete(condition: ConditionDraft): boolean {
    return ruleFromCondition(condition) !== null;
  }

  protected listOf(input: ConditionInput) {
    return LISTS[input];
  }

  protected setOp(op: 'and' | 'or'): void {
    this.draft.update((draft) => ({ ...draft, op }));
  }

  protected setKind(uid: number, kind: string | number | null): void {
    const def = CONDITIONS.find((item) => item.kind === kind);
    if (!def) return;
    this.replace(uid, (condition) => {
      if (condition.kind === def.kind) return condition;
      // «Está en…» ↔ «No está en…» reads the same list: keep what was picked.
      const sameList = picksFromList(def) && conditionDef(condition.kind).input === def.input;
      return {
        ...newCondition(def.kind, ...(sameList ? ([condition.values, condition.statuses] as const) : [])),
        uid,
      };
    });
  }

  protected setValues(uid: number, values: readonly (string | number)[]): void {
    this.replace(uid, (condition) => ({ ...condition, values: values.map(String) }));
  }

  protected setStatuses(uid: number, statuses: OpportunityStatus[]): void {
    this.replace(uid, (condition) => ({ ...condition, statuses }));
  }

  protected setValue(uid: number, value: unknown): void {
    const text = value === null || value === undefined ? '' : String(value);
    this.replace(uid, (condition) => ({ ...condition, value: text }));
  }

  protected add(): void {
    if (!this.canAdd()) return;
    const used = new Set(this.draft().conditions.map((condition) => condition.kind));
    const next = this.available().find((def) => !used.has(def.kind)) ?? this.available()[0];
    this.draft.update((draft) => ({
      ...draft,
      conditions: [...draft.conditions, newCondition(next.kind)],
    }));
  }

  protected remove(uid: number): void {
    if (this.draft().conditions.length <= 1) return;
    this.draft.update((draft) => ({
      ...draft,
      conditions: draft.conditions.filter((condition) => condition.uid !== uid),
    }));
  }

  private offered(input: ConditionInput, options: SelectOption[]): SelectOption[] {
    return offeredOptions(options, this.usedValues(input), LISTS[input]?.missing ?? '');
  }

  private usedValues(input: ConditionInput): string[] {
    return this.draft()
      .conditions.filter((condition) => conditionDef(condition.kind).input === input)
      .flatMap((condition) => condition.values);
  }

  private hasOptions(def: ConditionDef): boolean {
    if (def.loyalty) return this.gate.loyaltyAvailable();
    if (def.input === 'tag') return this.tags().length > 0;
    if (def.input === 'pipeline') return this.pipelines().length > 0;
    if (def.input === 'stage') return this.stages().length > 0;
    if (def.input === 'ad') return this.ads().length > 0;
    if (def.input === 'ad_campaign') return this.adCampaigns().length > 0;
    if (def.input === 'city') return this.cities().length > 0;
    return true;
  }

  private replace(uid: number, fn: (condition: ConditionDraft) => ConditionDraft): void {
    this.draft.update((draft) => ({
      ...draft,
      conditions: draft.conditions.map((condition) =>
        condition.uid === uid ? fn(condition) : condition,
      ),
    }));
  }
}
