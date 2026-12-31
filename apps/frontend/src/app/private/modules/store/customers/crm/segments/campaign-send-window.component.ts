import { Component, computed, inject, input, output } from '@angular/core';
import { takeUntilDestroyed, toObservable, toSignal } from '@angular/core/rxjs-interop';
import { catchError, map, of, startWith, switchMap, tap, timer } from 'rxjs';
import { IconComponent } from '../../../../../../shared/components';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CampaignSendWindow } from '../shared/crm-segments.interface';
import { formatColombiaDateTime, formatDateTime } from '../shared/crm.utils';

/** The hours open or close while the person reads: asked again this often. */
const REFRESH_MS = 60_000;

const REASONS: Record<NonNullable<CampaignSendWindow['reason']>, string> = {
  sunday: 'Los domingos no se puede enviar publicidad.',
  holiday: 'Ese día es festivo y no se puede enviar publicidad.',
  before_hours: 'A esa hora todavía no se puede enviar publicidad.',
  after_hours: 'A esa hora ya no se puede enviar publicidad.',
};

/**
 * When the campaign goes out, before confirming it (QUI-1495). Outside the
 * legal hours it says why and the next allowed time, which is when it leaves.
 */
@Component({
  selector: 'app-crm-campaign-send-window',
  standalone: true,
  imports: [IconComponent],
  template: `
    @if (card()) {
      <p class="flex items-start gap-2 text-sm text-[var(--color-text-secondary)]" data-testid="campaign-send-window">
        <app-icon name="clock" [size]="16" class="mt-0.5 shrink-0"></app-icon>
        <span>
          {{ at() ? 'El beneficio queda en la tarjeta el ' + asked() + '.' : 'El beneficio queda en la tarjeta apenas confirmes.' }}
          @switch (state()) {
            @case ('moved') {
              @if (tooLate()) {
                El aviso <strong>no alcanza a sonar</strong>: el siguiente horario de avisos es el {{ when() }}, cuando el
                doble sello ya terminó.
              } @else {
                Es fuera del horario de avisos de la sede: el aviso saldrá el <strong>{{ when() }}</strong>.
              }
            }
            @case ('allowed') {
              El aviso sale enseguida.
            }
            @case ('unknown') {
              El aviso sale en el horario de avisos de la sede.
            }
          }
          En iPhone no suena: lo ven al abrir su tarjeta.
        </span>
      </p>
    } @else {
    @switch (state()) {
      @case ('moved') {
        <div
          class="flex items-start gap-2 rounded-xl bg-[var(--color-warning)]/10 p-3 text-sm text-[var(--color-text-primary)]"
          role="status"
          data-testid="campaign-send-window"
        >
          <app-icon name="calendar-clock" [size]="16" class="mt-0.5 shrink-0"></app-icon>
          <p>
            {{ reason() }} Saldrá el <strong>{{ when() }}</strong>, la siguiente hora permitida.
            <span class="block text-xs text-[var(--color-text-secondary)]">{{ hours }}</span>
          </p>
        </div>
      }
      @case ('allowed') {
        <p class="flex items-center gap-2 text-sm text-[var(--color-text-secondary)]" data-testid="campaign-send-window">
          <app-icon name="clock" [size]="16" class="shrink-0"></app-icon>
          <span>
            @if (at()) {
              Sale el <strong>{{ when() }}</strong>, hora de Colombia.
            } @else {
              Sale apenas confirmes. Lo que no alcance a salir hoy sigue en el siguiente horario permitido.
            }
          </span>
        </p>
      }
      @case ('unknown') {
        <p class="text-sm text-[var(--color-text-secondary)]" data-testid="campaign-send-window">
          {{ hours }} Fuera de ese horario queda para la siguiente hora permitida.
        </p>
      }
    }
    }
  `,
})
export class CampaignSendWindowComponent {
  private readonly api = inject(CrmSegmentsService);

  /** Date chosen (ISO); `null` = when confirmed. */
  readonly at = input<string | null>(null);
  /** The loyalty card has the benefit at once; only its notice waits (QUI-1492). */
  readonly card = input(false);
  /** When the benefit ends (ISO): a notice after that says nothing. */
  readonly endsAt = input<string | null>(null);
  /** It will not go out when asked, but at the next allowed time. */
  readonly movedChange = output<boolean>();

  protected readonly hours =
    'La ley permite enviar publicidad de lunes a viernes de 7 a. m. a 7 p. m. y los sábados de 8 a. m. a 3 p. m., hora de Colombia; domingos y festivos, no.';

  /** `undefined` while it is read; `null` when it could not be read. */
  private readonly window = toSignal(
    toObservable(computed(() => ({ at: this.at(), card: this.card() }), { equal: (a, b) => a.at === b.at && a.card === b.card })).pipe(
      switchMap(({ at, card }) =>
        (at ? of(0) : timer(0, REFRESH_MS)).pipe(
          switchMap(() => (card ? this.api.campaignSendWindow(at, 'loyalty_card') : this.api.campaignSendWindow(at)).pipe(catchError(() => of(null)))),
          map((value): CampaignSendWindow | null | undefined => value),
          startWith(undefined),
        ),
      ),
      tap((window) => this.movedChange.emit(!this.card() && !!window && !window.allowed)),
      takeUntilDestroyed(),
    ),
    { initialValue: undefined },
  );

  protected readonly state = computed(() => {
    const window = this.window();
    if (window === undefined) return 'loading';
    if (window === null) return 'unknown';
    return window.allowed ? 'allowed' : 'moved';
  });
  protected readonly reason = computed(() => {
    const reason = this.window()?.reason;
    return reason ? REASONS[reason] : '';
  });
  protected readonly asked = computed(() => formatDateTime(this.at()));
  protected readonly tooLate = computed(() => {
    const ends = this.endsAt();
    const sounds = this.window()?.send_at;
    return !!ends && !!sounds && new Date(sounds) >= new Date(ends);
  });
  protected readonly when = computed(() =>
    this.card() ? formatDateTime(this.window()?.send_at) : formatColombiaDateTime(this.window()?.send_at),
  );
}
