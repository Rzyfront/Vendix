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
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { startWith, type Observable } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { AlertBannerComponent } from '../../../../../../shared/components/alert-banner/alert-banner.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { addDays } from '../../../../../../shared/utils/date-range-presets.util';
import {
  formatStoreDate,
  storeToday,
  toStoreWallClock,
} from '../../../../../../shared/utils/date.util';
import {
  DispatchCouriersService,
  courierNameKey,
  type DispatchCourier,
} from '../../services/dispatch-couriers.service';

/**
 * «Domiciliarios rápidos»: agregar, editar, unir y borrar los nombres de la
 * tienda. Los despachos anteriores conservan el nombre que tenían. La abren
 * Configuración → Industria → Despachos y la ventana de despacho.
 */
@Component({
  selector: 'app-dispatch-couriers-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ReactiveFormsModule,
    AlertBannerComponent,
    ButtonComponent,
    InputComponent,
    ModalComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      title="Domiciliarios rápidos"
      subtitle="Los más usados salen primero"
      size="sm"
      (closed)="closed.emit()"
    >
      @if (couriers().length > 0) {
        <ul class="divide-y divide-[var(--color-border)]">
          @for (row of rows(); track row.courier.id) {
            <li
              class="flex items-center justify-between gap-3 px-2 py-2.5"
              [class.rounded-lg]="row.courier.similar_to"
              [class.bg-warning-light]="row.courier.similar_to"
              data-testid="courier-row"
            >
              <div class="min-w-0">
                <p class="truncate text-[var(--fs-sm)] font-medium text-[var(--color-text-primary)]">
                  {{ row.courier.name }}
                </p>
                <p class="text-[var(--fs-xs)] text-[var(--color-text-secondary)]">{{ row.detail }}</p>
              </div>
              <div class="flex flex-shrink-0 gap-2">
                @if (row.courier.similar_to; as target) {
                  <app-button
                    variant="outline"
                    size="sm"
                    [disabled]="saving()"
                    (clicked)="merge(row.courier, target)"
                  >
                    Unir
                  </app-button>
                }
                <app-button
                  variant="ghost"
                  size="sm"
                  [disabled]="saving()"
                  (clicked)="openForm(row.courier)"
                >
                  Editar
                </app-button>
              </div>
            </li>
          }
        </ul>
      } @else {
        <p class="py-6 text-center text-[var(--fs-sm)] text-[var(--color-text-secondary)]">
          {{ emptyText() }}
        </p>
      }
      <div slot="footer" class="flex justify-end">
        <app-button variant="primary" [disabled]="saving()" (clicked)="openForm(null)">
          Agregar
        </app-button>
      </div>
    </app-modal>

    <app-modal
      [isOpen]="isOpen() && formOpen()"
      [title]="editing() ? 'Editar domiciliario' : 'Agregar domiciliario'"
      size="sm"
      (closed)="formOpen.set(false)"
    >
      <form class="space-y-4" [formGroup]="form" (ngSubmit)="save()">
        <app-input
          label="Nombre"
          placeholder="Ej. Juan Pérez"
          formControlName="name"
          [control]="name"
          [maxlength]="255"
        ></app-input>
        @if (editing()) {
          <app-alert-banner variant="info" icon="info">
            Si lo borras, deja de salir como opción. Sus despachos anteriores conservan el nombre.
          </app-alert-banner>
        }
      </form>
      <div slot="footer" class="flex items-center justify-between gap-3">
        <div>
          @if (editing(); as courier) {
            <app-button variant="outline-danger" [disabled]="saving()" (clicked)="remove(courier)">
              Borrar
            </app-button>
          }
        </div>
        <div class="flex gap-3">
          <app-button variant="outline" (clicked)="formOpen.set(false)">Cancelar</app-button>
          <app-button variant="primary" [disabled]="!canSave()" (clicked)="save()">Guardar</app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class DispatchCouriersModalComponent {
  private readonly service = inject(DispatchCouriersService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = input<boolean>(false);
  readonly closed = output<void>();

  readonly couriers = signal<DispatchCourier[]>([]);
  private readonly state = signal<'loading' | 'ready' | 'failed'>('loading');
  readonly saving = signal(false);
  readonly formOpen = signal(false);
  /** `null`: se está agregando. */
  readonly editing = signal<DispatchCourier | null>(null);

  readonly name = new FormControl('', {
    nonNullable: true,
    validators: [Validators.required, Validators.maxLength(255), Validators.pattern(/[\p{L}\p{N}]/u)],
  });
  readonly form = new FormGroup({ name: this.name });
  private readonly nameStatus = toSignal(
    this.name.statusChanges.pipe(startWith(this.name.status)),
    { initialValue: this.name.status },
  );
  readonly canSave = computed(() => this.nameStatus() === 'VALID' && !this.saving());

  readonly emptyText = computed(() => {
    switch (this.state()) {
      case 'loading':
        return 'Cargando…';
      case 'failed':
        return 'No se pudieron cargar los nombres.';
      default:
        return 'Aún no hay nombres guardados.';
    }
  });

  readonly rows = computed(() =>
    this.couriers().map((courier) => ({ courier, detail: this.detail(courier) })),
  );

  constructor() {
    effect(() => {
      const open = this.isOpen();
      untracked(() => {
        this.formOpen.set(false);
        if (open) this.load();
      });
    });
  }

  openForm(courier: DispatchCourier | null): void {
    this.editing.set(courier);
    this.name.reset(courier?.name ?? '');
    this.formOpen.set(true);
  }

  save(): void {
    if (!this.canSave()) return;
    const name = this.name.value.trim();
    const courier = this.editing();
    // Editar hacia un nombre que ya tiene otro es unirlos, no un error.
    const taken =
      courier &&
      this.couriers().find((c) => c.id !== courier.id && courierNameKey(c.name) === courierNameKey(name));
    if (courier && taken) {
      void this.merge(courier, taken);
      return;
    }
    this.run(
      courier ? this.service.rename(courier.id, name) : this.service.create(name),
      courier ? 'Nombre actualizado' : `${name} quedó guardado`,
    );
  }

  remove(courier: DispatchCourier): void {
    this.run(this.service.remove(courier.id), `${courier.name} ya no sale como opción`);
  }

  async merge(courier: DispatchCourier, target: { id: number; name: string }): Promise<void> {
    if (this.saving()) return;
    const accepted = await this.dialog.confirm({
      title: 'Unir domiciliarios',
      message: `«${courier.name}» se une a «${target.name}». Queda «${target.name}».`,
      confirmText: 'Unir',
      cancelText: 'Cancelar',
    });
    if (!accepted) return;
    this.run(this.service.merge(courier.id, target.id), `${courier.name} quedó unido a ${target.name}`);
  }

  private run(request: Observable<unknown>, done: string): void {
    if (this.saving()) return;
    this.saving.set(true);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.saving.set(false);
        this.formOpen.set(false);
        this.toast.success(done);
        this.load();
      },
      error: (error: unknown) => {
        this.saving.set(false);
        const parsed = parseApiError(error);
        this.toast.error(parsed.userMessage);
        // Otra persona lo borró o lo unió: la lista que se ve quedó vieja.
        if (parsed.errorCode === 'DSP_COURIER_FIND_001') {
          this.formOpen.set(false);
          this.load();
        }
        // Otra caja acaba de crear ese nombre: con la lista al día, guardar ofrece unir.
        if (parsed.errorCode === 'DSP_COURIER_DUP_001') this.load();
      },
    });
  }

  private load(): void {
    this.state.set('loading');
    this.service
      .list()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (couriers) => {
          this.couriers.set(couriers);
          this.state.set('ready');
        },
        error: () => {
          this.couriers.set([]);
          this.state.set('failed');
        },
      });
  }

  /** «86 despachos · hoy» o, si se parece a otro, «2 despachos · Parecido a Juan». */
  private detail({ uses_count, last_used_at, similar_to }: DispatchCourier): string {
    const uses =
      uses_count === 0
        ? 'Sin despachos'
        : `${uses_count} ${uses_count === 1 ? 'despacho' : 'despachos'}`;
    const extra = similar_to ? `Parecido a ${similar_to.name}` : this.lastUse(last_used_at);
    return extra ? `${uses} · ${extra}` : uses;
  }

  private lastUse(at: string | null): string {
    if (!at) return '';
    const tz = this.settings.timezone();
    const day = toStoreWallClock(at, tz).slice(0, 10);
    const today = storeToday(tz);
    if (day === today) return 'hoy';
    if (day === addDays(today, -1)) return 'ayer';
    return formatStoreDate(at, tz);
  }
}
