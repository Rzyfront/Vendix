import { Component, computed, inject, input } from '@angular/core';
import { FormsModule, NgModel } from '@angular/forms';
import { InputComponent, SelectorComponent, TextareaComponent } from '../../../../../../../../shared/components/index';
import {
  WORKFLOW_AGENT_CLOSES,
  WORKFLOW_AGENT_LIMITS,
  WorkflowAgentDef,
  WorkflowStageDef,
  workflowCapability,
} from '../../../../../../../../shared/workflows/contract/workflow-contract';
import { WorkflowEditorStore } from '../../../workflow-editor.store';
import { defaultAgent, outcomeText, toWholeNumber } from '../../../workflow-editor.utils';
import { StageAgentTestComponent } from './stage-agent-test.component';
import { StageAiToolsComponent } from './stage-ai-tools.component';
import { AGENT_CLOSE_OPTIONS, AiToolsHolder, HANDOFF_CAPABILITY, withAgentClose } from './stage-ai-tools.utils';

/**
 * Outputs of «Responder con IA», as the person sees them (read-only). The
 * label comes from the editor's single outcome map (`outcomeText`), so the
 * canvas, the transitions and this panel never drift (review r2 H15).
 */
const AGENT_OUTPUT_NOTES: readonly { outcome: string; note: string }[] = [
  { outcome: 'replied', note: 'Principal y obligatoria.' },
  { outcome: 'no_reply', note: 'La IA no tenía nada que decir.' },
  { outcome: 'handoff', note: 'La IA pasó el chat al equipo.' },
  { outcome: 'ended', note: 'La IA dejó de responder en este turno.' },
  { outcome: 'limit', note: 'Se llegó al tope de respuestas o se acabaron los tokens.' },
  { outcome: 'window_closed', note: 'Conecta aquí un nodo de plantilla.' },
  { outcome: 'error', note: 'La IA no pudo responder.' },
];
export const AGENT_OUTPUT_EXPLANATION: readonly { outcome: string; label: string; note: string }[] =
  AGENT_OUTPUT_NOTES.map((o) => ({ ...o, label: outcomeText(o.outcome) }));

/** Configuración of «Responder con IA»: rules, resources, tools with their mode, caps and outputs (QUI-1215). */
@Component({
  selector: 'app-stage-agent-config',
  standalone: true,
  imports: [FormsModule, InputComponent, SelectorComponent, TextareaComponent, StageAiToolsComponent, StageAgentTestComponent],
  template: `
    <div class="flex flex-col gap-4" data-testid="agent-config">
      <p class="text-xs text-text-secondary">
        La IA responde al cliente dentro de su chat de WhatsApp con las reglas, los recursos y las herramientas que tú
        defines. Gasta los tokens de tu tienda.
      </p>

      <div class="flex flex-col gap-1">
        <app-textarea
          label="Reglas e instrucciones"
          [required]="true"
          [rows]="6"
          placeholder="Qué debe hacer la IA y qué no."
          [error]="rulesError()"
          [ngModel]="agent().rules"
          (ngModelChange)="patch({ rules: $event ?? '' })"
        />
        <span
          class="self-end text-xs"
          [class.text-error]="rulesOver()"
          [class.text-text-secondary]="!rulesOver()"
          data-testid="agent-rules-counter"
        >
          {{ agent().rules.length }} / {{ maxRules }}
        </span>
      </div>

      <div class="flex flex-col gap-1">
        <app-textarea
          label="Recursos"
          [rows]="5"
          placeholder="Preguntas frecuentes, políticas, horarios…"
          helperText="Pega aquí preguntas frecuentes, políticas, horarios… La IA solo los consulta."
          [error]="resourcesError()"
          [ngModel]="agent().resources ?? ''"
          (ngModelChange)="setResources($event)"
        />
        <span
          class="self-end text-xs"
          [class.text-error]="resourcesOver()"
          [class.text-text-secondary]="!resourcesOver()"
          data-testid="agent-resources-counter"
        >
          {{ (agent().resources ?? '').length }} / {{ maxResources }}
        </span>
      </div>

      <div data-testid="agent-close">
        <app-selector
          label="Al terminar"
          [options]="closeOptions"
          [value]="closeValue()"
          [helpText]="closeHint()"
          (valueChange)="setClose($event)"
        />
        @if (handoffToNobody()) {
          <p class="mt-1 text-xs text-text-secondary" data-testid="agent-close-nobody">
            El chat queda para todo el equipo, sin aviso a nadie. Para asignarlo, elige un responsable en «{{ handoffLabel }}».
          </p>
        }
      </div>

      <app-stage-ai-tools
        [ai]="agent()"
        [conversation]="true"
        callsLabel="Tope de llamadas a herramientas por turno"
        (aiChange)="setTools($event)"
      />

      <app-input
        label="Mensajes de historial que lee"
        type="number"
        min="1"
        [max]="maxHistory"
        [placeholder]="'' + defaultHistory"
        [helperText]="'De 1 a ' + maxHistory + '. Vacío usa ' + defaultHistory + '.'"
        [ngModel]="agent().history_messages ?? null"
        #historyModel="ngModel"
        (ngModelChange)="setHistory($event)"
        (inputBlur)="restoreHistory(historyModel)"
      />

      <app-input
        label="Tope de respuestas por conversación"
        type="number"
        min="1"
        [max]="maxCap"
        [required]="true"
        helperText="Vuelve a cero cuando un asesor retoma la IA o el chat se cierra y se reabre."
        [ngModel]="agent().replies_cap"
        #capModel="ngModel"
        (ngModelChange)="setCap($event)"
        (inputBlur)="restoreCap(capModel)"
      />

      <section class="flex flex-col gap-2 rounded-xl border border-border p-3" data-testid="agent-outputs">
        <h3 class="text-xs font-semibold text-text-primary">Salidas</h3>
        <ul class="flex flex-col gap-1 text-xs text-text-secondary">
          @for (output of outputs; track output.outcome) {
            <li>
              <span class="font-medium text-text-primary">{{ output.label }}</span> · {{ output.note }}
            </li>
          }
        </ul>
        <p class="text-xs text-text-secondary">
          Se conectan en la pestaña Transiciones. Las salidas que no conectes siguen la principal.
        </p>
      </section>

      <app-stage-agent-test [stage]="stage()" />
    </div>
  `,
})
export class StageAgentConfigComponent {
  protected readonly store = inject(WorkflowEditorStore);
  readonly stage = input.required<WorkflowStageDef>();

