import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule, Validators } from '@angular/forms';
import { firstValueFrom } from 'rxjs';

import { ButtonComponent, CardComponent, InputComponent } from '../../../../shared/components/index';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { parseApiError } from '../../../../core/utils/parse-api-error';
import { registerEmbeddedDraft } from '../../store/settings/center/settings-embedded-draft';
import { FiscalOperationsService } from '../services/fiscal-operations.service';

const RNT_MAX_LENGTH = 20;

/**
 * QUI-1441 — RNT de la tienda en su información legal. Es el mismo dato de
 * Hotelería. En una tienda turística, o que ya lo tiene, el campo se ve de una;
 * en las demás queda detrás de «Agregar RNT».
 *
 * También se abre en Configuración › Datos de la tienda, la única entrada de una
 * tienda cuya identidad fiscal es de la organización. Ahí la fila pone el título
 * y guarda la barra común; aquí queda solo el campo.
 */
@Component({
  selector: 'app-store-rnt-card',
  standalone: true,
  imports: [NgTemplateOutlet, ReactiveFormsModule, ButtonComponent, CardComponent, InputComponent],
  template: `
    <ng-template #field>
      <app-input
        class="min-w-0 flex-1"
        [label]="embedded ? '' : 'Número de RNT'"
        ariaLabel="Número de RNT"
        placeholder="Ej. 12345"
        [formControl]="control"
        [control]="control"
        [maxlength]="maxLength"
        data-testid="store-rnt-input"
      ></app-input>
    </ng-template>

    @if (loadError()) {
      <div class="flex flex-wrap items-center gap-2 text-xs text-text-secondary" data-testid="store-rnt-error">
        <span>No pudimos cargar el RNT: {{ loadError() }}</span>
        <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
      </div>
    } @else if (loaded()) {
      @if (visible() && embedded) {
        <ng-container [ngTemplateOutlet]="field" />
      } @else if (visible()) {
        <app-card [responsive]="true" data-testid="store-rnt-card">
          <h3 class="text-sm font-semibold text-text-primary">Registro Nacional de Turismo (RNT)</h3>
          <p class="mt-0.5 text-xs text-text-secondary">
            Sale debajo del NIT en tus tickets y facturas. Es el mismo número de Hotelería y lo puedes
            apagar en cada plantilla de impresión. El PDF de tus facturas, también las del POS, usa la
            plantilla «Factura Electrónica (DIAN)».
          </p>
          <div class="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
            <ng-container [ngTemplateOutlet]="field" />
            <app-button
              variant="primary"
              size="sm"
              [disabled]="!dirty() || saving()"
              [loading]="saving()"
              (clicked)="save()"
              data-testid="store-rnt-save"
            >
              Guardar RNT
            </app-button>
          </div>
          @if (dirty()) {
            <p class="mt-2 text-xs font-medium text-warning" role="status" data-testid="store-rnt-unsaved">
              Falta guardar el RNT
            </p>
          }
        </app-card>
      } @else {
        <app-button variant="outline" size="sm" (clicked)="opened.set(true)" data-testid="store-rnt-add">
          Agregar RNT (negocios turísticos)
        </app-button>
      }
    }
  `,
})
export class StoreRntCardComponent {
  private readonly service = inject(FiscalOperationsService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly maxLength = RNT_MAX_LENGTH;
  readonly control = new FormControl('', { nonNullable: true, validators: [Validators.maxLength(RNT_MAX_LENGTH)] });
  private readonly value = toSignal(this.control.valueChanges, { initialValue: '' });
  private readonly saved = signal('');
  private readonly tourism = signal(false);

  readonly loaded = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly saving = signal(false);
  readonly opened = signal(false);
  readonly visible = computed(() => this.tourism() || this.opened() || !!this.saved());
  readonly dirty = computed(() => this.value().trim() !== this.saved());
  readonly valid = computed(() => this.value().length <= RNT_MAX_LENGTH);

  /** En Configuración guarda la barra común y pregunta antes de salir. */
  protected readonly embedded = registerEmbeddedDraft({
    dirty: this.dirty,
    saving: this.saving,
    valid: this.valid,
    save: () => this.save(),
    discard: () => this.discard(),
  });

  constructor() {
    this.load();
  }

  load(): void {
    this.loadError.set(null);
    this.service
      .getStoreRnt()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => {
          this.tourism.set(!!data?.is_tourism);
          this.show(data?.rnt_number ?? '');
          this.loaded.set(true);
        },
        error: (error) => this.loadError.set(parseApiError(error).userMessage),
      });
  }

  /** `true` solo si el servidor guardó el número (o no había nada que guardar). */
  async save(): Promise<boolean> {
    if (!this.dirty()) return true;
    if (!this.valid() || this.saving()) return false;
    this.saving.set(true);
    try {
      const { data } = await firstValueFrom(this.service.saveStoreRnt(this.control.value.trim()));
      // Al quitarlo, el campo sigue a la vista para poder corregirlo.
      this.opened.set(true);
      this.show(data?.rnt_number ?? '');
      this.toast.success(this.saved() ? 'RNT guardado' : 'RNT quitado');
      return true;
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      return false;
    } finally {
      this.saving.set(false);
    }
  }

  discard(): void {
    this.control.setValue(this.saved());
  }

  private show(rnt: string): void {
    this.saved.set(rnt);
    this.control.setValue(rnt);
  }
}
