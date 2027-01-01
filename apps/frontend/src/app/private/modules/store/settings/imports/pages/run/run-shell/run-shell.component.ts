import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  linkedSignal,
  untracked,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { map } from 'rxjs';

import { AlertBannerComponent } from '../../../../../../../../shared/components/alert-banner/alert-banner.component';
import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { ConfirmationModalComponent } from '../../../../../../../../shared/components/confirmation-modal/confirmation-modal.component';
import { EmptyStateComponent } from '../../../../../../../../shared/components/empty-state/empty-state.component';
import { IconComponent } from '../../../../../../../../shared/components/icon/icon.component';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import type { ImportRunView } from '../../../../../../../../shared/constants/imports-contract';
import { ImportConfirmModalComponent } from '../../../components/import-confirm-modal/import-confirm-modal.component';
import { ImportOriginalFileComponent } from '../../../components/import-original-file/import-original-file.component';
import { ImportVexBannerComponent } from '../../../components/import-vex-banner/import-vex-banner.component';
import { ImportVexComponent, type ImportVexPose } from '../../../components/import-vex/import-vex.component';
import { IMPORT_COMMON_COPY, IMPORT_FAILURE_COPY } from '../../../constants/copy/common';
import { IMPORTS_HISTORY_ROUTE } from '../../../constants/import-return';
import { ImportRunStore } from '../../../state/import-run.store';
import {
  type ImportScreenInfo,
  canDiscardImport,
  importScreenFor,
  isForeignImport,
} from '../../../state/import-run-screen';
import { NewImportComponent } from '../../new-import/new-import.component';
import { ImportPeriodsProgressComponent } from '../../new-import/periods-progress.component';
import { AnalyzeStepComponent } from '../analyze/analyze-step.component';
import { ApplyStepComponent } from '../apply/apply-step.component';
import { ReviewStepComponent } from '../review/review-step.component';

/** Closure of `failed`, `cancelled` and `expired` (§14.6). */
interface ImportClosure {
  icon: string;
  pose: ImportVexPose;
  title: string;
  description: string | null;
  primary: 'upload_again' | 'history';
  secondary: boolean;
}

const UPLOAD_SCREEN: ImportScreenInfo = importScreenFor({ status: 'uploaded', needs_input_reason: null });

/**
 * Skeleton of every screen of an import (ODD §14.1, §14.3, §14.11): the
 * `@switch` state → screen (no route per step; the steps are in the header of
 * the importer), «Descartar importación», the line of someone else's import,
 * the connection notice and the closures of §14.6. Route `new` paints «Subir» before the import exists;
 * `:public_id` rebuilds any state from `GET store/imports/:public_id`.
 */
