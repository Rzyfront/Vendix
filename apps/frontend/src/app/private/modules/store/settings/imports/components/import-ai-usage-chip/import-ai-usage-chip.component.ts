import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';

import {
  type AiPoolStatusView,
  SubscriptionAccessService,
} from '../../../../../../../core/services/subscription-access.service';
import { AiPoolMeterComponent } from '../../../../../../../shared/components/ai-tier-badge/ai-pool-meter.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import type { ImportRunView } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_AI_CHIP_COPY } from '../../constants/copy/analyze';

/** What the chip reads of the import; the store keeps it live with the stream. */
export type ImportAiUsageRun = Pick<ImportRunView, 'counters' | 'needs_input_reason' | 'ai_plan_enabled'>;

/**
 * AI used by this import, as a share of the store's monthly balance (ODD
 * §14.4 «Chip de IA», §8.6). It opens «Tu saldo de IA» with the shared meter.
 * Same math as the «IA» column of the history: tokens of the import over the
 * monthly cap of the plan.
 */
@Component({
  selector: 'app-import-ai-usage-chip',
  standalone: true,
  imports: [AiPoolMeterComponent, ButtonComponent, IconComponent, ModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'inline-flex' },
  template: `
    <button
      #chip
      type="button"
      aria-haspopup="dialog"
      class="chip inline-flex min-h-8 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-xs font-semibold"
      [attr.aria-label]="chipLabel()"
      (click)="show()"
    >
      <app-icon name="sparkles" [size]="14" aria-hidden="true" />
      <span>{{ chipText() }}</span>
    </button>

    <!-- transform-none: the top-up dialog of the meter opens inside this one and must cover the screen. -->
    <app-modal
      [(isOpen)]="open"
      size="sm"
      [fullScreenOnMobile]="true"
      [title]="copy.title"
      customClasses="!transform-none"
    >
      @if (open()) {
        <div class="flex flex-col gap-4">
          @if (unavailable(); as reason) {
            <p class="text-sm text-text-primary" data-testid="unavailable">{{ reason }}</p>
          } @else {
            @if (percentText(); as percent) {
              <p class="text-sm font-medium text-text-primary" data-testid="used">{{ copy.used(percent) }}</p>
            }
            @if (balance(); as status) {
              <app-ai-pool-meter [status]="status" (topupPurchased)="onTopup()" />
            } @else if (failed()) {
              <!-- The button stays and is not disabled while it tries again: the focus must not leave the dialog. -->
              <div class="flex flex-col items-start gap-3">
                <p class="text-sm text-text-primary" role="alert">{{ loading() ? copy.loading : copy.loadError }}</p>
                <app-button variant="outline" size="sm" (clicked)="retry()">
                  @if (loading()) {
                    <app-icon slot="icon" name="loader-2" [size]="14" [spin]="true" aria-hidden="true" />
                  }
                  {{ copy.retry }}
                </app-button>
              </div>
            } @else if (loading()) {
              <p class="flex items-center gap-2 text-sm text-text-secondary" role="status">
                <app-icon name="loader-2" [size]="16" [spin]="true" aria-hidden="true" />
                {{ copy.loading }}
              </p>
            } @else {
              <p class="text-sm text-text-primary" data-testid="no-balance">{{ copy.noBalance }}</p>
            }
          }
        </div>
      }
    </app-modal>
  `,
  styles: `
    .chip {
      color: color-mix(in oklab, var(--vx-ai-accent) 40%, var(--color-text-primary));
      background: var(--vx-ai-surface-bg), var(--color-surface);
      border-color: var(--vx-ai-surface-border);
    }
    .chip:hover {
      border-color: var(--vx-ai-accent);
    }
    .chip:focus-visible {
      outline: 2px solid var(--vx-ai-accent);
      outline-offset: 2px;
    }
  `,
})
export class ImportAiUsageChipComponent {
  private readonly access = inject(SubscriptionAccessService);
  private readonly injector = inject(Injector);
  private readonly chip = viewChild.required<ElementRef<HTMLButtonElement>>('chip');
  private readonly modal = viewChild.required<ModalComponent, ElementRef<HTMLElement>>(ModalComponent, { read: ElementRef });

  readonly run = input.required<ImportAiUsageRun>();
  /** A top-up was credited: the screen reads the import again (§8.5). */
  readonly topupPurchased = output<void>();

  readonly copy = IMPORT_AI_CHIP_COPY;
  readonly open = signal(false);
  readonly loading = signal(false);
  readonly balance = signal<AiPoolStatusView | null>(null);
  /** The balance could not be read; `false` too when the store answered that it has none. */
  readonly failed = signal(false);
  private request = 0;
  /** The dialog once moved to the page: Angular no longer removes it with the chip. */
  private movedDialog: HTMLElement | null = null;

  private readonly monthCap = computed(
    () => this.balance()?.windows.find((window) => window.key === 'month')?.tokens_cap ?? null,
  );

  /** Why this import cannot use AI; `null` when it can. */
  readonly unavailable = computed(() => {
    const run = this.run();
    if (run.needs_input_reason === 'subscription_state') return this.copy.subscriptionState;
    const noBalance = run.needs_input_reason === 'ai_unavailable' || !run.ai_plan_enabled || this.monthCap() === 0;
    return noBalance ? this.copy.noAiPlan : null;
  });

  /** `null` while the balance is unknown; an import that used nothing is 0 % of any balance. */
  readonly percentText = computed(() => {
    if (this.unavailable()) return null;
    const tokens = this.run().counters.ai_tokens;
    if (tokens <= 0) return this.copy.percent(0);
    const cap = this.monthCap();
    return cap ? this.copy.percent((tokens / cap) * 100) : null;
  });

  readonly chipText = computed(() => {
    if (this.unavailable()) return this.copy.chipUnavailable;
    const percent = this.percentText();
    return percent ? this.copy.chip(percent) : this.copy.chipUnknown;
  });

  readonly chipLabel = computed(() => {
    if (this.unavailable()) return this.copy.chipUnavailableLabel;
    const percent = this.percentText();
    return percent ? this.copy.chipLabel(percent) : this.copy.chipUnknownLabel;
  });

  constructor() {
    void this.reload();
    inject(DestroyRef).onDestroy(() => {
      this.request += 1;
      this.movedDialog?.remove();
    });
  }

  show(): void {
    // The bar of «Revisar» is sticky with its own z-index: from inside it the
    // dialog would stay under the header and the sidebar.
    this.movedDialog = document.body.appendChild(this.modal().nativeElement);
    // Safari does not focus a clicked button, and the dialog gives the focus back to whoever had it.
    this.chip().nativeElement.focus();
    this.open.set(true);
    void this.reload();
  }

  onTopup(): void {
    void this.reload();
    this.topupPurchased.emit();
  }

  /** «Reintentar»: once the button leaves with the error, the dialog keeps the focus. */
  async retry(): Promise<void> {
    if (this.loading()) return;
    await this.reload();
    if (this.failed() || !this.open()) return;
    afterNextRender(
      () => this.modal().nativeElement.querySelector<HTMLElement>('[role="dialog"]')?.focus(),
      { injector: this.injector },
    );
  }

  /** Reads the balance; a failure keeps the last one on screen. */
  async reload(): Promise<void> {
    const request = ++this.request;
    this.loading.set(true);
    const report = await this.access.getAiUsageReport();
    if (request !== this.request) return;
    if (report.ai_pool) this.balance.set(report.ai_pool);
    // The service never throws: without the start of the period there was no answer at all.
    this.failed.set(!report.ai_pool && report.periodStart === null);
    this.loading.set(false);
  }
}
