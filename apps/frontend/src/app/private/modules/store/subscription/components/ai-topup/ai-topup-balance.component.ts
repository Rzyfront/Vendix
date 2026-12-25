import { Component, DestroyRef, computed, inject, input, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { ButtonComponent, IconComponent } from '../../../../../../shared/components/index';
import {
  AiTopupService,
  AiTopupSummary,
  approxAiMessages,
  formatAiTokens,
} from '../../services/ai-topup.service';
import { AiTopupModalComponent } from './ai-topup-modal.component';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';

/**
 * Cuotas de IA T7 — live top-up balance with its expiry, plus the
 * «Recargar IA» button (R18, R28). Meant for the AI usage meter.
 *
 * `variant="cta"` renders only the offer + button, for the pause message
 * shown at 100 % of a plan window (R10).
 *
 * Skills: vendix-zoneless-signals, vendix-frontend-icons.
 */
@Component({
  selector: 'app-ai-topup-balance',
  standalone: true,
  imports: [PanelDatePipe, ButtonComponent, IconComponent, DatePipe, AiTopupModalComponent],
  template: `
    @if (variant() === 'cta') {
      <div class="flex flex-col sm:flex-row sm:items-center gap-3 rounded-xl border border-primary/20 bg-primary/5 p-3">
        <div class="flex items-start gap-2 flex-1 min-w-0">
          <app-icon name="sparkles" [size]="18" class="text-primary mt-0.5 shrink-0"></app-icon>
          <p class="text-sm text-text-primary">
            ¿No quieres esperar? Recarga {{ offerTokens() }} tokens y sigue usando la IA.
            <span class="text-text-secondary">Vence a los {{ validityDays() }} días.</span>
          </p>
        </div>
        <app-button variant="ai" size="sm" (clicked)="open()">
          <app-icon name="zap" [size]="14" slot="icon"></app-icon>
          Recargar IA
        </app-button>
      </div>
    } @else {
      <div class="flex flex-col gap-3 rounded-xl border border-border bg-surface p-4">
        <div class="flex items-center justify-between gap-3">
          <div class="flex items-center gap-2 min-w-0">
            <app-icon name="sparkles" [size]="18" class="text-primary shrink-0"></app-icon>
            <p class="text-sm font-semibold text-text-primary">Recarga de IA</p>
          </div>
          <app-button variant="outline" size="sm" (clicked)="open()">
            <app-icon name="zap" [size]="14" slot="icon"></app-icon>
            Recargar IA
          </app-button>
        </div>

        @if (balanceTokens() > 0) {
          <div class="flex flex-col gap-0.5">
            <p class="text-lg font-bold text-text-primary">
              {{ balanceLabel() }} tokens vigentes
            </p>
            <p class="text-xs text-text-secondary">{{ balanceMessages() }}</p>
            @if (summary()?.balance?.next_expires_at) {
              <p class="text-xs text-text-secondary flex items-center gap-1 mt-1">
                <app-icon name="clock" [size]="12"></app-icon>
                Próximo vencimiento:
                {{ summary()!.balance.next_expires_at | panelDate: 'd MMM y, h:mm a' }}
              </p>
            }
          </div>
          @if (liveTopups().length > 1) {
            <ul class="flex flex-col gap-1 text-xs text-text-secondary border-t border-border pt-2">
              @for (t of liveTopups(); track t.id) {
                <li class="flex justify-between gap-2">
                  <span>{{ format(t.tokens_remaining) }} de {{ format(t.tokens_purchased) }}</span>
                  <span>vence {{ t.expires_at | date: 'd MMM y' }}</span>
                </li>
              }
            </ul>
          }
        } @else {
          <p class="text-xs text-text-secondary">
            Sin recarga vigente. Se usa solo cuando llegas al tope de tu plan.
          </p>
        }

        @if (hasPending()) {
          <p class="text-xs text-amber-700 flex items-center gap-1">
            <app-icon name="clock" [size]="12"></app-icon>
            Tienes una recarga con el pago en confirmación.
          </p>
        }
      </div>
    }

    <app-ai-topup-modal [(isOpen)]="modalOpen" (purchased)="reload()"></app-ai-topup-modal>
  `,
})
export class AiTopupBalanceComponent {
  private readonly topups = inject(AiTopupService);
  private readonly destroyRef = inject(DestroyRef);

  /** `full` = balance card for the meter; `cta` = offer for the pause message. */
  readonly variant = input<'full' | 'cta'>('full');

  readonly summary = signal<AiTopupSummary | null>(null);
  readonly modalOpen = signal(false);

  readonly balanceTokens = computed(() => this.summary()?.balance.tokens ?? 0);
  readonly balanceLabel = computed(() => formatAiTokens(this.balanceTokens()));
  readonly balanceMessages = computed(() => approxAiMessages(this.balanceTokens()));
  readonly offerTokens = computed(() =>
    formatAiTokens(this.summary()?.offer.tokens ?? 100_000_000),
  );
  readonly validityDays = computed(() => this.summary()?.offer.validity_days ?? 30);
  readonly liveTopups = computed(() =>
    (this.summary()?.topups ?? []).filter((t) => t.state === 'paid'),
  );
  readonly hasPending = computed(() =>
    (this.summary()?.topups ?? []).some((t) => t.state === 'pending'),
  );

  constructor() {
    this.reload();
  }

  open(): void {
    this.modalOpen.set(true);
  }

  reload(): void {
    this.topups
      .getSummary()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.summary.set(res?.data ?? null),
        error: () => undefined,
      });
  }

  format(tokens: number): string {
    return formatAiTokens(tokens);
  }
}
