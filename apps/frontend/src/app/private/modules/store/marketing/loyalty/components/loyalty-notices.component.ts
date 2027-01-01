import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize, forkJoin } from 'rxjs';

import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import {
  ButtonComponent,
  SelectorComponent,
  ToastService,
  type SelectorOption,
} from '../../../../../../shared/components';
import {
  LoyaltyService,
  type LoyaltyNoticeSettings,
  type LoyaltyNoticeTemplate,
} from '../services/loyalty.service';

/** A native select has no `null`: an empty text stands for «none». */
const NONE = '';
const CHANNELS: SelectorOption[] = [
  { value: NONE, label: 'Ninguno' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'email', label: 'Correo' },
];
const PER_WEEK: SelectorOption[] = [
  { value: 0, label: 'No enviar' },
  { value: 1, label: '1 por semana' },
  { value: 2, label: '2 por semana' },
];
const AWAY_DAYS = [15, 30, 60, 90];

/** «Avisos a tus clientes»: each choice is saved on its own, like «Dónde se ofrece». */
@Component({
  selector: 'app-loyalty-notices',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, SelectorComponent],
  host: { class: 'block' },
  template: `
    <section
      class="rounded-2xl border border-border bg-surface p-4 md:p-6"
      aria-labelledby="loyalty-notices"
      data-testid="loyalty-notices"
    >
      <h2 id="loyalty-notices" class="text-base font-bold text-text-primary">Avisos a tus clientes</h2>
      <p class="mt-1 text-sm text-text-secondary">
        Premio por vencer, un sello para completar, beneficios y tiempo sin volver.
      </p>
      @if (error(); as message) {
        <div class="mt-4 flex flex-wrap items-center gap-3" role="alert">
          <p class="text-sm text-text-primary">{{ message }}</p>
          <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
        </div>
      } @else if (settings(); as current) {
        <div class="mt-4 grid gap-4 sm:grid-cols-2">
          <app-selector
            label="Enviar también por"
            helpText="Solo a quien aceptó promociones y no guardó la tarjeta en Google."
            [options]="channels"
            [value]="channel()"
            [disabled]="saving()"
            (valueChange)="pickChannel($event)"
          />
          @if (channel() === 'whatsapp') {
            <app-selector
              label="Plantilla de WhatsApp"
              placeholder="Escoge una plantilla"
              [options]="templateOptions()"
              [value]="templateId()"
              [errorText]="templateProblem()"
              [disabled]="saving()"
              (valueChange)="pickTemplate($event)"
            />
          }
          <app-selector
            label="Máximo por cliente"
            [options]="perWeek"
            [value]="current.per_week"
            [disabled]="saving()"
            (valueChange)="save({ per_week: +$event! })"
          />
          <app-selector
            label="Recordar a quien no vuelve"
            [options]="awayOptions()"
            [value]="current.away_days ?? none"
            [disabled]="saving()"
            (valueChange)="save({ away_days: $event ? +$event : null })"
          />
        </div>
        @if (pending()) {
          <p class="mt-3 text-sm text-text-primary" role="status" data-testid="loyalty-notices-pending">
            @if (usable().length) {
              Escoge la plantilla para guardar el cambio a WhatsApp.
            } @else {
              Aún no tienes una plantilla que sirva. Créala en Configuración → Plantillas → WhatsApp: de
              {{ templateHelp }}
            }
          </p>
        }
      } @else {
        <p class="mt-4 text-sm text-text-secondary">Cargando…</p>
      }
    </section>
  `,
})
export class LoyaltyNoticesComponent {
  private readonly api = inject(LoyaltyService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly none = NONE;
  protected readonly templateHelp =
    'promociones, con {{1}} para el nombre, {{2}} para el aviso y el texto «Responde BAJA para no recibir más».';
  protected readonly channels = CHANNELS;
  protected readonly perWeek = PER_WEEK;

  readonly settings = signal<LoyaltyNoticeSettings | null>(null);
  private readonly templates = signal<LoyaltyNoticeTemplate[]>([]);
  protected readonly error = signal('');
  protected readonly saving = signal(false);
  /** WhatsApp was chosen and still has no template: nothing is saved until there is one. */
  readonly pending = signal(false);

  protected readonly channel = computed(() =>
    this.pending() ? 'whatsapp' : (this.settings()?.channel ?? NONE),
  );
  readonly usable = computed(() => this.templates().filter(({ problem }) => !problem));
  private readonly chosen = computed(() =>
    this.templates().find(({ id }) => id === this.settings()?.template_id),
  );
  /** While it is pending, the saved one is not good: it is not shown as chosen. */
  protected readonly templateId = computed(() => (this.pending() ? null : (this.chosen()?.id ?? null)));
  /** The one in use stopped being good: the notices are not going out. */
  protected readonly templateProblem = computed(() => {
    if (this.pending()) return '';
    const chosen = this.chosen();
    return chosen ? (chosen.problem ?? '') : 'Escoge otra plantilla: la anterior ya no existe.';
  });
  protected readonly templateOptions = computed<SelectorOption[]>(() =>
    this.templates()
      .filter(({ id, problem }) => !problem || id === this.templateId())
      .map(({ id, name, language, problem }) => ({
        value: id,
        label: `${name} (${language})`,
        disabled: !!problem,
      })),
  );
  protected readonly awayOptions = computed<SelectorOption[]>(() => {
    const saved = this.settings()?.away_days;
    const days = [...new Set([...AWAY_DAYS, ...(saved ? [saved] : [])])].sort((a, b) => a - b);
    return [
      { value: NONE, label: 'No recordar' },
      ...days.map((value) => ({ value, label: `A los ${value} días` })),
    ];
  });

  constructor() {
    this.load();
  }

  load(): void {
    this.error.set('');
    forkJoin([this.api.noticeSettings(), this.api.noticeTemplates()])
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ([settings, templates]) => {
          this.templates.set(templates);
          this.settings.set(settings);
        },
        error: (error: unknown) => this.error.set(parseApiError(error).userMessage),
      });
  }

  pickChannel(value: string | number | null): void {
    if (value === 'whatsapp') {
      const saved = this.chosen();
      if (!saved || saved.problem) this.pending.set(true);
      else this.save({ channel: 'whatsapp', template_id: saved.id });
      return;
    }
    const channel = value === 'email' ? 'email' : null;
    const unchanged = channel === (this.settings()?.channel ?? null);
    this.pending.set(false);
    if (!unchanged) this.save({ channel });
  }

  pickTemplate(value: string | number | null): void {
    if (value) this.save({ channel: 'whatsapp', template_id: Number(value) });
  }

  /** Painted at once; if it fails, what is saved comes back. */
  save(change: Partial<LoyaltyNoticeSettings>): void {
    const before = this.settings();
    if (!before || this.saving()) return;
    const pending = this.pending();
    this.saving.set(true);
    this.settings.set({ ...before, ...change });
    if (change.template_id) this.pending.set(false);
    this.api
      .saveNoticeSettings(change)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.saving.set(false)),
      )
      .subscribe({
        next: (saved) => {
          this.settings.set(saved);
          this.toast.success('Avisos guardados');
        },
        error: (error: unknown) => {
          this.settings.set(before);
          this.pending.set(pending);
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }
}
