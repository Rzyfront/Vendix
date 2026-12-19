import { Component, computed, effect, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  AIFeatureConfig,
  AIFeatureFlags,
  AIFeatureKey,
  EngineAppLineage,
} from '../interfaces/subscription-admin.interface';
import {
  defaultAIFeatureFlags,
  normalizeAIFeatureFlags,
} from '../utils/ai-feature-flags.util';
import {
  ToggleComponent,
  InputComponent,
  MultiSelectorComponent,
  SelectorComponent,
} from '../../../../../shared/components';
import {
  AiToolPickerComponent,
  AiToolPickerEntry,
} from '../../ai-engine/components/ai-tool-picker/ai-tool-picker.component';

interface CapDefinition {
  field: keyof AIFeatureConfig;
  label: string;
  help?: string;
}

interface FeatureDefinition {
  key: AIFeatureKey;
  label: string;
  description: string;
  capField?: keyof AIFeatureConfig;
  capLabel?: string;
  capHelp?: string;
  /** Extra numeric caps after the primary one (e.g. vex_agent's 3 caps). */
  extraCaps?: CapDefinition[];
}

@Component({
  selector: 'app-ai-feature-matrix',
  standalone: true,
  imports: [FormsModule, ToggleComponent, InputComponent, MultiSelectorComponent, SelectorComponent, AiToolPickerComponent],
  template: `
    <div class="space-y-5">
      <div class="rounded-lg border border-border bg-background p-4 space-y-2">
        <h2 class="text-sm font-semibold text-text-primary uppercase tracking-wide">
          Funciones IA del plan
        </h2>
        <p class="text-sm text-text-secondary">
          Estos switches alimentan el subscription gate del backend. Los modelos no se eligen aquí:
          se toman de las aplicaciones y configuraciones activas del IA Engine para evitar listas
          hardcodeadas que después no se usan en ejecución.
        </p>
        <div class="flex flex-wrap gap-2 pt-1">
          @for (model of systemModels(); track model) {
            <span class="px-2 py-1 text-xs rounded-md border border-border bg-surface text-text-secondary">
              {{ model }}
            </span>
          }
          @if (systemModels().length === 0) {
            <span class="text-xs text-text-secondary">
              No hay modelos activos cargados desde IA Engine.
            </span>
          }
        </div>
      </div>

      <div class="grid grid-cols-1 xl:grid-cols-2 gap-4">
        @for (feature of features; track feature.key) {
          <div class="p-4 bg-surface rounded-lg border border-border space-y-4">
            <div class="flex items-start justify-between gap-4">
              <div class="space-y-1">
                <h3 class="text-sm font-semibold text-text-primary">{{ feature.label }}</h3>
                <p class="text-sm text-text-secondary">{{ feature.description }}</p>
              </div>
              <app-toggle
                [ngModel]="config(feature.key).enabled"
                (ngModelChange)="updateFeature(feature.key, { enabled: $event })"
                [ariaLabel]="feature.label"
              ></app-toggle>
            </div>

            @if (feature.capField) {
              <app-input
                [label]="feature.capLabel ?? ''"
                type="number"
                [min]="0"
                [ngModel]="capValue(feature)"
                (ngModelChange)="updateCap(feature, $event)"
                [helperText]="feature.capHelp ?? ''"
              ></app-input>
            }

            @for (cap of feature.extraCaps ?? []; track cap.field) {
              <app-input
                [label]="cap.label"
                type="number"
                [min]="0"
                [ngModel]="capFieldValue(feature.key, cap.field)"
                (ngModelChange)="updateCapField(feature.key, cap.field, $event)"
                [helperText]="cap.help ?? ''"
              ></app-input>
            }

            @if (liveApps(feature.key).length > 0) {
              <div class="space-y-1.5">
                <p class="text-xs font-medium text-text-secondary uppercase tracking-wide">
                  Resuelven esta categoría (catálogo vivo)
                </p>
                <div class="flex flex-wrap gap-1.5">
                  @for (app of liveApps(feature.key); track app.key) {
                    <span
                      class="px-2 py-1 text-xs rounded-md border border-border bg-background text-text-secondary"
                      [title]="app.key"
                    >
                      {{ app.name }} → {{ app.modelLabel ?? 'sin modelo enlazado' }}
                    </span>
                  }
                </div>
              </div>
            } @else if (config(feature.key).enabled) {
              <p class="text-xs text-amber-600">
                Ninguna aplicación del catálogo declara esta categoría: el switch queda
                habilitado pero hoy ningún app la resuelve.
              </p>
            }

            @if (feature.key === 'tool_agents') {
              @if (toolOptions().length > 0) {
                <app-ai-tool-picker
                  label="Herramientas permitidas"
                  mode="allow"
                  allValue="wildcard"
                  [tools]="toolOptions()"
                  [ngModel]="config('tool_agents').tools_allowed ?? ['*']"
                  (ngModelChange)="updateFeature('tool_agents', { tools_allowed: toStringArray($event) })"
                  helpText="Nombres vivos del AIToolRegistry. Todas guarda un comodín que incluye las herramientas futuras; una lista vacía deja al agente del plan sin herramientas. Si el feature esta apagado, estas herramientas no se habilitan aunque esten listadas."
                ></app-ai-tool-picker>
              } @else {
                <p class="text-xs text-text-secondary">
                  Catálogo de herramientas sin cargar: abre el plan con el Engine
                  disponible para enlazar tools vivas.
                </p>
              }

              @if (agentOptions().length > 0) {
                <app-multi-selector
                  label="Agentes permitidos"
                  [options]="agentOptions()"
                  [ngModel]="config('tool_agents').agents_allowed ?? []"
                  (ngModelChange)="updateFeature('tool_agents', { agents_allowed: toStringArray($event) })"
                  placeholder="Seleccionar agentes"
                  helpText="Keys vivas de ai_agents. Guardar con una key inexistente es imposible: el backend responde 400."
                ></app-multi-selector>
              } @else {
                <p class="text-xs text-text-secondary">
                  Catálogo de agentes sin cargar: abre el plan con el Engine
                  disponible para enlazar agentes vivos.
                </p>
              }
            }

            <app-selector
              label="Comportamiento en gracia dura"
              [options]="degradationOptions"
              [ngModel]="config(feature.key).degradation ?? 'block'"
              (ngModelChange)="updateDegradation(feature.key, $event)"
              helpText="Define si el modulo se mantiene, avisa o se bloquea durante estados de cobro criticos."
            ></app-selector>
          </div>
        }
      </div>
    </div>
  `,
})
export class AiFeatureMatrixComponent {
  readonly initialValue = input<AIFeatureFlags | undefined>(undefined);
  readonly systemModels = input<string[]>([]);
  /**
   * F6 — catálogo vivo provisto por el plan-form (servicio del Engine). Sin
   * fallback hardcodeado: la lista fija anterior (`products.search`, …) no
   * existe en el `AIToolRegistry` real y el backend ahora rechaza esas refs
   * con 400, así que mostrarlas sería ofrecer un guardado imposible.
   */
  readonly availableTools = input<AiToolPickerEntry[]>([]);
  readonly availableAgents = input<{ value: string; label: string; description?: string }[]>([]);
  readonly appsByCategory = input<Partial<Record<AIFeatureKey, EngineAppLineage[]>>>({});
  readonly valueChange = output<AIFeatureFlags>();

