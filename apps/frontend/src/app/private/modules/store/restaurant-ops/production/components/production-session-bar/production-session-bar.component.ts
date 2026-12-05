import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NgTemplateOutlet } from '@angular/common';
import { Subscription } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import {
  ButtonComponent,
  DialogService,
  IconComponent,
  ToastService,
} from '../../../../../../../shared/components';
import { formatStoreDateTime } from '../../../../../../../shared/utils/date.util';
import { ProductionClockService, ProductionSessionService } from '../../services';
import {
  sessionElapsedSeconds,
  sessionHeadline,
  sessionPlantPrefix,
  SESSION_PLANT_REQUIRED_MESSAGE,
  sessionSuppliesLabel,
} from '../../utils/production-session.util';
import { formatClock } from '../production-active/production-timer.util';
import { formatProductionQty } from '../production-day-supplies/production-day-supplies.util';
import { openDialogOnce, productionErrorMessage } from '../../utils/production-action-guard.util';

/**
 * Bar of the production session of the day, mounted by the day list and the
 * active board (Producción and Planta). The session lives on the server: on
 * every visit the bar reads it again, so the elapsed time is counted from the
 * server `started_at` and the supplies are the movements stamped with the
 * session, never a client counter that resets when changing module.
 *
 * The host bumps `refreshToken` on every reload of its day (live SSE refreshes
 * included) so the consumed supplies follow each finished order.
 */
