import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  SelectorComponent,
  ToggleComponent,
} from '../../../../../../shared/components/index';
import {
  WORKFLOW_DEFAULT_NO_REPEAT_HOURS,
  WORKFLOW_LIMITS,
  WorkflowTriggerKey,
} from '../../../../../../shared/workflows/contract/workflow-contract';
import {
  sharedOncePer,
  sharedOnceText,
  triggerCatalogKey,
  triggerLabel,
  triggerSpec,
  triggerStage,
} from '../../../../../../shared/workflows/contract/workflow-triggers';
import { WHATSAPP_EVENT } from '../workflow-editor-triggers.utils';
import { WorkflowEditorStore } from '../workflow-editor.store';
import { oncePerText, triggerIcon } from './library/trigger-library.utils';
import { TriggerConfigComponent } from './trigger-config.component';
import { TriggerEventPickerComponent } from './trigger-event-picker.component';

/**
 * QUI-1258 · Properties of the trigger node opened in the canvas: its event
 * and configuration, the step where it enters, the anti-duplicates rule of the
 * flow and «Quitar disparador».
 */
@Component({
  selector: 'app-trigger-properties',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    IconComponent,
    InputComponent,
    SelectorComponent,
    ToggleComponent,
    TriggerConfigComponent,
    TriggerEventPickerComponent,
  ],
  template: `
    @if (trigger(); as current) {
      <section class="flex flex-col gap-4" aria-label="Propiedades del disparador" data-testid="trigger-properties">
        <header class="flex items-start gap-2">
          <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary" aria-hidden="true">
            <app-icon [name]="icon()" [size]="16" />
          </span>
          <div class="min-w-0 flex-1">
            <h2 class="text-sm font-bold text-text-primary">{{ title() }}</h2>
            <p class="text-xs text-text-secondary">Disparador · {{ spec()?.module }}</p>
          </div>
          <app-button variant="ghost" size="xsm" ariaLabel="Cerrar disparador" (clicked)="store.selectTrigger(null)">
            <app-icon name="x" [size]="14" slot="icon" />
          </app-button>
        </header>
        <p class="text-xs text-text-secondary">{{ spec()?.description }}</p>
        <div>
          <app-button variant="outline" size="sm" data-testid="trigger-change-event" (clicked)="picking.set(true)">
            <app-icon name="refresh-cw" [size]="14" slot="icon" />
            Cambiar evento
          </app-button>
        </div>

        @if (store.selectedTriggerIssues().length > 0) {
          <ul class="flex flex-col gap-1 rounded-xl border border-error/25 bg-error/10 p-2" aria-label="Problemas de este disparador" data-testid="trigger-issues">
            @for (issue of store.selectedTriggerIssues(); track $index) {
              <li class="text-xs text-text-primary">{{ issue.message }}</li>
            }
          </ul>
        }

        @if (current.kind === 'public_form') {
          <p class="text-xs text-text-secondary">Empieza en la etapa inicial: su formulario es el que se publica.</p>
        } @else {
          <app-selector
            label="Empieza en"
            size="sm"
            helpText="También puedes conectarlo en el lienzo, desde el punto de la derecha."
            data-testid="trigger-stage"
            [options]="stageOptions()"
            [value]="stageKey()"
            (valueChange)="setStage($event)"
          />
        }

        @for (item of [current]; track item.id) {
          <app-trigger-config [trigger]="item" />
        }

        <div class="flex flex-col gap-2 rounded-xl border border-border p-3" data-testid="no-repeat">
          <app-toggle label="No repetir" [checked]="hours() > 0" (toggled)="setNoRepeat($event)" />
          @if (hours() > 0) {
            <app-input
              label="Horas sin repetir"
              type="number"
              size="sm"
              min="1"
              [max]="maxHours"
              data-testid="no-repeat-hours"
              [ngModel]="'' + hours()"
              (ngModelChange)="setHours($event)"
            />
          }
          <p class="text-xs text-text-secondary" data-testid="no-repeat-help">{{ ruleText() }}</p>
          @for (text of sharedRules(); track text) {
            <p class="rounded-lg border border-warning/25 bg-warning/10 p-2 text-xs text-text-primary" data-testid="no-repeat-shared">{{ text }}</p>
          }
          <p class="text-xs text-text-secondary">Es una sola regla para todos los disparadores del flujo.</p>
        </div>

        <div>
          <app-button variant="outline-danger" size="sm" data-testid="trigger-remove" (clicked)="store.removeTrigger(current.id ?? '')">
            <app-icon name="trash-2" [size]="14" slot="icon" />
            Quitar disparador
          </app-button>
        </div>
      </section>
      <app-trigger-event-picker [(isOpen)]="picking" [triggerId]="current.id ?? null" (picked)="setEvent($event)" />
    }
  `,
})
export class TriggerPropertiesComponent {
  protected readonly store = inject(WorkflowEditorStore);