  readonly toolOptions = computed(() => this.availableTools());
  readonly agentOptions = computed(() => this.availableAgents());

  private lastInitialSnapshot = '';
  readonly flags = signal<AIFeatureFlags>(this.defaultFlags());

  readonly features: FeatureDefinition[] = [
    {
      key: 'text_generation',
      label: 'Generación de texto',
      description: 'Habilita llamadas del IA Engine que consumen tokens para redactar, resumir o transformar contenido.',
      capField: 'monthly_tokens_cap',
      capLabel: 'Tokens mensuales',
      // Cero es ILIMITADO, no bloqueado. `checkQuota` en
      // subscription-access.service.ts hace `if (cap <= 0) return { exceeded:
      // false }` — un cap ausente o en cero se lee como "sin tope declarado".
      // El texto anterior decia lo contrario, de modo que un operador que
      // quisiera cortar el consumo ponia 0 y obtenia barra libre.
      capHelp:
        'Cupo mensual consumido por AIEngineService.run(). Cero significa ILIMITADO: para restringir hay que poner un número mayor que cero.',
    },
    {
      key: 'streaming_chat',
      label: 'Chat en streaming',
      description: 'Permite respuestas progresivas en el chat IA de tienda y experiencias conversacionales en vivo.',
      capField: 'daily_messages_cap',
      capLabel: 'Mensajes diarios',
      capHelp: 'Cupo diario de mensajes de chat por tienda.',
    },
    {
      key: 'conversations',
      label: 'Conversaciones',
      description: 'Permite conservar historial conversacional para contexto, auditoría y continuidad de sesiones.',
      capField: 'retention_days',
      capLabel: 'Retención en días',
      capHelp: 'Días de historial disponible para este plan.',
    },
    {
      key: 'tool_agents',
      label: 'Agentes con herramientas',
      description: 'Autoriza agentes IA a ejecutar herramientas internas permitidas por el plan.',
    },
    {
      key: 'rag_embeddings',
      label: 'RAG y embeddings',
      description: 'Habilita indexación y búsqueda semántica sobre documentos o datos conectados.',
      capField: 'indexed_docs_cap',
      capLabel: 'Documentos indexados',
      capHelp: 'Cantidad máxima de documentos indexados para búsqueda semántica.',
    },
    {
      key: 'async_queue',
      label: 'Jobs IA asincronos',
      description: 'Permite tareas IA en cola para procesos largos como análisis, clasificación o generación masiva.',
      capField: 'monthly_jobs_cap',
      capLabel: 'Jobs mensuales',
      capHelp: 'Cupo mensual de jobs asincronos IA.',
    },
    {
      key: 'realtime_voice',
      label: 'Voz del plan (compartida)',
      description:
        'Cupo mensual compartido entre Vex, Vexi y la voz de cocina.',
      capField: 'monthly_voice_seconds_cap',
      capLabel: 'Minutos de voz al mes',
      capHelp:
        'Se guarda en segundos y se configura en minutos (Esencial: 30, Potenciada: 150, Turbo: 300). Cero o vacío significa SIN LÍMITE.',
    },
    {
      key: 'vex_agent',
      label: 'Vex (agente)',
      description:
        'Autoriza al agente Vex a ejecutar turnos con herramientas sobre el catálogo del plan. El cupo de tool calls es el que el gate cobra por ejecución; los otros dos alimentan la contabilidad del turno.',
      capField: 'monthly_tool_calls_cap',
      capLabel: 'Tool calls al mes',
      capHelp:
        'Presupuesto mensual de ejecuciones de tools (1 unidad por tool_result exitoso). Cero significa ILIMITADO: para restringir hay que poner un número mayor que cero.',
      extraCaps: [
        {
          field: 'monthly_tokens_cap',
          label: 'Tokens mensuales',
          help: 'Cupo mensual de tokens consumido por los turnos Vex. Cero significa ILIMITADO.',
        },
        {
          field: 'daily_messages_cap',
          label: 'Mensajes diarios',
          help: 'Cupo diario de mensajes de turnos Vex por tienda.',
        },
      ],
    },
  ];

