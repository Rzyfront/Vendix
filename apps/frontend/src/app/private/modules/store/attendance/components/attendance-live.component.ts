import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { BadgeComponent } from '../../../../../shared/components/badge/badge.component';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { SpinnerComponent } from '../../../../../shared/components/spinner/spinner.component';
import { STATUS_BADGE, clock, longDay, resultText } from '../attendance-format';
import type { AttendanceLive, AttendanceRow } from '../attendance.models';
import { AttendanceApiService } from '../services/attendance-api.service';

const REFRESH_MS = 60_000;

/** QUI-1375 · Quién está ahora. Se actualiza sola con la pantalla a la vista. */
@Component({
  selector: 'app-attendance-live',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [BadgeComponent, ButtonComponent, SpinnerComponent],
  template: `
    @if (live()) {
      @if (error()) {
        <p class="mb-3 rounded-xl bg-error/10 px-3 py-2 text-sm text-error" role="alert">
          {{ error() }}
        </p>
      }
      <div class="mb-3 flex items-center justify-between gap-3">
        <p class="text-sm text-text-secondary first-letter:uppercase">{{ today() }}</p>
        <app-button variant="outline" size="sm" [loading]="loading()" (clicked)="load()"
          >Actualizar</app-button
        >
      </div>
      <div class="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        @for (group of groups(); track group.label) {
          <section
            class="rounded-2xl border border-border bg-surface"
            [attr.aria-label]="group.label"
          >
            <h2
              class="flex items-center justify-between border-b border-border px-4 py-3 text-sm font-bold text-text-primary"
            >
              {{ group.label }}
              <span class="tabular-nums" data-testid="live-count">{{ group.rows.length }}</span>
            </h2>
            <ul class="divide-y divide-border">
              @for (row of group.rows; track row.user_id) {
                <li>
                  <button
                    type="button"
                    class="flex min-h-14 w-full items-center justify-between gap-3 px-4 py-2 text-left transition-colors hover:bg-text-secondary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/20"
                    (click)="picked.emit(row)"
                  >
                    <span class="min-w-0">
                      <span class="block truncate text-sm font-semibold text-text-primary">{{
                        row.user_name
                      }}</span>
                      @if (times(row); as text) {
                        <span class="block text-xs text-text-secondary">{{ text }}</span>
                      }
                      @if (row.unscored_note) {
                        <span class="block text-xs text-text-secondary">{{
                          row.unscored_note
                        }}</span>
                      }
                    </span>
                    @if (row.check_in_at) {
                      <app-badge
                        class="shrink-0 whitespace-nowrap"
                        [variant]="badge[row.status]"
                        size="xs"
                        >{{ resultText(row) }}</app-badge
                      >
                    }
                  </button>
                </li>
              } @empty {
                <li class="px-4 py-3 text-sm text-text-secondary">Nadie</li>
              }
            </ul>
          </section>
        }
      </div>
    } @else if (error()) {
      <div class="flex flex-col items-center gap-3 p-8 text-center" role="alert">
        <p class="text-sm text-text-secondary">{{ error() }}</p>
        <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
      </div>
    } @else {
      <div class="flex justify-center p-10"><app-spinner size="md" /></div>
    }
  `,
})
export class AttendanceLiveComponent {
  private readonly api = inject(AttendanceApiService);
  private readonly destroyRef = inject(DestroyRef);

  readonly picked = output<AttendanceRow>();

  protected readonly badge = STATUS_BADGE;
  protected readonly resultText = resultText;
  protected readonly live = signal<AttendanceLive | null>(null);
  protected readonly loading = signal(false);
  protected readonly error = signal('');
  protected readonly today = computed(() => longDay(this.live()?.work_date));
  protected readonly groups = computed(() => {
    const live = this.live();
    return live
      ? [
          { label: 'En la tienda', rows: live.present },
          { label: 'Sin marcar', rows: live.pending },
          { label: 'Ausentes', rows: live.absent },
          { label: 'Ya salieron', rows: live.finished },
        ]
      : [];
  });

  private again = false;

  constructor() {
    this.load();
    const timer = setInterval(() => {
      if (!document.hidden) this.load();
    }, REFRESH_MS);
    this.destroyRef.onDestroy(() => clearInterval(timer));
  }

  load(): void {
    if (this.loading()) {
      this.again = true;
      return;
    }
    this.again = false;
    this.loading.set(true);
    this.error.set('');
    this.api
      .live()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (live) => {
          this.live.set(live);
          this.loading.set(false);
          // Algo cambió mientras llegaba.
          if (this.again) this.load();
        },
        error: (error) => {
          this.error.set(parseApiError(error).userMessage);
          this.loading.set(false);
        },
      });
  }

  protected times(row: AttendanceRow): string {
    const tz = this.api.timezone();
    const entry = clock(row.check_in_at, tz);
    const exit = clock(row.check_out_at, tz);
    return exit ? `${entry} – ${exit}` : entry && `Desde ${entry}`;
  }
}
