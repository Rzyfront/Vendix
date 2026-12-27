import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';

import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../shared/components/modal/modal.component';
import { SpinnerComponent } from '../../../../../shared/components/spinner/spinner.component';
import { UserUiService } from '../../../../../shared/services/user-ui.service';
import { clock, distanceText, duration, longDay, resultText } from '../attendance-format';
import { gpsHelp } from '../attendance-gps-help';
import { AttendanceApiService } from '../services/attendance-api.service';
import { AttendanceSessionService } from '../services/attendance-session.service';

/** Tiempo para leer «Entrada registrada» antes de cerrarse sola. */
const DONE_MS = 4_000;
/** El motivo por el que hoy no cuenta es más largo. */
const DONE_WITH_NOTE_MS = 12_000;

/** QUI-1375 · La ventana de marcar: hora, estado y un solo botón. */
@Component({
  selector: 'app-attendance-mark-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent, ModalComponent, SpinnerComponent],
  template: `
    <app-modal [isOpen]="true" title="Asistencia" size="sm" (cancel)="session.close()">
      <div
        class="flex flex-col items-center gap-4 text-center"
        data-testid="attendance-mark"
        [attr.data-view]="view()"
      >
        @switch (view()) {
          @case ('loading') {
            <div class="py-10"><app-spinner size="md" /></div>
          }

          @case ('error') {
            <p class="py-4 text-sm text-text-secondary" role="alert">
              No pudimos cargar tu asistencia.
            </p>
            <app-button variant="primary" [fullWidth]="true" (clicked)="session.open()"
              >Reintentar</app-button
            >
          }

          @case ('consent') {
            <span
              class="flex h-14 w-14 items-center justify-center rounded-full bg-primary/10 text-primary"
            >
              <app-icon name="map-pin" [size]="28" />
            </span>
            @if (session.consent(); as consent) {
              <h3 class="text-lg font-bold text-text-primary">{{ consent.title }}</h3>
              <div class="space-y-3 text-left text-sm text-text-secondary">
                @for (paragraph of consentText(); track $index) {
                  <p>{{ paragraph }}</p>
                }
              </div>
              <div class="flex w-full flex-col gap-2">
                <app-button
                  variant="primary"
                  size="lg"
                  [fullWidth]="true"
                  [loading]="session.sending()"
                  (clicked)="session.acceptConsent()"
                >
                  Aceptar y continuar
                </app-button>
                <app-button variant="ghost" [fullWidth]="true" (clicked)="session.close()"
                  >Ahora no</app-button
                >
              </div>
            } @else if (session.message()) {
              <app-button variant="outline" (clicked)="session.loadConsent()"
                >Reintentar</app-button
              >
            } @else {
              <div class="py-6"><app-spinner size="md" /></div>
            }
          }

          @case ('help') {
            <span
              class="flex h-14 w-14 items-center justify-center rounded-full bg-warning/10 text-warning"
            >
              <app-icon name="map-pin" [size]="28" />
            </span>
            <div>
              <h3 class="text-lg font-bold text-text-primary">Activa tu ubicación</h3>
              <p class="text-sm text-text-secondary">
                La necesitas para marcar. Puedes seguir usando Vendix sin ella.
              </p>
            </div>
            <div class="w-full space-y-3 text-left">
              @for (group of helpSteps(); track group.title) {
                <section class="rounded-2xl border border-border p-4">
                  <h4 class="mb-2 text-sm font-bold text-text-primary">{{ group.title }}</h4>
                  <ol class="list-decimal space-y-1 pl-5 text-sm text-text-secondary">
                    @for (step of group.steps; track step) {
                      <li>{{ step }}</li>
                    }
                  </ol>
                </section>
              }
            </div>
            <div class="flex w-full flex-col gap-2">
              <app-button
                variant="primary"
                size="lg"
                [fullWidth]="true"
                [loading]="session.locating()"
                (clicked)="session.retryLocation()"
              >
                Ya la activé
              </app-button>
              <app-button variant="ghost" [fullWidth]="true" (clicked)="session.close()"
                >Ahora no</app-button
              >
            </div>
          }

          @case ('marked') {
            <span
              class="flex h-20 w-20 items-center justify-center rounded-full bg-success/10 text-success"
            >
              <app-icon name="check" [size]="44" />
            </span>
            <div role="status">
              <h3 class="text-lg font-bold text-text-primary">{{ markedTitle() }}</h3>
              <p class="text-4xl font-bold tabular-nums text-text-primary">{{ markedTime() }}</p>
              @if (markedDetail()) {
                <p class="mt-1 text-sm text-text-secondary">{{ markedDetail() }}</p>
              }
            </div>
            <app-button variant="primary" size="lg" [fullWidth]="true" (clicked)="session.close()"
              >Listo</app-button
            >
          }

          @case ('mark') {
            <div>
              <p class="text-sm text-text-secondary first-letter:uppercase">{{ today() }}</p>
              <p
                class="text-5xl font-bold tabular-nums text-text-primary"
                data-testid="attendance-time"
              >
                {{ time() }}
              </p>
              @if (place(); as label) {
                <p class="mt-1 text-sm text-text-secondary">{{ label }}</p>
              }
            </div>

            <p
              class="inline-flex min-h-8 items-center gap-1.5 rounded-full px-3 text-sm font-semibold"
              [class]="stateClass()"
            >
              {{ stateText() }}
            </p>

            <p class="flex min-h-6 items-center gap-1.5 text-sm" [class]="gpsClass()" role="status">
              @if (session.locating()) {
                <app-icon name="loader-2" [size]="16" [spin]="true" /> Buscando tu ubicación…
              } @else if (gpsText()) {
                <app-icon name="map-pin" [size]="16" /> {{ gpsText() }}
              }
            </p>

            @if (session.suggestPhone() && !help.phone) {
              <p class="rounded-xl bg-warning/10 px-3 py-2 text-sm text-text-primary">
                Este equipo no ubica con precisión. Marca desde tu teléfono.
              </p>
            }

            <app-button
              variant="primary"
              size="lg"
              customClasses="!h-14 text-base"
              [fullWidth]="true"
              [loading]="session.sending()"
              data-testid="attendance-mark-button"
              (clicked)="session.mark()"
            >
              {{ session.kind() === 'check_in' ? 'Marcar entrada' : 'Marcar salida' }}
            </app-button>
          }

          @case ('done') {
            <span
              class="flex h-14 w-14 items-center justify-center rounded-full bg-success/10 text-success"
            >
              <app-icon name="user-check" [size]="28" />
            </span>
            <h3 class="text-lg font-bold text-text-primary">Asistencia completa</h3>
            <p class="text-sm text-text-secondary">
              Entrada {{ checkIn() }} · Salida {{ checkOut() }}
            </p>
          }

          @case ('closed') {
            <span
              class="flex h-14 w-14 items-center justify-center rounded-full bg-text-secondary/10 text-text-secondary"
            >
              <app-icon name="clock" [size]="28" />
            </span>
            <p class="text-sm text-text-secondary">{{ closedText() }}</p>
          }
        }

        @if (session.message(); as message) {
          <p class="w-full rounded-xl bg-error/10 px-3 py-2 text-sm text-error" role="alert">
            {{ message }}
          </p>
        }

        @if (view() === 'mark' || view() === 'done' || view() === 'closed') {
          <button
            type="button"
            class="min-h-10 px-3 text-sm font-semibold text-primary-on-tint hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
            (click)="openMine()"
          >
            Mi asistencia
          </button>
        }
      </div>
    </app-modal>
  `,
})
export class AttendanceMarkModalComponent {
  protected readonly session = inject(AttendanceSessionService);
  private readonly api = inject(AttendanceApiService);
  private readonly userUi = inject(UserUiService);

