import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { StoreUserSelectComponent } from '../../../../../../shared/components/store-user-select/store-user-select.component';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { PlanillasRutasService } from '../../services/planillas-rutas.service';
import { DispatchRoute } from '../../interfaces/planilla.interface';

/**
 * QUI-660 — assign a panel route (planilla) to a carrier so it shows up in
 * their Repartos app. Lists only store users with the `carrier` role.
 *
 * - `draft`: assign, reassign or remove the carrier.
 * - `dispatched`: only reassign (the backend rejects it once a stop started).
 *
 * The module is service-based (no NgRx), so the modal calls the service and
 * only closes after the outcome arrives; `assigned` carries the updated route.
 */
@Component({
  selector: 'app-assign-carrier-modal',
  standalone: true,
  imports: [ModalComponent, ButtonComponent, StoreUserSelectComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="Asignar a repartidor"
      [subtitle]="'Planilla ' + route().route_number"
      size="md"
    >
      <div class="space-y-3">
        <p class="text-sm text-text-secondary">
          El repartidor verá esta planilla en su app Repartos, con sus paradas
          y su orden, y podrá operarla y cerrarla.
        </p>

        @if (route().status === 'dispatched') {
          <div class="rounded-xl border border-border bg-[var(--color-surface-hover)] p-3 text-xs text-text-secondary">
            La planilla ya está despachada: solo puedes pasarla a otro
            repartidor mientras ninguna parada haya iniciado.
          </div>
        }

        @if (externalDriverName(); as externalName) {
          <div
            class="rounded-xl border border-[var(--color-warning)] bg-[var(--color-warning-light)] p-3 text-xs text-text-secondary"
            role="note"
          >
            Se reemplazará el conductor externo {{ externalName }}.
          </div>
        }

        <div>
          <label class="block text-sm font-medium mb-1">Repartidor</label>
          <app-store-user-select
            role="carrier"
            placeholder="Buscar repartidor..."
            [value]="selectedId()"
            (valueChange)="onSelect($event)"
          />
        </div>

        @if (error(); as message) {
          <p class="text-sm text-[var(--color-destructive)]" role="alert">
            {{ message }}
          </p>
        }
      </div>

      <div slot="footer" class="flex flex-wrap justify-end gap-2">
        <app-button variant="ghost" (clicked)="isOpen.set(false)">
          Cancelar
        </app-button>
        @if (canUnassign()) {
          <app-button
            variant="outline-danger"
            [disabled]="submitting()"
            (clicked)="submit(null)"
          >
            Quitar repartidor
          </app-button>
        }
        <app-button
          variant="primary"
          [disabled]="!canAssign()"
          [loading]="submitting()"
          (clicked)="submit(selectedId())"
        >
          Asignar
        </app-button>
      </div>
    </app-modal>
  `,
})
export class AssignCarrierModalComponent {
  private readonly service = inject(PlanillasRutasService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model<boolean>(false);
  readonly route = input.required<DispatchRoute>();
  readonly assigned = output<DispatchRoute>();

  readonly selectedId = signal<number | null>(null);
  readonly submitting = signal(false);
  readonly error = signal<string | null>(null);

  /**
   * Internal carrier currently driving the route. With an external driver
   * there is none, even if a stale `driver_user_id` remains on the row.
   */
  readonly currentCarrierId = computed<number | null>(() =>
    this.route().is_primary_driver_external
      ? null
      : (this.route().driver_user_id ?? null),
  );

  /** Name of the external driver that assigning a carrier will replace (P3-2). */
  readonly externalDriverName = computed<string | null>(() => {
    const route = this.route();
    if (!route.is_primary_driver_external) return null;
    return route.external_driver_name?.trim() || 'registrado';
  });

  /** Remove is only allowed while the route is a draft with a carrier. */
  readonly canUnassign = computed(
    () => this.route().status === 'draft' && this.currentCarrierId() !== null,
  );

  readonly canAssign = computed(() => {
    const id = this.selectedId();
    return !this.submitting() && id !== null && id !== this.currentCarrierId();
  });

  constructor() {
    // Reset the form each time the modal opens, preselecting the current carrier.
    effect(() => {
      if (!this.isOpen()) return;
      const current = this.currentCarrierId();
      untracked(() => {
        this.selectedId.set(current);
        this.error.set(null);
        this.submitting.set(false);
      });
    });
  }

  onSelect(id: number | null): void {
    this.selectedId.set(id);
    this.error.set(null);
  }

  submit(driverUserId: number | null): void {
    if (this.submitting()) return;
    this.submitting.set(true);
    this.error.set(null);
    this.service
      .assignCarrier(this.route().id, driverUserId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (route) => {
          this.submitting.set(false);
          this.assigned.emit(route);
          this.isOpen.set(false);
        },
        error: (e) => {
          this.submitting.set(false);
          this.error.set(
            parseApiError(e).userMessage || 'No se pudo asignar la planilla',
          );
        },
      });
  }
}
