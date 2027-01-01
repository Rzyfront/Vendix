import { Component, DestroyRef, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import {
  BadgeComponent,
  ButtonComponent,
  IconComponent,
  InputsearchComponent,
  PaginationComponent,
  SpinnerComponent,
} from '../../../../../../shared/components';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CampaignRecipient, CampaignResult, CrmCampaignDetail } from '../shared/crm-segments.interface';
import { formatDateTime } from '../shared/crm.utils';
import { CampaignContentComponent } from './campaign-content.component';
import { CAMPAIGN_CHANNEL_COPY, CAMPAIGN_RECIPIENT_META, customerName } from './segments.utils';

interface Figure {
  /** `null`: every recipient. */
  result: CampaignResult | null;
  label: string;
  value: number;
  /** Share of the sent ones. */
  rate?: string;
  bad?: boolean;
}

/**
 * Results of a send (QUI-1482): each figure filters the customers it counts,
 * and each customer shows their state, when, whether they answered and what.
 * It reads the list again whenever the campaign it receives is refreshed.
 */
@Component({
  selector: 'app-crm-campaign-results',
  standalone: true,
  imports: [
    RouterLink,
    BadgeComponent,
    ButtonComponent,
    IconComponent,
    InputsearchComponent,
    PaginationComponent,
    SpinnerComponent,
    CampaignContentComponent,
  ],
  template: `
    <section class="flex flex-col gap-3" aria-label="Resultados">
      <h3 class="text-sm font-semibold text-[var(--color-text-primary)]">Resultados</h3>
      <div class="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4" role="group" aria-label="Filtrar clientes por resultado">
        @for (figure of figures(); track figure.label) {
          <button
            type="button"
            data-testid="campaign-figure"
            class="rounded-2xl border p-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)]"
            [class]="
              result() === figure.result
                ? 'border-primary bg-primary/10'
                : 'border-[var(--color-border)] bg-surface hover:border-primary'
            "
            [attr.aria-pressed]="result() === figure.result"
            (click)="pick(figure.result)"
          >
            <span class="block text-xs text-[var(--color-text-secondary)]">{{ figure.label }}</span>
            <span class="text-xl font-semibold" [class]="figure.bad ? 'text-[var(--color-error)]' : 'text-[var(--color-text-primary)]'">
              {{ figure.value }}
            </span>
            @if (figure.rate) {
              <span class="ml-1 text-xs text-[var(--color-text-secondary)]">{{ figure.rate }}</span>
            }
          </button>
        }
      </div>

      <div class="flex flex-col gap-1 text-xs text-[var(--color-text-secondary)]">
        @if (campaign().channel === 'loyalty_card') {
          <p data-testid="campaign-return-rule">
            «Volvieron» cuenta a quienes compraron con su tarjeta en los 7 días siguientes a recibir el beneficio. Si
            recibieron dos campañas, cuenta para la última.
          </p>
        } @else if (campaign().channel === 'sms') {
          <p data-testid="campaign-sms-limits">
            Los SMS no informan si fueron leídos, y Vendix no recibe las respuestas por SMS: no se sabe quién contestó.
          </p>
        } @else {
          <p data-testid="campaign-reply-rule">
            «Contestaron» cuenta a quienes escribieron por este mismo canal dentro de los 7 días siguientes a recibirla. Si
            recibieron dos campañas, cuenta para la última. Pedir la baja («BAJA», «PARAR», «SALIR», «STOP») no cuenta como respuesta{{
              campaign().channel === 'email' ? ', ni los correos automáticos como «fuera de la oficina»' : ''
            }}.
          </p>
        }
        @if (campaign().channel === 'email') {
          <p>Las aperturas son aproximadas: algunos programas de correo bloquean las imágenes y no se cuentan.</p>
        }
      </div>

      @if (campaign().metrics.failures?.length) {
        <div class="text-sm text-[var(--color-text-secondary)]">
          <p class="mb-1 font-medium text-[var(--color-text-primary)]">Por qué fallaron</p>
          <ul class="flex flex-col gap-0.5" role="list">
            @for (reason of campaign().metrics.failures; track reason.reason) {
              <li><strong>{{ reason.count }}</strong> · {{ reason.reason }}</li>
            }
          </ul>
        </div>
      }

      <div class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <h3 class="text-sm font-semibold text-[var(--color-text-primary)]" aria-live="polite">
          {{ listTitle() }}
        </h3>
        <app-inputsearch
          class="w-full sm:max-w-xs"
          placeholder="Buscar cliente..."
          ariaLabel="Buscar cliente de este envío"
          (searchChange)="setSearch($event)"
        ></app-inputsearch>
      </div>

      @if (error()) {
        <div class="flex flex-wrap items-center gap-3">
          <p class="text-sm text-[var(--color-error)]" role="alert">{{ error() }}</p>
          <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
        </div>
      } @else if (loading() && !rows().length) {
        <div class="flex justify-center py-6"><app-spinner></app-spinner></div>
      } @else if (!rows().length) {
        <p class="text-sm text-[var(--color-text-secondary)]">
          {{ search() || result() ? 'Ningún cliente con este filtro.' : 'Sin destinatarios.' }}
        </p>
      } @else {
        <ul class="flex flex-col divide-y divide-[var(--color-border)]" role="list">
          @for (row of rows(); track row.id) {
            <li class="flex flex-col gap-1.5 py-3 text-sm" data-testid="campaign-recipient">
              <div class="flex items-start justify-between gap-3">
                <div class="min-w-0">
                  <p class="break-words font-medium text-[var(--color-text-primary)]">
                    {{ row.customer ? name(row.customer) : 'Sin nombre' }}
                  </p>
                  <p class="break-all text-xs text-[var(--color-text-secondary)]">{{ row.address }}</p>
                </div>
                <div class="flex shrink-0 flex-col items-end gap-1">
                  <app-badge [variant]="status(row).variant">{{ status(row).label }}</app-badge>
                  @if (time(row); as when) {
                    <span class="text-xs text-[var(--color-text-secondary)]">{{ when }}</span>
                  }
                </div>
              </div>
              @if (row.failure_reason || row.error_code) {
                <p class="text-xs text-[var(--color-error)]">{{ row.failure_reason || row.error_code }}</p>
              }
              @if (row.notice_note) {
                <p class="text-xs text-[var(--color-text-secondary)]" data-testid="campaign-notice-note">{{ row.notice_note }}</p>
              }
              @if (row.replied_at) {
                <p class="rounded-xl bg-[var(--color-surface-muted)] px-3 py-2 text-xs text-[var(--color-text-secondary)]" data-testid="campaign-reply">
                  <strong class="text-[var(--color-text-primary)]">{{ copy().reply.badge }}</strong> · {{ dateTime(row.replied_at) }}
                  @if (row.reply_text) {
                    <span class="mt-0.5 block whitespace-pre-line break-words text-sm text-[var(--color-text-primary)]">{{ row.reply_text }}</span>
                  }
                </p>
              }
              @if (row.opted_out_at) {
                <p class="text-xs text-[var(--color-text-primary)]">
                  <strong>Se dio de baja</strong> · {{ dateTime(row.opted_out_at) }}
                </p>
              }
              <div class="flex flex-wrap items-center gap-x-4">
                <button type="button" [class]="linkClass" [attr.aria-expanded]="shown() === row.id" (click)="toggle(row.id)">
                  <app-icon name="eye" [size]="14"></app-icon>
                  {{ shown() === row.id ? 'Ocultar mensaje' : 'Ver mensaje' }}
                </button>
                @if (row.conversation_id) {
                  <a
                    [class]="linkClass"
                    routerLink="/admin/customers/inbox"
                    [queryParams]="campaign().channel === 'email' ? { c: row.conversation_id, m: row.id } : { c: row.conversation_id }"
                  >
                    <app-icon name="message-square" [size]="14"></app-icon>
                    {{ campaign().channel === 'email' ? 'Ver correo y chat' : 'Abrir chat' }}
                  </a>
                }
                @if (row.customer) {
                  <a [class]="linkClass" [routerLink]="['/admin/customers', row.customer.id]">
                    <app-icon name="user" [size]="14"></app-icon>
                    Ver ficha
                  </a>
                }
              </div>
              @if (shown() === row.id) {
                <app-crm-campaign-content [campaign]="campaign()" [sent]="row"></app-crm-campaign-content>
              }
            </li>
          }
        </ul>
        @if (totalPages() > 1) {
          <div class="flex justify-center">
            <app-pagination
              [currentPage]="page()"
              [totalPages]="totalPages()"
              [total]="total()"
              [limit]="limit"
              infoStyle="page"
              (pageChange)="page.set($event)"
            ></app-pagination>
          </div>
        }
      }
    </section>
  `,
})
export class CampaignResultsComponent {
  private readonly api = inject(CrmSegmentsService);

