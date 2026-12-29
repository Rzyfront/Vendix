import { ChangeDetectionStrategy, Component } from '@angular/core';

import { AiUsageDetailComponent } from '../subscription/components/ai-usage-detail/ai-usage-detail.component';

/** QUI-1476 — «Uso de IA» (`/admin/ai-usage`). The panel header has the title. */
@Component({
  selector: 'app-ai-usage-page',
  standalone: true,
  imports: [AiUsageDetailComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<app-ai-usage-detail class="mx-auto max-w-6xl px-2 py-3 md:px-0 md:py-4" />`,
})
export class AiUsagePageComponent {}
