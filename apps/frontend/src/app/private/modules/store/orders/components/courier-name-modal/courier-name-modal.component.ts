import { Component, computed, effect, inject, input, output } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { startWith } from 'rxjs';
import {
  FormBuilder,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';

/**
 * Asks for the courier name ("domiciliario").
 * Default mode (rapid-dispatch "Entrega completa"): the name is required and
 * the parent passes it to `POST /store/dispatch-notes/:id/deliver`.
 * QUI-1023: with `[required]="false"` the name is optional (an empty confirm
 * emits `''`), and `initialName` / `title` / `confirmLabel` / `hint` let the
 * remisión detail reuse it to correct the courier of a delivered note.
 *
 * Zoneless-clean: signal input + signal outputs only. Form validity is NOT
 * read inside a `computed()` (plain property, never re-evaluates) — it is
 * bridged via `toSignal(statusChanges)` per `vendix-zoneless-signals`.
 */
@Component({
  selector: 'app-courier-name-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ModalComponent,
    IconComponent,
    InputComponent,
    ButtonComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onClose()"
      (closed)="onClose()"
      [title]="title()"
      subtitle="Se guardará en la remisión y aparecerá en el tiquete"
      size="sm"
    >
      <div slot="header" class="flex items-center justify-center w-10 h-10 rounded-full bg-emerald-100">
        <app-icon name="truck" [size]="20" class="text-emerald-600"></app-icon>
      </div>

      <form [formGroup]="form" (ngSubmit)="onConfirm()" class="space-y-4">
        <app-input
          [label]="required() ? 'Nombre del domiciliario' : 'Nombre del domiciliario (opcional)'"
          formControlName="courier_name"
          placeholder="Ej. Juan Pérez"
          [control]="form.get('courier_name')"
          [maxlength]="255"
          [error]="courierError()"
        ></app-input>
        @if (hint()) {
          <p class="flex items-start gap-1.5 text-[var(--fs-xs)] text-[var(--color-text-secondary)]">
            <app-icon name="info" [size]="14" class="mt-0.5 flex-shrink-0 text-[var(--color-text-muted)]"></app-icon>
            <span>{{ hint() }}</span>
          </p>
        }
      </form>

      <div slot="footer">
        <div class="flex items-center justify-end gap-3">
          <app-button variant="outline" (clicked)="onClose()">
            Cancelar
          </app-button>
          <app-button
            variant="primary"
            [disabled]="!canConfirm()"
            (clicked)="onConfirm()"
          >
            {{ confirmLabel() }}
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class CourierNameModalComponent {
  private fb = inject(FormBuilder);

  /** Controls modal visibility from the parent. */
  readonly isOpen = input<boolean>(false);
  readonly isOpenChange = output<boolean>();
  /** QUI-1023: false = the name may be left empty (confirm emits `''`). */
  readonly required = input<boolean>(true);
  /** QUI-1023: value pre-filled every time the modal opens (correction flow). */
  readonly initialName = input<string>('');
  readonly title = input<string>('¿Quién lleva el despacho?');
  readonly confirmLabel = input<string>('Confirmar entrega');
  /** Optional helper line under the field (e.g. route driver prevails). */
  readonly hint = input<string>('');
  /** Emitted with the trimmed courier name when the operator confirms. */
  readonly confirmed = output<string>();
  /** Emitted when the operator dismisses the modal (cancel = abort). */
  readonly closed = output<void>();

  readonly form = this.fb.group({
    courier_name: ['', [Validators.required, Validators.maxLength(255)]],
  });

  /**
   * Zoneless bridge: `form.status` is a plain property, so a `computed()`
   * reading it would freeze on the initial value. This signal re-emits on
   * every validity change instead.
   */
  private readonly formStatus = toSignal(
    this.form.statusChanges.pipe(startWith(this.form.status)),
    { initialValue: this.form.status },
  );

  readonly canConfirm = computed(() => this.formStatus() === 'VALID');

  constructor() {
    // Keep the validators in sync with `required` and pre-fill on open.
    effect(() => {
      const control = this.form.controls.courier_name;
      control.setValidators(
        this.required()
          ? [Validators.required, Validators.maxLength(255)]
          : [Validators.maxLength(255)],
      );
      if (this.isOpen()) {
        control.reset(this.initialName() ?? '');
      }
      control.updateValueAndValidity();
    });
  }

  /** Plain method (not computed): reads control state fresh on each CD run. */
  courierError(): string | undefined {
    const control = this.form.get('courier_name');
    if (!control || !(control.touched || control.dirty)) return undefined;
    if (control.hasError('required')) return 'El nombre del domiciliario es obligatorio';
    if (control.hasError('maxlength')) return 'Máximo 255 caracteres';
    return undefined;
  }

  onConfirm(): void {
    const name = (this.form.value.courier_name || '').trim();
    if ((this.required() && !name) || this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }
    this.confirmed.emit(name);
    this.form.reset();
  }

  onClose(): void {
    this.form.reset();
    this.isOpenChange.emit(false);
    this.closed.emit();
  }
}