  protected readonly view = this.session.view;
  private readonly now = signal(this.session.now());

  protected readonly help = gpsHelp(
    navigator,
    window.matchMedia?.('(display-mode: standalone)').matches ?? false,
  );
  protected readonly helpSteps = computed(() => {
    const device = {
      title: this.help.phone ? 'En tu teléfono' : 'En tu computador',
      steps: this.help.device,
    };
    const browser = { title: 'En Vendix', steps: this.help.browser };
    // Primero lo que falla: el permiso de la página o la ubicación del equipo.
    return this.session.problem() === 'permission_denied' ? [browser, device] : [device, browser];
  });

  protected readonly consentText = computed(() => this.session.consent()?.text.split('\n\n') ?? []);
  protected readonly time = computed(() => this.clock(this.now()));
  protected readonly today = computed(() => longDay(this.session.status()?.workday?.work_date));
  protected readonly place = computed(() => this.session.status()?.place?.label ?? '');
  protected readonly checkIn = computed(() =>
    this.clock(this.session.status()?.record?.check_in_at),
  );
  protected readonly checkOut = computed(() =>
    this.clock(this.session.status()?.record?.check_out_at),
  );

  /** Minutos desde la hora de entrada; negativo si aún no llega. */
  private readonly sinceStart = computed(() => {
    const start = this.session.status()?.workday?.expected_start_at;
    return start ? Math.floor((this.now() - Date.parse(start)) / 60_000) : null;
  });

