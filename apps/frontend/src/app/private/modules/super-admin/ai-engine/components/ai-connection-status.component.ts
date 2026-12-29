import {
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DecimalPipe } from '@angular/common';

import { AIEngineService } from '../services/ai-engine.service';
import { AIProviderConnection, AIProviderHealth } from '../interfaces';
import {
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  DialogService,
  ToastService,
} from '../../../../../shared/components/index';

/**
 * QUI-1478: conexión con cada proveedor de IA, lo que espera en la búsqueda
 * inteligente y la última comparación, con el botón para completar lo que
 * falta. Vive en la pestaña «Salud», no en el panel principal.
 */
@Component({
  selector: 'app-ai-connection-status',
  standalone: true,
  imports: [DecimalPipe, BadgeComponent, ButtonComponent, CardComponent],
  template: `
    <app-card>
      <div
        class="flex flex-col gap-3 md:flex-row md:items-center md:justify-between"
      >
        <h3 class="text-sm font-semibold text-text-primary">
          Conexión y búsqueda inteligente
        </h3>
        <app-button
          variant="outline"
          size="sm"
          [loading]="isLoading()"
          (clicked)="load()"
        >
          Actualizar
        </app-button>
      </div>

      @if (failed()) {
        <p class="mt-3 text-sm text-text-secondary">
          No se pudo cargar el estado de la conexión. Vuelve a intentarlo.
        </p>
      } @else if (health(); as state) {
        <ul class="mt-3 divide-y divide-border">
          @for (connection of state.connections; track $index) {
            <li
              class="flex flex-col gap-1 py-2 md:flex-row md:items-center md:gap-3"
            >
              <span class="flex items-center gap-2">
                <span class="text-sm font-medium text-text-primary">
                  {{ connection.label }}
                </span>
                <app-badge
                  [variant]="connection.ok ? 'success' : 'error'"
                  size="xs"
                >
                  {{ connection.ok ? 'Funciona' : 'Con problema' }}
                </app-badge>
              </span>
              <span class="text-sm text-text-secondary">
                {{ describe(connection) }}
              </span>
            </li>
          } @empty {
            <li class="py-2 text-sm text-text-secondary">
              Todavía no hay una revisión. La primera sale en un minuto.
            </li>
          }
        </ul>

        <div class="mt-3 border-t border-border pt-3 space-y-1">
          <p class="text-sm text-text-primary">
            @if (state.queue.on_hold) {
              La búsqueda inteligente espera a que vuelva la conexión:
              {{ state.queue.waiting | number }} pendientes. Se completan solos.
            } @else {
              {{ state.queue.waiting | number }} tareas de la búsqueda por hacer
              ahora.
            }
          </p>
          <p class="text-sm text-text-secondary">{{ comparison() }}</p>
          <div class="flex flex-wrap gap-2 pt-2">
            <app-button
              variant="outline"
              size="sm"
              [loading]="sending() === 'check'"
              [disabled]="sending() !== null"
              (clicked)="reconcile(true)"
            >
              Revisar qué falta
            </app-button>
            <app-button
              variant="primary"
              size="sm"
              [loading]="sending() === 'complete'"
              [disabled]="sending() !== null"
              (clicked)="reconcile(false)"
            >
              Completar ahora
            </app-button>
          </div>
        </div>
      } @else {
        <p class="mt-3 text-sm text-text-secondary">Cargando…</p>
      }
    </app-card>
  `,
})
export class AIConnectionStatusComponent implements OnInit {
  private readonly aiEngineService = inject(AIEngineService);
  private readonly dialogService = inject(DialogService);
  private readonly toastService = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly health = signal<AIProviderHealth | null>(null);
  readonly isLoading = signal(false);
  readonly failed = signal(false);
  readonly sending = signal<'check' | 'complete' | null>(null);

  readonly comparison = computed(() => {
    const last = this.health()?.last_comparison;
    if (!last)
      return 'Todavía no se ha comparado lo que debería estar en la búsqueda con lo que hay. Se hace sola cada día.';
    const result =
      last.pending === 0
        ? 'todo estaba al día'
        : last.check_only
          ? `faltaban o estaban desactualizados ${last.pending}`
          : `se mandaron a completar ${last.queued}`;
    const rest = last.capped
      ? ' Se llegó al tope del día o de alguna tienda: el resto sigue mañana.'
      : '';
    const outside = last.stores_not_included
      ? ` ${last.stores_not_included} tiendas no la tienen en su plan.`
      : '';
    return `Última comparación, ${formatDate(last.finished_at)}: ${last.records_checked} registros de ${last.stores_checked} tiendas, ${result}.${rest}${outside}`;
  });

  ngOnInit(): void {
    this.load();
  }

  load(): void {
    this.isLoading.set(true);
    this.aiEngineService
      .getProviderHealth()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (health) => {
          this.health.set(health);
          this.failed.set(health === null);
        },
        error: () => this.failed.set(true),
      })
      .add(() => this.isLoading.set(false));
  }

  describe(connection: AIProviderConnection): string {
    const facts = [...connection.problems];
    if (connection.expires_at)
      facts.push(`La clave vence el ${formatDate(connection.expires_at)}`);
    if (connection.balance_usd !== null)
      facts.push(`Saldo: USD ${connection.balance_usd.toFixed(2)}`);
    if (connection.balance_unknown)
      facts.push(
        'Saldo no informado: ponle un tope a la clave para recibir el aviso previo',
      );
    if (!connection.can_check)
      facts.push('No informa vencimiento ni saldo: se vigila con el uso real');
    return (
      facts.join(' · ') || `Revisada el ${formatDate(connection.checked_at)}`
    );
  }

  async reconcile(checkOnly: boolean): Promise<void> {
    if (!checkOnly) {
      const confirmed = await this.dialogService.confirm({
        title: 'Completar la búsqueda inteligente',
        message:
          'Se indexa solo lo que falta o cambió, hasta 5.000 registros por día. Usa saldo del proveedor de IA. ¿Quieres continuar?',
        confirmText: 'Completar ahora',
        cancelText: 'Cancelar',
        confirmVariant: 'primary',
      });
      if (!confirmed) return;
    }
    this.sending.set(checkOnly ? 'check' : 'complete');
    this.aiEngineService
      .reconcileSearchIndex(checkOnly)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () =>
          this.toastService.success(
            this.health()?.queue.on_hold
              ? 'Queda en espera: empieza cuando vuelva la conexión'
              : 'Comparación en marcha: actualiza en unos minutos para ver el resultado',
          ),
        error: () =>
          this.toastService.error('No se pudo iniciar la comparación'),
      })
      .add(() => this.sending.set(null));
  }
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleString('es-CO', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}
