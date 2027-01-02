import {
  Component,
  input,
  output,
  OnChanges,
  SimpleChanges,
  inject,
  signal,
  computed,
  DestroyRef,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  AbstractControl,
  ReactiveFormsModule,
  FormBuilder,
  FormControl,
  FormGroup,
  ValidationErrors,
  Validators,
} from '@angular/forms';
import {
  AiApiKey,
  AiApiKeyProvider,
  AIEngineConfig,
  AIModelType,
  CreateAIConfigDto,
  IMAGE_GENERATION_MODE_LABELS,
  IMAGE_GENERATION_MODES,
  ImageGenerationMode,
  MODEL_TYPES,
  MODEL_TYPE_LABELS,
  NOISE_REDUCTION_LABELS,
  NoiseReductionSetting,
  TURN_DETECTION_LABELS,
  TurnDetectionSetting,
  UpdateAIConfigDto,
  KNOWN_PROVIDERS,
  KnownProvider,
  maskedKey,
  providerOfModel,
} from '../interfaces';
import { AiApiKeysService } from '../services/ai-api-keys.service';
import {
  ModalComponent,
  InputComponent,
  ButtonComponent,
  SelectorComponent,
  SelectorOption,
} from '../../../../../shared/components/index';

export const CONTEXT_WINDOW_MIN_TOKENS = 1024;
export const CONTEXT_WINDOW_MAX_TOKENS = 2_000_000;
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 32_768;

function formatTokenCount(value: number): string {
  return Math.trunc(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

function parseOptionalInteger(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && Number.isInteger(parsed) ? parsed : null;
}

function parseOptionalPositiveNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Validates `settings.context_window_tokens`: optional (empty = engine
 * fallback of 32,768), integer between 1,024 and 2,000,000 tokens.
 */
export function contextWindowValidator(
  control: AbstractControl,
): ValidationErrors | null {
  const raw = control.value;
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    return { integer: true };
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    return { integer: true };
  }
  if (num < CONTEXT_WINDOW_MIN_TOKENS) {
    return { min: { min: CONTEXT_WINDOW_MIN_TOKENS, actual: num } };
  }
  if (num > CONTEXT_WINDOW_MAX_TOKENS) {
    return { max: { max: CONTEXT_WINDOW_MAX_TOKENS, actual: num } };
  }
  return null;
}

/**
 * T5 (R21): the engine prices a call with `settings.pricing` (USD per 1k
 * tokens) only when the provider did not report its cost. The modal shows it
 * per million tokens, the unit providers publish. Voice (`speech_per_1k_chars`)
 * goes per million characters, for the same reason.
 */
export function pricingPerMillion(settings?: Record<string, any> | null): {
  price_input_per_m: number | null;
  price_output_per_m: number | null;
  price_speech_per_m: number | null;
} {
  const perMillion = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Number((value * 1000).toFixed(6))
      : null;
  return {
    price_input_per_m: perMillion(settings?.['pricing']?.input_per_1k),
    price_output_per_m: perMillion(settings?.['pricing']?.output_per_1k),
    price_speech_per_m: perMillion(settings?.['pricing']?.speech_per_1k_chars),
  };
}

/**
 * Writes the per-million prices back as `pricing.input_per_1k` /
 * `output_per_1k`, keeping any other pricing key (cache rates). Empty fields
 * remove their rate; an empty `pricing` is removed. The voice rate is only
 * touched when its argument is given (the field shows for voice models).
 */
export function applyPricingPerMillion(
  settings: Record<string, any>,
  inputPerMillion: unknown,
  outputPerMillion: unknown,
  speechPerMillion?: unknown,
): void {
  const pricing: Record<string, unknown> = { ...(settings['pricing'] ?? {}) };
  const perThousand = (value: unknown) => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Number((n / 1000).toFixed(10)) : null;
  };
  const input = perThousand(inputPerMillion);
  const output = perThousand(outputPerMillion);
  if (input === null) delete pricing['input_per_1k'];
  else pricing['input_per_1k'] = input;
  if (output === null) delete pricing['output_per_1k'];
  else pricing['output_per_1k'] = output;
  if (speechPerMillion !== undefined) {
    const speech = perThousand(speechPerMillion);
    if (speech === null) delete pricing['speech_per_1k_chars'];
    else pricing['speech_per_1k_chars'] = speech;
  }
  if (Object.keys(pricing).length > 0) settings['pricing'] = pricing;
  else delete settings['pricing'];
}

