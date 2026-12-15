import { Component, computed, input, model } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonComponent, IconComponent, InputComponent } from '../../../../../../shared/components';
import {
  BIRTHDAY_OPTIONS,
  CONDITIONS,
  ConditionDef,
  ConditionDraft,
  ConditionKind,
  ConditionsDraft,
  MAX_CONDITIONS,
  RFM_GROUPS,
  conditionDef,
  newCondition,
  ruleFromCondition,
} from './segment-conditions.utils';
import { SelectOption, withMissingOptions } from './segments.utils';

const CONTROL =
  'h-10 rounded-xl border border-border bg-surface px-3 text-sm text-text-primary focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20';

/**
 * Guided conditions of a segment (QUI-1134): one row per business condition
 * («Compró al menos [3] veces»), each with its own guided input. Tags,
 * stages and cities come from the store; a condition whose options could not
 * be loaded is not offered.
 */
@Component({
  selector: 'app-crm-segment-conditions',
  standalone: true,
  imports: [FormsModule, ButtonComponent, IconComponent, InputComponent],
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
          <select
            [class]="control"
            [attr.aria-label]="'Condición ' + (i + 1)"
            [ngModel]="condition.kind"
            (ngModelChange)="setKind(condition.uid, $event)"
          >
            @for (option of available(); track option.kind) {
              <option [value]="option.kind">{{ option.label }}</option>
            }
          </select>

          <div class="flex flex-wrap items-center gap-2 text-sm text-text-primary">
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
                  aria-label="Número de compras"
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
              @case ('tag') {
                <select
                  [class]="control"
                  aria-label="Etiqueta"
                  [ngModel]="condition.value"
                  (ngModelChange)="setValue(condition.uid, $event)"
                >
                  <option value="">Elige una etiqueta</option>
                  @for (option of tags(); track option.value) {
                    <option [value]="option.value">{{ option.label }}</option>
                  }
                </select>
              }
              @case ('stage') {
                <select
                  [class]="control"
                  aria-label="Etapa del pipeline"
                  [ngModel]="condition.value"
                  (ngModelChange)="setValue(condition.uid, $event)"
                >
                  <option value="">Elige una etapa</option>
                  @for (option of stages(); track option.value) {
                    <option [value]="option.value">{{ option.label }}</option>
                  }
                </select>
              }
              @case ('ad') {
                <select
                  [class]="control"
                  aria-label="Anuncio"
                  [ngModel]="condition.value"
                  (ngModelChange)="setValue(condition.uid, $event)"
                >
                  <option value="">Elige un anuncio</option>
                  @for (option of adOptions(); track option.value) {
                    <option [value]="option.value">{{ option.label }}</option>
                  }
                </select>
              }
              @case ('ad_campaign') {
                <select
                  [class]="control"
                  aria-label="Campaña de anuncios"
                  [ngModel]="condition.value"
                  (ngModelChange)="setValue(condition.uid, $event)"
                >
                  <option value="">Elige una campaña</option>
                  @for (option of adCampaignOptions(); track option.value) {
                    <option [value]="option.value">{{ option.label }}</option>
                  }
                </select>
              }
              @case ('city') {
                <select
                  [class]="control"
                  aria-label="Ciudad"
                  [ngModel]="condition.value"
                  (ngModelChange)="setValue(condition.uid, $event)"
                >
                  <option value="">Elige una ciudad</option>
                  @if (condition.value && !hasCity(condition.value)) {
                    <option [value]="condition.value">{{ condition.value }}</option>
                  }
                  @for (city of cities(); track city) {
                    <option [value]="city">{{ city }}</option>
                  }
                </select>
              }
              @case ('birthday') {
                <select
                  [class]="control"
                  aria-label="Cuándo cumple años"
                  [ngModel]="condition.value"
                  (ngModelChange)="setValue(condition.uid, $event)"
                >
                  @for (option of birthdays; track option.value) {
                    <option [value]="option.value">{{ option.label }}</option>
                  }
                </select>
              }
              @case ('rfm') {
                <select
                  [class]="control"
                  aria-label="Tipo de cliente"
                  [ngModel]="condition.value"
                  (ngModelChange)="setValue(condition.uid, $event)"
                >
                  @for (group of rfmGroups; track group) {
                    <option [value]="group">{{ group }}</option>
                  }
                </select>
              }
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
  readonly stages = input<SelectOption[]>([]);
  readonly cities = input<string[]>([]);
  readonly ads = input<SelectOption[]>([]);
  readonly adCampaigns = input<SelectOption[]>([]);

  protected readonly control = CONTROL;
  protected readonly birthdays = BIRTHDAY_OPTIONS;
  protected readonly rfmGroups = RFM_GROUPS;

  protected readonly available = computed<ConditionDef[]>(() => {
    const used = new Set(this.draft().conditions.map((condition) => condition.kind));
    return CONDITIONS.filter((def) => used.has(def.kind) || this.hasOptions(def));
  });
  /** Saved ids of deleted ads/campaigns keep an «(… eliminado)» option. */
  protected readonly adOptions = computed(() =>
    withMissingOptions(this.ads(), this.usedValues('from_ad'), '(anuncio eliminado)'),
  );
  protected readonly adCampaignOptions = computed(() =>
    withMissingOptions(this.adCampaigns(), this.usedValues('from_ad_campaign'), '(campaña eliminada)'),
  );
  protected readonly canAdd = computed(() => this.draft().conditions.length < MAX_CONDITIONS);

  protected defOf(condition: ConditionDraft): ConditionDef {
    return conditionDef(condition.kind);
  }

  protected isComplete(condition: ConditionDraft): boolean {
    return ruleFromCondition(condition) !== null;
  }

  protected hasCity(value: string): boolean {
    return this.cities().includes(value);
  }

  protected setOp(op: 'and' | 'or'): void {
    this.draft.update((draft) => ({ ...draft, op }));
  }

  protected setKind(uid: number, kind: ConditionKind): void {
    this.replace(uid, () => ({ ...newCondition(kind), uid }));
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

  private usedValues(kind: ConditionKind): string[] {
    return this.draft()
      .conditions.filter((condition) => condition.kind === kind)
      .map((condition) => condition.value);
  }

  private hasOptions(def: ConditionDef): boolean {
    if (def.input === 'tag') return this.tags().length > 0;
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