  readonly degradationOptions = [
    { value: 'block', label: 'Bloquear' },
    { value: 'warn', label: 'Permitir con aviso' },
  ];

  liveApps(key: AIFeatureKey): EngineAppLineage[] {
    return this.appsByCategory()[key] ?? [];
  }

  constructor() {
    effect(() => {
      const initial = this.initialValue();
      const snapshot = JSON.stringify(initial ?? {});
      if (snapshot === this.lastInitialSnapshot) return;
      this.lastInitialSnapshot = snapshot;
      this.flags.set(this.normalizeFlags(initial));
    });
  }

  config(key: AIFeatureKey): AIFeatureConfig {
    return this.flags()[key] ?? this.defaultFlags()[key]!;
  }

  updateFeature(key: AIFeatureKey, patch: Partial<AIFeatureConfig>): void {
    this.flags.update((flags) => ({
      ...flags,
      [key]: {
        ...this.config(key),
        ...patch,
      },
    }));
    this.emitChange();
  }

  updateCap(feature: FeatureDefinition, value: unknown): void {
    if (!feature.capField) return;
    if (feature.capField === 'monthly_voice_seconds_cap') {
      const minutes = this.toNullableNumber(value);
      this.updateCapField(
        feature.key,
        feature.capField,
        minutes === null ? null : Math.round(minutes * 60),
      );
      return;
    }
    this.updateCapField(feature.key, feature.capField, value);
  }

  capValue(feature: FeatureDefinition): any {
    if (!feature.capField) return null;
    const raw = this.config(feature.key)[feature.capField];
    if (feature.capField === 'monthly_voice_seconds_cap' && typeof raw === 'number') {
      return Math.round((raw / 60) * 100) / 100;
    }
    return raw;
  }

  updateCapField(
    key: AIFeatureKey,
    field: keyof AIFeatureConfig,
    value: unknown,
  ): void {
    this.updateFeature(key, {
      [field]: this.toNullableNumber(value),
    } as Partial<AIFeatureConfig>);
  }

  capFieldValue(key: AIFeatureKey, field: keyof AIFeatureConfig): any {
    return this.config(key)[field];
  }

  updateDegradation(key: AIFeatureKey, value: string | number | null): void {
    const degradation = value === 'warn' ? value : 'block';
    this.updateFeature(key, { degradation });
  }

  toNullableNumber(value: unknown): number | null {
    if (value === '' || value === null || value === undefined) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  toStringArray(value: (string | number)[]): string[] {
    return value.map((item) => String(item));
  }

  private emitChange(): void {
    this.valueChange.emit({ ...this.flags() });
  }

  private normalizeFlags(value: AIFeatureFlags | undefined): AIFeatureFlags {
    return normalizeAIFeatureFlags(value);
  }

  private defaultFlags(): Required<AIFeatureFlags> {
    return defaultAIFeatureFlags();
  }
}