@Component({
  selector: 'app-ai-engine-config-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ModalComponent,
    InputComponent,
    ButtonComponent,
    SelectorComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onCancel()"
      [size]="'lg'"
      [title]="config() ? 'Editar Configuracion' : 'Nueva Configuracion AI'"
      [subtitle]="
        config()
          ? 'Editando: ' + config()!.label
          : 'Configura un proveedor de inteligencia artificial'
      "
    >
      <form [formGroup]="form" (ngSubmit)="onSubmit()">
        <div class="space-y-4">
          <!-- Provider Preset -->
          <div class="space-y-2">
            <app-selector
              label="Proveedor"
              placeholder="Seleccionar proveedor"
              [options]="providerOptions"
              [formControl]="$any(form.get('provider'))"
              [disabled]="isSubmitting()"
            ></app-selector>
          </div>

          <!-- SDK Type -->
          <div class="space-y-2">
            <app-selector
              label="Tipo de SDK"
              [options]="sdkTypeOptions"
              [formControl]="$any(form.get('sdk_type'))"
              [disabled]="isSubmitting()"
            ></app-selector>
            <p class="text-xs text-text-secondary">
              OpenAI Compatible cubre OpenAI, Ollama, Groq, Mistral, etc.
              Anthropic Compatible cubre Claude.
            </p>
          </div>

          <!-- Label -->
          <app-input
            formControlName="label"
            label="Nombre Descriptivo"
            placeholder="Ej: GPT-4o Production"
            [required]="true"
            [control]="form.get('label')"
            [disabled]="isSubmitting()"
            helpText="Nombre para identificar esta configuración en el panel"
          ></app-input>

          <!-- Model ID -->
          <div class="space-y-2">
            @if (suggestedModels().length > 0) {
              <app-selector
                label="Modelo"
                placeholder="Seleccionar modelo"
                [options]="modelOptions()"
                [formControl]="$any(form.get('model_id'))"
                [disabled]="isSubmitting()"
              ></app-selector>
            } @else {
              <app-input
                formControlName="model_id"
                label="ID del Modelo"
                placeholder="Ej: gpt-4o, claude-sonnet-4-20250514"
                [required]="true"
                [control]="form.get('model_id')"
                [disabled]="isSubmitting()"
                helpText="Identificador exacto del modelo del proveedor"
              ></app-input>
            }
          </div>

          <!-- Base URL -->
          <app-input
            formControlName="base_url"
            label="URL Base (opcional)"
            placeholder="https://api.example.com/v1"
            [control]="form.get('base_url')"
            [disabled]="isSubmitting()"
            helpText="Si la escribes se usa completa y tal cual (puedes pegar el endpoint completo, ej. …/v1/images). Vacia = URL sugerida del proveedor."
          ></app-input>

          <!-- Model Type -->
          <div class="space-y-1">
            <app-selector
              label="Tipo de modelo principal"
              [options]="modelTypeOptions"
              [formControl]="$any(form.get('model_type'))"
              [disabled]="isSubmitting()"
            ></app-selector>
            <p class="text-xs text-text-secondary">
              Define la capacidad principal del modelo (texto, imagen,
              embeddings, etc.). Se valida contra el tipo de cada aplicacion.
            </p>
          </div>

          <!-- Extra capabilities (multimodal) -->
          <div class="space-y-2">
            <span class="text-xs font-medium text-text-secondary uppercase tracking-wide">
              Capacidades adicionales (multimodal)
            </span>
            <div class="flex flex-wrap gap-x-5 gap-y-2">
              @for (opt of capabilityOptions(); track opt.value) {
                <label class="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    class="rounded border-gray-300 text-primary focus:ring-primary"
                    [checked]="hasCapability(opt.value)"
                    (change)="toggleCapability(opt.value)"
                    [disabled]="isSubmitting()"
                  />
                  <span class="text-sm text-text-primary">{{ opt.label }}</span>
                </label>
              }
            </div>
            <p class="text-xs text-text-secondary">
              Para modelos que sirven más de un tipo (ej. texto + imagen). Con
              al menos una marcada, la config muestra el badge Multimodal.
            </p>
          </div>

          <!-- Image transport -->
          @if (isImage()) {
            <div class="space-y-1">
              <app-selector
                label="Transporte de imagen"
                [options]="imageModeOptions"
                [formControl]="$any(form.get('image_generation_mode'))"
                [disabled]="isSubmitting()"
              ></app-selector>
              <p class="text-xs text-text-secondary">
                Automático prueba chat primero y reintenta en /images solo ante
                el 404 que lo exige. Un valor explícito se respeta al pie de la
                letra, sin reintentos en otro transporte.
              </p>
            </div>
          }

          <!-- API Key: guardada o escrita (QUI-1479) -->
          <div class="space-y-2">
            <span class="block text-sm font-medium text-text-primary">API Key</span>
            <div
              class="grid grid-cols-2 gap-1 rounded-lg border border-border bg-background p-1"
              role="radiogroup"
              aria-label="API Key"
            >
              <button
                type="button"
                role="radio"
                class="rounded-md px-3 py-2 text-sm font-medium transition-colors disabled:opacity-50"
                [class]="keySource() === 'saved' ? activeSource : idleSource"
                [attr.aria-checked]="keySource() === 'saved'"
                [disabled]="isSubmitting() || availableKeys().length === 0"
                (click)="chooseKeySource('saved')"
              >
                Clave guardada
              </button>
              <button
                type="button"
                role="radio"
                class="rounded-md px-3 py-2 text-sm font-medium transition-colors disabled:opacity-50"
                [class]="keySource() === 'written' ? activeSource : idleSource"
                [attr.aria-checked]="keySource() === 'written'"
                [disabled]="isSubmitting()"
                (click)="chooseKeySource('written')"
              >
                Escribir clave
              </button>
            </div>

            @if (keySource() === 'saved') {
              <app-selector
                class="block"
                ariaLabel="Clave guardada"
                placeholder="Selecciona una clave"
                [options]="savedKeyOptions()"
                [formControl]="$any(form.get('saved_key'))"
                [disabled]="isSubmitting()"
              ></app-selector>
              @if (selectedKey()?.status === 'empty') {
                <p class="text-xs text-text-secondary">
                  Esta clave está vacía. Mientras no le pongas valor en la
                  pestaña API Keys, el modelo sigue con la que tenga escrita.
                </p>
              } @else if (selectedKey()?.status === 'unreadable') {
                <p class="text-xs text-destructive" role="alert">
                  El servidor no puede leer esta clave. Mientras no la pegues de
                  nuevo en la pestaña API Keys, el modelo sigue con la que tenga
                  escrita.
                </p>
              } @else if (writtenKey()) {
                <p class="text-xs text-text-secondary" role="status">
                  Este modelo tiene una clave escrita ({{ writtenKey() }}). Se
                  conserva sin usarse: puedes volver a ella con «Escribir
                  clave».
                </p>
              }
            } @else {
              <app-input
                formControlName="api_key_ref"
                ariaLabel="Escribir clave"
                type="password"
                [placeholder]="writtenKey() || 'sk-...'"
                [control]="form.get('api_key_ref')"
                [disabled]="isSubmitting()"
                [helperText]="
                  writtenKey()
                    ? 'Déjala vacía para seguir con la que ya tiene escrita'
                    : 'Solo la usa este modelo. Si la dejas vacía se usa la del servidor, si existe'
                "
              ></app-input>
              @if (keysFailed()) {
                <p class="text-xs text-text-secondary" role="status">
                  No se pudieron cargar las claves guardadas. Si no escribes
                  otra, el modelo sigue con la que tiene.
                </p>
              } @else if (keysLoaded() && availableKeys().length === 0) {
                <p class="text-xs text-text-secondary">
                  No hay claves guardadas para la dirección de este modelo.
                  Puedes guardar una en la pestaña API Keys.
                </p>
              }
            }
          </div>

          <!-- Settings Row -->
          <div class="space-y-2">
            <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
              <app-input
                formControlName="temperature"
                label="Temperatura"
                type="number"
                placeholder="0.7"
                [control]="form.get('temperature')"
                [disabled]="isSubmitting()"
                helpText="0 = preciso, 2 = creativo"
              ></app-input>

              <app-input
                formControlName="max_tokens"
                label="Max Tokens"
                type="number"
                placeholder="1024"
                [control]="form.get('max_tokens')"
                [disabled]="isSubmitting()"
              ></app-input>

              <app-input
                formControlName="context_window_tokens"
                label="Ventana de contexto (tokens)"
                type="number"
                placeholder="32768"
                [min]="contextWindowMin"
                [max]="contextWindowMax"
                [step]="1"
                [control]="contextWindowControl"
                [error]="contextWindowError()"
                [disabled]="isSubmitting()"
                helperText="Cuánto contexto puede leer el modelo (entrada + salida). Si se deja vacío, 32.768."
              ></app-input>
            </div>
            @if (maxTokensWarning(); as warning) {
              <p class="text-xs text-amber-600" role="alert">
                {{ warning }}
              </p>
            }
          </div>

          <!-- Precio por modelo (T5, R21): respaldo cuando el proveedor no informa el costo -->
          <div class="grid grid-cols-2 gap-4">
            <app-input
              formControlName="price_input_per_m"
              label="Precio entrada (US$ / 1 M tokens)"
              type="number"
              placeholder="0.27"
              [control]="form.get('price_input_per_m')"
              [disabled]="isSubmitting()"
              helpText="Solo si el proveedor no informa el costo"
            ></app-input>

            <app-input
              formControlName="price_output_per_m"
              label="Precio salida (US$ / 1 M tokens)"
              type="number"
              placeholder="1.10"
              [control]="form.get('price_output_per_m')"
              [disabled]="isSubmitting()"
            ></app-input>
          </div>

          @if (isSpeech()) {
            <app-input
              formControlName="price_speech_per_m"
              label="Precio de la voz (US$ / 1 M caracteres)"
              type="number"
              [control]="form.get('price_speech_per_m')"
              [disabled]="isSubmitting()"
              helpText="Sin este precio, el costo de la voz queda en cero si el proveedor no lo informa"
            ></app-input>
          }

          <!-- Embeddings -->
          @if (isEmbedding()) {
            <div
              class="space-y-4 rounded-lg border border-border p-4 bg-background-secondary"
            >
              <div>
                <h4 class="text-sm font-medium text-text-primary">
                  Embeddings
                </h4>
                <p class="text-xs text-text-secondary mt-1">
                  Modelo y dimensiones para generación de vectores. El modelo se
                  gobierna por panel, no por variable de entorno.
                </p>
              </div>

              <app-input
                formControlName="embedding_model"
                label="Modelo de embeddings"
                placeholder="Ej: openai/text-embedding-3-small"
                [control]="form.get('embedding_model')"
                [disabled]="isSubmitting()"
                helpText="Identificador del modelo de embeddings del proveedor"
              ></app-input>

              <div class="grid grid-cols-2 gap-4">
                <app-input
                  formControlName="dimensions"
                  label="Dimensiones"
                  type="number"
                  placeholder="1536"
                  [control]="form.get('dimensions')"
                  [disabled]="isSubmitting()"
                  helpText="Vaciar para usar el default del modelo"
                ></app-input>

                <app-input
                  formControlName="encoding_format"
                  label="Formato de codificación"
                  placeholder="float"
                  [control]="form.get('encoding_format')"
                  [disabled]="isSubmitting()"
                  helpText="float o base64 (OpenRouter usa float)"
                ></app-input>
              </div>
            </div>
          }

          <!-- N5: la voz en tiempo real se retiro; sin ajustes de sesion realtime. -->

          <!-- Toggles -->
          <div class="flex items-center gap-6 pt-2 flex-wrap">
            <label class="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                formControlName="is_default"
                class="rounded border-gray-300 text-primary focus:ring-primary"
                [disabled]="isSubmitting() || isAudio()"
              />
              <span class="text-sm text-text-primary"
                >Proveedor por defecto</span
              >
            </label>

            <label class="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                formControlName="is_active"
                class="rounded border-gray-300 text-primary focus:ring-primary"
                [disabled]="isSubmitting()"
              />
              <span class="text-sm text-text-primary">Activo</span>
            </label>

            <label class="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                formControlName="thinking"
                class="rounded border-gray-300 text-primary focus:ring-primary"
                [disabled]="isSubmitting()"
              />
              <span class="text-sm text-text-primary">Thinking Mode</span>
            </label>

            <label class="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                formControlName="supports_vision"
                class="rounded border-gray-300 text-primary focus:ring-primary"
                [disabled]="isSubmitting()"
              />
              <span class="text-sm text-text-primary"
                >Este modelo acepta imágenes (visión)</span
              >
            </label>
          </div>
          @if (isAudio()) {
            <p class="text-xs text-amber-600 mt-1">
              Una config de audio no puede ser proveedor por defecto: el default
              es global y no distingue por tipo de modelo, así que todas las
              aplicaciones sin config propia resolverian al proveedor de voz.
            </p>
          }
          @if (form.get('thinking')?.value) {
            <p class="text-xs text-amber-600 mt-1">
              Modelos como DeepSeek R1 generan bloques de razonamiento interno.
              Con esta opción activa, se preservarán en la respuesta.
              Desactivalo si solo necesitas la respuesta final.
            </p>
          }
        </div>
      </form>

      <ng-container slot="footer">
        <div class="flex justify-end gap-3">
          <app-button
            variant="outline"
            (clicked)="onCancel()"
            [disabled]="isSubmitting()"
          >
            Cancelar
          </app-button>
          <app-button
            variant="primary"
            (clicked)="onSubmit()"
            [disabled]="form.invalid || isSubmitting()"
            [loading]="isSubmitting()"
          >
            {{ config() ? 'Actualizar' : 'Crear Configuracion' }}
          </app-button>
        </div>
      </ng-container>
    </app-modal>
  `,
  styles: [
    `
      :host {
        display: block;
      }
    `,
  ],
})
export class AIEngineConfigModalComponent implements OnChanges {
  private destroyRef = inject(DestroyRef);
  isOpen = input<boolean>(false);
  isSubmitting = input<boolean>(false);
  config = input<AIEngineConfig | null>(null);
  prefill = input<AIEngineConfig | null>(null);
  isOpenChange = output<boolean>();
  submit = output<CreateAIConfigDto | UpdateAIConfigDto>();

  private fb = inject(FormBuilder);
  private apiKeys = inject(AiApiKeysService);

  // --- API Key: guardada o escrita ---
  protected readonly activeSource = 'bg-surface text-primary shadow-sm';
  protected readonly idleSource = 'text-text-secondary';
  protected readonly keySource = signal<'saved' | 'written'>('written');
  protected readonly keysLoaded = signal(false);
  private readonly savedKeys = signal<AiApiKey[]>([]);
  private readonly keyProviders = signal<AiApiKeyProvider[]>([]);
  private readonly savedKeyId = signal('');
  /** Dirección, SDK, modelo y etiqueta del formulario: deciden el proveedor. */
  private readonly target = signal<{
    provider?: string;
    base_url?: string;
    sdk_type?: string;
    model_id?: string;
  }>({});
  protected readonly keysFailed = signal(false);
  /** Lo que escogió la persona; `null` = todavía nada. */
  private chosenSource: 'saved' | 'written' | null = null;
  private chosenKeyId = '';

  protected readonly availableKeys = computed(() => {
    const provider = providerOfModel(this.target(), this.keyProviders());
    return provider
      ? this.savedKeys().filter((key) => key.provider === provider.code)
      : [];
  });
  protected readonly savedKeyOptions = computed<SelectorOption[]>(() =>
    this.availableKeys().map((key) => ({
      value: String(key.id),
      label: `${key.name} (${maskedKey(key)})${key.is_default ? ' · por defecto' : ''}`,
    })),
  );
  protected readonly selectedKey = computed(() =>
    this.availableKeys().find((key) => String(key.id) === this.savedKeyId()),
  );
  protected readonly writtenKey = computed(
    () => this.config()?.api_key_ref || '',
  );

  private selectedProvider = signal<KnownProvider | null>(null);

  suggestedModels = signal<string[]>([]);
  modelOptions = signal<SelectorOption[]>([]);

  providerOptions: SelectorOption[] = KNOWN_PROVIDERS.map((p) => ({
    value: p.name,
    label: p.name,
  }));

  sdkTypeOptions: SelectorOption[] = [
    { value: 'openai_compatible', label: 'OpenAI Compatible' },
    { value: 'anthropic_compatible', label: 'Anthropic Compatible' },
    { value: 'gemini_tts', label: 'Gemini TTS (voz)' },
  ];

  modelTypeOptions: SelectorOption[] = MODEL_TYPES.map((value) => ({
    value,
    label: MODEL_TYPE_LABELS[value],
  }));

  imageModeOptions: SelectorOption[] = IMAGE_GENERATION_MODES.map((value) => ({
    value,
    label: IMAGE_GENERATION_MODE_LABELS[value],
  }));

  // La opcion vacia no es "ninguno": significa no enviar el parametro y dejar
  // el default del proveedor, que es distinto de enviarlo desactivado ('off').
  turnDetectionOptions: SelectorOption[] = [
    { value: '', label: 'Default del proveedor' },
    ...(
      ['semantic_vad', 'server_vad', 'off'] as TurnDetectionSetting[]
    ).map((value) => ({ value, label: TURN_DETECTION_LABELS[value] })),
  ];

  noiseReductionOptions: SelectorOption[] = [
    { value: '', label: 'Default del proveedor' },
    ...(
      ['near_field', 'far_field', 'off'] as NoiseReductionSetting[]
    ).map((value) => ({ value, label: NOISE_REDUCTION_LABELS[value] })),
  ];

  // Espejo de los controles en signals: un `computed` que lea
  // `form.get(...)?.value` NO es reactivo — el FormControl no notifica al grafo
  // de signals — asi que el panel condicional nunca se re-evaluaria bajo
  // Zoneless. Mismo patron que `ai-engine-app-modal`.
  private currentModelType = signal<AIModelType>('text');
  private currentTurnDetection = signal<string>('');
  private extraCapabilities = signal<AIModelType[]>([]);

  protected readonly contextWindowMin = CONTEXT_WINDOW_MIN_TOKENS;
  protected readonly contextWindowMax = CONTEXT_WINDOW_MAX_TOKENS;
  private readonly contextWindowRaw = signal<unknown>(null);
  private readonly contextWindowErrors = signal<ValidationErrors | null>(null);
  private readonly maxTokensRaw = signal<unknown>(null);

  readonly contextWindowError = computed<string>(() => {
    const errors = this.contextWindowErrors();
    if (!errors) return '';
    if (errors['integer']) {
      return 'Debe ser un número entero.';
    }
    if (errors['min']) {
      return `Debe ser al menos ${formatTokenCount(CONTEXT_WINDOW_MIN_TOKENS)} tokens.`;
    }
    if (errors['max']) {
      return `No puede superar ${formatTokenCount(CONTEXT_WINDOW_MAX_TOKENS)} tokens.`;
    }
    return 'El valor es inválido.';
  });

  readonly maxTokensWarning = computed<string | null>(() => {
    if (this.contextWindowErrors()) return null;
    const maxTokens = parseOptionalPositiveNumber(this.maxTokensRaw());
    if (maxTokens === null) return null;
    const configuredWindow = parseOptionalInteger(this.contextWindowRaw());
    const effectiveWindow = configuredWindow ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
    if (maxTokens < effectiveWindow) return null;
    if (configuredWindow === null) {
      return `Max Tokens (${formatTokenCount(maxTokens)}) es mayor o igual que la ventana de contexto por defecto (${formatTokenCount(DEFAULT_CONTEXT_WINDOW_TOKENS)}). Configura una ventana mayor o reduce Max Tokens.`;
    }
    return `Max Tokens (${formatTokenCount(maxTokens)}) es mayor o igual que la ventana de contexto (${formatTokenCount(configuredWindow)}). Deja margen para la entrada o reduce Max Tokens.`;
  });

  get contextWindowControl(): FormControl<number | string | null> {
    return this.form.get('context_window_tokens') as FormControl<
      number | string | null
    >;
  }

  isAudio = computed(() => this.currentModelType() === 'audio');
  isSpeech = computed(
    () =>
      this.currentModelType() === 'speech' ||
      this.extraCapabilities().includes('speech'),
  );
  isEmbedding = computed(() => this.currentModelType() === 'embedding');
  isImage = computed(
    () =>
      this.currentModelType() === 'image' ||
      this.extraCapabilities().includes('image'),
  );

  capabilityOptions = computed<{ value: string; label: string }[]>(() =>
    MODEL_TYPES.filter((t) => t !== this.currentModelType()).map((value) => ({
      value,
      label: MODEL_TYPE_LABELS[value],
    })),
  );

  hasCapability(type: string): boolean {
    return this.extraCapabilities().includes(type as AIModelType);
  }

  toggleCapability(type: string): void {
    const t = type as AIModelType;
    if (t === this.currentModelType()) return;
    this.extraCapabilities.update((list) =>
      list.includes(t) ? list.filter((x) => x !== t) : [...list, t],
    );
  }
  isServerVad = computed(() => this.currentTurnDetection() === 'server_vad');
  hasTurnDetection = computed(() => {
    const value = this.currentTurnDetection();
    return value === 'server_vad' || value === 'semantic_vad';
  });

  form: FormGroup = this.fb.group({
    provider: ['', [Validators.required]],
    sdk_type: ['openai_compatible', [Validators.required]],
    label: ['', [Validators.required, Validators.maxLength(255)]],
    model_id: ['', [Validators.required, Validators.maxLength(100)]],
    base_url: [''],
    model_type: ['text' as AIModelType, [Validators.required]],
    image_generation_mode: ['auto' as ImageGenerationMode],
    api_key_ref: [''],
    saved_key: [''],
    temperature: [null],
    max_tokens: [null],
    context_window_tokens: [
      null as number | string | null,
      [contextWindowValidator],
    ],
    price_input_per_m: [null as number | null, [Validators.min(0)]],
    price_output_per_m: [null as number | null, [Validators.min(0)]],
    price_speech_per_m: [null as number | null, [Validators.min(0)]],
    embedding_model: [''],
    dimensions: [null],
    encoding_format: [''],
    is_default: [false],
    is_active: [true],
    thinking: [false],
    supports_vision: [false],
    voice: [''],
    turn_detection_type: [''],
    turn_detection_silence_ms: [null],
    turn_detection_threshold: [null],
    noise_reduction: [''],
    transcription_model: [''],
    client_secret_ttl_seconds: [null],
  });

  constructor() {
    this.form.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((value) => {
        this.syncTokenSignals();
        if (value.saved_key !== this.savedKeyId()) {
          this.savedKeyId.set(value.saved_key || '');
          this.chosenKeyId = this.savedKeyId();
          this.chosenSource = 'saved';
        }
        const { provider, base_url, sdk_type, model_id } = value;
        const before = this.target();
        if (
          provider !== before.provider ||
          base_url !== before.base_url ||
          sdk_type !== before.sdk_type ||
          model_id !== before.model_id
        ) {
          this.target.set({ provider, base_url, sdk_type, model_id });
          this.syncSavedKey();
        }
      });

    // Watch provider changes to auto-fill sdk_type and models
    this.form
      .get('provider')
      ?.valueChanges.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((providerName: string) => {
        const preset = KNOWN_PROVIDERS.find((p) => p.name === providerName);
        if (preset) {
          this.selectedProvider.set(preset);
          this.form.patchValue(
            { sdk_type: preset.sdkType },
            { emitEvent: false },
          );
          if (preset.defaultUrl && !this.form.get('base_url')?.value) {
            this.form.patchValue(
              { base_url: preset.defaultUrl },
              { emitEvent: false },
            );
          }
          this.suggestedModels.set(preset.models);
          this.modelOptions.set(
            preset.models.map((m) => ({ value: m, label: m })),
          );
          // Reset model_id if current value not in new models list
          const currentModel = this.form.get('model_id')?.value;
          if (
            preset.models.length > 0 &&
            !preset.models.includes(currentModel)
          ) {
            this.form.patchValue(
              { model_id: preset.models[0] },
              { emitEvent: false },
            );
          }
        } else {
          this.selectedProvider.set(null);
          this.suggestedModels.set([]);
          this.modelOptions.set([]);
        }
      });

    this.form
      .get('model_type')
      ?.valueChanges.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((modelType: AIModelType | null) => {
        const next = modelType || 'text';
        this.currentModelType.set(next);
        // Un tipo no puede ser primario y capacidad extra a la vez.
        this.extraCapabilities.update((list) =>
          list.filter((t) => t !== next),
        );

        // Una config de audio no puede ser el default global: el backend lo
        // rechaza con AI_CONFIG_003. Se limpia aqui para que el operador no
        // descubra el conflicto recien al guardar.
        if (modelType === 'audio' && this.form.get('is_default')?.value) {
          this.form.patchValue({ is_default: false }, { emitEvent: false });
        }
      });

    this.form
      .get('turn_detection_type')
      ?.valueChanges.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((value: string | null) => {
        this.currentTurnDetection.set(value || '');
      });
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (!changes['isOpen']) return;
    if (!this.isOpen()) return;
    this.fillForm();
    this.loadSavedKeys();
  }

  private loadSavedKeys(): void {
    this.chosenSource = null;
    this.chosenKeyId = '';
    this.keysLoaded.set(false);
    this.keysFailed.set(false);
    this.savedKeys.set([]);
    this.setSavedKey('');
    this.keySource.set('written');
    this.apiKeys
      .list()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ keys, providers }) => {
          this.savedKeys.set(keys);
          this.keyProviders.set(providers);
          this.keysLoaded.set(true);
          this.syncSavedKey();
        },
        // Sin la lista, el modelo queda con su clave salvo que se escriba otra.
        error: () => this.keysFailed.set(true),
      });
  }

  chooseKeySource(source: 'saved' | 'written'): void {
    this.chosenSource = source;
    this.keySource.set(source);
    if (source === 'saved' && !this.selectedKey()) {
      this.setSavedKey(this.defaultKeyId());
    }
  }

  /**
   * Deja una elección válida para la dirección actual: la que tiene el modelo
   * o, si es nuevo, la clave por defecto del proveedor. Al pasar a un proveedor
   * sin claves guardadas queda en «Escribir clave». Una clave ya tecleada nunca
   * se reemplaza por una guardada.
   */
  private syncSavedKey(): void {
    if (!this.keysLoaded()) return;
    if (this.chosenSource === 'written') return;
    if (this.keySource() === 'written' && this.typedKey()) return;
    const model = this.config() ?? this.prefill();
    const wanted = this.chosenKeyId || String(model?.api_key_id ?? '');
    const own = this.availableKeys().find((k) => String(k.id) === wanted);
    const id = own
      ? String(own.id)
      : !this.chosenSource && this.config() && !this.config()!.api_key_id
        ? ''
        : this.defaultKeyId();
    this.setSavedKey(id);
    this.keySource.set(id ? 'saved' : 'written');
  }

  private typedKey(): string {
    const value = this.form.get('api_key_ref')?.value;
    return typeof value === 'string' ? value.trim() : '';
  }

  private defaultKeyId(): string {
    const keys = this.availableKeys();
    const key = keys.find((k) => k.is_default) ?? keys[0];
    return key ? String(key.id) : '';
  }

  private setSavedKey(id: string): void {
    this.savedKeyId.set(id);
    this.form.get('saved_key')?.setValue(id, { emitEvent: false });
  }

  private fillForm(): void {
    if (this.isOpen() && this.config()) {
      const c = this.config()!;
      this.form.patchValue({
        provider: c.provider,
        sdk_type: c.sdk_type,
        label: c.label,
        model_id: c.model_id,
        base_url: c.base_url || '',
        model_type: c.model_type || c.settings?.model_type || this.inferModelType(c),
        image_generation_mode: c.settings?.image_generation_mode || 'auto',
        api_key_ref: '',
        temperature: c.settings?.temperature ?? null,
        max_tokens: c.settings?.maxTokens ?? null,
        context_window_tokens: c.settings?.context_window_tokens ?? null,
        ...pricingPerMillion(c.settings),
        is_default: c.is_default,
        is_active: c.is_active,
        thinking: c.settings?.thinking ?? false,
        supports_vision: c.settings?.['supports_vision'] === true,
        ...this.embeddingFormValues(c),
        ...this.audioFormValues(c),
      });
      this.syncExtraCapabilities(c);
      this.syncAudioSignals();
      this.syncTokenSignals();
    } else if (this.isOpen() && this.prefill()) {
      const p = this.prefill()!;
      this.form.patchValue({
        provider: p.provider,
        sdk_type: p.sdk_type,
        label: p.label,
        model_id: p.model_id,
        base_url: p.base_url || '',
        model_type: p.model_type || p.settings?.model_type || this.inferModelType(p),
        image_generation_mode: p.settings?.image_generation_mode || 'auto',
        api_key_ref: '',
        temperature: p.settings?.temperature ?? null,
        max_tokens: p.settings?.maxTokens ?? null,
        context_window_tokens: p.settings?.context_window_tokens ?? null,
        ...pricingPerMillion(p.settings),
        is_default: false,
        is_active: p.is_active,
        thinking: p.settings?.thinking ?? false,
        supports_vision: p.settings?.['supports_vision'] === true,
        ...this.embeddingFormValues(p),
        ...this.audioFormValues(p),
      });
      this.syncExtraCapabilities(p);
      this.syncAudioSignals();
      this.syncTokenSignals();
    } else if (this.isOpen() && !this.config()) {
      this.resetForm();
    }
  }

  onSubmit(): void {
    if (this.form.invalid) return;

    const raw = this.form.value;
    const settings: Record<string, any> = {
      ...(this.config()?.settings ?? {}),
    };
    if (raw.temperature != null) {
      settings['temperature'] = Number(raw.temperature);
    } else {
      delete settings['temperature'];
    }
    if (raw.max_tokens != null) {
      settings['maxTokens'] = Number(raw.max_tokens);
    } else {
      delete settings['maxTokens'];
    }
    const contextWindow = parseOptionalInteger(raw.context_window_tokens);
    if (contextWindow !== null) {
      settings['context_window_tokens'] = contextWindow;
    } else {
      delete settings['context_window_tokens'];
    }
    applyPricingPerMillion(
      settings,
      raw.price_input_per_m,
      raw.price_output_per_m,
      this.isSpeech() ? raw.price_speech_per_m : undefined,
    );
    settings['thinking'] = !!raw.thinking;
    settings['supports_vision'] = !!raw.supports_vision;
    const modelType = (raw.model_type || 'text') as AIModelType;
    settings['model_type'] = modelType;

    const data: any = {
      provider: raw.provider,
      sdk_type: raw.sdk_type,
      label: raw.label,
      model_id: raw.model_id,
      model_type: modelType,
      is_default: raw.is_default,
      is_active: raw.is_active,
      settings: Object.keys(settings).length > 0 ? settings : undefined,
    };

    const baseUrl = typeof raw.base_url === 'string' ? raw.base_url.trim() : '';
    this.applyModelTypeSettings(
      settings,
      settings['model_type'],
      baseUrl,
      raw,
      this.extraCapabilities(),
    );

    if (baseUrl) {
      data.base_url = baseUrl;
    } else if (this.config()) {
      data.base_url = null;
    }
    const saved = this.keySource() === 'saved' ? this.selectedKey() : undefined;
    // F-001: la ref enmascarada ('****1234') nunca se re-envia. El control se
    // abre vacio, asi que solo va lo que el operador escribio.
    const apiKeyValue = this.typedKey();
    if (!saved && apiKeyValue) data.api_key_ref = apiKeyValue;
    if (this.keysLoaded() || apiKeyValue) data.api_key_id = saved?.id ?? null;

    this.submit.emit(data);
  }

  onCancel(): void {
    this.isOpenChange.emit(false);
    this.resetForm();
  }

  private resetForm(): void {
    this.form.reset({
      provider: '',
      sdk_type: 'openai_compatible',
      label: '',
      model_id: '',
      base_url: '',
      model_type: 'text',
      image_generation_mode: 'auto',
      api_key_ref: '',
      saved_key: '',
      temperature: null,
      max_tokens: null,
      context_window_tokens: null,
      price_input_per_m: null,
      price_output_per_m: null,
      price_speech_per_m: null,
      embedding_model: '',
      dimensions: null,
      encoding_format: '',
      is_default: false,
      is_active: true,
      thinking: false,
      supports_vision: false,
      voice: '',
      turn_detection_type: '',
      turn_detection_silence_ms: null,
      turn_detection_threshold: null,
      noise_reduction: '',
      transcription_model: '',
      client_secret_ttl_seconds: null,
    });
    this.suggestedModels.set([]);
    this.modelOptions.set([]);
    this.extraCapabilities.set([]);
    this.syncAudioSignals();
    this.syncTokenSignals();
  }

  private syncTokenSignals(): void {
    const contextCtrl = this.form.get('context_window_tokens');
    this.contextWindowRaw.set(contextCtrl?.value ?? null);
    this.contextWindowErrors.set(contextCtrl?.errors ?? null);
    this.maxTokensRaw.set(this.form.get('max_tokens')?.value ?? null);
  }

  /**
   * Carga las capacidades extra desde `settings.capabilities`, normalizadas:
   * solo tipos válidos, sin duplicados y sin el primario. El formulario es una
   * instancia reutilizada, así que una config de un solo tipo debe limpiar las
   * capacidades de la multimodal que se editó antes.
   */
  private syncExtraCapabilities(config: AIEngineConfig): void {
    const primary =
      (this.form.get('model_type')?.value as AIModelType) || 'text';
    const caps = config.settings?.capabilities;
    this.extraCapabilities.set(
      Array.isArray(caps)
        ? [
            ...new Set(
              caps.filter(
                (t): t is AIModelType =>
                  MODEL_TYPES.includes(t) && t !== primary,
              ),
            ),
          ]
        : [],
    );
  }

  /**
   * Valores planos de embeddings desde `settings`. Mismo motivo que audio: el
   * formulario es una instancia reutilizada y no debe arrastrar valores de la
   * config que se edito antes.
   */
  private embeddingFormValues(config: AIEngineConfig): Record<string, unknown> {
    const s = config.settings ?? {};

    return {
      embedding_model: s.embedding_model ?? '',
      dimensions: s.dimensions ?? null,
      encoding_format: s.encoding_format ?? '',
    };
  }

  /**
   * Valores planos de audio desde `settings`. Todo queda vacio cuando la config
   * no es de audio, de modo que abrir una config de texto no arrastra los
   * valores de la de audio que se edito antes (el formulario es una instancia
   * reutilizada, no una nueva por apertura).
   */
  private audioFormValues(config: AIEngineConfig): Record<string, unknown> {
    const s = config.settings ?? {};

    return {
      voice: s.voice ?? '',
      turn_detection_type: s.turn_detection_type ?? '',
      turn_detection_silence_ms: s.turn_detection_silence_ms ?? null,
      turn_detection_threshold: s.turn_detection_threshold ?? null,
      noise_reduction: s.noise_reduction ?? '',
      transcription_model: s.transcription_model ?? '',
      client_secret_ttl_seconds: s.client_secret_ttl_seconds ?? null,
    };
  }

  /**
   * Realinea los signals espejo con el estado del formulario.
   *
   * `patchValue` y `reset` emiten `valueChanges`, asi que las suscripciones ya
   * corren; esto cubre el caso en que un cambio futuro pase `emitEvent: false`
   * y deje el panel condicional desincronizado del control que lo gobierna.
   */
  private syncAudioSignals(): void {
    this.currentModelType.set(
      (this.form.get('model_type')?.value as AIModelType) || 'text',
    );
    this.currentTurnDetection.set(
      (this.form.get('turn_detection_type')?.value as string) || '',
    );
  }

  private inferModelType(config: AIEngineConfig): AIModelType {
    const settings = config.settings || {};
    const modelId = config.model_id.toLowerCase();

    if (
      settings.image_generation_mode ||
      settings.image_endpoint ||
      settings.image_model ||
      settings.modalities?.includes('image') ||
      modelId.includes('image') ||
      modelId.includes('imagine') ||
      modelId.includes('seedream') ||
      modelId.includes('dall-e') ||
      modelId.includes('muse') ||
      modelId.includes('flux') ||
      modelId.includes('imagen') ||
      modelId.includes('diffusion') ||
      modelId.includes('recraft')
    ) {
      return 'image';
    }

    if (
      settings.embedding_model != null ||
      settings.dimensions != null ||
      settings.encoding_format != null ||
      settings.modalities?.includes('embedding') ||
      modelId.includes('embed')
    ) {
      return 'embedding';
    }

    return 'text';
  }

  private applyModelTypeSettings(
    settings: Record<string, any>,
    modelType: AIModelType,
    baseUrl: string,
    raw: Record<string, any>,
    extraCapabilities: AIModelType[],
  ): void {
    this.applyAudioSettings(settings, modelType, raw);
    this.applyEmbeddingSettings(settings, modelType, baseUrl, raw);
    this.applyCapabilitiesSettings(settings, modelType, extraCapabilities);

    const hasImage =
      modelType === 'image' || extraCapabilities.includes('image');
    if (!hasImage) {
      delete settings['image_generation_mode'];
      delete settings['image_endpoint'];
      delete settings['image_model'];
      delete settings['modalities'];
      return;
    }

    // Elección explícita del operador, nunca inferida del host: una URL
    // pegada se usa verbatim y el default es auto.
    const mode = (raw['image_generation_mode'] ||
      'auto') as ImageGenerationMode;
    settings['image_generation_mode'] = mode;
    if (mode === 'chat_completions') {
      settings['modalities'] = ['image'];
    } else {
      delete settings['modalities'];
    }
    delete settings['encoding_format'];
  }

  /**
   * Escribe o limpia las capacidades extra del modelo multimodal.
   *
   * Se limpian cuando la config vuelve a un solo tipo por la misma razón que
   * las claves de imagen/audio: no deben reaparecer si nadie las lee.
   */
  private applyCapabilitiesSettings(
    settings: Record<string, any>,
    modelType: AIModelType,
    extraCapabilities: AIModelType[],
  ): void {
    const normalized = [
      ...new Set(
        extraCapabilities.filter(
          (t) => MODEL_TYPES.includes(t) && t !== modelType,
        ),
      ),
    ];
    if (normalized.length > 0) {
      settings['capabilities'] = normalized;
    } else {
      delete settings['capabilities'];
    }
  }

  /**
   * Escribe o limpia las claves de embeddings.
   *
   * Se limpian al salir de `embedding` por la misma razon que las de
   * imagen/audio: una config que dejo de ser de embeddings no debe arrastrar
   * un modelo ni dimensiones que ya nadie lee. En OpenRouter se conserva el
   * default previo (`float`) cuando el operador deja el formato vacio.
   */
  private applyEmbeddingSettings(
    settings: Record<string, any>,
    modelType: AIModelType,
    baseUrl: string,
    raw: Record<string, any>,
  ): void {
    if (modelType !== 'embedding') {
      delete settings['embedding_model'];
      delete settings['dimensions'];
      delete settings['encoding_format'];
      return;
    }

    this.setOrDelete(
      settings,
      'embedding_model',
      this.trimmed(raw['embedding_model']),
    );
    this.setOrDelete(
      settings,
      'dimensions',
      this.numeric(raw['dimensions']),
    );
    this.setOrDelete(
      settings,
      'encoding_format',
      this.trimmed(raw['encoding_format']),
    );
    if (baseUrl.includes('openrouter.ai')) {
      settings['encoding_format'] = settings['encoding_format'] || 'float';
    }
  }

  /**
   * Escribe o limpia las claves de transporte de audio.
   *
   * Se limpian al salir de `audio` por la misma razon que las de imagen: una
   * config que dejo de ser de audio no debe arrastrar una voz ni un TTL que ya
   * nadie lee, porque reaparecerian si alguien la vuelve a marcar como audio.
   *
   * Los vacios se borran en vez de guardarse como cadena vacia: el backend
   * distingue «clave ausente» (usar el default del proveedor) de un valor
   * explicito, y `''` no es ninguno de los dos.
   */
  private applyAudioSettings(
    settings: Record<string, any>,
    modelType: AIModelType,
    raw: Record<string, any>,
  ): void {
    const AUDIO_KEYS = [
      'voice',
      'turn_detection_type',
      'turn_detection_silence_ms',
      'turn_detection_threshold',
      'noise_reduction',
      'transcription_model',
      'client_secret_ttl_seconds',
    ];

    if (modelType !== 'audio') {
      for (const key of AUDIO_KEYS) delete settings[key];
      return;
    }

    this.setOrDelete(settings, 'voice', this.trimmed(raw['voice']));
    this.setOrDelete(
      settings,
      'turn_detection_type',
      this.trimmed(raw['turn_detection_type']),
    );
    this.setOrDelete(
      settings,
      'noise_reduction',
      this.trimmed(raw['noise_reduction']),
    );
    this.setOrDelete(
      settings,
      'transcription_model',
      this.trimmed(raw['transcription_model']),
    );
    this.setOrDelete(
      settings,
      'turn_detection_silence_ms',
      this.numeric(raw['turn_detection_silence_ms']),
    );
    this.setOrDelete(
      settings,
      'turn_detection_threshold',
      this.numeric(raw['turn_detection_threshold']),
    );
    this.setOrDelete(
      settings,
      'client_secret_ttl_seconds',
      this.numeric(raw['client_secret_ttl_seconds']),
    );
  }

  private setOrDelete(
    settings: Record<string, any>,
    key: string,
    value: string | number | null,
  ): void {
    if (value === null || value === '') {
      delete settings[key];
      return;
    }
    settings[key] = value;
  }

  private trimmed(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
  }

  private numeric(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
}
