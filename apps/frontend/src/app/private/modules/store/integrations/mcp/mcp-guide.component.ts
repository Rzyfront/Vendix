import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { parseApiError } from '../../../../../core/utils/parse-api-error';
import {
  ButtonComponent,
  IconComponent,
  ScrollableTabsComponent,
  ToastService,
} from '../../../../../shared/components';
import { type McpGuide, McpService } from './mcp.service';

/**
 * How to connect each program. The text comes from the server, which checks the
 * permission: do not write it here, the code of the web is public.
 */
@Component({
  selector: 'app-mcp-guide',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [ButtonComponent, IconComponent, ScrollableTabsComponent],
  template: `
    <section
      class="space-y-4 rounded-2xl border border-border bg-surface p-4 md:p-6"
      aria-labelledby="mcp-guide"
    >
      <h2 id="mcp-guide" class="text-sm font-bold text-text-primary">Cómo conectarse</h2>
      @if (guide(); as g) {
        <app-scrollable-tabs
          size="sm"
          ariaLabel="Programas"
          [tabs]="tabs()"
          [activeTab]="program()?.id ?? ''"
          (tabChange)="selected.set($event)"
        />
        @if (program(); as p) {
          @if (p.note) {
            <p class="text-sm text-text-secondary">{{ p.note }}</p>
          }
          <ol class="space-y-4">
            @for (step of p.steps; track $index) {
              <li class="flex gap-3">
                <span
                  class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-bold text-primary-on-tint"
                  aria-hidden="true"
                  >{{ $index + 1 }}</span
                >
                <div class="min-w-0 flex-1 space-y-2">
                  <p class="text-sm text-text-primary">{{ step.text }}</p>
                  @if (step.copy; as text) {
                    <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
                      <code
                        class="min-w-0 flex-1 break-all rounded-xl border border-border bg-background px-3 py-2 font-mono text-xs text-text-primary"
                        >{{ text }}</code
                      >
                      <app-button
                        variant="outline"
                        size="sm"
                        [ariaLabel]="'Copiar el paso ' + ($index + 1)"
                        (clicked)="copy(text)"
                      >
                        <app-icon name="copy" [size]="14" slot="icon" />
                        Copiar
                      </app-button>
                    </div>
                  }
                </div>
              </li>
            }
          </ol>
        }
        <ul class="list-disc space-y-1 border-t border-border pl-5 pt-4 text-xs text-text-secondary">
          @for (tip of g.tips; track tip) {
            <li>{{ tip }}</li>
          }
        </ul>
      } @else if (error()) {
        <div class="flex flex-wrap items-center gap-3" role="alert">
          <p class="min-w-0 flex-1 text-sm text-text-primary">{{ error() }}</p>
          <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
        </div>
      } @else {
        <p class="text-sm text-text-secondary" role="status">Cargando…</p>
      }
    </section>
  `,
})
export class McpGuideComponent {
  private readonly api = inject(McpService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly guide = signal<McpGuide | null>(null);
  protected readonly error = signal('');
  protected readonly selected = signal('');
  protected readonly tabs = computed(() =>
    (this.guide()?.programs ?? []).map(({ id, name }) => ({ id, label: name })),
  );
  protected readonly program = computed(() => {
    const programs = this.guide()?.programs ?? [];
    return programs.find(({ id }) => id === this.selected()) ?? programs[0];
  });

  constructor() {
    this.load();
  }

  protected load(): void {
    this.error.set('');
    this.api
      .guide()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (guide) => this.guide.set(guide),
        error: (error: unknown) => this.error.set(parseApiError(error).userMessage),
      });
  }

  protected async copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.toast.success('Copiado');
    } catch {
      this.toast.warning('No se pudo copiar; selecciona el texto y cópialo a mano.');
    }
  }
}
