import { Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule, NgModel } from '@angular/forms';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  MultiSelectorComponent,
  MultiSelectorOption,
  SelectorComponent,
  StoreUserMultiSelectComponent,
  ToggleComponent,
} from '../../../../../../shared/components/index';
import {
  WORKFLOW_WHATSAPP_LIMITS,
  WorkflowWhatsappHumanSilence,
  WorkflowWhatsappTriggerDef,
} from '../../../../../../shared/workflows/contract';
import { CrmSegmentsService } from '../../../customers/crm/shared/crm-segments.service';
import { CrmService } from '../../../customers/crm/shared/crm.service';
import {
  WHATSAPP_DAY_OPTIONS,
  WHATSAPP_HOURS_MODE_OPTIONS,
  WHATSAPP_SILENCE_OPTIONS,
  addKeyword,
  isHhMm,
  patchWhatsapp,
  patchWhatsappHours,
  patchWhatsappSilence,
  setSilenceMode,
  setWhatsappHoursEnabled,
  silenceMinutes,
  silenceMode,
  toggleWhatsappHoursDay,
} from '../workflow-editor-triggers.utils';

/** Word chips: type a word and press Enter (or «Agregar»). */
@Component({
  selector: 'app-trigger-keyword-chips',
  standalone: true,
  imports: [FormsModule, ButtonComponent, IconComponent, InputComponent],
  template: `
    <div class="flex flex-col gap-2">
      @if (keywords().length > 0) {
        <div class="flex flex-wrap gap-1.5">
          @for (word of keywords(); track word) {
            <span
              class="inline-flex items-center gap-0.5 rounded-full border border-primary/25 bg-primary/10 py-0.5 pl-2.5 pr-0.5 text-xs font-semibold text-primary-on-tint"
              data-testid="keyword-chip"
            >
              {{ word }}
              <button
                type="button"
                class="inline-flex h-6 w-6 items-center justify-center rounded-full hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                [attr.aria-label]="'Quitar ' + word"
                (click)="remove(word)"
              >
                <app-icon name="x" [size]="12" />
              </button>
            </span>
          }
        </div>
      }
      <div class="flex items-end gap-2" (keydown.enter)="add($event)">
        <div class="min-w-0 flex-1">
          <app-input
            size="sm"
            [label]="label()"
            [helperText]="helper()"
            [maxlength]="maxLength"
            [ngModel]="draft()"
            (ngModelChange)="draft.set($event)"
          />
        </div>
        <app-button variant="outline" size="sm" [disabled]="!draft().trim()" (clicked)="add()">Agregar</app-button>
      </div>
    </div>
  `,
})
export class TriggerKeywordChipsComponent {
  readonly label = input.required<string>();
  readonly helper = input<string>('');
  readonly keywords = input<string[]>([]);
  readonly changed = output<string[]>();

  readonly draft = signal('');
  readonly maxLength = WORKFLOW_WHATSAPP_LIMITS.max_keyword_length;

  add(event?: Event): void {
    event?.preventDefault();
    const next = addKeyword(this.keywords(), this.draft());
    this.draft.set('');
    if (next.length !== this.keywords().length) this.changed.emit(next);
  }

  remove(word: string): void {
    this.changed.emit(this.keywords().filter((k) => k !== word));
  }
}

/**
 * QUI-1215: «Chats en los que actúa» and «Cuándo calla la IA» of the trigger
 * «Mensaje de WhatsApp recibido». Edits the optional `whatsapp` block and
 * emits the whole block, already stripped of empty values (`undefined` when
 * nothing is left).
 */
