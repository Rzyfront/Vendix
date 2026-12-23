import { Component, DestroyRef, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import {
  AlertBannerComponent,
  BadgeComponent,
  ButtonComponent,
  IconComponent,
  TextareaComponent,
} from '../../../../../../../../shared/components/index';
import { SubscriptionAccessService } from '../../../../../../../../core/services/subscription-access.service';
import { PlanPaywallService } from '../../../../../../../../core/services/plan-paywall.service';
import { WorkflowStageDef } from '../../../../../../../../shared/workflows/contract/workflow-contract';
import {
  AgentStepTestResult,
  AgentTestTool,
  AgentTestToolCall,
  WorkflowsApiService,
} from '../../../../services/workflows-api.service';
import { toWorkflowError } from '../../../../utils/workflow-errors.util';
import { WorkflowEditorStore } from '../../../workflow-editor.store';

/** Longest sample customer message (same bound as the server). */
export const AGENT_TEST_MAX_CHARS = 2000;

const MODE_LABELS: Record<AgentTestTool['mode'], string> = {
  auto: 'La usa sola',
  ask: 'Pide permiso',
};

/** «La IA llamaría a <label> con <args>», readable for the designer. */
export function toolCallText(call: AgentTestToolCall): string {
  const args = call.args;
  const empty =
    args === null ||
    args === undefined ||
    args === '' ||
    (typeof args === 'object' && Object.keys(args as object).length === 0);
  if (empty) return `La IA llamaría a «${call.label}» sin datos`;
  return `La IA llamaría a «${call.label}» con ${typeof args === 'string' ? args : JSON.stringify(args)}`;
}

/**
 * QUI-1215 T13 · «Probar con un mensaje de ejemplo» of «Responder con IA»:
 * what the AI would receive for a customer message (free) and, on request,
 * what it would answer (spends the store's tokens). The server tests the
 * SAVED draft; nothing is sent to the customer and no tool runs.
 */
@Component({
  selector: 'app-stage-agent-test',
  standalone: true,
  imports: [FormsModule, AlertBannerComponent, BadgeComponent, ButtonComponent, IconComponent, TextareaComponent],
  template: `
    <section
      class="flex flex-col gap-3 rounded-xl border border-border bg-surface p-3"
      aria-label="Probar con un mensaje de ejemplo"
      data-testid="agent-test"
    >
      <h4 class="text-sm font-bold text-text-primary">Probar con un mensaje de ejemplo</h4>
      <p class="flex items-start gap-1.5 text-xs text-text-secondary">
        <app-icon name="shield-check" [size]="14" class="mt-px shrink-0" />
        No se envía nada al cliente ni se ejecuta ninguna herramienta.
      </p>

      <div class="flex flex-col gap-1">
        <app-textarea
          label="Mensaje del cliente"
          [rows]="3"
          placeholder="Hola, ¿tienen disponible…?"
          [error]="tooLong() ? 'Máximo ' + maxChars + ' caracteres.' : undefined"
          [ngModel]="message()"
          (ngModelChange)="setMessage($event)"
        />
        <span
          class="self-end text-xs"
          [class.text-error]="tooLong()"
          [class.text-text-secondary]="!tooLong()"
          data-testid="agent-test-counter"
        >
          {{ message().length }} / {{ maxChars }}
        </span>
      </div>

      @if (blocker(); as reason) {
        <p class="text-xs text-text-secondary" data-testid="agent-test-blocker">{{ reason }}</p>
      }

      <div class="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <app-button
          variant="outline"
          size="sm"
          ariaLabel="Ver qué recibe la IA"
          [loading]="busy() === 'preview'"
          [disabled]="!canRun()"
          (clicked)="run(false)"
          data-testid="agent-test-preview"
        >
          <app-icon name="eye" [size]="14" slot="icon" />
          Ver qué recibe la IA
        </app-button>
        <app-button
          variant="ai"
          size="sm"
          ariaLabel="Probar con la IA"
          [loading]="busy() === 'model'"
          [disabled]="!canRun()"
          (clicked)="run(true)"
          data-testid="agent-test-model"
        >
          <app-icon name="sparkles" [size]="14" slot="icon" />
          Probar con la IA
        </app-button>
        <span class="text-xs text-text-secondary">«Probar con la IA» gasta tokens de tu tienda.</span>
      </div>

      @if (failure(); as message) {
        <app-alert-banner variant="danger" icon="alert-circle">{{ message }}</app-alert-banner>
      }

      @if (result(); as r) {
        @if (r.status === 'success') {
          <div class="flex flex-col gap-2 rounded-xl border border-border bg-background p-3" data-testid="agent-test-answer">
            <app-badge variant="success">Respuesta real de la IA</app-badge>
            @if (r.reply) {
              <p class="whitespace-pre-wrap break-words text-sm text-text-primary" data-testid="agent-test-reply">{{ r.reply }}</p>
            } @else if (r.tool_calls.length === 0) {
              <p class="text-sm text-text-secondary" data-testid="agent-test-reply">La IA no respondería nada.</p>
            }
            @if (r.tool_calls.length > 0) {
              <ul class="flex flex-col gap-1 text-xs text-text-primary" data-testid="agent-test-calls">
                @for (call of r.tool_calls; track $index) {
                  <li class="flex items-start gap-1.5 break-words">
                    <app-icon name="zap" [size]="14" class="mt-px shrink-0 text-text-secondary" />
                    <span>{{ callText(call) }}</span>
                  </li>
                }
              </ul>
              <p class="text-xs text-text-secondary">
                En un chat real la IA vería el resultado de la herramienta y seguiría con la respuesta.
              </p>
            }
            <p class="text-xs text-text-secondary">
              @if (r.model) { Modelo: {{ r.model }} · }
              {{ r.tokens }} tokens usados
            </p>
          </div>
        } @else if (r.status === 'failed') {
          <app-alert-banner variant="danger" icon="alert-circle">
            <span data-testid="agent-test-message">{{ r.message }}</span>
          </app-alert-banner>
        }

        <div class="flex flex-col gap-2" data-testid="agent-test-preview-result">
          <details class="rounded-xl border border-border bg-background">
            <summary class="cursor-pointer px-3 py-2 text-xs font-semibold text-text-primary">
              Instrucciones que recibe la IA
            </summary>
            <pre class="max-h-64 overflow-auto whitespace-pre-wrap break-words border-t border-border px-3 py-2 font-sans text-xs text-text-primary" data-testid="agent-test-instructions">{{ r.instructions }}</pre>
          </details>

          <div class="flex flex-col gap-1">
            <p class="text-xs font-semibold text-text-primary">Herramientas que se le ofrecen</p>
            @if (r.tools.length === 0) {
              <p class="text-xs text-text-secondary">Ninguna: la IA solo puede responder con texto.</p>
            } @else {
              <ul class="flex flex-col gap-1" data-testid="agent-test-tools">
                @for (tool of r.tools; track tool.name) {
                  <li class="flex flex-wrap items-center gap-2 text-xs text-text-primary">
                    <span>{{ tool.label }}</span>
                    <app-badge [variant]="tool.mode === 'auto' ? 'info' : 'warning'" size="sm">
                      {{ modeLabel(tool.mode) }}
                    </app-badge>
                  </li>
                }
              </ul>
            }
            @if (r.tools_without_permission.length > 0) {
              <p class="text-xs text-text-secondary" data-testid="agent-test-no-permission">
                No se ofrecen porque no tienes permiso para usarlas:
                {{ withoutPermission(r) }}.
              </p>
            }
          </div>
        </div>
      }
    </section>
  `,
})
export class StageAgentTestComponent {
  private readonly api = inject(WorkflowsApiService);
  private readonly store = inject(WorkflowEditorStore);
  private readonly destroyRef = inject(DestroyRef);
  private readonly access = inject(SubscriptionAccessService);
  private readonly planPaywall = inject(PlanPaywallService);

  readonly stage = input.required<WorkflowStageDef>();

  readonly maxChars = AGENT_TEST_MAX_CHARS;
  readonly message = signal('');
  readonly busy = signal<'preview' | 'model' | null>(null);
  readonly result = signal<AgentStepTestResult | null>(null);
  readonly failure = signal('');

  readonly tooLong = computed(() => this.message().length > AGENT_TEST_MAX_CHARS);

  /** Why the step cannot be tested yet; `null` when it can. */
  readonly blocker = computed<string | null>(() => {
    if (!(this.stage().agent?.rules ?? '').trim()) return 'Escribe las reglas de la IA para probar este paso.';
    if (this.store.dirty() || this.store.savingNow() || this.store.definitionId() === null) {
      return 'Guarda el borrador para probar este paso.';
    }
    return null;
  });

  readonly canRun = computed(
    () => !this.blocker() && !this.tooLong() && this.message().trim().length > 0 && this.busy() === null,
  );

  setMessage(value: string | null): void {
    this.message.set(value ?? '');
  }

  modeLabel(mode: AgentTestTool['mode']): string {
    return MODE_LABELS[mode];
  }

  callText(call: AgentTestToolCall): string {
    return toolCallText(call);
  }

  withoutPermission(r: AgentStepTestResult): string {
    return r.tools_without_permission.map((t) => t.label).join(', ');
  }

  run(runModel: boolean): void {
    const id = this.store.definitionId();
    if (!this.canRun() || id === null) return;
    // Same plan switch as running the stage (the server checks it too).
    if (!this.planPaywall.requireFeature('ai_workflow_nodes')) return;
    this.busy.set(runModel ? 'model' : 'preview');
    this.failure.set('');
    this.result.set(null);
    this.api
      .testAgentStep(id, { stage_key: this.stage().key, message: this.message().trim(), run_model: runModel })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.busy.set(null);
          if (res.status === 'skipped_quota') {
            // No tokens left: the AI paywall explains it, as in «Probar paso de IA».
            this.access.openPaywall('SUBSCRIPTION_006', res.message);
          }
          this.result.set(res);
        },
        error: (e) => {
          this.busy.set(null);
          this.failure.set(toWorkflowError(e).message);
        },
      });
  }
}
