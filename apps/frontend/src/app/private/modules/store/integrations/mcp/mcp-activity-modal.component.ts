import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  model,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import {
  BadgeComponent,
  type BadgeVariant,
  ButtonComponent,
  ModalComponent,
  PaginationComponent,
} from '../../../../../shared/components';
import { formatStoreDateTime } from '../../../../../shared/utils/date.util';
import { changeStatusView } from '../mcp-changes/mcp-changes.service';
import { type McpActivity, type McpConnection, McpService } from './mcp.service';

const PAGE_SIZE = 20;
const OUTCOME: Record<McpActivity['outcome'], { label: string; variant: BadgeVariant }> = {
  ok: { label: 'Respondida', variant: 'success' },
  denied: { label: 'No permitida', variant: 'warning' },
  limited: { label: 'Tope alcanzado', variant: 'warning' },
  error: { label: 'Falló', variant: 'error' },
};

/** What one connection asked for, and when. */
@Component({
  selector: 'app-mcp-activity-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [BadgeComponent, ButtonComponent, ModalComponent, PaginationComponent],
  template: `
    <app-modal
      [isOpen]="!!connection()"
      (isOpenChange)="!$event && connection.set(null)"
      [title]="connection()?.name ?? ''"
      [subtitle]="lastUse()"
      size="md"
    >
      @if (error()) {
        <div class="flex flex-wrap items-center gap-3" role="alert">
          <p class="min-w-0 flex-1 text-sm text-text-primary">{{ error() }}</p>
          <app-button variant="outline" size="sm" (clicked)="load(1)">Reintentar</app-button>
        </div>
      } @else if (rows(); as list) {
        <ul class="divide-y divide-border">
          @for (row of list; track row.id) {
            <li class="flex items-center gap-3 py-3" data-testid="mcp-activity">
              <div class="min-w-0 flex-1">
                <p class="text-sm text-text-primary">{{ row.title }}</p>
                <p class="text-xs text-text-secondary">{{ date(row.created_at) }}</p>
              </div>
              <app-badge size="xs" [variant]="row.badge.variant">{{ row.badge.label }}</app-badge>
            </li>
          } @empty {
            <li class="py-3 text-sm text-text-secondary">Aún no ha consultado nada.</li>
          }
        </ul>
        @if (pages() > 1) {
          <app-pagination
            [currentPage]="page()"
            [totalPages]="pages()"
            [total]="total()"
            [limit]="pageSize"
            (pageChange)="load($event)"
          />
        }
      } @else {
        <p class="text-sm text-text-secondary" role="status">Cargando…</p>
      }
    </app-modal>
  `,
})
export class McpActivityModalComponent {
  private readonly api = inject(McpService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);

  /** The open one; `null` closes it. */
  readonly connection = model<McpConnection | null>(null);

  protected readonly pageSize = PAGE_SIZE;
  private readonly activity = signal<McpActivity[] | null>(null);
  /** A proposal shows how it ended up: being answered is not being applied. */
  protected readonly rows = computed(() =>
    this.activity()?.map((row) => ({
      ...row,
      badge: row.change_status ? changeStatusView(row.change_status) : OUTCOME[row.outcome],
    })),
  );
  protected readonly total = signal(0);
  protected readonly page = signal(1);
  protected readonly error = signal('');
  protected readonly pages = computed(() => Math.ceil(this.total() / PAGE_SIZE));
  protected readonly lastUse = computed(() => {
    const connection = this.connection();
    if (!connection?.last_used_at) return 'Sin uso';
    const from = connection.last_used_ip ? ` desde ${connection.last_used_ip}` : '';
    return `Último uso: ${this.date(connection.last_used_at)}${from}`;
  });
  private run = 0;

  constructor() {
    effect(() => {
      if (this.connection()) untracked(() => this.load(1));
    });
  }

  load(page: number): void {
    const id = this.connection()?.id;
    if (id === undefined) return;
    const run = ++this.run;
    this.page.set(page);
    this.error.set('');
    this.activity.set(null);
    this.api
      .activity(id, page, PAGE_SIZE)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ rows, total }) => {
          if (run !== this.run) return;
          this.activity.set(rows);
          this.total.set(total);
        },
        error: (error: unknown) => {
          if (run === this.run) this.error.set(parseApiError(error).userMessage);
        },
      });
  }

  protected date(value: string): string {
    return formatStoreDateTime(value, this.settings.timezone());
  }
}
