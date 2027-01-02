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
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { AiReviewAckComponent } from '../../../../../../../shared/components/ai-review-ack/ai-review-ack.component';
import { AlertBannerComponent } from '../../../../../../../shared/components/alert-banner/alert-banner.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { importUndoUntil } from '../../../../../../../shared/constants/import-decisions';
import type { ImportDecisionView, ImportStockEntryStoreView, ImportStockEntryView, ImportTargetKey } from '../../../../../../../shared/constants/imports-contract';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { formatStoreDate } from '../../../../../../../shared/utils/date.util';
import { IMPORT_CONFIRM_COPY } from '../../constants/copy/apply';
import { IMPORT_TARGET_LABELS } from '../../constants/copy/common';
import { importShortDate } from '../../constants/copy/history';
import { IMPORT_REVIEW_COPY, importChoicesOn } from '../../constants/copy/review';
import { IMPORT_TARGET_ICONS } from '../../constants/import-target-icons';
import { importBlockedTables, importOnlyTarget, importReplacedRows, importReviewSummary, importTableStaysOut } from '../../pages/run/review/review-model';
import { ImportApplyApi } from '../../services/apply.api';
import { importInLoadOrder } from '../../state/import-run-screen';
import type { ImportReviewTable, ImportReviewView } from '../../services/review.api';
import { importOriginalNotices } from '../import-original-file/import-original-notices';

interface ConfirmLine {
  key: string;
  icon: string;
  css: string;
  text: string;
}

const STOCK_MOVEMENTS = ['initial_stock', 'stock_count', 'stock_adjustment'] as const;
type StockMovement = (typeof STOCK_MOVEMENTS)[number];

/** What changes the inventory or the accounting is told apart (§14.4). */
const WARNED_TARGETS: ReadonlySet<ImportTargetKey> = new Set([
  'inventory_adjustments',
  'org_inventory_adjustments',
  'inventory_batches',
  'opening_balances',
  'journal_entries',
  'chart_of_accounts',
  'receivables_opening',
  'payables_opening',
  'wallets_opening',
  'layaway_opening',
]);

/** Columns that make several rows one product with its variants. */
const VARIANT_FIELD = /^(parent_sku|variant_|attr_value_)/;

const isoDay = (value: unknown): string | null =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
/** «31/12/2026» */
const dayText = (iso: string): string => iso.split('-').reverse().join('/');

/**
 * «Confirmar» (ODD §14.4, §14.9, §18.4): the last look
 * before writing anything. It opens over «Revisar» with the same view, so its
 * figures are the ones on screen; the server only loads that revision.
 * Replacing records asks for its own box (§18.4.3): an empty cell clears data.
 */
