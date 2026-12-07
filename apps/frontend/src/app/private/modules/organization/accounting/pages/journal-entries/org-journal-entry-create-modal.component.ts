import { Component, DestroyRef, computed, effect, inject, input, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, catchError, debounceTime, map, of, switchMap } from 'rxjs';

import {
  AlertBannerComponent,
  ButtonComponent,
  ModalComponent,
} from '../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { toLocalDateString } from '../../../../../../shared/utils/date.util';
import { toApiErrorView } from '../../../../../../core/utils/api-error-view';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { OrganizationStoresService } from '../../../stores/services/organization-stores.service';
import {
  ChartAccountRow,
  FiscalPeriodRow,
  JournalEntryRow,
  OrgAccountingService,
  OrgSourceDocumentOption,
} from '../../services/org-accounting.service';
import { OrgEstablishmentSelection } from '../../../shared/components/org-fiscal-scope-selector.component';

interface DraftLine {
  account_id: number | null;
  debit: number;
  credit: number;
}

const emptyLine = (): DraftLine => ({ account_id: null, debit: 0, credit: 0 });

/**
 * ORG_ADMIN — «Nuevo asiento» (F9-R4). The organization picks the
 * establishment: a store of the organization, or «Sin establecimiento
 * (organización)» (only under fiscal_scope ORGANIZATION). The entry is saved
 * as a draft, like the store's manual entries.
 */
