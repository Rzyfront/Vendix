import { Component, inject, signal, computed } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

import { environment } from '../../../../../../../../environments/environment';
import {
  ButtonComponent,
  CardComponent,
  IconComponent,
} from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { formatDateOnlyUTC } from '../../../../../../../shared/utils/date.util';
import { AuxiliaryLedgerReport } from '../../../interfaces/accounting.interface';
import { EntrySourceLinkComponent } from '../../journal-entries/entry-source-link/entry-source-link.component';
import { ThirdPartyPickerComponent } from '../../shared/third-party-picker/third-party-picker.component';
import {
  ACCOUNTING_FILTER_LABELS,
  AUXILIARY_LEDGER_LABELS,
} from '../../shared/accounting-filter.labels';

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
}

/**
 * FT2 · RT4.1: libro auxiliar (art. 48-55 C.Co) por cuenta (con subcuentas) y
 * por tercero (NIT o nombre, nunca id), combinables. Por cuenta muestra saldo
 * inicial, cada movimiento con su documento origen enlazado y saldo final
 * según su naturaleza. Lee GET /store/accounting/reports/auxiliary-ledger.
 */
@Component({
  selector: 'vendix-subsidiary-ledger',
  standalone: true,
  imports: [ButtonComponent, CardComponent, IconComponent, EntrySourceLinkComponent, ThirdPartyPickerComponent],
  template: `
    <div class="w-full">
      <app-card [responsive]="true" [padding]="false" customClasses="md:min-h-[400px]">
        <div
          class="sticky top-0 z-10 bg-background px-2 py-1.5 -mt-[5px]
                 md:mt-0 md:static md:bg-transparent md:px-4 md:py-4 md:border-b md:border-border"
        >
          <div class="flex flex-col gap-3">
            <div class="flex items-center justify-between">
              <h2 class="text-[13px] font-bold text-gray-600 tracking-wide md:text-lg md:font-semibold md:text-text-primary">
                {{ labels.title }}
              </h2>
              <app-button variant="outline" size="sm" [disabled]="!canQuery()" (clicked)="loadReport()">
                <app-icon name="refresh-cw" [size]="14" slot="icon"></app-icon>
              </app-button>
            </div>
            <p class="text-xs text-text-secondary">{{ labels.hint }}</p>

            <div class="grid grid-cols-1 gap-2 md:grid-cols-5 md:items-end">
              <label class="flex flex-col text-xs text-text-secondary">
                {{ filterLabels.account }}
                <input
                  type="text"
                  inputmode="numeric"
                  class="mt-1 w-full rounded-lg border border-border px-3 py-2 text-sm"
                  data-testid="ledger-account"
                  [placeholder]="filterLabels.account_placeholder"
                  [value]="accountCode()"
                  (input)="accountCode.set($any($event.target).value)"
                />
              </label>
              <div class="md:col-span-2">
                <vendix-third-party-picker
                  scope="store"
                  [value]="thirdParty()"
                  (valueChange)="thirdParty.set($event)"
                  (picked)="thirdPartyLabel.set($event?.display ?? null)"
                ></vendix-third-party-picker>
              </div>
              <label class="flex flex-col text-xs text-text-secondary">
                {{ filterLabels.date_from }}
                <input
                  type="date"
                  class="mt-1 w-full rounded-lg border border-border px-3 py-2 text-sm"
                  [value]="dateFrom() ?? ''"
                  (input)="dateFrom.set($any($event.target).value || null)"
                />
              </label>
              <label class="flex flex-col text-xs text-text-secondary">
                {{ filterLabels.date_to }}
                <input
                  type="date"
                  class="mt-1 w-full rounded-lg border border-border px-3 py-2 text-sm"
                  [value]="dateTo() ?? ''"
                  (input)="dateTo.set($any($event.target).value || null)"
                />
              </label>
            </div>
            <div class="flex justify-end">
              <app-button
                variant="primary"
                size="sm"
                data-testid="ledger-query"
                [disabled]="!canQuery()"
                (clicked)="loadReport()"
              >
                {{ labels.query }}
              </app-button>
            </div>
          </div>
        </div>

        <div class="relative p-2 md:p-4">
          @if (loading()) {
            <div class="absolute inset-0 z-10 flex items-center justify-center bg-[color-mix(in_srgb,var(--color-surface)_50%,transparent)]">
              <div class="h-8 w-8 animate-spin rounded-full border-b-2 border-[var(--color-primary)]"></div>
            </div>
          }

          @if (errorMessage(); as err) {
            <div class="flex flex-col items-center justify-center py-10 text-error">
              <app-icon name="alert-triangle" [size]="32"></app-icon>
              <p class="mt-2 text-sm">{{ err }}</p>
            </div>
          } @else if (report(); as r) {
            <div class="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-sm text-gray-600" data-testid="ledger-heading">
              @if (r.account) {
                <span>Cuenta: <span class="font-mono font-bold">{{ r.account.code }}</span> — {{ r.account.name }}</span>
              }
              @if (r.third_party) {
                <span>{{ filterLabels.third_party }}: <span class="font-bold">{{ thirdPartyLabel() ?? r.third_party.display }}</span></span>
              }
            </div>

            @if (r.lines_truncated) {
              <div class="mb-3 rounded-lg border border-warning bg-warning-light px-3 py-2 text-xs" data-testid="ledger-truncated">
                {{ truncatedMessage() }}
              </div>
            }

            @if (r.accounts.length === 0) {
              <div class="flex flex-col items-center justify-center py-16 text-text-secondary">
                <app-icon name="book-open" [size]="48"></app-icon>
                <p class="mt-4">{{ labels.empty }}</p>
              </div>
            }

            <div class="space-y-4">
              @for (section of r.accounts; track section.account_code) {
                <div
                  class="overflow-hidden rounded-xl border border-border bg-[var(--color-surface)] shadow-[0_2px_8px_rgba(0,0,0,0.07)]"
                  data-testid="ledger-account-section"
                >
                  <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-[var(--color-surface-secondary)] px-4 py-3">
                    <div class="flex items-center gap-2">
                      <span class="font-mono text-sm text-text-secondary">{{ section.account_code }}</span>
                      <span class="text-sm font-bold text-text-primary">{{ section.account_name }}</span>
                      <span class="rounded bg-[var(--color-primary-light)] px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-[var(--color-primary)]">
                        {{ labels.nature }}: {{ section.nature_label }}
                      </span>
                    </div>
                    <span class="text-sm">
                      {{ labels.opening_balance }}:
                      <span class="font-mono font-bold" data-testid="ledger-opening">{{ money(section.opening_balance) }}</span>
                    </span>
                  </div>

                  <div class="overflow-x-auto">
                    <table class="w-full text-xs md:text-sm">
                      <thead class="text-left text-text-secondary">
                        <tr>
                          <th class="px-3 py-2">{{ labels.columns.date }}</th>
                          <th class="px-3 py-2">{{ labels.columns.entry }}</th>
                          <th class="px-3 py-2">{{ labels.columns.source }}</th>
                          <th class="px-3 py-2">{{ labels.columns.third_party }}</th>
                          <th class="px-3 py-2">{{ labels.columns.store }}</th>
                          <th class="px-3 py-2">{{ labels.columns.description }}</th>
                          <th class="px-3 py-2 text-right">{{ labels.columns.debit }}</th>
                          <th class="px-3 py-2 text-right">{{ labels.columns.credit }}</th>
                          <th class="px-3 py-2 text-right">{{ labels.columns.balance }}</th>
                        </tr>
                      </thead>
                      <tbody>
                        @for (line of section.lines; track $index) {
                          <tr class="border-t border-border">
                            <td class="px-3 py-2 whitespace-nowrap">{{ date(line.entry_date) }}</td>
                            <td class="px-3 py-2 font-mono">{{ line.entry_number }}</td>
                            <td class="px-3 py-2"><vendix-entry-source-link [source]="line.source" /></td>
                            <td class="px-3 py-2">{{ line.third_party_display || '—' }}</td>
                            <td class="px-3 py-2">{{ line.store_name || '—' }}</td>
                            <td class="px-3 py-2">{{ line.line_description || line.entry_description || '—' }}</td>
                            <td class="px-3 py-2 text-right font-mono">{{ line.debit_amount > 0 ? money(line.debit_amount) : '—' }}</td>
                            <td class="px-3 py-2 text-right font-mono">{{ line.credit_amount > 0 ? money(line.credit_amount) : '—' }}</td>
                            <td class="px-3 py-2 text-right font-mono">{{ money(line.running_balance) }}</td>
                          </tr>
                        } @empty {
                          <tr class="border-t border-border">
                            <td colspan="9" class="px-3 py-3 text-center text-text-secondary">{{ labels.empty }}</td>
                          </tr>
                        }
                      </tbody>
                      <tfoot class="border-t border-border font-semibold">
                        <tr>
                          <td colspan="6" class="px-3 py-2 text-right">{{ labels.closing_balance }}</td>
                          <td class="px-3 py-2 text-right font-mono">{{ money(section.total_debit) }}</td>
                          <td class="px-3 py-2 text-right font-mono">{{ money(section.total_credit) }}</td>
                          <td class="px-3 py-2 text-right font-mono" data-testid="ledger-closing">{{ money(section.closing_balance) }}</td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </div>
              }
            </div>

            @if (r.accounts.length > 1) {
              <div class="mt-3 flex flex-wrap justify-end gap-4 font-mono text-sm" data-testid="ledger-totals">
                <span>{{ labels.opening_balance }}: {{ money(r.totals.opening_balance) }}</span>
                <span>{{ labels.total_debit }}: {{ money(r.totals.total_debit) }}</span>
                <span>{{ labels.total_credit }}: {{ money(r.totals.total_credit) }}</span>
                <span class="font-bold">{{ labels.closing_balance }}: {{ money(r.totals.closing_balance) }}</span>
              </div>
            }
          } @else {
            <div class="flex flex-col items-center justify-center py-16 text-text-secondary">
              <app-icon name="book-open" [size]="48"></app-icon>
              <p class="mt-4">{{ labels.start }}</p>
            </div>
          }
        </div>
      </app-card>
    </div>
  `,
})
export class SubsidiaryLedgerComponent {
  private readonly http = inject(HttpClient);
  private readonly currencyFormat = inject(CurrencyFormatService);