@Component({
  selector: 'app-import-confirm-modal',
  standalone: true,
  imports: [AiReviewAckComponent, AlertBannerComponent, ButtonComponent, IconComponent, ModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="true"
      [title]="saveOnly() ? copy.saveTitle : title()"
      size="md"
      [fullScreenOnMobile]="!saveOnly()"
      [canClose]="canClose"
      (opened)="focusTitle()"
      (isOpenChange)="onOpenChange($event)"
    >
      <div class="flex flex-col gap-3 text-sm text-text-primary">
        @if (saveOnly()) {
          <p>{{ copy.saveText }}</p>
        } @else {
          @if (tally(); as text) {
            <p class="font-semibold" data-testid="tally">{{ text }}</p>
          }
          <ul class="flex flex-col gap-2" [attr.aria-label]="copy.linesLabel">
            @for (line of lines(); track line.key) {
              <li class="flex items-start gap-2" [attr.data-line]="line.key">
                <app-icon [name]="line.icon" [size]="16" [class]="'mt-0.5 shrink-0 ' + line.css" aria-hidden="true" />
                <span class="min-w-0">{{ line.text }}</span>
              </li>
            }
          </ul>
          @if (summary().replace > 0) {
            <div class="flex flex-col gap-1 rounded-xl border border-warning/25 p-3">
              <label class="flex min-h-8 cursor-pointer items-start gap-2">
                <input
                  #replaceBox
                  type="checkbox"
                  class="mt-1 accent-primary"
                  data-testid="accept-replace"
                  aria-required="true"
                  [checked]="acceptsReplace()"
                  [disabled]="sending()"
                  [attr.aria-invalid]="replaceMissing() ? 'true' : null"
                  [attr.aria-describedby]="replaceMissing() ? 'import-replace-missing' : null"
                  (change)="onAcceptReplace(replaceBox.checked)"
                />
                <span class="min-w-0">{{ copy.replaceConfirm(summary().replace) }}</span>
              </label>
              @if (replaceMissing()) {
                <p id="import-replace-missing" class="flex items-center gap-1 text-xs text-error" role="alert">
                  <app-icon name="alert-circle" [size]="12" aria-hidden="true" />
                  {{ copy.replaceMissing }}
                </p>
              }
            </div>
          }
          @for (notice of retryNotices(); track notice) {
            <p class="flex items-start gap-2" data-testid="retry-original">
              <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
              <span class="min-w-0">{{ notice }}</span>
            </p>
          }
          <p class="text-xs text-text-secondary" data-testid="no-ai">{{ copy.noAi }}</p>
          <p class="flex items-start gap-1.5 text-xs text-text-secondary" data-testid="not-undone">
            <app-icon name="rotate-ccw" [size]="14" class="mt-px shrink-0" aria-hidden="true" />
            <span class="min-w-0">{{ copy.notUndone(undoUntil()) }}</span>
          </p>
        }
        @if (needsAiReview()) {
          <app-ai-review-ack [(acknowledged)]="aiReviewed" [message]="copy.aiReviewed" [disabled]="sending()" />
        }
        @if (error()) {
          <div role="alert">
            <app-alert-banner tone="token" variant="danger" icon="alert-circle">{{ error() }}</app-alert-banner>
          </div>
        }
      </div>
      <div slot="footer" class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <app-button variant="outline" [disabled]="sending()" (clicked)="closed.emit()">{{ copy.back }}</app-button>
        <app-button variant="primary" [loading]="sending()" data-testid="confirm" (clicked)="confirm()">{{
          saveOnly() ? copy.saveAction : title()
        }}</app-button>
      </div>
    </app-modal>
  `,
})
export class ImportConfirmModalComponent {
  private readonly api = inject(ImportApplyApi);
  private readonly currency = inject(CurrencyFormatService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  /** The import exactly as «Revisar» shows it. */
  readonly view = input.required<ImportReviewView>();
  readonly mode = input.required<'load' | 'save_only'>();

  readonly closed = output<void>();
  /** The load is on its way: read the import again. */
  readonly confirmed = output<void>();
  /** Something changed since the person looked: back to «Revisar», which says it. */
  readonly conflict = output<void>();
  /** The server refused it and the modal says why; the import may have moved on in another tab. */
  readonly refused = output<void>();

  readonly copy = IMPORT_CONFIRM_COPY;
  readonly sending = signal(false);
  readonly error = signal('');
  /** While the answer is on its way the load may already have started. */
  readonly canClose = (): boolean => !this.sending();

  readonly saveOnly = computed(() => this.mode() === 'save_only');
  readonly summary = computed(() => importReviewSummary(this.view()));
  readonly total = computed(() => this.summary().create + this.summary().update + this.summary().replace);

  /** The same words as the button that opened it. */
  readonly title = computed(() => IMPORT_REVIEW_COPY.load(this.total(), importOnlyTarget(this.view().tables)));

  /** Each option apart, once the person chooses what to do with the repeated ones. */
  readonly tally = computed(() => {
    const { create, update, replace, existing, possible, other_store } = this.summary();
    const keep = existing + possible + other_store;
    return importChoicesOn() && update + replace + keep > 0 ? this.copy.tally({ create, update, replace, keep }) : '';
  });

  private readonly replaceBox = viewChild<ElementRef<HTMLInputElement>>('replaceBox');
  readonly acceptsReplace = signal(false);
  readonly replaceMissing = signal(false);

  /** The server asked for the review of a table this view does not show as read by the AI. */
  private readonly aiReviewAsked = signal(false);
  readonly aiReviewed = signal(false);
  readonly needsAiReview = computed(
    () => this.aiReviewAsked() || this.view().tables.some((table) => table.extracted_by === 'ai' && !importTableStaysOut(table)),
  );
  private readonly aiReview = viewChild(AiReviewAckComponent);

  /** The rows of a retry load without a copy of their file: said before, not after. */
  readonly retryNotices = computed(() =>
    this.view().retry_of
      ? importOriginalNotices(this.view()).flatMap(({ code }) =>
          code === 'upload_incomplete' ? [] : [this.copy.retryOriginal[code]],
        )
      : [],
  );

  /** The 7 days count from the end of the load: at least until this day. */
  readonly undoUntil = computed(() => {
    const tz = this.settings.timezone();
    const now = new Date();
    return importShortDate(formatStoreDate(importUndoUntil(now), tz), formatStoreDate(now, tz));
  });

  readonly lines = computed<ConfirmLine[]>(() => {
    const sum = this.summary();
    const leftOut = sum.excluded + sum.skipped + sum.left_out + sum.kept + sum.out_of_scope;
    const muted = 'text-text-secondary';
    const lines: (ConfirmLine | false)[] = [
      ...this.modules(),
      ...this.references(),
      ...this.stock(),
      ...this.collaterals(),
      sum.existing > 0 && { key: 'existing', icon: 'copy', css: muted, text: this.copy.existing(sum.existing) },
      sum.possible > 0 && { key: 'possible', icon: 'copy', css: muted, text: this.copy.possible(sum.possible) },
      sum.other_store > 0 && { key: 'other_store', icon: 'copy', css: muted, text: this.copy.otherStore(sum.other_store) },
      sum.errors > 0 && { key: 'errors', icon: 'alert-circle', css: 'text-error', text: this.copy.errors(sum.errors) },
      leftOut > 0 && { key: 'left_out', icon: 'ban', css: muted, text: this.copy.leftOut(leftOut) },
    ];
    return lines.filter((line): line is ConfirmLine => line !== false);
  });

  confirm(): void {
    if (this.sending()) return;
    if (!this.saveOnly() && this.summary().replace > 0 && !this.acceptsReplace()) {
      this.replaceMissing.set(true);
      this.replaceBox()?.nativeElement.focus();
      return;
    }
    // «Cargar» is never disabled for this: it takes the person to the box (§14.4).
    if (this.needsAiReview() && !this.aiReviewed()) {
      this.aiReview()?.requestAttention();
      return;
    }
    const { public_id, revision } = this.view();
    this.sending.set(true);
    this.error.set('');
    this.api
      .confirm(public_id, {
        revision,
        skip_invalid: this.summary().errors > 0,
        ...(this.needsAiReview() ? { ai_review_ack: true as const } : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => this.confirmed.emit(),
        error: (error: unknown) => this.onError(error),
      });
  }

  onAcceptReplace(accepted: boolean): void {
    this.acceptsReplace.set(accepted);
    this.replaceMissing.set(false);
  }

  /** `app-modal` focuses its container when it opens; here the title is what has to be read first (§14.4). */
  focusTitle(): void {
    afterNextRender(
      () =>
        queueMicrotask(() => {
          const title = this.host.nativeElement.querySelector<HTMLElement>('h3');
          if (!title) return;
          title.tabIndex = -1;
          title.focus({ preventScroll: true });
        }),
      { injector: this.injector },
    );
  }

  onOpenChange(open: boolean): void {
    if (!open) this.closed.emit();
  }

  /** Tables whose rows are written. */
  private readonly loading = computed<ImportReviewTable[]>(() => {
    const { tables, missing_permissions } = this.view();
    const blocked = importBlockedTables(missing_permissions ?? []);
    return tables.filter((table) => !!table.target && !importTableStaysOut(table) && !blocked.has(table.table_id));
  });

  /** One line per module that writes something, in load order (§14.4). */
  private modules(): ConfirmLine[] {
    const byTarget = new Map<ImportTargetKey, { create: number; update: number; replace: number }>();
    for (const table of this.loading()) {
      if (!table.target) continue;
      const sum = byTarget.get(table.target) ?? { create: 0, update: 0, replace: 0 };
      const replaced = importReplacedRows(table);
      sum.create += table.counts.create;
      sum.update += table.counts.update - replaced;
      sum.replace += replaced;
      byTarget.set(table.target, sum);
    }
    return importInLoadOrder(this.view(), [...byTarget], ([target]) => target)
      .filter(([, sum]) => sum.create + sum.update + sum.replace > 0)
      .map(([target, sum]) => ({
        key: target,
        icon: IMPORT_TARGET_ICONS[target],
        css: WARNED_TARGETS.has(target) ? 'text-warning' : 'text-text-secondary',
        text: this.moduleText(target, sum),
      }));
  }

  /** Categories and brands born from the columns of Productos: no table of the file is about them. */
  private references(): ConfirmLine[] {
    const { categories, brands } = this.view().new_references ?? { categories: 0, brands: 0 };
    if (categories + brands === 0 || !this.loading().some((table) => table.target === 'products')) return [];
    return [{ key: 'references', icon: 'layers', css: 'text-text-secondary', text: this.copy.references(categories, brands) }];
  }

  private moduleText(target: ImportTargetKey, sum: { create: number; update: number; replace: number }): string {
    if (target === 'purchase_orders') {
      // The rows are its lines: each invoice makes one order (D18).
      const invoices = this.loading().filter((table) => table.target === target && table.counts.create > 0);
      const files = new Set(invoices.map((table) => table.source_id)).size;
      // Two tables of one file may be the same invoice or two: only the load tells them apart.
      return this.copy.purchaseOrders(files === invoices.length ? files : null);
    }
    if (target === 'opening_balances') {
      const header = this.loading()
        .filter((table) => table.target === target)
        .flatMap((table) => table.document_header?.fields ?? [])
        .find((field) => field.key === 'cutoff_date');
      const day = isoDay(this.openingPeriod()?.chosen) ?? isoDay(header?.value);
      return this.copy.openingBalances(sum.create, day ? dayText(day) : '', this.answers('opening_plug').length === 0);
    }
    return this.copy.line(IMPORT_TARGET_LABELS[target], sum.create, sum.update, sum.replace);
  }

  /** What was answered in the cards of a kind, of the tables that load. */
  private answers(kind: ImportDecisionView['kind']): ImportDecisionView[] {
    const tables = new Set(this.loading().map((table) => table.table_id));
    return (this.view().decisions ?? []).filter(
      (decision) =>
        decision.kind === kind && decision.status === 'resolved' && (!decision.table_id || tables.has(decision.table_id)),
    );
  }

  private openingPeriod(): ImportDecisionView | undefined {
    return this.answers('period').find((decision) => isoDay(decision.chosen));
  }

  /** Accesses that send an email, and what stays even if the load is undone (§5.5). */
  private collaterals(): ConfirmLine[] {
    const lines: ConfirmLine[] = [];
    const muted = 'text-text-secondary';
    if (this.answers('puc_seed').some((decision) => decision.chosen === 'seed')) {
      lines.push({ key: 'puc_seed', icon: 'book-open', css: muted, text: this.copy.pucSeed });
    }
    const periods = this.newPeriods();
    if (periods.length > 0) lines.push({ key: 'periods', icon: 'calendar', css: muted, text: this.copy.periods(...periods) });
    const accesses = this.loading().reduce((sum, table) => sum + (table.new_accesses ?? 0), 0);
    if (accesses > 0) lines.push({ key: 'accesses', icon: 'mail', css: muted, text: this.copy.accesses(accesses) });
    // Who hears of the future bookings, and what they bring paid: the server writes it (u6-11).
    const bookings = this.loading().flatMap((table) => table.notices ?? []).flatMap(({ key, params }) => (key === 'imports.notice.bookings' && params?.['message'] ? [params['message']] : []));
    [...new Set(bookings)].forEach((text, i) => lines.push({ key: `bookings:${i}`, icon: 'info', css: muted, text }));
    return lines;
  }

  /** Entries list the periods they create; the balances, the one of each day that has none yet. */
  private newPeriods(): string[] {
    const names = new Set<string>();
    for (const decision of this.answers('period')) {
      const listed = decision.details?.['periods'];
      if (Array.isArray(listed)) {
        if (decision.chosen === 'create') listed.forEach((name) => names.add(String(name)));
        continue;
      }
      const day = isoDay(decision.chosen);
      const created = decision.details?.['new_periods'] as Record<string, unknown> | undefined;
      if (day && typeof created?.[day] === 'string') names.add(created[day]);
    }
    return [...names];
  }

  /**
   * Stock that comes inside Productos: its own line, whatever the table does
   * with the products. The initial one only when the server says some product
   * takes it: the column alone moves nothing (products that already exist,
   * services, empty cells). A count or an adjustment, when the table creates
   * products or the server says it changes the ones there are.
   */
  private stockColumns(): string[] {
    const entry = this.view().stock_entry;
    const lines = entry?.initial_lines ?? {};
    const columns = this.loading().flatMap((table) =>
      (table.columns ?? []).flatMap(({ movement, header }) =>
        table.target !== 'inventory_adjustments' &&
        table.target !== 'inventory_batches' &&
        STOCK_MOVEMENTS.includes(movement as StockMovement) &&
        (movement === 'initial_stock' ? lines[table.table_id] > 0 : table.counts.create > 0 || !!entry?.counts)
          ? [
              {
                table_id: table.table_id,
                movement: movement as StockMovement,
                header: header ?? '',
                variants: table.columns!.some(({ field }) => VARIANT_FIELD.test(field ?? '')),
              },
            ]
          : [],
      ),
    );
    return columns.map(({ table_id, movement, header, variants }) => {
      return this.copy.stockColumn(movement, {
        products: movement === 'initial_stock' ? lines[table_id] : 0,
        variants,
        column: header,
        location: this.warehouse(table_id) || (movement === 'initial_stock' ? (entry?.location ?? '') : ''),
      });
    });
  }

  /** The warehouse the person chose for a table that did not say it. */
  private warehouse(tableId: string): string {
    const where = this.answers('location').find((decision) => decision.table_id === tableId && decision.column !== 'new');
    return where?.options.find(({ value }) => value === where.chosen)?.label ?? '';
  }

  /** Sheets of stock: how many rows, of what kind and where. */
  private stockSheets(): string[] {
    return this.loading()
      .filter(({ target }) => target === 'inventory_adjustments' || target === 'org_inventory_adjustments' || target === 'inventory_batches')
      .flatMap((table) => {
        const rows = table.counts.create + table.counts.update;
        const movement = STOCK_MOVEMENTS.find((kind) => kind === table.movement);
        return movement && rows > 0 ? [this.copy.stockSheet(movement, rows, this.warehouse(table.table_id), table.target === 'inventory_batches')] : [];
      });
  }

  /** Changes to the inventory and to the accounting, told apart with their own icon. */
  private stock(): ConfirmLine[] {
    const entry = this.view().stock_entry;
    const texts = [...this.stockColumns(), ...this.stockSheets()];
    if (!entry && texts.length === 0) return [];
    if (texts.length === 0) texts.push(this.copy.stock);
    if (entry) texts.push(...this.stockEntries(entry));
    return texts.map((text, index) => ({
      key: `stock:${index}`,
      icon: 'alert-triangle',
      css: 'text-warning',
      text,
    }));
  }

  private stockEntries(entry: ImportStockEntryView): string[] {
    const texts = entry.by_store ? this.entriesByStore(entry, entry.by_store) : this.entriesOf(entry);
    if (entry.without_location > 0) texts.push(this.copy.stockWithoutLocation(entry.without_location));
    return texts;
  }

  /** Stock of several stores: how many, for how much and in which accounts of each one, and the sum. */
  private entriesByStore(entry: ImportStockEntryView, stores: readonly ImportStockEntryStoreView[]): string[] {
    const texts = stores.flatMap((store) =>
      this.storeEntries(store).map((text) => this.copy.stockOfStore(store.store_name, text.charAt(0).toLowerCase() + text.slice(1))),
    );
    const sides = entry.counts ? [entry.counts.surplus, entry.counts.shrinkage] : [];
    const entries = sides.reduce((sum, side) => sum + side.entries_count, entry.entries_count);
    if (entries > 0) {
      const total = sides.reduce((sum, side) => sum + Number(side.total), Number(entry.total));
      texts.push(`${this.copy.stockAllStores(entries, this.currency.format(total))}. ${this.copy.stockEntriesStay}`);
    }
    return texts;
  }

  private storeEntries(store: ImportStockEntryStoreView): string[] {
    if (!store.applies) return [this.copy.stockWithoutBooks];
    // Nothing to post and nothing without cost: all of it is in the balance of the store (D17).
    if (store.entries_count === 0 && store.without_cost === 0 && !store.counts) return [this.copy.stockInBalance];
    return [...(store.in_balance ? [this.copy.stockPartInBalance(store.in_balance)] : []), ...this.entriesOf(store, false)];
  }

  /** `closes`: each line says what undoing does with its entries. */
  private entriesOf(entry: Omit<ImportStockEntryStoreView, 'store_id' | 'store_name'>, closes = true): string[] {
    const stays = closes ? `. ${this.copy.stockEntriesStay}` : '';
    const account = (value: { code: string; name: string } | null): string => (value ? `${value.code} ${value.name}` : '');
    const texts: string[] = [];
    if (entry.applies && entry.entries_count > 0) {
      const entries = IMPORT_REVIEW_COPY.stockEntries(
        entry.entries_count,
        this.currency.format(entry.total),
        account(entry.debit_account),
        account(entry.credit_account),
      );
      texts.push(`${entries}${stays}`);
    }
    if (entry.counts) {
      texts.push(this.copy.stockCounts);
      for (const kind of ['surplus', 'shrinkage'] as const) {
        const side = entry.counts[kind];
        if (!entry.applies || side.entries_count === 0) continue;
        const entries = IMPORT_REVIEW_COPY.stockCountEntries(
          kind,
          side.entries_count,
          this.currency.format(side.total),
          account(side.debit_account),
          account(side.credit_account),
        );
        texts.push(`${entries}${stays}`);
      }
    }
    const costless = entry.without_cost + (entry.counts?.without_cost ?? 0);
    if (entry.applies && costless > 0) texts.push(IMPORT_REVIEW_COPY.stockWithoutCost(costless));
    return texts;
  }

  private onError(error: unknown): void {
    this.sending.set(false);
    const { errorCode, devMessage } = parseApiError(error);
    if (errorCode === 'IMPORT_RUN_REVISION_CONFLICT') {
      this.conflict.emit();
      return;
    }
    if (errorCode === 'IMPORT_SPLIT_ORDER') {
      // «Carga primero la parte 1» is a strip of «Revisar», with its link.
      this.closed.emit();
      this.refused.emit();
      return;
    }
    if (errorCode === 'IMPORT_RUN_AI_REVIEW_REQUIRED') {
      this.aiReviewAsked.set(true);
      this.aiReviewed.set(false);
      afterNextRender(() => this.aiReview()?.requestAttention(), { injector: this.injector });
      return;
    }
    // What the importer refuses comes with its reason and what to do.
    const status = (error as { status?: number })?.status;
    const explained = (status === 409 || status === 503) && errorCode !== null && !!devMessage;
    this.error.set(explained ? devMessage : this.saveOnly() ? this.copy.saveError : this.copy.error);
    if (status === 409) this.refused.emit();
  }
}
