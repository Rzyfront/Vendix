import { Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule } from '@angular/forms';

import {
  AlertBannerComponent,
  ButtonComponent,
  InputComponent,
  ModalComponent,
  ToastService,
} from '../../../../../../shared/components';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { RewardsAdminService, StoreCoupon } from '../../services/rewards-admin.service';

/** QUI-1531 — adds a coupon to a store: first it is checked, then added. */
@Component({
  selector: 'app-store-coupon-modal',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    InputComponent,
    ModalComponent,
    ReactiveFormsModule,
  ],
  template: `
    <app-modal
      [isOpen]="true"
      size="sm"
      title="Agregar cupón"
      [subtitle]="store().name"
      [canClose]="canClose"
      (cancel)="closed.emit()"
    >
      <div class="space-y-4">
        <app-input
          label="Código del cupón"
          placeholder="Escribe el código"
          [required]="true"
          [maxlength]="64"
          [formControl]="code"
        />
        @if (coupon(); as found) {
          <div class="rounded-lg border border-border bg-background p-3" role="status">
            <p class="text-sm font-semibold text-text-primary">{{ found.name }}</p>
            @if (found.description) {
              <p class="mt-1 text-xs text-text-secondary">{{ found.description }}</p>
            }
            <p class="mt-1 text-xs text-text-secondary">
              {{ found.duration_days ? 'Dura ' + found.duration_days + ' días.' : 'Cupón válido.' }}
            </p>
            <p class="mt-1 text-xs text-text-secondary">
              Su periodo irá hasta el {{ date(found.period_end) }}.
            </p>
            @if (found.cancels_at) {
              <p class="mt-1 text-xs text-text-secondary">
                La tienda pidió cancelar: su suscripción termina el
                {{ date(found.cancels_at) }} y no se le vuelve a cobrar.
              </p>
            } @else if (found.next_billing_at) {
              <p class="mt-1 text-xs text-text-secondary">
                Próximo cobro: {{ date(found.next_billing_at) }}.
              </p>
            }
          </div>
        }
        @if (error(); as message) {
          <app-alert-banner variant="danger" icon="alert-triangle">{{ message }}</app-alert-banner>
        }
      </div>
      <div slot="footer" class="flex w-full justify-end gap-3">
        <app-button variant="outline" [disabled]="busy()" (clicked)="closed.emit()">Cancelar</app-button>
        <app-button variant="primary" [disabled]="!text()" [loading]="busy()" (clicked)="next()">
          {{ coupon() ? 'Agregar cupón' : 'Revisar cupón' }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class StoreCouponModalComponent {
  private readonly api = inject(RewardsAdminService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly store = input.required<{ id: number; name: string }>();
  readonly closed = output<void>();
  readonly applied = output<void>();

  protected readonly code = new FormControl('', { nonNullable: true });
  private readonly codeValue = toSignal(this.code.valueChanges, { initialValue: '' });
  protected readonly text = computed(() => this.codeValue().trim());
  /** Last code checked: writing another one asks to check again. */
  private readonly checked = signal<{ code: string; coupon: StoreCoupon } | null>(null);
  protected readonly coupon = computed(() => {
    const checked = this.checked();
    return checked?.code === this.text() ? checked.coupon : null;
  });
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly canClose = () => !this.busy();

  protected date(value: string): string {
    return new Date(value).toLocaleDateString('es-CO', {
      dateStyle: 'long',
      timeZone: 'America/Bogota',
    });
  }

  protected next(): void {
    const code = this.text();
    if (!code || this.busy()) return;
    const isApplying = this.coupon() !== null;
    this.busy.set(true);
    this.error.set(null);
    const request = isApplying
      ? this.api.applyCoupon(this.store().id, code)
      : this.api.checkCoupon(this.store().id, code);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (coupon) => {
        this.busy.set(false);
        if (!isApplying) {
          this.checked.set({ code, coupon });
          return;
        }
        this.toast.success(`${coupon.name} quedó en ${this.store().name}`, 'Cupón agregado');
        this.applied.emit();
      },
      error: (error) => {
        this.busy.set(false);
        this.checked.set(null);
        this.error.set(extractApiErrorMessage(error));
      },
    });
  }
}
