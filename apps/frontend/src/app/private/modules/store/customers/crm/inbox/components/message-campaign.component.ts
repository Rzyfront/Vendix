import { Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { IconComponent } from '../../../../../../../shared/components';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { CrmMessageCampaign } from '../crm-inbox.interface';

/**
 * Campaign a message belongs to and the person who sent or scheduled it
 * (QUI-1482). Internal: only the team sees it, never the customer. It opens
 * the results of the send for whoever may see campaigns.
 */
@Component({
  selector: 'app-crm-message-campaign',
  standalone: true,
  imports: [RouterLink, IconComponent],
  host: { class: 'block min-w-0' },
  template: `
    @let c = campaign();
    <p class="flex min-w-0 items-start gap-1 text-xs text-[var(--color-text-secondary)]" data-testid="message-campaign">
      <app-icon name="send" [size]="12" class="mt-0.5 shrink-0"></app-icon>
      <span class="min-w-0 break-words">
        @if (canOpen()) {
          <a
            class="rounded font-semibold text-primary underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)]"
            routerLink="/admin/customers/segments"
            [queryParams]="{ envio: c.id }"
            [attr.aria-label]="'Ver los resultados de la campaña ' + c.name"
            (click)="$event.stopPropagation()"
            >Campaña {{ c.name }}</a
          >
        } @else {
          <span class="font-semibold">Campaña {{ c.name }}</span>
        }
        @if (author()) {
          <span> · {{ author() }}</span>
        }
      </span>
    </p>
  `,
})
export class MessageCampaignComponent {
  private readonly auth = inject(AuthFacade);

  readonly campaign = input.required<CrmMessageCampaign>();

  protected readonly canOpen = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_campaigns:send'),
  );
  protected readonly author = computed(() => {
    const { sent_by, scheduled } = this.campaign();
    if (!sent_by) return '';
    const verb = scheduled ? 'Programada por' : 'Enviada por';
    if (sent_by.via === 'vex') return `${verb} Vex, a nombre de ${sent_by.name}`;
    if (sent_by.via === 'external_ai') return `${verb} una IA conectada, a nombre de ${sent_by.name}`;
    return `${verb} ${sent_by.name}`;
  });
}