  readonly campaign = input.required<CrmCampaignDetail>();

  protected readonly linkClass =
    'inline-flex min-h-11 items-center gap-1 rounded text-xs font-semibold text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)] sm:min-h-8';
  protected readonly dateTime = formatDateTime;
  protected readonly name = customerName;

  protected readonly limit = initialPageSize(25);
  protected readonly result = signal<CampaignResult | null>(null);
  protected readonly search = signal('');
  protected readonly page = signal(1);
  protected readonly rows = signal<CampaignRecipient[]>([]);
  protected readonly total = signal(0);
  protected readonly totalPages = signal(1);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  /** Recipient whose message is open. */
  protected readonly shown = signal<number | null>(null);

  protected readonly copy = computed(() => CAMPAIGN_CHANNEL_COPY[this.campaign().channel]);

  protected readonly figures = computed<Figure[]>(() => {
    const { metrics, recipients_total } = this.campaign();
    const rate = (value: number) =>
      metrics.sent > 0 && value > 0 ? `${Math.round((value / metrics.sent) * 100)} %` : undefined;
    const copy = this.copy();
    const replied = metrics.replied ?? 0;
    const rows: Figure[] = [
      { result: null, label: 'Destinatarios', value: recipients_total },
      { result: 'sent', label: copy.sent.figure, value: metrics.sent },
      { result: 'delivered', label: 'Entregados', value: metrics.delivered, rate: rate(metrics.delivered) },
      {
        result: 'read',
        label: copy.read.figure,
        value: metrics.read,
        rate: rate(metrics.read),
      },
      { result: 'replied', label: copy.reply.figure, value: replied, rate: rate(replied) },
      { result: 'failed', label: 'Fallidos', value: metrics.failed, bad: metrics.failed > 0 },
      { result: 'pending', label: 'En proceso', value: metrics.queued },
      { result: 'opted_out', label: 'Se dieron de baja', value: metrics.opted_out },
    ];
    return rows.filter(
      (row) =>
        // «En proceso» goes away when it ends, unless the person is looking at it.
        (row.result !== 'pending' || row.value > 0 || this.result() === 'pending') &&
        // On the card, being there is all there is: one figure says it.
        (row.result !== 'delivered' || copy.arrivals || row.value > 0) &&
        // An SMS tells neither reads nor answers: a 0 would read as a real figure.
        (row.result !== 'read' || copy.reads || row.value > 0) &&
        (row.result !== 'replied' || copy.replies || row.value > 0),
    );
  });