@Component({
  selector: 'app-production-session-bar',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [ButtonComponent, IconComponent, NgTemplateOutlet],
  template: `
    <section
      class="mb-3 rounded-xl border bg-surface shadow-sm"
      [class.border-border]="state() !== 'expired'"
      [class.border-amber-300]="state() === 'expired'"
      aria-label="Sesión de producción del día"
    >
      <header class="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
        <div class="flex min-w-0 flex-1 items-center gap-2">
          <app-icon
            [name]="state() === 'expired' ? 'triangle-alert' : 'timer'"
            [size]="18"
            [class]="iconClass()"
          />
          <div class="min-w-0">
            <p class="truncate text-sm font-semibold text-text-primary">{{ headline() }}</p>
            <p class="text-xs text-text-secondary">{{ subline() }}</p>
          </div>
        </div>

        @if (state() === 'active') {
          <span
            class="font-mono text-lg font-semibold tabular-nums text-text-primary"
            aria-label="Tiempo transcurrido de la sesión"
          >
            {{ elapsedText() }}
          </span>
        }

        <div class="flex flex-wrap items-center gap-2">
          @switch (state()) {
            @case ('active') {
              <app-button
                variant="outline"
                size="sm"
                [ariaPressed]="suppliesOpen()"
                (clicked)="toggleSupplies()"
              >
                <app-icon slot="icon" [name]="suppliesOpen() ? 'chevron-up' : 'chevron-down'" [size]="14" />
                {{ suppliesOpen() ? 'Ocultar insumos' : 'Ver insumos' }}
              </app-button>
              <app-button
                variant="outline"
                size="sm"
                [loading]="busy()"
                [disabled]="busy() || dialogOpen()"
                (clicked)="finishDay()"
              >
                <app-icon slot="icon" name="power" [size]="14" />
                Finalizar día
              </app-button>
            }
            @case ('expired') {
              @if (plants().length > 1) {
                <ng-container *ngTemplateOutlet="plantPicker" />
              }
              <app-button
                variant="primary"
                size="sm"
                [loading]="busy()"
                [disabled]="busy()"
                (clicked)="startSession()"
              >
                <app-icon slot="icon" name="play" [size]="14" />
                Cerrar y empezar la de hoy
              </app-button>
            }
            @case ('none') {
              @if (plants().length > 1) {
                <ng-container *ngTemplateOutlet="plantPicker" />
              }
              <app-button
                variant="primary"
                size="sm"
                [loading]="busy()"
                [disabled]="busy()"
                (clicked)="startSession()"
              >
                <app-icon slot="icon" name="play" [size]="14" />
                Iniciar sesión de producción
              </app-button>
            }
          }
        </div>
      </header>

      <ng-template #plantPicker>
        <label class="flex items-center gap-1 text-xs text-text-secondary">
          Planta
          <select
            class="rounded-lg border border-border bg-surface px-2 py-1 text-sm text-text-primary"
            aria-label="Planta de la sesión de producción"
            [value]="startPlantId() ?? ''"
            [disabled]="busy()"
            (change)="pickPlant($event)"
          >
            @if (startPlantId() == null) {
              <option value="" disabled selected>Elige la planta</option>
            }
            @for (p of plants(); track p.id) {
              <option [value]="p.id" [selected]="p.id === startPlantId()">
                {{ p.name }}{{ p.is_default ? ' (por defecto)' : '' }}
              </option>
            }
          </select>
        </label>
      </ng-template>

      @if (state() === 'active' && suppliesOpen()) {
        <div class="border-t border-border px-3 py-2">
          @if (supplies().length === 0) {
            <p class="py-2 text-sm text-text-secondary">
              Aún no hay insumos consumidos en esta sesión. Se registran al finalizar cada orden.
            </p>
          } @else {
            <div class="overflow-x-auto">
              <table class="w-full text-sm">
                <thead>
                  <tr class="text-left text-[11px] uppercase text-text-secondary">
                    <th class="py-1 pr-2">Insumo</th>
                    <th class="py-1 pr-2">Unidad</th>
                    <th class="py-1 text-right">Consumido</th>
                  </tr>
                </thead>
                <tbody>
                  @for (row of supplies(); track row.product_id + ':' + row.variant_id) {
                    <tr class="border-t border-border">
                      <td class="py-1 pr-2 text-text-primary">
                        {{ row.name }}
                        @if (row.variant_name) {
                          <span class="text-text-secondary">· {{ row.variant_name }}</span>
                        }
                      </td>
                      <td class="py-1 pr-2 text-text-secondary">{{ row.unit || '—' }}</td>
                      <td class="py-1 text-right font-medium">{{ qty(row.quantity) }}</td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          }
        </div>
      }
    </section>
  `,
})
export class ProductionSessionBarComponent {
  private readonly sessions = inject(ProductionSessionService);
  private readonly clock = inject(ProductionClockService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  /** Any value that changes whenever the host reloads its day. */
  readonly refreshToken = input<unknown>(null);

  readonly session = this.sessions.session;
  readonly plants = this.sessions.plants;
  readonly startPlantId = this.sessions.startPlantId;
  readonly needsPlantPick = this.sessions.needsPlantPick;
  readonly busy = signal(false);
  /** The «Finalizar día» confirm is open: blocks a second one from a double click. */
  readonly dialogOpen = signal(false);
  readonly suppliesOpen = signal(false);
  readonly now = signal(this.clock.now());
  /** The first read failed: the bar offers to start (idempotent on the server). */
  private readonly loadFailed = signal(false);

  /** `loading` until the server answers once: no "no session" flash on return. */
  readonly state = computed<'loading' | 'none' | 'active' | 'expired'>(() => {
    if (!this.sessions.loaded()) return this.loadFailed() ? 'none' : 'loading';
    const s = this.session();
    if (!s || s.state === 'closed') return 'none';
    return s.state;
  });

  readonly headline = computed(() =>
    this.state() === 'loading' ? 'Sesión de producción' : sessionHeadline(this.session()),
  );

  readonly supplies = computed(() => this.session()?.consumption?.supplies ?? []);

  readonly subline = computed(() => {
    const s = this.session();
    switch (this.state()) {
      case 'loading':
        return 'Cargando tu sesión…';
      case 'active': {
        const since = s
          ? formatStoreDateTime(s.started_at, this.settings.timezone(), {
              hour: '2-digit',
              minute: '2-digit',
              hour12: false,
            })
          : '';
        return `${sessionPlantPrefix(s)}Desde las ${since} · ${sessionSuppliesLabel(this.supplies().length)}`;
      }
      case 'expired':
        return 'Quedó abierta de un día anterior. Ciérrala para empezar la de hoy; mientras tanto no puedes producir.';
      default:
        return 'Inicia tu sesión del día para producir. Su tiempo y los insumos consumidos quedan registrados.';
    }
  });

  readonly elapsedText = computed(() =>
    formatClock(sessionElapsedSeconds(this.session()?.started_at, this.now())),
  );

  readonly iconClass = computed(() => {
    switch (this.state()) {
      case 'active':
        return 'text-green-600';
      case 'expired':
        return 'text-amber-600';
      default:
        return 'text-text-secondary';
    }
  });

  private refreshSub: Subscription | null = null;
  private hostLoadedOnce = false;

  constructor() {
    this.refresh();

    // The first data of the host arrives right after this read: only the
    // later reloads (an order finished here or on another device) re-read it.
    effect(() => {
      const token = this.refreshToken();
      untracked(() => {
        if (token == null) return;
        if (!this.hostLoadedOnce) {
          this.hostLoadedOnce = true;
          return;
        }
        this.refresh();
      });
    });

    // 1 s ticker only while the session is active.
    effect((onCleanup) => {
      if (this.state() !== 'active') return;
      this.now.set(this.clock.now());
      const id = setInterval(() => this.now.set(this.clock.now()), 1000);
      onCleanup(() => clearInterval(id));
    });
  }

  qty(value: number): string {
    return formatProductionQty(value);
  }

  pickPlant(event: Event): void {
    const value = Number((event.target as HTMLSelectElement).value);
    this.sessions.selectPlant(Number.isFinite(value) && value > 0 ? value : null);
  }

  toggleSupplies(): void {
    this.suppliesOpen.update((v) => !v);
  }

  startSession(): void {
    if (this.busy()) return;
    // QUI-1013 fase 2: with several plants the operator chooses first.
    if (this.needsPlantPick()) {
      this.toast.warning(SESSION_PLANT_REQUIRED_MESSAGE);
      return;
    }
    const wasExpired = this.state() === 'expired';
    this.busy.set(true);
    this.sessions.start().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.busy.set(false);
        this.toast.success(
          wasExpired
            ? 'Sesión anterior cerrada. Sesión de producción de hoy iniciada'
            : 'Sesión de producción iniciada',
        );
      },
      error: (err: unknown) => {
        this.busy.set(false);
        this.toast.error(productionErrorMessage(err, 'No se pudo iniciar la sesión de producción'));
        this.refresh();
      },
    });
  }

  async finishDay(): Promise<void> {
    const s = this.session();
    if (!s || this.busy() || this.dialogOpen()) return;
    const ok = await openDialogOnce(this.dialogOpen, () => this.dialog.confirm({
      title: 'Finalizar día',
      message: `Se cerrará tu sesión de producción (${this.elapsedText()} · ${sessionSuppliesLabel(this.supplies().length)}). Para volver a producir tendrás que iniciar una nueva.`,
      confirmText: 'Finalizar día',
      cancelText: 'Volver',
    }));
    if (!ok) return;
    this.busy.set(true);
    this.sessions.close(s.id).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (closed) => {
        this.busy.set(false);
        this.suppliesOpen.set(false);
        const count = closed.consumption?.distinct_supplies ?? 0;
        this.toast.success(`Día finalizado · ${sessionSuppliesLabel(count)}`);
      },
      error: (err: unknown) => {
        this.busy.set(false);
        this.toast.error(productionErrorMessage(err, 'No se pudo finalizar el día'));
        this.refresh();
      },
    });
  }

  private refresh(): void {
    this.refreshSub?.unsubscribe();
    this.refreshSub = this.sessions
      .refresh()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => this.loadFailed.set(false),
        // A failed background read keeps what is on screen.
        error: () => this.loadFailed.set(true),
      });
  }
}