@Component({
  selector: 'app-import-run-shell',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    ConfirmationModalComponent,
    EmptyStateComponent,
    IconComponent,
    ImportConfirmModalComponent,
    ImportOriginalFileComponent,
    ImportVexBannerComponent,
    ImportVexComponent,
    ImportPeriodsProgressComponent,
    NewImportComponent,
    AnalyzeStepComponent,
    ReviewStepComponent,
    ApplyStepComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @switch (pageState()) {
      @case ('loading') {
        <div class="flex flex-col gap-3 motion-safe:animate-pulse" role="status" [attr.aria-label]="copy.loading">
          <div class="h-8 w-64 max-w-full rounded-xl bg-text-secondary/10"></div>
          <div class="grid gap-4 xl:grid-cols-4">
            <div class="h-96 rounded-2xl bg-text-secondary/10 xl:col-span-3"></div>
            <div class="flex flex-col gap-4">
              <div class="h-24 rounded-2xl bg-text-secondary/10"></div>
              <div class="h-40 rounded-2xl bg-text-secondary/10"></div>
            </div>
          </div>
        </div>
      }
      @case ('not_found') {
        <h1 tabindex="-1" class="sr-only">{{ copy.notFoundTitle }}</h1>
        <div class="closure mx-auto max-w-2xl rounded-2xl border border-border bg-surface pt-6">
          <app-import-vex pose="sorry" class="flex h-40 justify-center md:h-48" />
          <app-empty-state
            icon="alert-circle"
            [title]="copy.notFoundTitle"
            [description]="copy.notFoundDescription"
            [actionButtonText]="copy.notFoundAction"
            actionButtonIcon="history"
            (actionClick)="goToHistory()"
          />
        </div>
      }
      @case ('error') {
        <h1 tabindex="-1" class="sr-only">{{ copy.networkErrorTitle }}</h1>
        <div class="closure mx-auto max-w-2xl rounded-2xl border border-border bg-surface pt-6">
          <app-import-vex pose="sorry" class="flex h-40 justify-center md:h-48" />
          <app-empty-state
            mode="error"
            [title]="copy.networkErrorTitle"
            [description]="copy.networkErrorDescription"
            (retry)="reload()"
          />
        </div>
      }
      @default {
        <app-import-vex-banner
          [from]="query().get('from')"
          [conversation]="query().get('conversation')"
          [origin]="view()?.origin ?? null"
        />

        @if (store.connectionLost()) {
          <app-alert-banner tone="token" variant="warning" icon="refresh-cw" class="mb-3">
            {{ copy.connectionLost }}
          </app-alert-banner>
        }

        <app-import-periods-progress class="mb-3 empty:hidden" />

        @if (closure(); as end) {
          <h1 tabindex="-1" class="sr-only">{{ end.title }}</h1>
          <div class="closure mx-auto max-w-2xl rounded-2xl border border-border bg-surface pt-6">
            <app-import-vex [pose]="end.pose" class="flex h-40 justify-center md:h-48" />
            <app-empty-state
              [icon]="end.icon"
              [title]="end.title"
              [description]="end.description"
              [actionButtonText]="end.primary === 'upload_again' ? copy.uploadAgain : copy.seeHistory"
              [actionButtonIcon]="end.primary === 'upload_again' ? 'upload-cloud' : 'history'"
              [secondaryActionText]="end.secondary ? copy.seeHistory : ''"
              (actionClick)="onClosurePrimary(end)"
              (secondaryActionClick)="goToHistory()"
            />
          </div>
          @if (keptFiles(); as kept) {
            <section class="mx-auto mt-4 flex max-w-2xl flex-col gap-3 rounded-2xl border border-border bg-surface p-4">
              <app-import-original-file [publicId]="kept.public_id" [sources]="kept.sources" />
            </section>
          }
        } @else {
          <div class="flex flex-col gap-3 md:gap-4">
            @if (foreign(); as name) {
              <p role="status" class="flex items-center gap-1.5 text-xs text-text-secondary">
                <app-icon name="lock" [size]="14" aria-hidden="true" />
                {{ copy.foreignAuthor(name) }}
              </p>
            }

            @switch (screen().screen) {
              @case ('upload') {
                <app-import-upload-step />
              }
              @case ('analyze') {
                <app-import-analyze-step />
              }
              @case ('review') {
                <app-import-review-step (confirmRequested)="confirmMode.set($event)" />
              }
              @case ('apply') {
                <app-import-apply-step />
              }
            }

            @if (canDiscard() && screen().screen !== 'review') {
              <div class="flex justify-end">
                <app-button variant="ghost" size="sm" (clicked)="store.discardOpen.set(true)">
                  <app-icon slot="icon" name="trash-2" [size]="14" />
                  {{ copy.discard }}
                </app-button>
              </div>
            }
          </div>
        }
      }
    }

    @if (confirming(); as confirm) {
      <app-import-confirm-modal
        [view]="confirm.view"
        [mode]="confirm.mode"
        (closed)="confirmMode.set(null)"
        (confirmed)="onConfirmed(confirm.view.public_id)"
        (conflict)="onConfirmConflict()"
        (refused)="store.refresh()"
      />
    }

    @if (store.discardOpen()) {
      <app-confirmation-modal
        [(isOpen)]="store.discardOpen"
        [title]="copy.discardConfirmTitle"
        [message]="copy.discardConfirmMessage"
        [confirmText]="copy.discardConfirmAction"
        [cancelText]="copy.discardConfirmBack"
        confirmVariant="danger"
        (confirm)="discard()"
        (cancel)="store.discardOpen.set(false)"
      />
    }
  `,
  styles: `
    /* Vex takes the place of the icon of the shared empty state. */
    .closure ::ng-deep .empty-state-icon {
      display: none;
    }

    .closure ::ng-deep .empty-state-container {
      padding: 1.25rem 1.5rem 2rem;
    }
  `,
})
export class RunShellComponent {
  readonly store = inject(ImportRunStore);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  readonly copy = IMPORT_COMMON_COPY;

  private readonly publicId = toSignal(this.route.paramMap.pipe(map((params) => params.get('public_id'))), {
    initialValue: this.route.snapshot.paramMap.get('public_id'),
  });
  readonly query = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });

  /** The view of THIS route (a stale one from another import never paints). */
  readonly view = computed<ImportRunView | null>(() => {
    const view = this.store.view();
    const id = this.publicId();
    if (!view) return null;
    return id === null || view.public_id === id ? view : null;
  });

  readonly pageState = computed(() => {
    if (this.publicId() === null) return 'ready';
    const state = this.store.loadState();
    if (state === 'not_found' || state === 'error') return state;
    return this.view() ? 'ready' : 'loading';
  });

  readonly screen = computed<ImportScreenInfo>(() => {
    const view = this.view();
    return view ? importScreenFor(view) : UPLOAD_SCREEN;
  });

  readonly closure = computed<ImportClosure | null>(() => {
    const view = this.view();
    if (!view) return null;
    switch (view.status) {
      case 'failed': {
        const failure = view.failure_code ? IMPORT_FAILURE_COPY[view.failure_code] : null;
        const primary = failure?.action ?? 'upload_again';
        return {
          icon: 'x-circle',
          pose: 'sorry',
          title: this.copy.closureFailedTitle,
          description: failure?.text ?? null,
          primary,
          secondary: primary === 'upload_again',
        };
      }
      case 'cancelled':
        return { icon: 'ban', pose: 'hello', title: this.copy.closureCancelledTitle, description: null, primary: 'upload_again', secondary: true };
      case 'expired':
        return { icon: 'clock', pose: 'hello', title: this.copy.closureExpiredTitle, description: null, primary: 'upload_again', secondary: true };
      default:
        return null;
    }
  });

  /** «Importación de Ana: …» when someone else's import leaves no action to this person. */
  readonly foreign = computed<string | null>(() => {
    const view = this.view();
    if (!view || !isForeignImport(view) || view.available_actions.length > 0) return null;
    return view.actor?.name ?? null;
  });

  readonly canDiscard = computed(() => {
    const view = this.view();
    return !!view && canDiscardImport(view);
  });

  // ─── Confirmar (u5-04a) ───────────────────────────────────────────────────

  private readonly reviewStep = viewChild(ReviewStepComponent);
  /** What «Revisar» asked to do. Closes by itself when the import changes: the figures would be old. */
  readonly confirmMode = linkedSignal<string, ImportRunView['confirm_mode'] | null>({
    source: () => `${this.view()?.public_id}:${this.view()?.revision}:${this.screen().screen}`,
    computation: () => null,
  });
  readonly confirming = computed(() => {
    const mode = this.confirmMode();
    const view = this.reviewStep()?.review.view();
    return mode && view ? { mode, view } : null;
  });

  /** Files kept by a load that wrote nothing (§14.9). */
  readonly keptFiles = computed(() => {
    const view = this.view();
    return view?.status === 'failed' && view.failure_code === 'apply_nothing_applied' && view.sources.length > 0
      ? view
      : null;
  });

  /** Changes of screen move the focus to the new `h1` (P7). */
  private readonly screenKey = computed(() => {
    if (this.pageState() !== 'ready') return this.pageState();
    return this.closure() ? `closure:${this.view()?.status}` : this.screen().screen;
  });

  constructor() {
    effect(() => {
      const id = this.publicId();
      const query = this.query();
      untracked(() => {
        this.store.setEntry({
          context: query.get('context'),
          movement: query.get('movement'),
          return: query.get('return'),
          from: query.get('from'),
          conversation: query.get('conversation'),
        });
        if (id === null) {
          // `new`: a fresh «Subir», unless this tab is creating the import right now.
          if (this.store.view() && this.store.busy() !== 'create') this.store.reset();
        } else {
          void this.store.load(id);
        }
      });
    });

    if (this.store.takeHeadingFocus()) afterNextRender(() => this.focusHeading(), { injector: this.injector });
    let previous: string | null = null;
    effect(() => {
      const key = this.screenKey();
      if (previous !== null && previous !== key) {
        afterNextRender(() => this.focusHeading(), { injector: this.injector });
      }
      previous = key;
    });
  }

  async onConfirmed(publicId: string): Promise<void> {
    // The load is on its way: if it cannot be read now, the screen says so and offers to try again.
    if (!(await this.store.refresh())) void this.store.load(publicId);
  }

  onConfirmConflict(): void {
    this.confirmMode.set(null);
    this.reviewStep()?.review.conflict.set(true);
  }

  reload(): void {
    const id = this.publicId();
    if (id) void this.store.load(id);
  }

  goToHistory(): void {
    void this.router.navigate([IMPORTS_HISTORY_ROUTE]);
  }

  onClosurePrimary(end: ImportClosure): void {
    if (end.primary === 'history') this.goToHistory();
    else void this.store.goToNew(this.view()?.context_hint ?? null);
  }

  async discard(): Promise<void> {
    this.store.discardOpen.set(false);
    const analyzing = this.screen().screen === 'analyze';
    if (!(await this.store.discard()) || !analyzing) return;
    // Cancelled while analyzing: back to an empty «Subir» with the same hint, not to the closure.
    this.toast.info(this.copy.closureCancelledTitle);
    await this.store.goToNew();
  }

  private focusHeading(): void {
    this.host.nativeElement.querySelector<HTMLElement>('h1')?.focus();
  }
}
