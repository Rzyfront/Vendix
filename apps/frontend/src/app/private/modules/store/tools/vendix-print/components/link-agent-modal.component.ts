import { Component, DestroyRef, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import {
  AlertBannerComponent,
  ButtonComponent,
  IconComponent,
  ModalComponent,
} from '../../../../../../shared/components/index';
import { VendixPrintApiService } from '../../../../../../shared/services/vendix-print/vendix-print-api.service';
import { PrintAgent } from '../../../../../../shared/services/vendix-print/vendix-print.models';
import { VendixPrintLiveService } from '../../../../../../shared/services/vendix-print/vendix-print-live.service';

/** Respaldo por si el aviso en vivo no llega. */
const CHECK_EVERY_MS = 10_000;

/**
 * «Vincular equipo»: muestra el código que se escribe en la app y avisa cuando
 * alguien lo usa. Se monta al abrirse, así que cada apertura pide un código nuevo.
 */
@Component({
  selector: 'app-link-agent-modal',
  standalone: true,
  imports: [AlertBannerComponent, ButtonComponent, IconComponent, ModalComponent],
  template: `
    <app-modal [isOpen]="true" title="Vincular equipo" size="sm" (closed)="closed.emit()">
      @if (linked()) {
        <div class="space-y-2 py-4 text-center" role="status" data-testid="link-done">
          <app-icon name="check-circle" [size]="40" class="mx-auto text-success" />
          <p class="text-base font-semibold text-text-primary">Equipo vinculado</p>
          <p class="text-sm text-text-secondary">
            En unos segundos aparecen sus impresoras. Imprime una prueba en cada una.
          </p>
        </div>
      } @else if (error(); as message) {
        <app-alert-banner variant="danger" tone="token" icon="alert-circle">{{ message }}</app-alert-banner>
      } @else {
        <div class="space-y-4">
          <ol class="list-decimal space-y-1 pl-5 text-sm text-text-secondary">
            <li>Abre Vendix Print en el equipo donde está la impresora.</li>
            <li>Escribe este código y toca «Vincular».</li>
          </ol>
          <div class="rounded-2xl border border-primary/25 bg-primary/10 px-3 py-5 text-center">
            @if (expired()) {
              <p class="text-sm font-semibold text-text-primary">El código venció</p>
            } @else {
              <p
                class="select-all whitespace-nowrap font-mono text-3xl font-bold tracking-widest text-primary-on-tint"
                data-testid="pairing-code"
                aria-live="polite"
              >
                {{ code() ?? '····-····' }}
              </p>
              <p class="mt-1 text-xs text-text-secondary">
                @if (code()) {
                  Sirve una sola vez. Vence en {{ remaining() }}.
                } @else {
                  Generando el código…
                }
              </p>
            }
          </div>
          @if (!expired()) {
            <p class="text-center text-xs text-text-secondary">Esperando al equipo…</p>
          }
        </div>
      }
      <div slot="footer" class="flex justify-end gap-2">
        @if (!linked() && (expired() || error())) {
          <app-button [loading]="loading()" (clicked)="generate()">Generar otro código</app-button>
        } @else {
          <app-button [variant]="linked() ? 'primary' : 'outline'" (clicked)="closed.emit()">{{
            linked() ? 'Listo' : 'Cerrar'
          }}</app-button>
        }
      </div>
    </app-modal>
  `,
})
export class LinkAgentModalComponent {
  private readonly api = inject(VendixPrintApiService);
  private readonly live = inject(VendixPrintLiveService);

  /** Los equipos ya vinculados: uno nuevo significa que alguien usó el código. */
  readonly agents = input<PrintAgent[]>([]);
  readonly closed = output<void>();
  /** Pide volver a leer los equipos. */
  readonly check = output<void>();

  protected readonly code = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly loading = signal(false);
  protected readonly linked = signal(false);
  /** En el tiempo de `performance.now()`: no depende de la hora del equipo. */
  private readonly expiresAt = signal(0);
  private readonly now = signal(performance.now());

  private readonly secondsLeft = computed(() =>
    Math.max(0, Math.ceil((this.expiresAt() - this.now()) / 1000)),
  );
  protected readonly expired = computed(() => this.code() !== null && this.secondsLeft() === 0);
  protected readonly remaining = computed(() => {
    const seconds = this.secondsLeft();
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  });

  constructor() {
    const previous = this.live.linkedAgent();
    let known: Set<number> | null = null;
    effect(() => {
      const event = this.live.linkedAgent();
      const ids = this.agents().map((agent) => agent.id);
      known ??= new Set(ids);
      if ((event && event !== previous) || ids.some((id) => !known!.has(id))) {
        untracked(() => this.linked.set(true));
      }
    });
    const clock = setInterval(() => this.now.set(performance.now()), 1000);
    const check = setInterval(() => this.check.emit(), CHECK_EVERY_MS);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(clock);
      clearInterval(check);
    });
    void this.generate();
  }

  protected async generate(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    this.code.set(null);
    try {
      const { code, expires_in_seconds } = await firstValueFrom(this.api.createPairingCode());
      // Sin decimales: al sumar y restar, a veces sobra una fracción y marcaba «10:01».
      const received = Math.floor(performance.now());
      this.now.set(received);
      this.expiresAt.set(received + expires_in_seconds * 1000);
      this.code.set(code);
    } catch (error) {
      this.error.set(extractApiErrorMessage(error));
    } finally {
      this.loading.set(false);
    }
  }
}