  readonly trigger = this.store.selectedTrigger;
  readonly picking = signal(false);
  readonly maxHours = WORKFLOW_LIMITS.maxNoRepeatHours;

  private readonly catalogKey = computed(() => {
    const trigger = this.trigger();
    return trigger ? triggerCatalogKey(trigger) : '';
  });
  readonly spec = computed(() => triggerSpec(this.catalogKey()));
  readonly icon = computed(() => triggerIcon(this.catalogKey()));
  readonly title = computed(() => {
    const trigger = this.trigger();
    return trigger ? triggerLabel(trigger) : '';
  });

  readonly stageOptions = computed(() =>
    (this.store.draft()?.stages ?? [])
      .filter((s) => s.type !== 'end')
      .map((s) => ({ value: s.key, label: s.start ? `${s.name} (etapa inicial)` : s.name })),
  );
  readonly stageKey = computed(() => {
    const draft = this.store.draft();
    return draft ? (triggerStage(draft, this.trigger() ?? undefined)?.key ?? '') : '';
  });

  readonly hours = computed(() => this.store.draft()?.entry?.no_repeat_hours ?? 0);
  /** What the rule means for the open trigger. */
  readonly ruleText = computed(() => {
    const trigger = this.trigger();
    const who = trigger ? oncePerText(trigger) : null;
    if (!who) return 'Por este disparador siempre entra: no trae un cliente o registro para comparar.';
    const agent = this.store.draft()?.stages.some((s) => s.type === 'ai_agent') ?? false;
    if (agent && this.catalogKey() === WHATSAPP_EVENT) {
      return 'Por este disparador siempre entra: con «Responder con IA», cada mensaje sigue la misma conversación.';
    }
    return this.hours() > 0
      ? `No vuelve a entrar ${who} hasta que pase ese tiempo, aunque llegue por otro disparador.`
      : `Apagada: ${who.replaceAll(' ni ', ' o ')} puede entrar varias veces seguidas.`;
  });

  /** Other events of the flow that the rule counts as the same record as this one. */
  readonly sharedRules = computed(() => {
    const draft = this.store.draft();
    const index = draft?.triggers?.findIndex((t) => t.id === this.trigger()?.id) ?? -1;
    if (!draft || index < 0) return [];
    return sharedOncePer(draft)
      .filter((s) => s.triggers.includes(index))
      .map((s) => sharedOnceText(draft, s));
  });

  setEvent(key: WorkflowTriggerKey): void {
    const id = this.trigger()?.id;
    if (id) this.store.setTriggerEvent(id, key);
  }

  setStage(value: string | number | null): void {
    const id = this.trigger()?.id;
    if (id && value) this.store.setTriggerStage(id, String(value));
  }

  setNoRepeat(on: boolean): void {
    this.store.setNoRepeatHours(on ? WORKFLOW_DEFAULT_NO_REPEAT_HOURS : 0);
  }

  /** An empty or zero value while typing is not «apagada»: the switch does that. */
  setHours(value: string | number | null): void {
    const hours = Math.trunc(Number(value));
    if (hours >= 1) this.store.setNoRepeatHours(hours);
  }
}
