import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { AlertBannerComponent } from '../../../../../../../shared/components/alert-banner/alert-banner.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { SpinnerComponent } from '../../../../../../../shared/components/spinner/spinner.component';
import type {
  ImportRevertNode,
  ImportRevertPreview,
  ImportRunView,
  ImportTargetKey,
} from '../../../../../../../shared/constants/imports-contract';
import { formatStoreDate } from '../../../../../../../shared/utils/date.util';
import { importShortDate } from '../../constants/copy/history';
import { IMPORT_REVERT_COPY, IMPORT_REVERT_NODE_LABELS } from '../../constants/copy/revert';
import { forgetApplyProgress } from '../../pages/run/apply/apply-progress';
import { ImportRunApi } from '../../services/import-run.api';
import {
  ImportRevertApi,
  type ImportRevertRequest,
  type ImportRevertRetry,
  type ImportRevertView,
} from '../../services/revert.api';
import { ImportRevertApprovalComponent } from './import-revert-approval.component';
import { ImportRevertBlockedComponent } from './import-revert-blocked.component';
import { ImportRevertDownloadComponent } from './import-revert-download.component';
import {
  type ImportRevertFound,
  type ImportRevertSoft,
  importRevertAccountsHeld,
  importRevertBoxes,
  importRevertDropsIncluded,
  importRevertErrorText,
  importRevertModules,
  importRevertNotices,
  importRevertReaches,
  importRevertSoft,
  importRevertTally,
  importRevertUnasked,
} from './import-revert-model';

/** What the person has to settle before undoing: the button takes them there (§14.1 P1). */
type Pending = 'load-error' | 'choose' | 'missing' | 'approval';

/** Where each one is settled. */
const PENDING_AT: Readonly<Record<Pending, string>> = {
  'load-error': '[data-testid="load-error"] button',
  choose: 'fieldset input:not(:disabled)',
  missing: '[data-testid="missing-permission"]',
  approval: '[data-testid="approval-request"] button',
};

/**
 * «Deshacer» (ODD §9.5, §14.4): what will be undone, what stays and why,
 * before anything changes. It opens from «Listo» and from the history, so it
 * reads the import by itself. The server decides every figure.
 */