  protected readonly listTitle = computed(() => {
    const figure = this.figures().find((row) => row.result === this.result());
    return `${this.result() === null ? 'Clientes' : (figure?.label ?? 'Clientes')} (${this.total()})`;
  });

  private seq = 0;

  constructor() {
    effect(() => {
      this.campaign();
      this.result();
      this.search();
      this.page();
      untracked(() => void this.load());
    });
    inject(DestroyRef).onDestroy(() => (this.seq += 1));
  }

  protected pick(result: CampaignResult | null): void {
    // A second touch on the same figure takes the filter off.
    this.result.set(this.result() === result ? null : result);
    this.page.set(1);
    this.shown.set(null);
  }

  protected setSearch(value: string): void {
    this.search.set((value ?? '').trim());
    this.page.set(1);
  }

  protected toggle(id: number): void {
    this.shown.set(this.shown() === id ? null : id);
  }

  protected status(row: CampaignRecipient) {
    // An unknown state never breaks the list: it reads as its raw value.
    const meta = CAMPAIGN_RECIPIENT_META[row.status] ?? { label: row.status, variant: 'neutral' as const };
    if (row.status === 'read') return { ...meta, label: this.copy().read.badge };
    return row.status === 'sent' ? { ...meta, label: this.copy().sent.badge } : meta;
  }

  /** When it reached the state it shows. */
  protected time(row: CampaignRecipient): string {
    const at =
      row.status === 'failed' || row.status === 'bounced'
        ? row.failed_at
        : row.status === 'read'
          ? row.read_at
          : row.status === 'delivered'
            ? row.delivered_at
            : row.sent_at;
    return formatDateTime(at ?? row.sent_at);
  }

  async load(): Promise<void> {
    const seq = ++this.seq;
    const result = this.result();
    this.loading.set(true);
    try {
      const found = await firstValueFrom(
        this.api.campaignRecipients(this.campaign().id, {
          page: this.page(),
          limit: this.limit,
          ...(result ? { result } : {}),
          ...(this.search() ? { search: this.search() } : {}),
        }),
      );
      if (seq !== this.seq) return;
      this.rows.set(found.data);
      this.total.set(found.total);
      this.totalPages.set(found.totalPages);
      this.error.set(null);
      // The list got shorter while it was open: never an empty last page.
      if (!found.data.length && this.page() > 1) this.page.set(1);
    } catch (error) {
      if (seq !== this.seq) return;
      this.rows.set([]);
      this.error.set(parseApiError(error).userMessage);
    } finally {
      if (seq === this.seq) this.loading.set(false);
    }
  }
}
