import { Component, computed, inject, model, signal } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  MultiSelectorComponent,
  SelectorComponent,
} from '../../../../../../shared/components';
import { AccessGateService } from '../../../../../../core/services/access-gate.service';
import { CrmService } from '../shared/crm.service';
import { CrmAdsService } from '../shared/crm-ads.service';
import { adLabel } from '../shared/crm.utils';
import { SegmentOperator } from '../shared/crm-segments.interface';
import { DEFAULT_STATUSES, MAX_LIST_VALUES } from './segment-conditions.utils';
import { SegmentOwnerSelectComponent } from './segment-owner-select.component';
import { SegmentStatusesComponent } from './segment-statuses.component';
import {
  FieldDef,
  GroupDraft,
  RuleDraft,
  SEGMENT_FIELDS,
  SEGMENT_MAX_RULES,
  SelectOption,
  blankRule,
  countRules,
  fieldDef,
  newRule,
  nextUid,
  offeredOptions,
  operatorLabel,
  operatorsOf,
  pipelineOptions,
  stageOptions,
  usedFieldValues,
} from './segments.utils';

const CONTROL =
  'h-10 rounded-xl border border-border bg-surface px-3 text-sm text-text-primary focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20';

/** What a value that no longer exists is called, by kind of field. */
const MISSING_LABELS: Partial<Record<FieldDef['kind'], string>> = {
  tag: '(etiqueta eliminada)',
  pipeline: '(pipeline eliminado)',
  stage: '(etapa eliminada)',
  ad: '(anuncio eliminado)',
  ad_campaign: '(campaña eliminada)',
};

function mapGroup(group: GroupDraft, uid: number, fn: (g: GroupDraft) => GroupDraft): GroupDraft {
  if (group.uid === uid) return fn(group);
  return { ...group, groups: group.groups.map((child) => mapGroup(child, uid, fn)) };
}

/**
 * Rule builder of a segment: one top-level and/or group plus optional nested
 * groups of one level. Fields and operators come from the closed catalog of
 * `segments.utils.ts`; the draft is turned into the API filter by the parent.
 */