  protected readonly labels = AUXILIARY_LEDGER_LABELS;
  protected readonly filterLabels = ACCOUNTING_FILTER_LABELS;

  readonly accountCode = signal('');
  /** NIT (o nombre) del tercero elegido en el buscador; nunca un id. */
  readonly thirdParty = signal<string | null>(null);
  readonly thirdPartyLabel = signal<string | null>(null);
  readonly dateFrom = signal<string | null>(null);
  readonly dateTo = signal<string | null>(null);

  readonly loading = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly report = signal<AuxiliaryLedgerReport | null>(null);

  readonly canQuery = computed(() => this.accountCode().trim().length > 0 || !!this.thirdParty());
  readonly truncatedMessage = computed(() =>
    this.labels.truncated(String(this.report()?.line_limit ?? '').replace(/\B(?=(\d{3})+(?!\d))/g, '.')),
  );

  money(value: number): string {
    return this.currencyFormat.format(Number(value) || 0);
  }

  date(value: string | null): string {
    return value ? formatDateOnlyUTC(value) : '—';
  }

  async loadReport(): Promise<void> {
    if (!this.canQuery()) return;
    this.loading.set(true);
    this.errorMessage.set(null);

    let params = new HttpParams();
    const account = this.accountCode().trim();
    if (account) params = params.set('account_code', account);
    if (this.thirdParty()) params = params.set('third_party', this.thirdParty()!);
    if (this.dateFrom()) params = params.set('date_from', this.dateFrom()!);
    if (this.dateTo()) params = params.set('date_to', this.dateTo()!);

    try {
      const response = await firstValueFrom(
        this.http.get<ApiResponse<AuxiliaryLedgerReport>>(
          `${environment.apiUrl}/store/accounting/reports/auxiliary-ledger`,
          { params },
        ),
      );
      this.report.set(response.data);
    } catch (err: any) {
      this.report.set(null);
      this.errorMessage.set(err?.error?.message || this.labels.error);
    } finally {
      this.loading.set(false);
    }
  }
}

