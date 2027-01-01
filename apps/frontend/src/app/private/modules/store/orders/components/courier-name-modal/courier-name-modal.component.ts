import {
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
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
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
import { AlertBannerComponent } from '../../../../../../shared/components/alert-banner/alert-banner.component';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { DispatchCouriersModalComponent } from '../../../dispatch-notes/components/dispatch-couriers-modal/dispatch-couriers-modal.component';
import {
  DispatchCouriersService,
  courierNameKey,
  type DispatchCourier,
} from '../../../dispatch-notes/services/dispatch-couriers.service';

/**
 * Asks for the courier name ("domiciliario").
 * Default mode (rapid-dispatch "Entrega completa"): the name is required and
 * the parent passes it to `POST /store/dispatch-notes/from-order/:orderId/deliver`.
 * Los nombres guardados salen como botones: tocarlos SOLO llena el campo.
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
    AlertBannerComponent,
    DispatchCouriersModalComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onClose()"
      (closed)="onClose()"
      [title]="title()"
      [subtitle]="subtitle()"
      size="sm"
    >
      <div slot="header" class="flex items-center justify-center w-10 h-10 rounded-full bg-emerald-100">
        <app-icon name="truck" [size]="20" class="text-emerald-600"></app-icon>
      </div>

      <form [formGroup]="form" (ngSubmit)="onConfirm()" class="space-y-4">
        @if (couriers().length > 0 || canManage()) {
          <div class="space-y-2">
            <div class="flex items-center justify-between gap-3">
              <span class="text-[var(--fs-sm)] text-[var(--color-text-secondary)]">
                {{ couriers().length > 0 ? 'Toca un nombre y llena el campo' : 'Domiciliarios rápidos' }}
              </span>
              @if (canManage()) {
                <button
                  type="button"
                  class="min-h-11 flex-shrink-0 px-1 text-[var(--fs-sm)] font-medium text-primary underline-offset-2 hover:underline"
                  data-testid="manage-couriers"
                  (click)="managing.set(true)"
                >
                  Gestionar
                </button>
              }
            </div>
            @if (couriers().length > 0) {
              <div class="flex max-h-40 flex-wrap gap-2 overflow-y-auto pb-1">
                @for (courier of couriers(); track courier.id) {
                  <button
                    type="button"
                    class="min-h-11 max-w-full truncate rounded-xl border px-4 text-[var(--fs-sm)] font-medium transition-colors"
                    [class]="
                      isPicked(courier)
                        ? 'border-primary bg-primary/10 text-primary-on-tint'
                        : 'border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text-primary)] hover:border-primary'
                    "
                    [attr.aria-pressed]="isPicked(courier)"
                    data-testid="courier-quick-name"
                    (click)="pick(courier)"
                  >
                    {{ courier.name }}
                  </button>
                }
              </div>
            }
          </div>
        }
        <app-input
          [label]="required() ? 'Nombre del domiciliario' : 'Nombre del domiciliario (opcional)'"
          formControlName="courier_name"
          placeholder="Ej. Juan Pérez"
          [control]="form.get('courier_name')"
          [maxlength]="255"
          [error]="courierError()"
        ></app-input>
        @if (dispatchNotice(); as text) {
          <app-alert-banner variant="success" icon="check-circle">{{ text }}</app-alert-banner>
        }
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

    <app-dispatch-couriers-modal
      [isOpen]="isOpen() && managing()"
      (closed)="onManaged()"
    ></app-dispatch-couriers-modal>
  `,
})
export class CourierNameModalComponent {
  private fb = inject(FormBuilder);
  private readonly auth = inject(AuthFacade);
  private readonly couriersService = inject(DispatchCouriersService);
  private readonly destroyRef = inject(DestroyRef);

  /** Controls modal visibility from the parent. */
  readonly isOpen = input<boolean>(false);
  readonly isOpenChange = output<boolean>();
  /** QUI-1023: false = the name may be left empty (confirm emits `''`). */
  readonly required = input<boolean>(true);
  /** QUI-1023: value pre-filled every time the modal opens (correction flow). */
  readonly initialName = input<string>('');
  readonly title = input<string>('¿Quién lleva el despacho?');
  readonly confirmLabel = input<string>('Despachar');
  /** Número de la orden que se despacha. */
  readonly orderNumber = input<string>('');
  /** Qué pasará al confirmar (platos y tiquete). */
  readonly notice = input<string>('');
  /** `false`: solo se corrige una remisión, el nombre no queda guardado en la lista. */
  readonly savesName = input<boolean>(true);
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

  readonly subtitle = computed(() =>
    this.orderNumber()
      ? `Orden #${this.orderNumber()}`
      : 'Se guardará en la remisión y aparecerá en el tiquete',
  );

  /** Los más usados primero, como los manda el servidor. */
  readonly couriers = signal<DispatchCourier[]>([]);
  /** Sin la lista no se sabe si el nombre es nuevo: no se promete guardarlo. */
  private readonly couriersLoaded = signal(false);
  readonly managing = signal(false);
  readonly canManage = computed(() => this.auth.hasPermission('store:settings:update'));

  private readonly typedName = toSignal(
    this.form.controls.courier_name.valueChanges.pipe(
      startWith(this.form.controls.courier_name.value),
    ),
    { initialValue: this.form.controls.courier_name.value },
  );
  private readonly typedKey = computed(() => courierNameKey(this.typedName()));

  /** «X quedará guardado para el próximo despacho.» y lo que avise la pantalla. */
  readonly dispatchNotice = computed(() => {
    const name = (this.typedName() ?? '').replace(/\s+/g, ' ').trim();
    const isNew =
      this.savesName() &&
      this.couriersLoaded() &&
      !!this.typedKey() &&
      !this.couriers().some((courier) => courierNameKey(courier.name) === this.typedKey());
    return [isNew && `${name} quedará guardado para el próximo despacho.`, this.notice()]
      .filter(Boolean)
      .join(' ');
  });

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
    effect(() => {
      const open = this.isOpen();
      untracked(() => {
        this.managing.set(false);
        if (open) this.loadCouriers();
      });
    });
  }

  isPicked(courier: DispatchCourier): boolean {
    return courierNameKey(courier.name) === this.typedKey();
  }

  /** Solo llena el campo: despacha el botón. */
  pick(courier: DispatchCourier): void {
    this.form.controls.courier_name.setValue(courier.name);
    this.form.controls.courier_name.markAsDirty();
  }

  onManaged(): void {
    if (!this.managing()) return;
    this.managing.set(false);
    if (this.isOpen()) this.loadCouriers(true);
  }

  /** El nombre elegido se borró o se unió a otro: dejarlo escrito lo crearía de nuevo. */
  private clearIfGone(before: DispatchCourier[], after: DispatchCourier[]): void {
    const key = this.typedKey();
    const picked = before.find((courier) => courierNameKey(courier.name) === key);
    if (!picked || after.some((courier) => courierNameKey(courier.name) === key)) return;
    // Editado conserva su `id`; unido o borrado desaparece y se elige otra vez.
    const renamed = after.find((courier) => courier.id === picked.id);
    this.form.controls.courier_name.setValue(renamed?.name ?? '');
  }

  /** Si falla, se escribe el nombre a mano como siempre. */
  private loadCouriers(managed = false): void {
    this.couriersLoaded.set(false);
    this.couriersService
      .list()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (couriers) => {
          if (managed) this.clearIfGone(this.couriers(), couriers);
          this.couriers.set(couriers);
          this.couriersLoaded.set(true);
        },
        error: () => this.couriers.set([]),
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
