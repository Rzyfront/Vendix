import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
  inject,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  AiApiKey,
  AiApiKeyProvider,
  AiApiKeyResult,
  AiApiKeyStatus,
  maskedKey,
} from '../../interfaces';
import { AiApiKeysService } from '../../services/ai-api-keys.service';
import {
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  DialogService,
  EmptyStateComponent,
  IconComponent,
  ToastService,
} from '../../../../../../shared/components/index';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { AiApiKeyAssignModalComponent } from './ai-api-key-assign-modal.component';
import {
  AiApiKeyModalComponent,
  AiApiKeyModalMode,
} from './ai-api-key-modal.component';

const STATUS: Record<
  AiApiKeyStatus,
  { label: string; variant: 'success' | 'error' | 'neutral' | 'warning' }
> = {
  ok: { label: 'Funciona', variant: 'success' },
  failed: { label: 'No funciona', variant: 'error' },
  untested: { label: 'Sin probar', variant: 'neutral' },
  empty: { label: 'Vacía', variant: 'warning' },
  unreadable: { label: 'No se puede leer', variant: 'error' },
};

/** Pestaña «API Keys» (QUI-1479): claves guardadas una vez para varios modelos. */
@Component({
  selector: 'app-ai-api-keys-panel',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    EmptyStateComponent,
    IconComponent,
    AiApiKeyModalComponent,
    AiApiKeyAssignModalComponent,
  ],
  template: `
    <app-card [padding]="false" overflow="visible">
      <div
        class="p-2 md:px-6 md:py-4 border-b border-border flex flex-col lg:flex-row gap-4 lg:items-end justify-between"
      >
        <div class="min-w-0">
          <h3 class="text-lg font-semibold text-text-primary">API Keys</h3>
          <p class="text-xs text-text-secondary mt-0.5">
            Guarda cada clave una vez. Al cambiarla, cambia en todos los modelos
            que la usan.
          </p>
        </div>
        <app-button variant="primary" (clicked)="openModal('create', null)">
          <app-icon slot="icon" name="plus" [size]="16"></app-icon>
          Guardar API Key
        </app-button>
      </div>

      <div class="p-2 md:p-4 min-h-[240px]">
        @if (loading() && keys().length === 0) {
          <p class="p-4 text-sm text-text-secondary" role="status">
            Cargando claves…
          </p>
        } @else if (keys().length === 0) {
          <div class="p-8 flex justify-center w-full">
            <app-empty-state
              icon="key-round"
              title="Aún no hay claves guardadas"
              description="Guarda la primera para usarla en varios modelos a la vez"
              actionButtonText="Guardar API Key"
              [showActionButton]="true"
              (actionClick)="openModal('create', null)"
            ></app-empty-state>
          </div>
        } @else {
          <ul class="grid grid-cols-1 xl:grid-cols-2 gap-4">
            @for (key of keys(); track key.id) {
              <li
                class="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4"
              >
                <div class="flex items-start justify-between gap-3">
                  <div class="min-w-0">
                    <h4
                      class="text-base font-semibold text-text-primary break-words"
                    >
                      {{ key.name }}
                    </h4>
                    <p class="text-sm text-text-secondary">
                      {{ key.provider_label }} ·
                      <span class="font-mono">{{ masked(key) }}</span>
                    </p>
                  </div>
                  <div class="flex flex-wrap justify-end gap-1.5 shrink-0">
                    @if (key.is_default) {
                      <app-badge variant="primary">Por defecto</app-badge>
                    }
                    <app-badge [variant]="status[key.status].variant">{{
                      status[key.status].label
                    }}</app-badge>
                  </div>
                </div>

                @if (key.status === 'unreadable') {
                  <p class="text-sm text-destructive">
                    El servidor no puede leer esta clave, así que ningún modelo
                    la está usando. Pégala de nuevo con «Cambiar clave».
                  </p>
                }

                <dl class="text-sm space-y-1">
                  <div class="flex flex-wrap gap-x-2">
                    <dt class="text-text-secondary">Vencimiento:</dt>
                    <dd
                      [class.text-text-primary]="!isExpired(key)"
                      [class.text-destructive]="isExpired(key)"
                    >
                      {{ expiry(key) }}
                    </dd>
                  </div>
                  <div class="flex flex-wrap gap-x-2">
                    <dt class="text-text-secondary">Última prueba:</dt>
                    <dd class="text-text-primary">{{ lastTest(key) }}</dd>
                  </div>
                  <div>
                    <dt class="text-text-secondary">
                      {{
                        key.models.length === 0
                          ? 'Ningún modelo la usa'
                          : key.models.length === 1
                            ? 'La usa 1 modelo'
                            : 'La usan ' + key.models.length + ' modelos'
                      }}
                    </dt>
                    @if (key.models.length) {
                      <dd class="flex flex-wrap gap-1.5 mt-1.5">
                        @for (model of key.models; track model.id) {
                          <span
                            class="rounded border border-border bg-background px-2 py-0.5 text-xs text-text-primary break-words max-w-full"
                            [class.opacity-60]="!model.is_active"
                            [title]="model.model_id"
                            >{{ model.label
                            }}{{ model.is_active ? '' : ' (inactivo)' }}</span
                          >
                        }
                      </dd>
                    }
                  </div>
                </dl>

                <div class="mt-auto flex flex-wrap gap-2 pt-1">
                  <app-button
                    size="sm"
                    variant="primary"
                    (clicked)="openModal('value', key)"
                  >
                    <app-icon slot="icon" name="key-round" [size]="14"></app-icon>
                    Cambiar clave
                  </app-button>
                  <app-button
                    size="sm"
                    variant="outline"
                    [disabled]="key.status === 'empty' || testingId() !== null"
                    [loading]="testingId() === key.id"
                    (clicked)="test(key)"
                  >
                    Probar
                  </app-button>
                  <app-button
                    size="sm"
                    variant="outline"
                    (clicked)="openAssign(key)"
                  >
                    Usar en todos los modelos<span class="hidden sm:inline"
                      >&nbsp;de este proveedor</span
                    >
                  </app-button>
                  <app-button
                    size="sm"
                    variant="ghost"
                    (clicked)="openModal('edit', key)"
                  >
                    Editar
                  </app-button>
                  <app-button size="sm" variant="ghost" (clicked)="remove(key)">
                    Eliminar
                  </app-button>
                </div>
              </li>
            }
          </ul>
        }
      </div>
    </app-card>

    <app-ai-api-key-modal
      [isOpen]="modalOpen()"
      [mode]="modalMode()"
      [apiKey]="current()"
      [providers]="providers()"
      (isOpenChange)="modalOpen.set($event)"
      (saved)="onSaved($event)"
    ></app-ai-api-key-modal>

    <app-ai-api-key-assign-modal
      [isOpen]="assignOpen()"
      [apiKey]="current()"
      (isOpenChange)="assignOpen.set($event)"
      (assigned)="load()"
    ></app-ai-api-key-assign-modal>
  `,
})
export class AiApiKeysPanelComponent implements OnInit {
  private readonly destroyRef = inject(DestroyRef);
  private readonly api = inject(AiApiKeysService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);

