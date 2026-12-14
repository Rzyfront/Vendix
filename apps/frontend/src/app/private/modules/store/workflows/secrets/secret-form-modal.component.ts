import { Component, DestroyRef, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ButtonComponent, InputComponent, ModalComponent, SelectorComponent } from '../../../../../shared/components/index';
import {
  WORKFLOW_ALLOWED_HOST_PATTERN,
  WORKFLOW_API_KEY_MIN_LENGTH,
  WORKFLOW_API_KEY_PARAM_PATTERN,
  WORKFLOW_SECRET_NAME_PATTERN,
  WorkflowApiKeyMeta,
  WorkflowApiKeyPlacement,
  WorkflowSecretKind,
  isSharedHostSuffix,
} from '../../../../../shared/workflows/contract/workflow-contract';
import { toWorkflowError } from '../utils/workflow-errors.util';
import { WorkflowSecretsApiService } from './workflow-secrets-api.service';
import { WorkflowSecretRow } from './workflow-secrets.interfaces';

const VALUE_MAX = 4000;

const KIND_OPTIONS: { value: WorkflowSecretKind; label: string }[] = [
  { value: 'secret', label: 'Secreto' },
  { value: 'api_key', label: 'API key' },
];

const PLACEMENT_OPTIONS: { value: WorkflowApiKeyPlacement; label: string }[] = [
  { value: 'header', label: 'Encabezado' },
  { value: 'bearer', label: 'Authorization: Bearer' },
  { value: 'query', label: 'Parámetro de la URL' },
];