  protected readonly stateText = computed(() => {
    const status = this.session.status();
    if (this.session.kind() === 'check_out') {
      const since = Date.parse(status?.record?.check_in_at ?? '');
      const minutes = Math.max(0, Math.floor((this.now() - since) / 60_000));
      return `Entraste ${this.checkIn()} · ${duration(minutes)} h`;
    }
    const start = this.clock(status?.workday?.expected_start_at);
    return start ? `Tu entrada es a las ${start}` : 'Tu entrada está abierta';
  });
  protected readonly stateClass = computed(() =>
    this.session.kind() === 'check_in' && (this.sinceStart() ?? 0) > 0
      ? 'bg-warning/10 text-text-primary'
      : 'bg-primary/10 text-primary-on-tint',
  );

  protected readonly gpsText = computed(() => {
    if (this.session.problem() === 'timeout') return 'No logramos ubicarte. Intenta de nuevo.';
    const position = this.session.position();
    if (!position)
      return this.session.kind() === 'check_in' ? 'Se usará tu ubicación al marcar' : '';
    const distance = distanceText(position.distance_m);
    return {
      in_range: `Estás a ${distance}, dentro del rango`,
      out_of_range: `Estás a ${distance}, fuera del rango`,
      low_accuracy: 'Tu ubicación no es precisa todavía',
    }[position.verdict];
  });
  protected readonly gpsClass = computed(() => {
    const verdict = this.session.position()?.verdict;
    return verdict === 'in_range'
      ? 'text-success'
      : verdict
        ? 'text-text-primary font-semibold'
        : 'text-text-secondary';
  });

  protected readonly markedTitle = computed(() => {
    const marked = this.session.marked();
    const name = marked?.kind === 'check_out' ? 'Salida' : 'Entrada';
    return marked?.already ? `Ya habías marcado tu ${name.toLowerCase()}` : `${name} registrada`;
  });
  protected readonly markedTime = computed(() =>
    this.session.marked()?.kind === 'check_out' ? this.checkOut() : this.checkIn(),
  );
  private readonly unscoredNote = computed(() => this.session.status()?.record?.unscored_note);
  protected readonly markedDetail = computed(() => {
    const status = this.session.status();
    if (this.session.marked()?.kind === 'check_out') {
      const { check_in_at, check_out_at } = status?.record ?? {};
      if (!check_in_at || !check_out_at) return '';
      const minutes = Math.floor((Date.parse(check_out_at) - Date.parse(check_in_at)) / 60_000);
      return `Tiempo total ${duration(minutes)} h`;
    }
    // El servidor decide: tener hora de entrada no significa que se calificó.
    const { status: result, late_minutes = 0, unscored_note } = status?.record ?? {};
    if (!result) return '';
    return unscored_note || resultText({ status: result, late_minutes });
  });

  protected readonly closedText = computed(() => {
    const status = this.session.status();
    const { closed_reason, workday } = status ?? {};
    if (status?.state !== 'closed') return 'No tienes que marcar asistencia.';
    if (closed_reason === 'too_early')
      return `La entrada se marca desde las ${this.clock(workday?.mark_from_at)}.`;
    if (closed_reason === 'too_late') {
      return `La entrada se podía marcar hasta las ${this.clock(workday?.mark_until_at)}. Pide a quien administra la tienda que la registre.`;
    }
    return 'Hoy no se marca asistencia.';
  });

  constructor() {
    const tick = setInterval(() => this.now.set(this.session.now()), 1_000);
    inject(DestroyRef).onDestroy(() => clearInterval(tick));
    effect((onCleanup) => {
      if (this.view() !== 'marked') return;
      const note = this.session.marked()?.kind === 'check_in' && this.unscoredNote();
      const timer = setTimeout(() => this.session.close(), note ? DONE_WITH_NOTE_MS : DONE_MS);
      onCleanup(() => clearTimeout(timer));
    });
  }

  protected openMine(): void {
    this.session.close();
    this.userUi.openProfile('asistencia');
  }

  private clock(at: string | number | null | undefined): string {
    return clock(at, this.api.timezone());
  }
}
