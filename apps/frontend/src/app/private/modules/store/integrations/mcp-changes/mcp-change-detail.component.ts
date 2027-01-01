import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import type { Subscription } from 'rxjs';

import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import {
  BadgeComponent,
  ButtonComponent,
  StickyHeaderComponent,
} from '../../../../../shared/components';
import { formatStoreDateTime } from '../../../../../shared/utils/date.util';
import {
  MCP_CHANGES_ROUTE,
  type McpChange,
  McpChangesService,
  changeStatusView,
} from './mcp-changes.service';

/** QUI-1385 · A change an outside AI proposed: what it does, and approve or discard. */
@Component({
  selector: 'app-mcp-change-detail',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [BadgeComponent, ButtonComponent, StickyHeaderComponent],
  template: `
    <section class="w-full">
      <app-sticky-header
        title="Cambio propuesto"
        subtitle="Lo propuso tu inteligencia artificial."
        icon="bot"
        [showBackButton]="true"
        [backRoute]="listRoute"
      />

      @if (change(); as c) {
        <article
          class="mx-auto max-w-2xl rounded-2xl border border-border bg-surface p-4 md:p-6"
          aria-labelledby="mcp-change-title"
        >
          <div class="flex items-start gap-3">
            <h2
              id="mcp-change-title"
              class="min-w-0 flex-1 break-words text-base font-bold text-text-primary"
            >
              {{ c.title }}
            </h2>
            <app-badge [variant]="view().variant" size="sm">{{ view().label }}</app-badge>
          </div>
          <p class="mt-1 text-xs text-text-secondary">
            {{ c.store_name }} · Conexión «{{ c.connection_name }}»
          </p>

          @if (c.lines.length) {
            <ul class="mt-4 space-y-2 border-t border-border pt-4" data-testid="mcp-change-lines">
              @for (line of c.lines; track $index) {
                <li class="break-words text-sm text-text-primary">
                  @if (line.length > longLine) {
                    <div
                      class="max-h-80 overflow-y-auto whitespace-pre-line rounded-xl border border-border p-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                      tabindex="0"
                      role="region"
                      aria-label="Texto completo"
                      data-testid="mcp-change-long"
                    >{{ line }}</div>
                  } @else {
                    {{ line }}
                  }
                </li>
              }
            </ul>
          }
          @if (c.result) {
            <p
              class="mt-4 break-words border-t border-border pt-4 text-sm text-text-primary"
              role="status"
            >
              {{ c.result }}
            </p>
          }
          @if (error()) {
            <p class="mt-4 text-sm text-error" role="alert">{{ error() }}</p>
          }

          @if (c.status === 'pending') {
            <div class="mt-4 border-t border-border pt-4">
              <p class="mb-3 text-xs text-text-secondary">Vence: {{ expires() }}</p>
              <div class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                <app-button
                  variant="outline"
                  data-testid="mcp-change-discard"
                  [loading]="busy() === 'discard'"
                  [disabled]="!!busy()"
                  (clicked)="answer('discard')"
                >
                  Descartar
                </app-button>
                <app-button
                  data-testid="mcp-change-approve"
                  [loading]="busy() === 'approve'"
                  [disabled]="!!busy()"
                  (clicked)="answer('approve')"
                >
                  Aprobar
                </app-button>
              </div>
            </div>
          }
        </article>
      } @else if (error()) {
        <div
          class="flex flex-wrap items-center gap-3 rounded-2xl border border-border bg-surface p-4"
          role="alert"
        >
          <p class="min-w-0 flex-1 text-sm text-text-primary">{{ error() }}</p>
          @if (id()) {
            <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
          }
        </div>
      } @else {
        <p class="text-sm text-text-secondary" role="status">Cargando…</p>
      }
    </section>
  `,
})
export class McpChangeDetailComponent {
  private readonly route = inject(ActivatedRoute);
  private readonly api = inject(McpChangesService);
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);
  private request?: Subscription;

  private readonly params = toSignal(this.route.paramMap, { initialValue: null });
  protected readonly id = computed(() => Number(this.params()?.get('id')) || 0);

  protected readonly listRoute = MCP_CHANGES_ROUTE;
  /** From here it is a whole text (an email, legal terms): it scrolls in its own box. */
  protected readonly longLine = 1000;
  readonly change = signal<McpChange | null>(null);
  protected readonly error = signal('');
  protected readonly busy = signal<'approve' | 'discard' | ''>('');
  protected readonly view = computed(() => changeStatusView(this.change()?.status ?? 'unknown'));
  protected readonly expires = computed(() =>
    formatStoreDateTime(this.change()?.expires_at ?? '', this.storeSettings.timezone()),
  );

  constructor() {
    // Another notice opens the same screen with another change.
    effect(() => {
      const id = this.id();
      untracked(() => {
        if (id) return this.load();
        this.request?.unsubscribe();
        this.change.set(null);
        this.error.set('Ese enlace no es válido. Vuelve a la lista de cambios.');
      });
    });
  }

  load(): void {
    this.change.set(null);
    this.busy.set('');
    this.run(this.api.get(this.id()));
  }

  answer(choice: 'approve' | 'discard'): void {
    const change = this.change();
    if (!change || this.busy()) return;
    this.busy.set(choice);
    this.run(this.api.answer(change.id, choice));
  }

  private run(request: ReturnType<McpChangesService['get']>): void {
    this.request?.unsubscribe();
    this.error.set('');
    this.request = request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (change) => {
        this.busy.set('');
        this.change.set(change);
      },
      error: (error: unknown) => {
        this.busy.set('');
        this.error.set(parseApiError(error).userMessage);
      },
    });
  }
}