  /** Cambió la clave de algún modelo: la lista de modelos debe refrescarse. */
  readonly modelsChanged = output<void>();

  readonly keys = signal<AiApiKey[]>([]);
  readonly providers = signal<AiApiKeyProvider[]>([]);
  readonly loading = signal(false);
  readonly testingId = signal<number | null>(null);
  readonly current = signal<AiApiKey | null>(null);
  readonly modalMode = signal<AiApiKeyModalMode>('create');
  readonly modalOpen = signal(false);
  readonly assignOpen = signal(false);

  protected readonly status = STATUS;
  protected readonly masked = maskedKey;

  ngOnInit(): void {
    this.fetch();
  }

  load(): void {
    this.fetch();
    this.modelsChanged.emit();
  }

  private fetch(): void {
    this.loading.set(true);
    this.api
      .list()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ keys, providers }) => {
          this.keys.set(keys);
          this.providers.set(providers);
          this.loading.set(false);
        },
        error: (error) => {
          this.loading.set(false);
          this.toast.error(extractApiErrorMessage(error));
        },
      });
  }

  openModal(mode: AiApiKeyModalMode, key: AiApiKey | null): void {
    this.current.set(key);
    this.modalMode.set(mode);
    this.modalOpen.set(true);
  }

  openAssign(key: AiApiKey): void {
    this.current.set(key);
    this.assignOpen.set(true);
  }

  onSaved({ key, test }: AiApiKeyResult): void {
    if (test?.ok === null) this.toast.warning(`Guardada. ${test.message}`);
    else if (this.modalMode() === 'value') {
      const count = key.models.length;
      this.toast.success(
        key.status === 'empty'
          ? 'La clave quedó vacía'
          : count
            ? `Clave cambiada en ${count} ${count === 1 ? 'modelo' : 'modelos'}`
            : 'Clave cambiada',
      );
    } else this.toast.success('Clave guardada');
    this.load();
  }

  test(key: AiApiKey): void {
    if (this.testingId() !== null) return;
    this.testingId.set(key.id);
    this.api
      .test(key.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ key: tested, test }) => {
          this.testingId.set(null);
          this.keys.update((list) =>
            list.map((k) => (k.id === tested.id ? tested : k)),
          );
          if (!test) return;
          if (test.ok) this.toast.success(test.message);
          else if (test.ok === false) this.toast.error(test.message);
          else this.toast.warning(test.message);
        },
        error: (error) => {
          this.testingId.set(null);
          this.toast.error(extractApiErrorMessage(error));
        },
      });
  }

  async remove(key: AiApiKey): Promise<void> {
    if (key.models.length) {
      this.toast.warning(
        `«${key.name}» está en uso en: ${key.models
          .map((m) => m.label)
          .join(', ')}. Cámbiala en esos modelos antes de eliminarla.`,
      );
      return;
    }
    const confirmed = await this.dialog.confirm({
      title: 'Eliminar API Key',
      message: `Se eliminará «${key.name}». Ningún modelo la usa.`,
      confirmText: 'Eliminar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    this.api
      .remove(key.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success('Clave eliminada');
          this.fetch();
        },
        error: (error) => {
          this.toast.error(extractApiErrorMessage(error));
          this.fetch();
        },
      });
  }

  protected isExpired(key: AiApiKey): boolean {
    const today = new Date().toLocaleDateString('en-CA', {
      timeZone: 'America/Bogota',
    });
    return !!key.expires_at && key.expires_at < today;
  }

  protected expiry(key: AiApiKey): string {
    if (!key.expires_at) return 'Sin fecha';
    // Fecha sin hora: se lee y se muestra en UTC para que no se corra un día.
    const date = new Date(`${key.expires_at}T00:00:00Z`).toLocaleDateString(
      'es-CO',
      { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' },
    );
    return this.isExpired(key) ? `Venció el ${date}` : date;
  }

  protected lastTest(key: AiApiKey): string {
    if (!key.last_tested_at) return 'Nunca';
    return new Date(key.last_tested_at).toLocaleString('es-CO', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'America/Bogota',
    });
  }
}
