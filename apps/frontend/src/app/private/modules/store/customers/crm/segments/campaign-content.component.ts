import { Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { IconComponent } from '../../../../../../shared/components';
import { WhatsappTemplatesService } from '../../../settings/templates/whatsapp/lib/whatsapp-templates.service';
import { WhatsappTemplatePreviewComponent } from '../../../settings/templates/whatsapp/lib/whatsapp-template-preview.component';
import type { WaTemplateDesign } from '../../../../../../shared/constants/whatsapp-templates';
import { EmailPreviewFrameComponent } from '../inbox/components/email-preview-frame.component';
import { CampaignRecipient, CrmCampaign } from '../shared/crm-segments.interface';
import { benefitText } from './campaign-loyalty.utils';
import { CAMPAIGN_CHANNEL_ICONS, CAMPAIGN_CHANNEL_LABELS } from './segments.utils';

/** Channel and message of a saved campaign; a WhatsApp one shows its template (QUI-1482). */
@Component({
  selector: 'app-crm-campaign-content',
  standalone: true,
  imports: [IconComponent, EmailPreviewFrameComponent, WhatsappTemplatePreviewComponent],
  template: `
    @let c = campaign();
    <div class="flex flex-col gap-2 rounded-2xl border border-[var(--color-border)] p-3 text-sm" data-testid="campaign-content">
      <p class="flex items-center gap-2 text-xs font-semibold text-[var(--color-text-secondary)]">
        <app-icon [name]="icons[c.channel]" [size]="14"></app-icon>
        {{ labels[c.channel] }}
      </p>
      @if (c.loyalty_benefit; as benefit) {
        <p class="font-semibold text-[var(--color-text-primary)]" data-testid="campaign-benefit">{{ benefitText(benefit) }}</p>
      }
      @if (c.channel === 'whatsapp') {
        <p class="break-words text-[var(--color-text-primary)]">
          Plantilla <strong>{{ c.template_name }}</strong> ({{ c.template_language }})
        </p>
        @if (design(); as shown) {
          <app-wa-template-preview [design]="shown"></app-wa-template-preview>
          @if (sent()) {
            <p class="text-xs text-[var(--color-text-secondary)]" data-testid="campaign-template-today">
              Se ve con los datos de este cliente y la plantilla como está hoy. Si la plantilla cambió después del envío,
              el texto pudo ser distinto.
            </p>
          }
        }
        @if (variables().length && !(sent() && design())) {
          <p class="break-words text-xs text-[var(--color-text-secondary)]">Datos: {{ variables().join(' · ') }}</p>
        }
      } @else {
        @if (sent()?.subject || c.subject; as subject) {
          <p class="break-words font-semibold text-[var(--color-text-primary)]">{{ subject }}</p>
        }
        @if (sent()?.email_templated && sent(); as email) {
          <p class="text-xs text-[var(--color-text-secondary)]">Plantilla {{ c.email_template_name || c.body }}</p>
          @if (email.email_preview) {
            <app-crm-email-preview-frame [messageId]="email.id"></app-crm-email-preview-frame>
          } @else {
            <p class="text-[var(--color-text-primary)]" data-testid="campaign-email-unavailable">
              {{
                email.conversation_id
                  ? 'El contenido de este correo no quedó guardado, así que no hay vista previa.'
                  : 'Para ver el correo como le llegó necesitas permiso para abrir este chat.'
              }}
            </p>
          }
        } @else if (sent()?.body; as body) {
          <p class="whitespace-pre-line break-words text-[var(--color-text-primary)]">{{ body }}</p>
        } @else if (usesTemplate()) {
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
  /** One customer of a send: the message shows with their data, as it left. */
  readonly sent = input<CampaignRecipient | null>(null);

  protected readonly benefitText = benefitText;
  protected readonly icons = CAMPAIGN_CHANNEL_ICONS;
  protected readonly labels = CAMPAIGN_CHANNEL_LABELS;
  private readonly template = signal<WaTemplateDesign | null>(null);
  protected readonly variables = computed(
    () => this.sent()?.template_variables ?? this.campaign().template_variables ?? [],
  );
  /** What the customer got takes the place of the examples of the template. */
  protected readonly design = computed<WaTemplateDesign | null>(() => {
    const design = this.template();
    const values = this.sent()?.template_variables;
    return design && values?.length ? { ...design, body: { ...design.body, examples: values } } : design;
  });
  protected readonly usesTemplate = computed(
    () => !!this.campaign().email_template_name && this.campaign().email_template_enabled !== false,
  );

  constructor() {
    // A live campaign is read again and again: its template only when it is another one.
    const key = computed(() => {
      const { id, channel, template_name, template_language } = this.campaign();
      return [id, channel, template_name, template_language].join('|');
    });
    effect(() => {
      key();
      untracked(() => void this.loadDesign(this.campaign()));
    });
  }

  private async loadDesign(campaign: CrmCampaign): Promise<void> {
    this.template.set(null);
    if (campaign.channel !== 'whatsapp' || !campaign.template_name) return;
    try {
      const rows = await firstValueFrom(this.templates.list({ search: campaign.template_name }));
      if (this.campaign().id !== campaign.id) return;
      const same = rows.filter(
        (row) => row.name === campaign.template_name && row.language === campaign.template_language,
      );
      this.template.set((same.find((row) => row.status === 'APPROVED') ?? same[0])?.design ?? null);
    } catch {
      // The name and its data are still shown.
    }
  }
}