@Component({
  selector: 'app-crm-segment-builder',
  standalone: true,
  imports: [
    FormsModule,
    NgTemplateOutlet,
    ButtonComponent,
    IconComponent,
    MultiSelectorComponent,
    SelectorComponent,
    SegmentOwnerSelectComponent,
    SegmentStatusesComponent,
  ],
  template: `
    <ng-template #groupTpl let-group let-child="child">
      <div
        class="flex flex-col gap-3 rounded-2xl border border-border p-3"
        [style.background]="child ? 'var(--color-background)' : 'var(--color-surface, transparent)'"
      >
        <div class="flex flex-wrap items-center gap-2 text-sm text-text-secondary">
          <span>Cumplen</span>
          <select
            [class]="control"
            aria-label="Cómo combinar las reglas"
            [ngModel]="group.op"
            (ngModelChange)="setOp(group.uid, $event)"
          >
            <option value="and">todas las reglas</option>
            <option value="or">alguna de las reglas</option>
          </select>
          @if (child) {
            <app-button variant="ghost" size="sm" class="ml-auto" (clicked)="removeGroup(group.uid)">
              <app-icon name="trash-2" [size]="14" slot="icon"></app-icon>
              Quitar grupo
            </app-button>
          }
        </div>

        @for (rule of group.rules; track rule.uid) {
          @let def = defOf(rule);
          <div class="flex flex-col gap-2 rounded-xl bg-background p-2 md:flex-row md:flex-wrap md:items-center">
            <div class="w-full md:w-60">
              <app-selector
                size="sm"
                ariaLabel="Campo"
                [searchable]="true"
                searchPlaceholder="Buscar campo..."
                [options]="fieldOptions()"
                [value]="rule.field"
                (valueChange)="setField(group.uid, rule.uid, $event)"
              ></app-selector>
            </div>

            <select
              [class]="control"
              aria-label="Condición"
              [ngModel]="rule.cmp"
              (ngModelChange)="setCmp(group.uid, rule.uid, $event)"
            >
              @for (cmp of operators(def, rule); track cmp) {
                <option [value]="cmp">{{ opLabel(def, cmp) }}</option>
              }
            </select>

            @switch (mode(rule)) {
              @case ('bool') {
                <select
                  [class]="control"
                  aria-label="Valor"
                  [ngModel]="rule.value"
                  (ngModelChange)="patch(group.uid, rule.uid, { value: $event })"
                >
                  <option value="true">Sí</option>
                  <option value="false">No</option>
                </select>
              }
              @case ('days') {
                <input
                  type="number"
                  min="1"
                  max="3650"
                  step="1"
                  [class]="control + ' w-28'"
                  aria-label="Días"
                  [ngModel]="rule.value"
                  (ngModelChange)="patch(group.uid, rule.uid, { value: $event })"
                />
              }
              @case ('multi') {
                <div class="w-full md:min-w-64 md:flex-1">
                  @if (def.kind === 'owner') {
                    <app-crm-segment-owner-select
                      [values]="rule.multi"
                      (valuesChange)="patch(group.uid, rule.uid, { multi: $event })"
                    ></app-crm-segment-owner-select>
                  } @else {
                    <app-multi-selector
                      size="sm"
                      [ariaLabel]="def.label"
                      placeholder="Elige uno o varios"
                      [maxSelected]="maxValues"
                      [options]="options()[def.key]"
                      [ngModel]="rule.multi"
                      (ngModelChange)="setMulti(group.uid, rule.uid, $event)"
                    ></app-multi-selector>
                  }
                </div>
              }
              @case ('between') {
                <div class="flex items-center gap-2">
                  <input
                    [type]="inputType(def)"
                    [class]="control + ' w-36'"
                    aria-label="Desde"
                    [ngModel]="rule.value"
                    (ngModelChange)="patch(group.uid, rule.uid, { value: $event })"
                  />
                  <span class="text-sm text-text-secondary">y</span>
                  <input
                    [type]="inputType(def)"
                    [class]="control + ' w-36'"
                    aria-label="Hasta"
                    [ngModel]="rule.value2"
                    (ngModelChange)="patch(group.uid, rule.uid, { value2: $event })"
                  />
                </div>
              }
              @default {
                @if (def.kind === 'date' || def.kind === 'int' || def.kind === 'amount') {
                  <input
                    [type]="inputType(def)"
                    [class]="control + ' w-40'"
                    aria-label="Valor"
                    [ngModel]="rule.value"
                    (ngModelChange)="patch(group.uid, rule.uid, { value: $event })"
                  />
                } @else {
                  <div class="w-full md:w-72">
                    <app-selector
                      size="sm"
                      [ariaLabel]="def.label"
                      placeholder="Elige una opción"
                      [searchable]="true"
                      [options]="options()[def.key]"
                      [value]="rule.value || null"
                      (valueChange)="patch(group.uid, rule.uid, { value: $event === null ? '' : '' + $event })"
                    ></app-selector>
                  </div>
                }
              }
            }

            <button
              type="button"
              class="ml-auto inline-flex h-8 w-8 items-center justify-center rounded-md text-text-secondary hover:bg-border"
              aria-label="Quitar regla"
              [disabled]="totalRules() <= 1"
              (click)="removeRule(group.uid, rule.uid)"
            >
              <app-icon name="x" [size]="16"></app-icon>
            </button>
            @if (def.kind === 'pipeline') {
              <app-crm-segment-statuses
                class="w-full"
                [statuses]="rule.statuses ?? defaultStatuses"
                (statusesChange)="patch(group.uid, rule.uid, { statuses: $event })"
              ></app-crm-segment-statuses>
            }
          </div>
        }

        <div class="flex flex-wrap gap-2">
          <app-button variant="outline" size="sm" [disabled]="!canAddRule()" (clicked)="addRule(group.uid)">
            <app-icon name="plus" [size]="14" slot="icon"></app-icon>
            Agregar regla
          </app-button>
          @if (!child) {
            <app-button variant="outline" size="sm" [disabled]="!canAddRule()" (clicked)="addGroup()">
              <app-icon name="layers" [size]="14" slot="icon"></app-icon>
              Agregar grupo
            </app-button>
          }
        </div>

        @if (!child) {
          @for (nested of group.groups; track nested.uid) {
            <ng-container
              [ngTemplateOutlet]="groupTpl"
              [ngTemplateOutletContext]="{ $implicit: nested, child: true }"
            ></ng-container>
          }
        }
      </div>
    </ng-template>

    <ng-container
      [ngTemplateOutlet]="groupTpl"
      [ngTemplateOutletContext]="{ $implicit: draft(), child: false }"
    ></ng-container>
    @if (!canAddRule()) {
      <p class="mt-2 text-xs text-muted">Máximo {{ maxRules }} reglas por segmento.</p>
    }
  `,
})
export class SegmentBuilderComponent {
  private readonly crm = inject(CrmService);
  private readonly gate = inject(AccessGateService);
  private readonly adsApi = inject(CrmAdsService);

