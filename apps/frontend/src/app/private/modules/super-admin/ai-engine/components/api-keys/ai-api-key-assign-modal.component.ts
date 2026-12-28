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
  AiApiKey,
  AiApiKeyModel,
  AiApiKeyResult,
  maskedKey,
} from '../../interfaces';
import { AiApiKeysService } from '../../services/ai-api-keys.service';
import {
  BadgeComponent,
  ButtonComponent,
  ModalComponent,
  ToastService,
} from '../../../../../../shared/components/index';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';

/** «Usar en todos los modelos de este proveedor»: qué cambia, antes de confirmar. */
@Component({
  selector: 'app-ai-api-key-assign-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ModalComponent, ButtonComponent, BadgeComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="isOpenChange.emit(false)"
      size="md"
      title="Usar en los modelos"
      [subtitle]="subtitle()"
    >
      <div class="space-y-4">
        @if (loading()) {
          <p class="text-sm text-text-secondary" role="status">
            Cargando modelos…
          </p>
        } @else if (pending().length === 0) {
          <p class="text-sm text-text-secondary" role="status">
            @if (connectedCount()) {
              Todos los modelos de {{ apiKey()?.provider_label }} ya usan esta
              clave.
            } @else {
              Aún no hay modelos de {{ apiKey()?.provider_label }}.
            }
          </p>
        } @else {
          <p class="text-sm text-text-secondary">
            Quita la marca a los modelos que deben seguir como están.
          </p>
          @if (apiKey()?.status === 'empty') {
            <p
              class="rounded-lg border border-border bg-background p-3 text-sm text-text-secondary"
            >
              Esta clave está vacía. Mientras no le pongas valor, cada modelo
              sigue con la clave que tenga escrita.
            </p>
          } @else if (apiKey()?.status === 'unreadable') {
            <p
              class="rounded-lg border border-border bg-background p-3 text-sm text-destructive"
              role="alert"
            >
              El servidor no puede leer esta clave. Pégala de nuevo con «Cambiar
              clave»; mientras tanto, cada modelo sigue con la que tenga escrita.
            </p>
          }
          <ul
            class="divide-y divide-border rounded-lg border border-border max-h-[50vh] overflow-y-auto"
          >
            @for (model of pending(); track model.id) {
              <li>
                <label
                  class="flex items-start gap-3 p-3 cursor-pointer hover:bg-background"
                >
                  <input
                    type="checkbox"
                    class="mt-1 rounded border-border text-primary focus:ring-primary"
                    [checked]="selected().has(model.id)"
                    [disabled]="saving()"
                    (change)="toggle(model.id)"
                  />
                  <span class="min-w-0 flex-1">
                    <span
                      class="flex flex-wrap items-center gap-2 text-sm font-medium text-text-primary"
                    >
                      {{ model.label }}
                      @if (!model.is_active) {
                        <app-badge variant="neutral" size="xs"
                          >Inactivo</app-badge
                        >
                      }
                    </span>
                    <span class="block text-xs text-text-secondary break-all">{{
                      model.model_id
                    }}</span>
                    <span class="block text-xs text-text-secondary mt-0.5">
                      @if (model.current_key_name) {
                        Hoy usa la clave guardada «{{
                          model.current_key_name
                        }}».
                      } @else if (model.has_own_key) {
                        Hoy usa una clave escrita. Se conserva sin usarse.
                      } @else {
                        No tiene clave escrita.
                      }
                    </span>
                  </span>
                </label>
              </li>
            }
          </ul>
          @if (connectedCount()) {
            <p class="text-xs text-text-secondary">
              {{ connectedCount() }}
              {{ connectedCount() === 1 ? 'modelo ya la usa' : 'modelos ya la usan' }}.
            </p>
          }
        }
      </div>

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
            (clicked)="confirm()"
            [disabled]="selected().size === 0 || saving()"
            [loading]="saving()"
          >
            Usar en {{ selected().size }}
            {{ selected().size === 1 ? 'modelo' : 'modelos' }}
          </app-button>
        </div>
      </ng-container>
    </app-modal>
  `,
})
export class AiApiKeyAssignModalComponent {
  private readonly api = inject(AiApiKeysService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = input<boolean>(false);
  readonly apiKey = input<AiApiKey | null>(null);
  readonly isOpenChange = output<boolean>();
  readonly assigned = output<AiApiKeyResult>();

  protected readonly loading = signal(false);
  protected readonly saving = signal(false);
  private readonly models = signal<AiApiKeyModel[]>([]);
  protected readonly selected = signal<ReadonlySet<number>>(new Set());

  protected readonly pending = computed(() =>
    this.models().filter((m) => !m.connected),
  );
  protected readonly connectedCount = computed(
    () => this.models().length - this.pending().length,
  );
  protected readonly subtitle = computed(() => {
    const key = this.apiKey();
    return key ? `${key.name} · ${key.provider_label} · ${maskedKey(key)}` : '';
  });

  constructor() {
    effect(() => {
      const key = this.apiKey();
      if (this.isOpen() && key) untracked(() => this.load(key.id));
    });
  }

  private load(id: number): void {
    this.models.set([]);
    this.selected.set(new Set());
    this.loading.set(true);
    this.api
      .models(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (models) => {
          if (this.apiKey()?.id !== id) return;
          this.models.set(models);
          this.selected.set(new Set(this.pending().map((m) => m.id)));
          this.loading.set(false);
        },
        error: (error) => {
          this.loading.set(false);
          this.isOpenChange.emit(false);
          this.toast.error(extractApiErrorMessage(error));
        },
      });
  }

  protected toggle(id: number): void {
    const next = new Set(this.selected());
    if (!next.delete(id)) next.add(id);
    this.selected.set(next);
  }

  protected confirm(): void {
    const key = this.apiKey();
    if (!key || this.saving() || this.selected().size === 0) return;
    this.saving.set(true);
    this.api
      .assign(key.id, [...this.selected()])
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.saving.set(false);
          this.toast.success('Los modelos ya usan esta clave');
          this.assigned.emit(result);
          this.isOpenChange.emit(false);
        },
        error: (error) => {
          this.saving.set(false);
          this.toast.error(extractApiErrorMessage(error));
        },
      });
  }
}