@Component({
  selector: 'vendix-org-journal-entry-create-modal',
  standalone: true,
  imports: [ModalComponent, ButtonComponent, AlertBannerComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="close()"
      size="lg"
      title="Nuevo asiento"
      subtitle="Asiento manual de la organización"
    >
      <div class="space-y-3 max-h-[70vh] overflow-y-auto px-1">
        <div class="grid grid-cols-1 gap-3 md:grid-cols-3">
          <label class="flex flex-col gap-1 text-xs text-text-secondary">
            Establecimiento *
            <select
              class="min-h-11 rounded-md border border-border bg-background px-3 py-2 text-sm text-text-primary"
              data-testid="entry-establishment"
              [value]="establishment() ?? ''"
              (change)="onEstablishment($event)"
            >
              <option value="">Elige el establecimiento</option>
              @if (offersNoEstablishment()) {
                <option value="none">Sin establecimiento (organización)</option>
              }
              @for (store of stores(); track store.id) {
                <option [value]="store.id">{{ store.name }}</option>
              }
            </select>
          </label>
          <label class="flex flex-col gap-1 text-xs text-text-secondary">
            Periodo *
            <select
              class="min-h-11 rounded-md border border-border bg-background px-3 py-2 text-sm text-text-primary"
              data-testid="entry-period"
              [value]="periodId() ?? ''"
              (change)="periodId.set(toId($event))"
            >
              <option value="">Elige el periodo</option>
              @for (period of periods(); track period.id) {
                <option [value]="period.id">{{ period.name }}</option>
              }
            </select>
          </label>
          <label class="flex flex-col gap-1 text-xs text-text-secondary">
            Fecha *
            <input
              type="date"
              class="min-h-11 rounded-md border border-border bg-background px-3 py-2 text-sm text-text-primary"
              data-testid="entry-date"
              [value]="entryDate()"
              (change)="entryDate.set(text($event))"
            />
          </label>
        </div>
        <!-- QUI-1112 (FQ7): origen solo de documentos existentes; sin documento es una «Nota de contabilidad» -->
        <div class="grid grid-cols-1 gap-3 md:grid-cols-3" data-testid="entry-source-picker">
          <label class="flex flex-col gap-1 text-xs text-text-secondary">
            Documento origen
            <select
              class="min-h-11 rounded-md border border-border bg-background px-3 py-2 text-sm text-text-primary"
              data-testid="entry-source-type"
              [value]="sourceType() ?? ''"
              (change)="onSourceType(text($event))"
            >
              <option value="">Nota de contabilidad (sin documento)</option>
              @for (type of sourceTypes(); track type.value) {
                <option [value]="type.value">{{ type.label }}</option>
              }
            </select>
          </label>
          @if (sourceType()) {
            <label class="flex flex-col gap-1 text-xs text-text-secondary">
              Buscar documento
              <input
                type="search"
                maxlength="100"
                class="min-h-11 rounded-md border border-border bg-background px-3 py-2 text-sm text-text-primary"
                placeholder="Número, tercero o fecha…"
                data-testid="entry-source-search"
                (input)="sourceSearch$.next(text($event))"
              />
            </label>
            <label class="flex flex-col gap-1 text-xs text-text-secondary">
              Documento *
              <select
                class="min-h-11 rounded-md border border-border bg-background px-3 py-2 text-sm text-text-primary"
                data-testid="entry-source-document"
                [value]="sourceDocumentId() ?? ''"
                (change)="onSourceDocument($event)"
              >
                <option value="">
                  {{ sourceDocuments().length ? 'Elige un documento de la lista' : 'Sin documentos que coincidan' }}
                </option>
                @for (doc of sourceDocuments(); track doc.document_id) {
                  <option [value]="doc.document_id">{{ docLabel(doc) }}</option>
                }
              </select>
            </label>
          }
        </div>
        @if (sourceType() && !sourceDocumentId()) {
          <p class="text-xs text-text-secondary">
            Solo puedes elegir un documento existente. Si no eliges ninguno, el asiento queda como «Nota de contabilidad» y el concepto es obligatorio.
          </p>
        }

        <label class="flex flex-col gap-1 text-xs text-text-secondary">
          {{ sourceDocumentId() ? 'Concepto' : 'Concepto de la nota de contabilidad *' }}
          <input
            type="text"
            maxlength="500"
            class="min-h-11 rounded-md border border-border bg-background px-3 py-2 text-sm text-text-primary"
            data-testid="entry-description"
            placeholder="Ej. Ajuste de caja de enero"
            [value]="description()"
            (input)="description.set(text($event))"
          />
          @if (!sourceDocumentId()) {
            <span class="text-[11px]">Explica el ajuste, saldo inicial o cierre que registra este asiento.</span>
          }
        </label>

        <div class="space-y-2">
          @for (line of lines(); track $index; let i = $index) {
            <div class="grid grid-cols-12 items-end gap-2" [attr.data-testid]="'entry-line-' + i">
              <label class="col-span-12 flex flex-col gap-1 text-xs text-text-secondary md:col-span-6">
                Cuenta
                <select
                  class="min-h-11 rounded-md border border-border bg-background px-3 py-2 text-sm text-text-primary"
                  [value]="line.account_id ?? ''"
                  (change)="setLine(i, { account_id: toId($event) })"
                >
                  <option value="">Elige la cuenta</option>
                  @for (account of accounts(); track account.id) {
                    <option [value]="account.id">{{ account.code }} · {{ account.name }}</option>
                  }
                </select>
              </label>
              <label class="col-span-5 flex flex-col gap-1 text-xs text-text-secondary md:col-span-2">
                Débito
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  class="min-h-11 rounded-md border border-border bg-background px-3 py-2 text-sm text-right"
                  [value]="line.debit || ''"
                  (input)="setLine(i, { debit: amount($event), credit: 0 })"
                />
              </label>
              <label class="col-span-5 flex flex-col gap-1 text-xs text-text-secondary md:col-span-2">
                Crédito
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  class="min-h-11 rounded-md border border-border bg-background px-3 py-2 text-sm text-right"
                  [value]="line.credit || ''"
                  (input)="setLine(i, { credit: amount($event), debit: 0 })"
                />
              </label>
              <div class="col-span-2 flex justify-end">
                <app-button
                  variant="outline"
                  size="sm"
                  [disabled]="lines().length <= 2"
                  (clicked)="removeLine(i)"
                >
                  Quitar
                </app-button>
              </div>
            </div>
          }
          <app-button variant="outline" size="sm" (clicked)="addLine()">Agregar línea</app-button>
        </div>

        <p class="text-sm" [class.text-red-600]="!balanced()" data-testid="entry-totals">
          Débitos {{ money(totalDebit()) }} · Créditos {{ money(totalCredit()) }}
          @if (!balanced()) { — el asiento no cuadra }
        </p>

        @if (errorMessage(); as msg) {
          <app-alert-banner variant="danger" heading="No se pudo crear el asiento">{{ msg }}</app-alert-banner>
        }
      </div>

      <div slot="footer">
        <div class="flex items-center justify-end gap-3 p-3 border-t border-border">
          <app-button variant="outline" (clicked)="close()">Cancelar</app-button>
          <app-button
            variant="primary"
            data-testid="entry-submit"
            [loading]="saving()"
            [disabled]="!canSubmit() || saving()"
            (clicked)="submit()"
          >
            Crear asiento
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class OrgJournalEntryCreateModalComponent {
  private readonly service = inject(OrgAccountingService);
  private readonly storesService = inject(OrganizationStoresService);
  private readonly auth = inject(AuthFacade);
  private readonly currency = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = input(false);
  /** Establishment preselected from the panel selector. */
  readonly initialEstablishment = input<OrgEstablishmentSelection>(null);
  readonly isOpenChange = output<boolean>();
  readonly created = output<JournalEntryRow>();

  readonly stores = signal<Array<{ id: number; name: string }>>([]);
  readonly periods = signal<FiscalPeriodRow[]>([]);
  readonly accounts = signal<ChartAccountRow[]>([]);
  readonly establishment = signal<number | 'none' | null>(null);
  readonly periodId = signal<number | null>(null);
  readonly entryDate = signal(toLocalDateString(new Date()));
  readonly description = signal('');
  readonly lines = signal<DraftLine[]>([emptyLine(), emptyLine()]);
  readonly saving = signal(false);
  readonly errorMessage = signal<string | null>(null);
  /** QUI-1112: origin picked from existing documents only (never free text). */
  readonly sourceTypes = signal<Array<{ value: string; label: string }>>([]);
  readonly sourceType = signal<string | null>(null);
  readonly sourceDocuments = signal<OrgSourceDocumentOption[]>([]);
  readonly sourceDocumentId = signal<number | null>(null);
  readonly sourceSearch$ = new Subject<string>();
  /** Without a source document the entry is a «Nota de contabilidad»: concept required. */
  readonly conceptMissing = computed(
    () => this.sourceDocumentId() === null && !this.description().trim(),
  );

  /** «Sin establecimiento» only exists under fiscal_scope ORGANIZATION. */
  readonly offersNoEstablishment = computed(() => this.auth.fiscalScope() !== 'STORE');
  readonly totalDebit = computed(() => this.round(this.lines().reduce((s, l) => s + l.debit, 0)));
  readonly totalCredit = computed(() => this.round(this.lines().reduce((s, l) => s + l.credit, 0)));
  readonly balanced = computed(
    () => this.totalDebit() > 0 && this.totalDebit() === this.totalCredit(),
  );
  readonly canSubmit = computed(
    () =>
      this.establishment() !== null &&
      this.periodId() !== null &&
      !!this.entryDate() &&
      this.balanced() &&
      !this.conceptMissing() &&
      this.lines().every((l) => l.account_id !== null && (l.debit > 0) !== (l.credit > 0)),
  );

  constructor() {
    this.currency.loadCurrency();
    effect(() => {
      if (!this.isOpen()) return;
      const initial = this.initialEstablishment();
      this.establishment.set(
        initial === 'none' && !this.offersNoEstablishment() ? null : initial,
      );
      this.errorMessage.set(null);
      this.loadStores();
      this.loadSourceTypes();
    });
    this.sourceSearch$
      .pipe(
        debounceTime(250),
        switchMap((search) => {
          const document_type = this.sourceType();
          if (!document_type) return of([] as OrgSourceDocumentOption[]);
          return this.service.searchSourceDocuments({ document_type, search }).pipe(
            map((res) => res?.data ?? []),
            catchError(() => of([] as OrgSourceDocumentOption[])),
          );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((docs) => {
        this.sourceDocuments.set(docs);
        // A document that left the list can no longer be the origin.
        if (!docs.some((d) => d.document_id === this.sourceDocumentId())) {
          this.sourceDocumentId.set(null);
        }
      });
    // Periods and accounts of the establishment's books.
    effect(() => {
      if (!this.isOpen()) return;
      const est = this.establishment();
      this.loadBooks(typeof est === 'number' ? est : null);
    });
  }

  onEstablishment(event: Event): void {
    const raw = (event.target as HTMLSelectElement).value;
    if (raw === 'none') {
      this.establishment.set(this.offersNoEstablishment() ? 'none' : null);
      return;
    }
    this.establishment.set(this.toId(event));
  }

  onSourceType(value: string): void {
    this.sourceType.set(value || null);
    this.sourceDocumentId.set(null);
    this.sourceDocuments.set([]);
    if (value) this.sourceSearch$.next('');
  }

  onSourceDocument(event: Event): void {
    // Only values of the list: the select never accepts free text.
    const id = this.toId(event);
    this.sourceDocumentId.set(
      id !== null && this.sourceDocuments().some((d) => d.document_id === id) ? id : null,
    );
  }

  docLabel(doc: OrgSourceDocumentOption): string {
    const extra = [doc.third_party_name, doc.document_date?.slice(0, 10)]
      .filter(Boolean)
      .join(' · ');
    return extra ? `${doc.display} — ${extra}` : doc.display;
  }

  setLine(index: number, patch: Partial<DraftLine>): void {
    this.lines.update((lines) => lines.map((l, i) => (i === index ? { ...l, ...patch } : l)));
  }

  addLine(): void {
    this.lines.update((lines) => [...lines, emptyLine()]);
  }

  removeLine(index: number): void {
    this.lines.update((lines) => (lines.length <= 2 ? lines : lines.filter((_, i) => i !== index)));
  }

  submit(): void {
    if (!this.canSubmit()) return;
    const est = this.establishment();
    this.saving.set(true);
    this.errorMessage.set(null);
    this.service
      .createJournalEntry({
        fiscal_period_id: this.periodId()!,
        entry_date: this.entryDate(),
        description: this.description().trim() || undefined,
        store_id: est === 'none' ? null : (est as number),
        ...(this.sourceType() && this.sourceDocumentId() !== null
          ? {
              source_document_type: this.sourceType()!,
              source_document_id: this.sourceDocumentId()!,
            }
          : {}),
        lines: this.lines().map((l) => ({
          account_id: l.account_id!,
          debit_amount: l.debit,
          credit_amount: l.credit,
        })),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.saving.set(false);
          this.reset();
          this.created.emit(res.data);
          this.isOpenChange.emit(false);
        },
        error: (err) => {
          this.saving.set(false);
          this.errorMessage.set(toApiErrorView(err, 'No se pudo crear el asiento.').message);
        },
      });
  }

  close(): void {
    this.reset();
    this.isOpenChange.emit(false);
  }

  money(value: number): string {
    return this.currency.format(value);
  }

  toId(event: Event): number | null {
    const id = Number((event.target as HTMLSelectElement).value);
    return Number.isFinite(id) && id > 0 ? id : null;
  }

  text(event: Event): string {
    return (event.target as HTMLInputElement).value;
  }

  amount(event: Event): number {
    const value = Number((event.target as HTMLInputElement).value);
    return Number.isFinite(value) && value > 0 ? this.round(value) : 0;
  }

  private round(value: number): number {
    return Math.round(value * 100) / 100;
  }

  private reset(): void {
    this.lines.set([emptyLine(), emptyLine()]);
    this.description.set('');
    this.errorMessage.set(null);
    this.sourceType.set(null);
    this.sourceDocumentId.set(null);
    this.sourceDocuments.set([]);
  }

  private loadSourceTypes(): void {
    if (this.sourceTypes().length) return;
    this.service
      .getSourceDocumentTypes()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.sourceTypes.set(res?.data ?? []),
        error: () => this.sourceTypes.set([]),
      });
  }

  private loadStores(): void {
    this.storesService
      .getStores({ limit: 200 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) =>
          this.stores.set(
            ((res?.data ?? []) as unknown as Array<{ id: number; name: string }>).map((s) => ({
              id: s.id,
              name: s.name,
            })),
          ),
        error: () => this.stores.set([]),
      });
  }

  private loadBooks(store_id: number | null): void {
    // Under fiscal_scope STORE the books are the store's; under ORGANIZATION
    // they are the entity's whatever the establishment.
    const query =
      store_id && this.auth.fiscalScope() === 'STORE' ? { store_id } : {};
    if (this.auth.fiscalScope() === 'STORE' && !store_id) {
      this.periods.set([]);
      this.accounts.set([]);
      return;
    }
    this.service
      .getFiscalPeriods(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const open = (res?.data ?? []).filter((p) => p.status === 'open');
          this.periods.set(open);
          if (!open.some((p) => p.id === this.periodId())) {
            this.periodId.set(open[0]?.id ?? null);
          }
        },
        error: () => this.periods.set([]),
      });
    this.service
      .getChartOfAccounts(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) =>
          this.accounts.set((res?.data ?? []).filter((a) => a.accepts_entries !== false)),
        error: () => this.accounts.set([]),
      });
  }
}