  readonly outputs = AGENT_OUTPUT_EXPLANATION;
  readonly closeOptions = AGENT_CLOSE_OPTIONS.map(({ value, label }) => ({ value, label }));
  readonly maxRules = WORKFLOW_AGENT_LIMITS.max_rules;
  readonly maxResources = WORKFLOW_AGENT_LIMITS.max_resources;
  readonly maxHistory = WORKFLOW_AGENT_LIMITS.max_history;
  readonly defaultHistory = WORKFLOW_AGENT_LIMITS.default_history;
  readonly maxCap = WORKFLOW_AGENT_LIMITS.max_replies_cap;

  readonly agent = computed<WorkflowAgentDef>(() => this.stage().agent ?? defaultAgent());
  readonly closeValue = computed(() => this.agent().on_close ?? 'rules');
  readonly closeHint = computed(() => AGENT_CLOSE_OPTIONS.find((o) => o.value === this.closeValue())?.hint ?? '');
  readonly handoffLabel = workflowCapability(HANDOFF_CAPABILITY)?.label ?? '';
  /** QUI-1547: it closes by passing the chat (or may have to) and nobody was chosen. */
  readonly handoffToNobody = computed(
    () =>
      !!this.agent().on_close &&
      !this.agent().tools?.some((t) => t.capability === HANDOFF_CAPABILITY && !!t.fixed?.['to']),
  );
  readonly rulesOver = computed(() => this.agent().rules.length > this.maxRules);
  readonly resourcesOver = computed(() => (this.agent().resources ?? '').length > this.maxResources);
  readonly rulesError = computed(() =>
    this.rulesOver()
      ? `Máximo ${this.maxRules} caracteres.`
      : this.agent().rules.trim().length === 0
        ? 'Escribe las reglas de la IA.'
        : undefined,
  );
  readonly resourcesError = computed(() =>
    this.resourcesOver() ? `Máximo ${this.maxResources} caracteres.` : undefined,
  );

  patch(change: Partial<WorkflowAgentDef>): void {
    this.store.updateStage(this.stage().key, (s) => ({ ...s, agent: { ...(s.agent ?? defaultAgent()), ...change } }));
  }

  setResources(value: string | null): void {
    this.store.updateStage(this.stage().key, (s) => {
      const { resources: _previous, ...rest } = s.agent ?? defaultAgent();
      return { ...s, agent: value ? { ...rest, resources: value } : rest };
    });
  }

  /** QUI-1547: also turns on the tools that way of closing needs. */
  setClose(value: string | number | null): void {
    const close = WORKFLOW_AGENT_CLOSES.find((c) => c === value);
    this.store.updateStage(this.stage().key, (s) => ({ ...s, agent: withAgentClose(s.agent ?? defaultAgent(), close) }));
  }

  /** The «Herramientas» block hands back `tools` and `max_tool_calls`. */
  setTools(next: AiToolsHolder): void {
    this.store.updateStage(this.stage().key, (s) => {
      const { tools: _tools, max_tool_calls: _max, ...rest } = s.agent ?? defaultAgent();
      return {
        ...s,
        agent: {
          ...rest,
          tools: next.tools ?? [],
          ...(next.max_tool_calls !== undefined ? { max_tool_calls: next.max_tool_calls } : {}),
        },
      };
    });
  }

  /** 1..max_history; empty goes back to the default. */
  setHistory(raw: unknown): void {
    const value = toWholeNumber(raw);
    this.store.updateStage(this.stage().key, (s) => {
      const { history_messages: _previous, ...rest } = s.agent ?? defaultAgent();
      return {
        ...s,
        agent:
          value === undefined ? rest : { ...rest, history_messages: Math.min(this.maxHistory, Math.max(1, value)) },
      };
    });
  }

  /** Required, 1..max_replies_cap; an empty box keeps the previous value. */
  setCap(raw: unknown): void {
    const value = toWholeNumber(raw);
    if (value === undefined) return;
    this.patch({ replies_cap: Math.min(this.maxCap, Math.max(1, value)) });
  }

  /**
   * H16 (review r1): when the person leaves the box empty (or out of range),
   * it shows the saved value again, so the screen matches what is saved.
   */
  restoreCap(model: NgModel): void {
    const saved = this.agent().replies_cap;
    // r4 H7: the box holds text; only the field changes, the saved value is already right.
    // An empty box reads as 0, below the minimum of 1, so it is restored too.
    if (Number(model.value) !== saved) model.control.setValue(saved, { emitViewToModelChange: false });
  }

  /** r4 H7: an out-of-range history is saved trimmed; the box shows that value again. */
  restoreHistory(model: NgModel): void {
    const saved = this.agent().history_messages;
    const raw: unknown = model.value;
    const shown = raw === null || raw === undefined || raw === '' ? undefined : Number(raw);
    if (shown !== saved) model.control.setValue(saved ?? null, { emitViewToModelChange: false });
  }
}
