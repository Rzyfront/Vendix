import { Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { IconComponent } from '../../../../../../shared/components';
import { WhatsappTemplatesService } from '../../../settings/templates/whatsapp/lib/whatsapp-templates.service';
import { WhatsappTemplatePreviewComponent } from '../../../settings/templates/whatsapp/lib/whatsapp-template-preview.component';
import type { WaTemplateDesign } from '../../../../../../shared/constants/whatsapp-templates';
import { CrmCampaign } from '../shared/crm-segments.interface';
import { CAMPAIGN_CHANNEL_ICONS, CAMPAIGN_CHANNEL_LABELS } from './segments.utils';

/** Channel and message of a saved campaign; a WhatsApp one shows its template (QUI-1482). */
@Component({
  selector: 'app-crm-campaign-content',
  standalone: true,
  imports: [IconComponent, WhatsappTemplatePreviewComponent],
  template: `
    @let c = campaign();
    <div class="flex flex-col gap-2 rounded-2xl border border-[var(--color-border)] p-3 text-sm" data-testid="campaign-content">
      <p class="flex items-center gap-2 text-xs font-semibold text-[var(--color-text-secondary)]">
        <app-icon [name]="icons[c.channel]" [size]="14"></app-icon>
        {{ labels[c.channel] }}
      </p>
      @if (c.channel === 'whatsapp') {
        <p class="break-words text-[var(--color-text-primary)]">
          Plantilla <strong>{{ c.template_name }}</strong> ({{ c.template_language }})
        </p>
        @if (design(); as shown) {
          <app-wa-template-preview [design]="shown"></app-wa-template-preview>
        }
        @if (c.template_variables?.length) {
          <p class="break-words text-xs text-[var(--color-text-secondary)]">Datos: {{ c.template_variables!.join(' · ') }}</p>
        }
      } @else {
        @if (c.subject) {
          <p class="break-words font-semibold text-[var(--color-text-primary)]">{{ c.subject }}</p>
        }
        @if (usesTemplate()) {
          <p class="text-[var(--color-text-primary)]">Plantilla {{ c.email_template_name }}</p>
        } @else {
          <p class="whitespace-pre-line break-words text-[var(--color-text-primary)]">{{ c.body }}</p>
        }
      }
    </div>
  `,
})
export class CampaignContentComponent {
  private readonly templates = inject(WhatsappTemplatesService);

  readonly campaign = input.required<CrmCampaign>();

  protected readonly icons = CAMPAIGN_CHANNEL_ICONS;
  protected readonly labels = CAMPAIGN_CHANNEL_LABELS;
  protected readonly design = signal<WaTemplateDesign | null>(null);
  protected readonly usesTemplate = computed(
    () => !!this.campaign().email_template_name && this.campaign().email_template_enabled !== false,
  );

  constructor() {
    effect(() => {
      const campaign = this.campaign();
      untracked(() => void this.loadDesign(campaign));
    });
  }

  private async loadDesign(campaign: CrmCampaign): Promise<void> {
    this.design.set(null);
    if (campaign.channel !== 'whatsapp' || !campaign.template_name) return;
    try {
      const rows = await firstValueFrom(this.templates.list({ search: campaign.template_name }));
      if (this.campaign().id !== campaign.id) return;
      const same = rows.filter(
        (row) => row.name === campaign.template_name && row.language === campaign.template_language,
      );
      this.design.set((same.find((row) => row.status === 'APPROVED') ?? same[0])?.design ?? null);
    } catch {
      // The name and its data are still shown.
    }
  }
}
