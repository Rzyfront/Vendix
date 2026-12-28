import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import {
  AiApiKey,
  AiApiKeyProvider,
  AiApiKeyResult,
  AiApiKeyWriteDto,
  maskedKey,
} from '../../interfaces';
import { AiApiKeysService } from '../../services/ai-api-keys.service';
import {
  ButtonComponent,
  DialogService,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  SelectorOption,
  ToastService,
} from '../../../../../../shared/components/index';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';

/** `value` = «Cambiar clave»; `edit` = nombre, vencimiento y clave por defecto. */
export type AiApiKeyModalMode = 'create' | 'value' | 'edit';

@Component({
  selector: 'app-ai-api-key-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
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
      (cancel)="isOpenChange.emit(false)"
      size="md"
      [title]="title()"
      [subtitle]="subtitle()"
    >
      <form
        [formGroup]="form"
        (ngSubmit)="save()"
        class="space-y-4"
        autocomplete="off"
        [attr.aria-label]="title()"
      >
        @if (mode() !== 'value') {
          <app-input
            formControlName="name"
            label="Nombre"
            placeholder="Ej: OpenRouter pruebas"
            [required]="true"
            [control]="form.controls.name"
            [disabled]="saving()"
          ></app-input>
        }
        @if (mode() === 'create') {
          <app-selector
            label="Proveedor"
            placeholder="Selecciona el proveedor"
            [options]="providerOptions()"
            [formControl]="form.controls.provider"
            [required]="true"
            [disabled]="saving()"
          ></app-selector>
        }
        @if (mode() !== 'edit') {
          <app-input
            formControlName="api_key"
            [label]="mode() === 'value' ? 'Clave nueva' : 'Clave (opcional)'"
            type="password"
            placeholder="Pega la clave completa"
            [required]="mode() === 'value'"
            [control]="form.controls.api_key"
            [disabled]="saving()"
            [helperText]="
              mode() === 'value'
                ? 'Al guardarla solo se verán sus últimos 4 caracteres'
                : 'Puedes dejarla vacía y pegarla después'
            "
          ></app-input>
        }
        <app-input
          formControlName="expires_at"
          label="Fecha de vencimiento (opcional)"
          type="date"
          [control]="form.controls.expires_at"
          [disabled]="saving()"
          helperText="En OpenRouter, si la clave tiene vencimiento, se toma de ahí"
        ></app-input>

        @if (mode() === 'edit' && apiKey(); as current) {
          <label class="flex items-start gap-2 cursor-pointer">
            <input
              type="checkbox"
              formControlName="is_default"
              class="mt-0.5 rounded border-border text-primary focus:ring-primary"
            />
            <span class="text-sm text-text-primary">
              Usarla por defecto en los modelos nuevos de
              {{ current.provider_label }}
            </span>
          </label>
        }

        @if (mode() === 'value' && apiKey(); as current) {
          <p
            class="rounded-lg border border-border bg-background p-3 text-sm text-text-secondary"
          >
            @if (current.models.length) {
              Cambia de una vez en {{ current.models.length }}
              {{ current.models.length === 1 ? 'modelo' : 'modelos' }}:
              <span class="text-text-primary">{{ modelNames() }}</span
              >.
            } @else {
              Ningún modelo usa esta clave todavía.
            }
          </p>
          @if (current.last4) {
            <button
              type="button"
              class="text-sm text-text-secondary underline hover:text-text-primary"
              [disabled]="saving()"
              (click)="clear()"
            >
              Vaciarla: cada modelo vuelve a su clave escrita, si tiene
            </button>
          }
        }
      </form>

      <ng-container slot="footer">
        <div class="flex justify-end gap-3">
          <app-button
            variant="outline"
            (clicked)="isOpenChange.emit(false)"
            [disabled]="saving()"
          >
            Cancelar
          </app-button>
          <app-button
            variant="primary"
            (clicked)="save()"
            [disabled]="saving()"
            [loading]="saving()"
          >
            {{ mode() === 'value' ? 'Cambiar clave' : 'Guardar' }}
          </app-button>
        </div>
      </ng-container>
    </app-modal>
  `,
})
export class AiApiKeyModalComponent {
  private readonly api = inject(AiApiKeysService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = input<boolean>(false);
  readonly mode = input<AiApiKeyModalMode>('create');
  readonly apiKey = input<AiApiKey | null>(null);
  readonly providers = input<AiApiKeyProvider[]>([]);
  readonly isOpenChange = output<boolean>();
  readonly saved = output<AiApiKeyResult>();

  protected readonly saving = signal(false);

  protected readonly title = computed(() => {
    switch (this.mode()) {
      case 'create':
        return 'Guardar API Key';
      case 'value':
        return 'Cambiar clave';
      default:
        return 'Editar API Key';
    }
  });
  protected readonly subtitle = computed(() => {
    const key = this.apiKey();
    return key
      ? `${key.name} · ${key.provider_label} · ${maskedKey(key)}`
      : 'Guárdala una vez y úsala en varios modelos';
  });
  protected readonly modelNames = computed(() =>
    (this.apiKey()?.models ?? []).map((m) => m.label).join(', '),
  );
  protected readonly providerOptions = computed<SelectorOption[]>(() =>
    this.providers().map((p) => ({ value: p.code, label: p.label })),
  );

  protected readonly form = new FormGroup({
    name: new FormControl('', { nonNullable: true }),
    provider: new FormControl('', { nonNullable: true }),
    api_key: new FormControl('', { nonNullable: true }),
    expires_at: new FormControl('', { nonNullable: true }),
    is_default: new FormControl(false, { nonNullable: true }),
  });

  constructor() {
    effect(() => {
      const open = this.isOpen();
      const mode = this.mode();
      const key = this.apiKey();
      untracked(() => (open ? this.fill(mode, key) : this.form.reset()));
    });
  }

  private fill(mode: AiApiKeyModalMode, key: AiApiKey | null): void {
    const { name, provider, api_key, is_default } = this.form.controls;
    const required = Validators.required;
    name.setValidators(
      mode === 'value' ? [] : [required, Validators.maxLength(100)],
    );
    provider.setValidators(mode === 'create' ? [required] : []);
    api_key.setValidators([
      ...(mode === 'value' ? [required] : []),
      Validators.minLength(16),
      Validators.maxLength(500),
    ]);
    this.form.reset({
      name: key?.name ?? '',
      provider: key?.provider ?? 'openrouter',
      api_key: '',
      // La fecha de la clave anterior no vale para la nueva.
      expires_at: mode === 'edit' ? (key?.expires_at ?? '') : '',
      is_default: key?.is_default ?? false,
    });
    // Solo se cambia marcando otra: siempre queda una por defecto.
    if (mode === 'edit' && key?.is_default) is_default.disable();
    else is_default.enable();
  }

  protected save(): void {
    if (this.saving()) return;
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }
    const raw = this.form.getRawValue();
    const mode = this.mode();
    const dto: AiApiKeyWriteDto = { expires_at: raw.expires_at || null };
    if (mode !== 'value') dto.name = raw.name.trim();
    if (mode === 'create') dto.provider = raw.provider;
    if (mode !== 'edit' && raw.api_key.trim()) {
      dto.api_key = raw.api_key.trim();
    }
    if (mode === 'edit' && raw.is_default && !this.apiKey()?.is_default) {
      dto.is_default = true;
    }
    this.send(dto);
  }

  protected async clear(): Promise<void> {
    const key = this.apiKey();
    if (!key || this.saving()) return;
    const effect = key.models.length
      ? `Cada modelo vuelve a su clave escrita; el que no tenga una vigente deja de funcionar. La usan: ${this.modelNames()}.`
      : 'Ningún modelo la usa.';
    const confirmed = await this.dialog.confirm({
      title: 'Vaciar API Key',
      message: `Se borrará el valor de «${key.name}» y no se puede recuperar. ${effect}`,
      confirmText: 'Vaciar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (confirmed && !this.saving() && this.apiKey()?.id === key.id) {
      this.send({ api_key: null, expires_at: null });
    }
  }

  private send(dto: AiApiKeyWriteDto): void {
    const key = this.apiKey();
    this.saving.set(true);
    (key ? this.api.update(key.id, dto) : this.api.create(dto))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.saving.set(false);
          this.saved.emit(result);
          this.isOpenChange.emit(false);
        },
        error: (error) => {
          this.saving.set(false);
          this.toast.error(extractApiErrorMessage(error));
        },
      });
  }
}