  readonly draft = model.required<GroupDraft>();

  protected readonly control = CONTROL;
  protected readonly maxRules = SEGMENT_MAX_RULES;
  protected readonly maxValues = MAX_LIST_VALUES;
  protected readonly defaultStatuses = DEFAULT_STATUSES;

  private readonly tags = signal<SelectOption[]>([]);
  private readonly pipelines = signal<SelectOption[]>([]);
  private readonly stages = signal<SelectOption[]>([]);
  private readonly ads = signal<SelectOption[]>([]);
  private readonly adCampaigns = signal<SelectOption[]>([]);
  private readonly tagsLoaded = signal(false);
  private readonly adsLoaded = signal(false);
  private readonly adCampaignsLoaded = signal(false);
  private readonly stagesLoaded = signal(false);

  protected readonly totalRules = computed(() => countRules(this.draft()));
  protected readonly canAddRule = computed(() => this.totalRules() < SEGMENT_MAX_RULES);

  protected readonly fieldOptions = computed(() =>
    SEGMENT_FIELDS.filter((field) => this.isAvailable(field)).map((field) => ({
      value: field.key,
      label: field.label,
    })),
  );
  /** Options of each field; what a saved rule uses stays even if it was deleted or turned off. */
  protected readonly options = computed<Record<string, SelectOption[]>>(() => {
    const draft = this.draft();
    return Object.fromEntries(
      SEGMENT_FIELDS.map((field) => [
        field.key,
        offeredOptions(
          this.lookupOf(field),
          usedFieldValues(draft, field.key),
          MISSING_LABELS[field.kind] ?? '(opción eliminada)',
        ),
      ]),
    );
  });

  constructor() {
    void this.loadLookups();
  }

  protected defOf(rule: RuleDraft): FieldDef {
    return fieldDef(rule.field) ?? SEGMENT_FIELDS[0];
  }

  /** A field whose lookup failed (no permission, offline) is not offered. */
  private isAvailable(field: FieldDef): boolean {
    if (field.loyalty) return this.gate.loyaltyAvailable() || this.hasRule(this.draft(), field.key);
    if (field.kind === 'tag') return this.tagsLoaded();
    if (field.kind === 'stage' || field.kind === 'pipeline') return this.stagesLoaded();
    // An ad field stays while the draft uses it, even if its ad was deleted.
    if (field.kind === 'ad' || field.kind === 'ad_campaign') {
      const loaded = field.kind === 'ad' ? this.adsLoaded() : this.adCampaignsLoaded();
      return loaded && (this.lookupOf(field).length > 0 || this.hasRule(this.draft(), field.key));
    }
    return true;
  }

  protected opLabel(def: FieldDef, cmp: SegmentOperator): string {
    return operatorLabel(def.kind, cmp);
  }

  protected operators(def: FieldDef, rule: RuleDraft): readonly SegmentOperator[] {
    return operatorsOf(def, rule.cmp);
  }

  private lookupOf(def: FieldDef): readonly SelectOption[] {
    switch (def.kind) {
      case 'tag':
        return this.tags();
      case 'pipeline':
        return this.pipelines();
      case 'stage':
        return this.stages();
      case 'ad':
        return this.ads();
      case 'ad_campaign':
        return this.adCampaigns();
      default:
        return def.options ?? [];
    }
  }

  private hasRule(group: GroupDraft, key: string): boolean {
    return (
      group.rules.some((rule) => rule.field === key) ||
      group.groups.some((child) => this.hasRule(child, key))
    );
  }

  protected inputType(def: FieldDef): string {
    return def.kind === 'date' ? 'date' : 'number';
  }

  protected mode(rule: RuleDraft): 'bool' | 'days' | 'multi' | 'between' | 'single' {
    switch (rule.cmp) {
      case 'exists':
        return 'bool';
      case 'within_days':
      case 'older_than_days':
        return 'days';
      case 'in':
      case 'not_in':
        return 'multi';
      case 'between':
        return 'between';
      default:
        return 'single';
    }
  }

  protected setOp(groupUid: number, op: 'and' | 'or'): void {
    this.draft.update((root) => mapGroup(root, groupUid, (g) => ({ ...g, op })));
  }

