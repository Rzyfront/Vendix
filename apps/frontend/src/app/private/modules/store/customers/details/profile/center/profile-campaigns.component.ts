import { Component, DestroyRef, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { BadgeComponent, ButtonComponent, IconComponent, PaginationComponent } from '../../../../../../../shared/components';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { formatPanelDateTime } from '../../../../../../../shared/utils/date.util';
import { CustomerSectionComponent } from '../../../components/customer-section/customer-section.component';
import { CustomerCampaignMessage } from '../../../crm/shared/crm-segments.interface';
import { CrmSegmentsService } from '../../../crm/shared/crm-segments.service';
import {
  CAMPAIGN_CHANNEL_ICONS,
  CAMPAIGN_CHANNEL_LABELS,
  CAMPAIGN_RECIPIENT_META,
} from '../../../crm/segments/segments.utils';

const PAGE_SIZE = 5;

/**
 * Campaigns the customer received (QUI-1482). Only for whoever may see
 * campaigns, and only when there is one: an empty block would say nothing.
 */
@Component({
  selector: 'app-customer-profile-campaigns',
  standalone: true,
  imports: [
    RouterLink,
    BadgeComponent,
    ButtonComponent,
    IconComponent,
    PaginationComponent,
    CustomerSectionComponent,
  ],
  template: `
    @if (canRead() && (total() || error())) {
      <app-customer-section title="Campañas recibidas" icon="send" hint="Mensajes de campañas que le llegaron o fallaron.">
        @if (error()) {
          <div class="flex flex-wrap items-center gap-3">
            <p class="text-sm text-error" role="alert">No se pudieron cargar las campañas.</p>
            <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
          </div>
        } @else {
          <ul class="flex flex-col" role="list" [attr.aria-busy]="loading()">
            @for (row of rows(); track row.id) {
              <li class="flex items-start justify-between gap-3 border-b border-border py-3 last:border-b-0">
                <div class="min-w-0">
                  @if (row.campaign; as campaign) {
                    <a
                      class="break-words rounded text-sm font-semibold text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)]"
                      routerLink="/admin/customers/segments"
                      [queryParams]="{ envio: campaign.id }"
                      >{{ campaign.name }}</a
                    >
                  }
                  <p class="flex flex-wrap items-center gap-x-3 text-xs text-text-secondary">
                    <span class="inline-flex items-center gap-1">
                      <app-icon [name]="icons[row.channel]" [size]="12"></app-icon>
                      {{ labels[row.channel] }}
                    </span>
                    <span>{{ dateTime(row.sent_at || row.created_at) }}</span>
                    @if (row.conversation_id) {
                      <a
                        class="rounded font-semibold text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)]"
                        routerLink="/admin/customers/inbox"
                        [queryParams]="{ c: row.conversation_id }"
                        >Abrir chat</a
                      >
                    }
                  </p>
                  @if (row.failure_reason) {
                    <p class="text-xs text-error">{{ row.failure_reason }}</p>
                  }
                </div>
                <app-badge class="shrink-0" size="xs" [variant]="meta[row.status].variant">{{ meta[row.status].label }}</app-badge>
              </li>
            }
          </ul>
          @if (totalPages() > 1) {
            <div class="mt-3 flex justify-center">
              <app-pagination
                [currentPage]="page()"
                [totalPages]="totalPages()"
                [total]="total()"
                [limit]="limit"
                infoStyle="page"
                (pageChange)="goTo($event)"
              ></app-pagination>
            </div>
          }
        }
      </app-customer-section>
    }
  `,
})
export class CustomerProfileCampaignsComponent {
  private readonly api = inject(CrmSegmentsService);
  private readonly auth = inject(AuthFacade);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);

  readonly customerId = input.required<number>();

  protected readonly icons = CAMPAIGN_CHANNEL_ICONS;
  protected readonly labels = CAMPAIGN_CHANNEL_LABELS;
  protected readonly meta = CAMPAIGN_RECIPIENT_META;
  protected readonly limit = PAGE_SIZE;

  protected readonly rows = signal<CustomerCampaignMessage[]>([]);
  protected readonly total = signal(0);
  protected readonly totalPages = signal(1);
  protected readonly page = signal(1);
  protected readonly loading = signal(false);
  protected readonly error = signal(false);
  protected readonly canRead = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_campaigns:send'),
  );
  private seq = 0;

  constructor() {
    effect(() => {
      this.customerId();
      const canRead = this.canRead();
      untracked(() => {
        // Another customer: never the campaigns of the previous one.
        this.seq += 1;
        this.rows.set([]);
        this.total.set(0);
        this.page.set(1);
        this.error.set(false);
        if (canRead) this.load();
      });
    });
  }

  protected dateTime(iso: string): string {
    return formatPanelDateTime(iso, this.settings.timezone());
  }

  protected goTo(page: number): void {
    this.page.set(page);
    this.load();
  }

  load(): void {
    const seq = ++this.seq;
    this.loading.set(true);
    this.error.set(false);
    this.api
      .customerCampaigns(this.customerId(), { page: this.page(), limit: PAGE_SIZE })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          if (seq !== this.seq) return;
          this.rows.set(result.data);
          this.total.set(result.total);
          this.totalPages.set(result.totalPages);
          this.loading.set(false);
        },
        error: () => {
          if (seq !== this.seq) return;
          this.error.set(true);
          this.loading.set(false);
        },
      });
  }
}
