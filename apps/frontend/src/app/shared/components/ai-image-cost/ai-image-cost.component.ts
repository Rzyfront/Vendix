import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';

import { SubscriptionAccessService } from '../../../core/services/subscription-access.service';
import { approxAiMessagesText } from '../ai-tier-badge/ai-tier-badge.component';

/**
 * QUI-1477 — tells what one image takes from the store's AI balance, before
 * creating it. Renders nothing while the equivalence is unknown.
 *
 * Usage: `<app-ai-image-cost />` next to the button that creates the image.
 */
@Component({
  selector: 'app-ai-image-cost',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (cost(); as text) {
      <p class="text-xs text-text-secondary" data-testid="ai-image-cost">
        Cada imagen gasta {{ text }} de tu saldo de IA. Si no sale, no se descuenta.
      </p>
    }
  `,
})
export class AiImageCostComponent {
  private readonly access = inject(SubscriptionAccessService);
  private readonly tokens = signal(0);

  readonly cost = computed(() =>
    this.tokens() > 0 ? approxAiMessagesText(this.tokens()) : null,
  );

  constructor() {
    void this.access.getAiPoolRates().then((rates) => {
      this.tokens.set(rates.find((rate) => rate.kind === 'image')?.tokens ?? 0);
    });
  }
}