  protected setField(groupUid: number, ruleUid: number, field: string | number | null): void {
    const def = fieldDef(String(field));
    if (!def) return;
    this.replaceRule(groupUid, ruleUid, (rule) => ({ ...blankRule(def), uid: rule.uid }));
  }

  protected setCmp(groupUid: number, ruleUid: number, cmp: SegmentOperator): void {
    this.replaceRule(groupUid, ruleUid, (rule) => ({
      ...rule,
      cmp,
      value: cmp === 'exists' ? 'true' : '',
      value2: '',
      // «es» ↔ «no es» read the same list: keep what was picked.
      multi: this.isMulti(cmp) && this.isMulti(rule.cmp) ? rule.multi : [],
    }));
  }

  protected patch(groupUid: number, ruleUid: number, changes: Partial<RuleDraft>): void {
    this.replaceRule(groupUid, ruleUid, (rule) => ({ ...rule, ...changes }));
  }

  protected setMulti(groupUid: number, ruleUid: number, values: readonly (string | number)[]): void {
    this.patch(groupUid, ruleUid, { multi: values.map(String) });
  }

  private isMulti(cmp: SegmentOperator): boolean {
    return cmp === 'in' || cmp === 'not_in';
  }

  protected addRule(groupUid: number): void {
    if (!this.canAddRule()) return;
    this.draft.update((root) =>
      mapGroup(root, groupUid, (g) => ({ ...g, rules: [...g.rules, newRule(this.firstField())] })),
    );
  }

  protected addGroup(): void {
    if (!this.canAddRule()) return;
    this.draft.update((root) => ({
      ...root,
      groups: [
        ...root.groups,
        { uid: nextUid(), op: 'or', rules: [newRule(this.firstField())], groups: [] },
      ],
    }));
  }

  protected removeRule(groupUid: number, ruleUid: number): void {
    if (this.totalRules() <= 1) return;
    this.draft.update((root) => {
      const next = mapGroup(root, groupUid, (g) => ({
        ...g,
        rules: g.rules.filter((rule) => rule.uid !== ruleUid),
      }));
      // An emptied nested group disappears with its last rule.
      return { ...next, groups: next.groups.filter((g) => g.rules.length > 0) };
    });
  }

  protected removeGroup(groupUid: number): void {
    this.draft.update((root) => {
      const groups = root.groups.filter((g) => g.uid !== groupUid);
      // Keep at least one rule somewhere.
      return root.rules.length || groups.length
        ? { ...root, groups }
        : { ...root, groups, rules: [newRule(this.firstField())] };
    });
  }

  private firstField(): string {
    return SEGMENT_FIELDS.find((field) => this.isAvailable(field))?.key ?? 'total_spent';
  }

  private replaceRule(
    groupUid: number,
    ruleUid: number,
    fn: (rule: RuleDraft) => RuleDraft,
  ): void {
    this.draft.update((root) =>
      mapGroup(root, groupUid, (g) => ({
        ...g,
        rules: g.rules.map((rule) => (rule.uid === ruleUid ? fn(rule) : rule)),
      })),
    );
  }

  private async loadLookups(): Promise<void> {
    try {
      const tags = await firstValueFrom(this.crm.tags());
      this.tags.set(tags.map((tag) => ({ value: String(tag.id), label: tag.name })));
      this.tagsLoaded.set(true);
    } catch {
      // The tag field stays hidden when tags cannot be listed.
    }
    try {
      const pipelines = await firstValueFrom(this.crm.pipelines());
      this.pipelines.set(pipelineOptions(pipelines));
      this.stages.set(stageOptions(pipelines));
      this.stagesLoaded.set(true);
    } catch {
      // Stages need the pipeline permission; without it the field is hidden.
    }
    try {
      const ads = await firstValueFrom(this.adsApi.ads());
      this.ads.set(ads.map((ad) => ({ value: String(ad.id), label: adLabel(ad) })));
      this.adsLoaded.set(true);
    } catch {
      // Without ads (or permission) the ad field stays hidden.
    }
    try {
      const campaigns = await firstValueFrom(this.adsApi.campaigns());
      this.adCampaigns.set(campaigns.map((c) => ({ value: String(c.id), label: c.name })));
      this.adCampaignsLoaded.set(true);
    } catch {
      // Without campaigns (or permission) the campaign field stays hidden.
    }
  }
}