/** Create a secret, or replace the value / description of an existing one. */
@Component({
  selector: 'app-secret-form-modal',
  standalone: true,
  imports: [FormsModule, ModalComponent, ButtonComponent, InputComponent, SelectorComponent],
  template: `
    <app-modal [(isOpen)]="isOpen" [title]="title()" size="md">
      <div class="flex flex-col gap-4">
        @if (secret(); as current) {
          <p class="text-sm text-text-secondary">
            {{ current.kind === 'api_key' ? 'API key' : 'Secreto' }}
            <span class="font-mono font-semibold text-text-primary">{{ current.name }}</span>. Escribe el nuevo
            valor para reemplazarlo; el actual no se puede ver.
          </p>
        } @else {
          <app-input
            label="Nombre"
            [required]="true"
            placeholder="CRM_TOKEN"
            [error]="nameError()"
            [helperText]="nameHelp()"
            [ngModel]="name()"
            (ngModelChange)="name.set($event)"
          />
          <app-selector
            size="sm"
            label="Tipo"
            [options]="kindOptions"
            [value]="kind()"
            (valueChange)="kind.set($event === 'api_key' ? 'api_key' : 'secret')"
          />
          @if (kind() === 'api_key') {
            <p class="text-xs text-text-secondary" data-testid="kind-hint">
              Se agrega sola a la llamada HTTP, solo hacia el dominio permitido; el valor nunca aparece en el flujo.
            </p>
          }
        }
        <app-input
          label="Valor"
          type="password"
          [required]="!secret()"
          [maxlength]="maxValue"
          [error]="valueError()"
          [helperText]="secret() ? 'Déjalo vacío para conservar el valor actual.' : 'Se guarda cifrado y no se vuelve a mostrar.'"
          [ngModel]="value()"
          (ngModelChange)="value.set($event)"
        />
        @if (kind() === 'api_key') {
          <div class="flex flex-col gap-3" data-testid="api-key-meta">
            <app-selector
              size="sm"
              label="Dónde va la clave"
              [options]="placementOptions"
              [value]="placement()"
              (valueChange)="setPlacement($event)"
            />
            @if (placement() !== 'bearer') {
              <app-input
                label="Nombre del encabezado o parámetro"
                [required]="true"
                [placeholder]="placement() === 'query' ? 'api_key' : 'X-API-Key'"
                [error]="paramError()"
                [ngModel]="paramName()"
                (ngModelChange)="paramName.set($event)"
              />
            }
            <app-input
              label="Dominio permitido"
              [required]="true"
              placeholder="api.alegra.com"
              [helperText]="
                secret() && metaChanged(apiKeyMeta())
                  ? 'Para cambiar dónde va la clave o su dominio, vuelve a escribir el valor.'
                  : 'La clave se envía solo a este dominio y a sus subdominios (p. ej. eu.api.ejemplo.com).'
              "
              [error]="hostError()"
              [ngModel]="allowedHost()"
              (ngModelChange)="allowedHost.set($event)"
            />
          </div>
        }
        <app-input
          label="Descripción (opcional)"
          [maxlength]="200"
          [ngModel]="description()"
          (ngModelChange)="description.set($event)"
        />
        @if (errorMessage()) {
          <p class="text-sm text-error" role="alert">{{ errorMessage() }}</p>
        }
      </div>
      <div slot="footer" class="flex w-full flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <app-button variant="outline" (clicked)="isOpen.set(false)">Cancelar</app-button>
        <app-button variant="primary" [loading]="busy()" [disabled]="!canSubmit()" (clicked)="submit()">
          {{ secret() ? 'Guardar' : kind() === 'api_key' ? 'Crear API key' : 'Crear secreto' }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class SecretFormModalComponent {
  private readonly api = inject(WorkflowSecretsApiService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model<boolean>(false);
  readonly secret = input<WorkflowSecretRow | null>(null);
  readonly saved = output<void>();

  readonly maxValue = VALUE_MAX;
  readonly kindOptions = KIND_OPTIONS;
  readonly placementOptions = PLACEMENT_OPTIONS;
  readonly kind = signal<WorkflowSecretKind>('secret');
  readonly placement = signal<WorkflowApiKeyPlacement>('header');
  readonly paramName = signal('');
  readonly allowedHost = signal('');
  readonly nameHelp = computed(() =>
    this.kind() === 'api_key'
      ? 'MAYÚSCULAS, números y _. Lo eliges en el campo Credencial de la llamada HTTP.'
      : 'MAYÚSCULAS, números y _. Lo usas como {{secrets.NOMBRE}}.',
  );
  readonly title = computed(() => {
    const current = this.secret();
    if (current) return current.kind === 'api_key' ? 'Reemplazar API key' : 'Reemplazar secreto';
    return this.kind() === 'api_key' ? 'Nueva API key' : 'Nuevo secreto';
  });
  readonly name = signal('');
  readonly value = signal('');
  readonly description = signal('');
  readonly busy = signal(false);
  readonly errorMessage = signal('');

  constructor() {
    effect(() => {
      const open = this.isOpen();
      const current = this.secret();
      if (!open) return;
      untracked(() => {
        this.name.set(current?.name ?? '');
        this.kind.set(current?.kind ?? 'secret');
        this.placement.set(current?.meta?.placement ?? 'header');
        this.paramName.set(current?.meta?.param_name ?? '');
        this.allowedHost.set(current?.meta?.allowed_host ?? '');
        this.value.set('');
        this.description.set(current?.description ?? '');
        this.errorMessage.set('');
      });
    });
  }

  nameError(): string | undefined {
    const name = this.name();
    return name !== '' && !WORKFLOW_SECRET_NAME_PATTERN.test(name)
      ? 'Usa MAYÚSCULAS, números y _, empezando por una letra (máximo 60).'
      : undefined;
  }

  setPlacement(value: string | number | null): void {
    this.placement.set(value === 'bearer' || value === 'query' ? value : 'header');
  }

  private host(): string {
    return this.allowedHost().trim().toLowerCase();
  }

  readonly paramError = computed((): string | undefined => {
    const param = this.paramName().trim();
    return param !== '' && !WORKFLOW_API_KEY_PARAM_PATTERN.test(param)
      ? 'Usa letras, números, - y _ (máximo 64).'
      : undefined;
  });

  readonly hostError = computed((): string | undefined => {
    const host = this.host();
    if (host === '') return undefined;
    if (!WORKFLOW_ALLOWED_HOST_PATTERN.test(host)) {
      return 'Escribe solo el dominio, sin https:// ni ruta. Ejemplo: api.alegra.com';
    }
    // Mirror of the backend rule: a shared suffix would send the key to any site under it.
    return isSharedHostSuffix(host)
      ? 'Ese dominio es compartido por muchos sitios (p. ej. github.io o com.co): escribe el dominio exacto del servicio, como api.ejemplo.com.'
      : undefined;
  });

  /** A typed API key shorter than the backend minimum (mirror of its message). */
  readonly valueError = computed((): string | undefined => {
    const value = this.value();
    return this.kind() === 'api_key' && value !== '' && value.length < WORKFLOW_API_KEY_MIN_LENGTH
      ? `La API key debe tener al menos ${WORKFLOW_API_KEY_MIN_LENGTH} caracteres.`
      : undefined;
  });

  apiKeyMeta(): WorkflowApiKeyMeta | null {
    const placement = this.placement();
    const host = this.host();
    if (!WORKFLOW_ALLOWED_HOST_PATTERN.test(host) || isSharedHostSuffix(host)) return null;
    if (placement === 'bearer') return { placement, allowed_host: host };
    const param = this.paramName().trim();
    return WORKFLOW_API_KEY_PARAM_PATTERN.test(param) ? { placement, param_name: param, allowed_host: host } : null;
  }

  /** The edited API key settings differ from the saved ones. */
  metaChanged(meta: WorkflowApiKeyMeta | null): boolean {
    const saved = this.secret()?.meta ?? null;
    if (!meta || !saved) return meta !== saved;
    return (
      meta.placement !== saved.placement ||
      (meta.param_name ?? '') !== (saved.param_name ?? '') ||
      meta.allowed_host !== saved.allowed_host
    );
  }

  readonly canSubmit = computed((): boolean => {
    if (this.busy() || this.valueError()) return false;
    const current = this.secret();
    if (current) {
      if (current.kind === 'api_key') {
        const meta = this.apiKeyMeta();
        if (!meta) return false;
        // Sending the key somewhere else asks for its value again (backend rule).
        if (this.metaChanged(meta)) return this.value() !== '';
      }
      return this.value() !== '' || this.description().trim() !== (current.description ?? '');
    }
    if (this.kind() === 'api_key' && !this.apiKeyMeta()) return false;
    return WORKFLOW_SECRET_NAME_PATTERN.test(this.name()) && this.value() !== '';
  });

  submit(): void {
    if (!this.canSubmit()) return;
    const current = this.secret();
    const description = this.description().trim();
    this.busy.set(true);
    this.errorMessage.set('');
    const request = current
      ? this.api.replace(current.id, {
          ...(this.value() !== '' ? { value: this.value() } : {}),
          description,
          ...(current.kind === 'api_key' && this.metaChanged(this.apiKeyMeta())
            ? { meta: this.apiKeyMeta() ?? undefined }
            : {}),
        })
      : this.api.create({
          name: this.name(),
          value: this.value(),
          ...(description ? { description } : {}),
          ...(this.kind() === 'api_key' ? { kind: 'api_key' as const, meta: this.apiKeyMeta() ?? undefined } : {}),
        });
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.busy.set(false);
        this.value.set('');
        this.isOpen.set(false);
        this.saved.emit();
      },
      error: (error) => {
        this.busy.set(false);
        this.errorMessage.set(toWorkflowError(error).message);
      },
    });
  }
}