@Component({
  selector: 'app-trigger-whatsapp-config',
  standalone: true,
  imports: [
    FormsModule,
    IconComponent,
    InputComponent,
    MultiSelectorComponent,
    SelectorComponent,
    StoreUserMultiSelectComponent,
    ToggleComponent,
    TriggerKeywordChipsComponent,
  ],
  template: `
    <div class="flex flex-col gap-3" data-testid="whatsapp-config">
      <div class="flex flex-col gap-3 rounded-xl bg-background p-3" data-testid="whatsapp-chats">
        <p class="text-xs font-semibold text-text-primary">Chats en los que actúa</p>
        <app-toggle
          label="Solo chats sin asignar"
          [checked]="value()?.only_unassigned === true"
          (toggled)="set({ only_unassigned: $event })"
        />
        @if (value()?.only_unassigned !== true) {
          <div class="flex flex-col gap-1">
            <p class="text-xs text-text-secondary">Asignados a</p>
            <app-store-user-multi-select
              placeholder="Buscar persona del equipo..."
              [ngModel]="value()?.assigned_to_user_ids ?? []"
              (ngModelChange)="set({ assigned_to_user_ids: $event })"
            />
          </div>
        }
        <app-multi-selector
          size="sm"
          label="Con alguna de estas etiquetas"
          placeholder="Elegir etiquetas..."
          [options]="tagOptions()"
          [ngModel]="value()?.tags_any ?? []"
          (ngModelChange)="set({ tags_any: asIds($event) })"
        />
        <app-multi-selector
          size="sm"
          label="Con todas estas etiquetas"
          placeholder="Elegir etiquetas..."
          [options]="tagOptions()"
          [ngModel]="value()?.tags_all ?? []"
          (ngModelChange)="set({ tags_all: asIds($event) })"
        />
        <app-multi-selector
          size="sm"
          label="En alguno de estos segmentos"
          placeholder="Elegir segmentos..."
          [options]="segmentOptions()"
          [ngModel]="value()?.segments_any ?? []"
          (ngModelChange)="set({ segments_any: asIds($event) })"
        />
        <app-trigger-keyword-chips
          label="Palabras clave"
          helper="Actúa si el mensaje contiene alguna (sin importar mayúsculas ni tildes)."
          [keywords]="value()?.keywords ?? []"
          (changed)="set({ keywords: $event })"
        />
        <app-toggle
          label="Solo el primer mensaje del cliente"
          [checked]="value()?.first_message_only === true"
          (toggled)="set({ first_message_only: $event })"
        />
        <app-toggle
          label="Incluir clientes dados de baja"
          [checked]="value()?.include_opt_out === true"
          (toggled)="set({ include_opt_out: $event })"
        />
        <app-input
          size="sm"
          type="number"
          min="0"
          label="Juntar mensajes seguidos (segundos)"
          [max]="maxDebounce"
          [helperText]="'0 = responde a cada mensaje. Hasta ' + maxDebounce + ' segundos.'"
          [ngModel]="'' + (value()?.debounce_seconds ?? 0)"
          (ngModelChange)="setDebounce($event)"
        />

        <div class="flex flex-col gap-2" data-testid="whatsapp-hours">
          <app-toggle label="Horario" [checked]="!!value()?.hours" (toggled)="setHoursEnabled($event)" />
          @if (value()?.hours; as hours) {
            <app-selector
              size="sm"
              label="Actúa"
              [options]="hoursModeOptions"
              [value]="hours.mode"
              (valueChange)="setHoursMode($event)"
            />
            <div class="flex flex-wrap gap-1.5" role="group" aria-label="Días del horario">
              @for (day of dayOptions; track day.value) {
                @let on = hours.days.includes(day.value);
                <button
                  type="button"
                  class="inline-flex h-8 items-center gap-1 rounded-full border px-3 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  [class]="on
                    ? 'border-primary/25 bg-primary/10 text-primary-on-tint hover:bg-primary/15'
                    : 'border-border bg-surface text-text-secondary hover:bg-primary/5'"
                  [attr.aria-pressed]="on"
                  (click)="toggleDay(day.value)"
                >
                  @if (on) {
                    <app-icon name="check" [size]="12" data-testid="day-check" />
                  }
                  {{ day.label }}
                </button>
              }
            </div>
            <div class="grid grid-cols-2 gap-2">
              <app-input size="sm" type="time" label="Desde" [ngModel]="hours.from" (ngModelChange)="setHour('from', $event)" />
              <app-input size="sm" type="time" label="Hasta" [ngModel]="hours.to" (ngModelChange)="setHour('to', $event)" />
            </div>
            @if (hours.from === hours.to) {
              <p class="text-xs text-error">«Desde» y «Hasta» deben ser distintas.</p>
            }
            <p class="text-xs text-text-secondary">Hora de la zona horaria de la tienda. Si «Hasta» es menor que «Desde», cruza la medianoche.</p>
          }
        </div>
      </div>

      <div class="flex flex-col gap-3 rounded-xl bg-background p-3" data-testid="whatsapp-silence">
        <p class="text-xs font-semibold text-text-primary">Cuándo calla la IA</p>
        <app-selector
          size="sm"
          label="Cuando una persona escribe en el chat"
          [options]="silenceOptions"
          [value]="mode()"
          (valueChange)="setMode($event)"
        />
        @if (mode() === 'minutes') {
          <app-input
            size="sm"
            type="number"
            min="1"
            label="Minutos de silencio"
            [max]="maxSilence"
            [ngModel]="'' + minutes()"
            #minutesModel="ngModel"
            (ngModelChange)="setMinutes($event)"
            (inputBlur)="restoreMinutes(minutesModel)"
          />
        }
        <app-toggle
          label="Calla si el chat está asignado"
          [checked]="value()?.silence?.when_assigned === true"
          (toggled)="setSilence({ when_assigned: $event })"
        />
        <app-trigger-keyword-chips
          label="Palabras del cliente que la pausan"
          helper="Si el cliente las escribe, la IA calla hasta que una persona la retome."
          [keywords]="value()?.silence?.keywords ?? []"
          (changed)="setSilence({ keywords: $event })"
        />
      </div>
    </div>
  `,
})
export class TriggerWhatsappConfigComponent {
  private readonly crm = inject(CrmService);
  private readonly segmentsApi = inject(CrmSegmentsService);
  private readonly destroyRef = inject(DestroyRef);