@Component({
  selector: 'app-import-revert-dialog',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    IconComponent,
    ImportRevertApprovalComponent,
    ImportRevertBlockedComponent,
    ImportRevertDownloadComponent,
    ModalComponent,
    SpinnerComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="true"
      [title]="copy.title(number())"
      [subtitle]="subtitle()"
      size="md"
      [fullScreenOnMobile]="true"
      [canClose]="canClose"
      (isOpenChange)="onOpenChange($event)"
    >
      <div class="flex flex-col gap-4 text-sm text-text-primary">
        @if (boxes().length > 1) {
          <fieldset class="flex flex-col gap-1" [disabled]="sending()">
            <legend class="mb-1 font-semibold">{{ copy.question }}</legend>
            @for (box of boxes(); track box.key) {
              <label
                class="flex min-h-8 items-start gap-2 py-1"
                [class]="box.disabled ? 'cursor-default' : 'cursor-pointer'"
                [attr.data-module]="box.key"
              >
                <input
                  type="checkbox"
                  class="mt-0.5 h-4 w-4 shrink-0 accent-primary focus-visible:ring-2 focus-visible:ring-primary/20"
                  [checked]="box.checked"
                  [disabled]="box.disabled"
                  (change)="toggle(box.key)"
                />
                <span class="min-w-0">
                  {{ box.label }}
                  @if (box.note) {
                    <span class="text-text-secondary"> · {{ box.note }}</span>
                  }
                </span>
              </label>
            }
          </fieldset>
        }

        <div class="flex flex-col gap-3 empty:hidden" aria-live="polite" data-testid="soft">
          @for (soft of softs(); track soft.direction) {
            <div class="flex items-start gap-2" [attr.data-soft]="soft.direction">
              @if (soft.notice) {
                <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
              }
              <div class="flex min-w-0 flex-col gap-1">
                @if (soft.notice) {
                  <p>{{ soft.notice }}</p>
                }
                @if (soft.box) {
                  <label
                    class="flex min-h-8 items-start gap-2 py-1"
                    [class]="soft.disabled ? 'cursor-default' : 'cursor-pointer'"
                  >
                    <input
                      type="checkbox"
                      class="mt-0.5 h-4 w-4 shrink-0 accent-primary focus-visible:ring-2 focus-visible:ring-primary/20"
                      [checked]="soft.checked"
                      [disabled]="soft.disabled || sending()"
                      (change)="toggleSoft(soft)"
                    />
                    <span class="min-w-0">
                      {{ soft.label }}
                      @if (soft.note) {
                        <span class="text-text-secondary"> · {{ soft.note }}</span>
                      }
                    </span>
                  </label>
                }
              </div>
            </div>
          }
        </div>

        <div aria-live="polite" [attr.aria-busy]="loading()">
          @if (loading()) {
            <div class="flex items-center gap-2 text-text-secondary" data-testid="loading">
              <app-spinner size="sm" />
              <span>{{ copy.loading }}</span>
            </div>
          } @else if (loadError()) {
            <div class="flex flex-col items-start gap-3" data-testid="load-error">
              <p>{{ loadError() }}</p>
              <app-button variant="outline" size="sm" (clicked)="reload()">{{ copy.retry }}</app-button>
            </div>
          } @else if (!request()) {
            <p class="text-text-secondary" data-testid="none">{{ noneText() }}</p>
          } @else if (preview(); as result) {
            <div class="flex flex-col gap-3">
              <p class="flex items-start gap-2 font-semibold" data-testid="to-revert">
                <app-icon
                  [name]="result.to_revert > 0 ? 'check-circle' : 'info'"
                  [size]="16"
                  [class]="'mt-0.5 shrink-0 ' + (result.to_revert > 0 ? 'text-success' : 'text-text-secondary')"
                  aria-hidden="true"
                />
                <span class="min-w-0">{{ toRevertText() }}</span>
              </p>
              @if (tally()?.extra; as extra) {
                <p class="pl-6 text-text-secondary" data-testid="to-revert-extra">{{ copy.extra(extra) }}</p>
              }
              @if (missing(); as modules) {
                <p
                  class="flex items-start gap-2 rounded-md text-error focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                  tabindex="-1"
                  data-testid="missing-permission"
                >
                  <app-icon name="lock" [size]="16" class="mt-0.5 shrink-0" aria-hidden="true" />
                  <span class="min-w-0">{{ copy.missingPermission(modules) }}</span>
                </p>
              }
              <app-import-revert-approval
                [publicId]="publicId()"
                [request]="request()!"
                [preview]="result"
                (requested)="reload()"
              />
              <app-import-revert-blocked [preview]="result" [inFile]="!missing()">
                @if (!missing()) {
                  <app-import-revert-download
                    class="pl-6"
                    [publicId]="publicId()"
                    [number]="number()"
                    [request]="request()"
                  />
                }
              </app-import-revert-blocked>
              @if (accountsHeld(); as line) {
                <p class="flex items-start gap-2" data-testid="accounts-held">
                  <app-icon name="lock" [size]="16" class="mt-0.5 shrink-0 text-text-secondary" aria-hidden="true" />
                  <span class="min-w-0">{{ line }}</span>
                </p>
              }
              @if (result.entries; as entries) {
                <p class="flex items-start gap-2" data-testid="reversal">
                  <app-icon name="landmark" [size]="16" class="mt-0.5 shrink-0 text-text-secondary" aria-hidden="true" />
                  <span class="min-w-0 break-words">{{ copy.reversal(entries) }}</span>
                </p>
              }
              @for (line of stays(); track line) {
                <p class="flex items-start gap-2" data-testid="stays">
                  <app-icon name="info" [size]="16" class="mt-0.5 shrink-0 text-text-secondary" aria-hidden="true" />
                  <span class="min-w-0">{{ line }}</span>
                </p>
              }
              @for (notice of notices(); track notice) {
                <p class="flex items-start gap-2" data-testid="notice">
                  <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
                  <span class="min-w-0">{{ notice }}</span>
                </p>
              }
            </div>
          }
        </div>

        @if (error()) {
          <div role="alert">
            <app-alert-banner tone="token" variant="danger" icon="alert-circle">{{ error() }}</app-alert-banner>
          </div>
        }
      </div>
      <div slot="footer" class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <app-button variant="outline" [disabled]="sending()" (clicked)="closed.emit()">{{ copy.cancel }}</app-button>
        <app-button
          variant="danger"
          data-testid="confirm"
          [loading]="sending()"
          [disabled]="!canConfirm() && !pending()"
          (clicked)="onPrimary()"
          >{{ confirmLabel() }}</app-button
        >
      </div>
    </app-modal>
  `,
})
export class ImportRevertDialogComponent {
  private readonly api = inject(ImportRevertApi);
  private readonly runApi = inject(ImportRunApi);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly publicId = input.required<string>();
  readonly number = input.required<number>();
  /** «Reintentar los bloqueados» / «los fallidos»: only those, without choosing modules. */
  readonly retry = input<ImportRevertRetry | null>(null);

  readonly closed = output<void>();
  /** The undo is on its way: the import is «Deshaciendo». */
  readonly started = output<ImportRevertView>();
  /** The server refused it; the import may have moved on in another tab. */
  readonly refused = output<void>();

  readonly copy = IMPORT_REVERT_COPY;
  readonly preview = signal<ImportRevertPreview | null>(null);
  readonly loading = signal(true);
  readonly loadError = signal('');
  readonly sending = signal(false);
  readonly error = signal('');
  readonly canClose = (): boolean => !this.sending();

  private readonly view = signal<ImportRunView | null>(null);
  private readonly attempt = signal(0);
  private readonly chosen = signal<ReadonlySet<string>>(new Set());
  private readonly denied = signal<ReadonlySet<ImportTargetKey>>(new Set());

  /** What was left of the whole import when the dialog opened. */
  private readonly found = signal<ImportRevertFound | null>(null);

  /** «Deshacer también» the stock and receivables the balance included. */
  private readonly alsoStock = signal(false);
  /** The box that adds the balance, from its first use until the server answers without it. */
  private readonly alsoBalance = signal<{ entries: number; ticked: boolean } | null>(null);

  private readonly modules = computed(() => {
    const view = this.view();
    return view && !this.retry() ? importRevertModules(view, this.found()) : [];
  });
  readonly boxes = computed(() =>
    importRevertBoxes(this.modules(), this.chosen(), this.denied(), this.preview(), this.found(), this.addedByBalance()),
  );

  /** The two warnings of D17 (§14.4). They stay while the figures are read again: the focus may be on the box. */
  readonly softs = computed(() => {
    const preview = this.preview();
    if (!preview) return [];
    return importRevertSoft(preview, { stock: this.alsoStock(), balance: this.alsoBalance() }).map((soft) => {
      const denied = soft.targets.filter((target) => this.denied().has(target as ImportTargetKey));
      // «Reintentar…» has no modules to mark: there the balance is only warned about, with the way out of the server.
      const box = soft.direction === 'opening_only' || this.modules().some(({ key }) => key === 'opening_balances');
      return {
        ...soft,
        notice: box ? soft.notice : soft.full || soft.notice,
        box,
        // The permission may be known only after ticking it: it can always be taken back.
        disabled: denied.length > 0 && !soft.checked,
        note: denied.length > 0 ? this.copy.needsPermission(denied.map((t) => IMPORT_REVERT_NODE_LABELS[t]).join(', ')) : '',
      };
    });
  });
  private readonly addedByBalance = computed<ReadonlyMap<ImportRevertNode, number>>(() => {
    const soft = this.alsoStock() ? (this.preview()?.soft_dependencies ?? []) : [];
    return new Map(soft.filter(({ direction }) => direction === 'opening_only').map(({ target, count }) => [target, count]));
  });
  readonly notices = computed(() => {
    const preview = this.preview();
    return preview ? importRevertNotices(preview) : [];
  });
  readonly accountsHeld = computed(() => {
    const preview = this.preview();
    return preview ? importRevertAccountsHeld(preview) : '';
  });

  /** What goes, in records; `null` when the server only says items. */
  readonly tally = computed(() => {
    const tally = importRevertTally(this.preview()?.records ?? [], 'reverted');
    return tally.count > 0 ? tally : null;
  });
  readonly toRevertText = computed(() => {
    const items = this.preview()?.to_revert ?? 0;
    const tally = this.tally();
    if (items === 0) return this.copy.nothing;
    return tally ? this.copy.toRevertText(tally.text, tally.count) : this.copy.toRevert(items);
  });

  /** `null`: nothing is chosen. */
  readonly request = computed<ImportRevertRequest | null>(
    () => {
      const retry = this.retry();
      const also = this.alsoStock() ? { include_soft: true } : {};
      if (retry) return { scope: 'all', retry, ...also };
      const modules = this.modules();
      const chosen = modules.filter(({ key }) => this.chosen().has(key));
      // Everything marked is the whole import, whatever else it wrote.
      if (chosen.length === modules.length) return { scope: 'all' };
      return chosen.length > 0 ? { scope: 'modules', modules: chosen.flatMap(({ nodes }) => [...nodes]), ...also } : null;
    },
    { equal: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
  );

  readonly subtitle = computed(() => {
    const until = this.view()?.undo_until;
    if (!until) return '';
    const tz = this.settings.timezone();
    return this.copy.available(importShortDate(formatStoreDate(until, tz), formatStoreDate(new Date(), tz)));
  });

  readonly noneText = computed(() => {
    const boxes = this.boxes();
    return boxes.length > 0 && boxes.every((box) => box.disabled)
      ? this.copy.needsPermission(boxes.map((box) => box.label).join(', '))
      : this.copy.chooseOne;
  });

  readonly missing = computed(() =>
    (this.preview()?.missing_permissions ?? []).map(({ target }) => IMPORT_REVERT_NODE_LABELS[target]).join(', '),
  );

  /** What is not undone for a reason that is not of the record. */
  readonly stays = computed<string[]>(() => {
    const preview = this.preview();
    if (!preview) return [];
    const gone = preview.records ? importRevertTally(preview.records, 'gone').total : preview.already_reverted;
    return [
      ...(gone > 0 ? [this.copy.already(gone)] : []),
      ...preview.unavailable_by_module.map(({ target, count }) =>
        this.copy.unavailable(count, IMPORT_REVERT_NODE_LABELS[target]),
      ),
      ...(preview.unrecognised > 0 ? [this.copy.unrecognised(preview.unrecognised)] : []),
    ];
  });

  readonly canConfirm = computed(
    () =>
      !this.loading() &&
      !this.loadError() &&
      !!this.request() &&
      !this.missing() &&
      (this.preview()?.to_revert ?? 0) > 0,
  );
  /** What keeps the undo from starting and this person can settle here; the rest leaves the button off. */
  readonly pending = computed<Pending | null>(() => {
    if (this.loading()) return null;
    if (this.loadError()) return 'load-error';
    if (!this.request()) return this.boxes().some(({ disabled }) => !disabled) ? 'choose' : null;
    if (this.missing()) return 'missing';
    const preview = this.preview();
    return preview?.to_revert === 0 && importRevertUnasked(preview) ? 'approval' : null;
  });
  readonly confirmLabel = computed(() => {
    if (!this.canConfirm()) return this.copy.action;
    const tally = this.tally();
    return tally ? this.copy.confirmText(tally.short) : this.copy.confirm(this.preview()!.to_revert);
  });

  constructor() {
    // The import: which modules it loaded and until when.
    effect((onCleanup) => {
      const id = this.publicId();
      this.attempt();
      if (untracked(this.view)) return;
      const request = this.runApi.get(id).subscribe({
        next: (view) => {
          this.view.set(view);
          this.chosen.set(new Set(this.modules().map(({ key }) => key)));
        },
        error: () => this.failLoad(this.copy.loadError),
      });
      onCleanup(() => request.unsubscribe());
    });

    // The preview of what is marked now; the one of a previous selection is dropped.
    effect((onCleanup) => {
      const view = this.view();
      const request = this.request();
      this.attempt();
      if (!view) return;
      untracked(() => {
        this.loadError.set('');
        this.error.set('');
        this.loading.set(!!request);
        if (!request) this.preview.set(null);
      });
      if (!request) return;
      const answer = this.api.preview(view.public_id, request).subscribe({
        next: (preview) => this.onPreview(preview),
        error: (error: unknown) => {
          this.failLoad(importRevertErrorText(error, this.copy.loadError));
          if ((error as { status?: number })?.status === 409) this.refused.emit();
        },
      });
      onCleanup(() => answer.unsubscribe());
    });
  }

  toggle(key: string): void {
    const before = this.chosen();
    const chosen = new Set(before);
    if (!chosen.delete(key)) chosen.add(key);
    this.chosen.set(chosen);
    // The box of the balance is the one of the list from here on.
    this.alsoBalance.set(null);
    this.forgetAlsoStock(before, chosen);
  }

  /** «Deshacer también» does not add again, unasked, what the person has just taken out. */
  private forgetAlsoStock(before: ReadonlySet<string>, chosen: ReadonlySet<string>): void {
    if (
      !importRevertReaches(this.modules(), chosen, 'opening_balances') ||
      importRevertDropsIncluded(this.modules(), before, chosen)
    ) {
      this.alsoStock.set(false);
    }
  }

  /** «Deshacer también»: the other side of D17. */
  toggleSoft(soft: ImportRevertSoft): void {
    if (soft.direction === 'opening_only') {
      this.alsoStock.set(!soft.checked);
      return;
    }
    const before = this.chosen();
    const chosen = new Set(before);
    if (soft.checked) chosen.delete('opening_balances');
    else chosen.add('opening_balances');
    const dependencies = this.preview()?.soft_dependencies ?? [];
    const entries =
      this.alsoBalance()?.entries ??
      dependencies.reduce((sum, d) => sum + (d.direction === 'subledger_only' ? d.count : 0), 0);
    this.alsoBalance.set({ entries, ticked: !soft.checked });
    this.chosen.set(chosen);
    this.forgetAlsoStock(before, chosen);
  }

  /** Undoes, or takes the person to what is missing for it. */
  onPrimary(): void {
    const pending = this.pending();
    if (pending) this.host.nativeElement.querySelector<HTMLElement>(PENDING_AT[pending])?.focus();
    else this.confirm();
  }

  reload(): void {
    this.loading.set(true);
    this.loadError.set('');
    this.attempt.update((n) => n + 1);
  }

  confirm(): void {
    const request = this.request();
    if (!request || !this.canConfirm() || this.sending()) return;
    this.sending.set(true);
    this.error.set('');
    this.api
      .start(this.publicId(), request)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (revert) => {
          forgetApplyProgress();
          this.started.emit(revert);
        },
        error: (error: unknown) => {
          this.sending.set(false);
          this.error.set(importRevertErrorText(error, this.copy.startError));
          if ((error as { status?: number })?.status === 409) this.refused.emit();
        },
      });
  }

  onOpenChange(open: boolean): void {
    if (!open) this.closed.emit();
  }

  private onPreview(preview: ImportRevertPreview): void {
    if (preview.nodes && !this.found() && this.request()?.scope === 'all' && !this.retry()) {
      this.found.set({ nodes: new Set(preview.nodes), records: preview.records ?? [] });
      // A module undone before is not offered again; what is asked for does not change.
      const chosen = this.chosen();
      this.chosen.set(new Set(this.modules().flatMap(({ key }) => (chosen.has(key) ? [key] : []))));
    }
    this.preview.set(preview);
    if (this.alsoBalance()?.ticked === false) this.alsoBalance.set(null);
    const denied = new Set([...this.denied(), ...preview.missing_permissions.map(({ target }) => target)]);
    this.denied.set(denied);
    const left = this.modules().filter(({ key, target }) => this.chosen().has(key) && !denied.has(target));
    // Without the modules this person may not undo, what is left has its own preview.
    if (left.length < this.chosen().size) {
      if (denied.has('opening_balances')) this.alsoBalance.set(null);
      this.chosen.set(new Set(left.map(({ key }) => key)));
    } else this.loading.set(false);
  }

  private failLoad(text: string): void {
    this.preview.set(null);
    this.loading.set(false);
    this.loadError.set(text);
  }
}