  readonly value = input<WorkflowWhatsappTriggerDef | undefined>(undefined);
  /** The whole block, stripped of empties; `undefined` when nothing is left. */
  readonly valueChange = output<WorkflowWhatsappTriggerDef | undefined>();

  readonly maxDebounce = WORKFLOW_WHATSAPP_LIMITS.max_debounce_seconds;
  readonly maxSilence = WORKFLOW_WHATSAPP_LIMITS.max_silence_minutes;
  readonly dayOptions = WHATSAPP_DAY_OPTIONS;
  readonly hoursModeOptions = WHATSAPP_HOURS_MODE_OPTIONS;
  readonly silenceOptions = WHATSAPP_SILENCE_OPTIONS;

  /** CRM tags and segments of the store; empty while loading or when the person cannot read them. */
  private readonly tags = signal<MultiSelectorOption[]>([]);
  private readonly segments = signal<MultiSelectorOption[]>([]);

  readonly tagOptions = computed(() =>
    this.withSelected(this.tags(), [...(this.value()?.tags_any ?? []), ...(this.value()?.tags_all ?? [])], 'Etiqueta'),
  );
  readonly segmentOptions = computed(() =>
    this.withSelected(this.segments(), this.value()?.segments_any ?? [], 'Segmento'),
  );
  readonly mode = computed(() => silenceMode(this.value()));
  readonly minutes = computed(() => silenceMinutes(this.value()));

  constructor() {
    this.crm
      .tags()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => this.tags.set(rows.map((t) => ({ value: t.id, label: t.group_name ? `${t.group_name} · ${t.name}` : t.name }))),
        error: () => this.tags.set([]),
      });
    this.segmentsApi
      .segments()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => this.segments.set(rows.map((s) => ({ value: s.id, label: s.name }))),
        error: () => this.segments.set([]),
      });
  }

  asIds(values: unknown): number[] {
    return Array.isArray(values) ? values.map(Number).filter((n) => Number.isInteger(n)) : [];
  }

  set(patch: Partial<WorkflowWhatsappTriggerDef>): void {
    this.valueChange.emit(patchWhatsapp(this.value(), patch));
  }

  setDebounce(raw: string | number | null): void {
    const seconds = Math.trunc(Number(raw));
    if (!Number.isFinite(seconds)) return;
    this.set({ debounce_seconds: Math.min(this.maxDebounce, Math.max(0, seconds)) });
  }

  setHoursEnabled(on: boolean): void {
    this.valueChange.emit(setWhatsappHoursEnabled(this.value(), on));
  }

  setHoursMode(mode: string | number | null): void {
    if (mode !== 'inside' && mode !== 'outside') return;
    this.valueChange.emit(patchWhatsappHours(this.value(), { mode }));
  }

  toggleDay(day: number): void {
    this.valueChange.emit(toggleWhatsappHoursDay(this.value(), day));
  }

  setHour(part: 'from' | 'to', raw: string | null): void {
    if (!raw || !isHhMm(raw)) return;
    this.valueChange.emit(patchWhatsappHours(this.value(), { [part]: raw }));
  }

  setMode(raw: string | number | null): void {
    const mode = WHATSAPP_SILENCE_OPTIONS.find((o) => o.value === raw)?.value as WorkflowWhatsappHumanSilence | undefined;
    if (!mode) return;
    this.valueChange.emit(setSilenceMode(this.value(), mode));
  }

  /** An empty field is ignored while typing (r2 H12); the blur restores the saved value. */
  setMinutes(raw: string | number | null): void {
    if (raw === null || String(raw).trim() === '') return;
    const minutes = Math.trunc(Number(raw));
    if (!Number.isFinite(minutes)) return;
    this.valueChange.emit(
      patchWhatsappSilence(this.value(), {
        after_human_reply: 'minutes',
        after_human_minutes: Math.min(this.maxSilence, Math.max(1, minutes)),
      }),
    );
  }

  restoreMinutes(model: NgModel): void {
    const saved = '' + this.minutes();
    // Only the field changes: the saved value is already the right one.
    if (model.value !== saved) model.control.setValue(saved, { emitViewToModelChange: false });
  }

  setSilence(patch: NonNullable<WorkflowWhatsappTriggerDef['silence']>): void {
    this.valueChange.emit(patchWhatsappSilence(this.value(), patch));
  }

  /** Ids already saved but missing from the loaded list still show a readable chip. */
  private withSelected(options: MultiSelectorOption[], ids: number[], noun: string): MultiSelectorOption[] {
    const known = new Set(options.map((o) => o.value));
    const extra = [...new Set(ids)].filter((id) => !known.has(id)).map((id) => ({ value: id, label: `${noun} #${id}` }));
    return [...options, ...extra];
  }
}
