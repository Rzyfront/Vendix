import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
} from '@angular/core';
import { rxResource, takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { type Observable, map, of, switchMap, tap } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../shared/components/input/input.component';
import { ModalComponent } from '../../../../../shared/components/modal/modal.component';
import { SelectorComponent } from '../../../../../shared/components/selector/selector.component';
import { SpinnerComponent } from '../../../../../shared/components/spinner/spinner.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import {
  formatPanelDateTime,
  storeToday,
  toStoreWallClock,
} from '../../../../../shared/utils/date.util';
import { clock, day, distanceText } from '../attendance-format';
import {
  ATTENDANCE_CORRECT,
  type AttendanceMark,
  type AttendancePerson,
  type AttendanceRow,
} from '../attendance.models';
import { AttendanceApiService } from '../services/attendance-api.service';

const KIND = { check_in: 'Entrada', check_out: 'Salida' } as const;

/**
 * QUI-1375 · Historial de una asistencia y su corrección con motivo. Sin `row`
 * registra el día de alguien que no marcó; si resulta que ya marcó, lo dice y
 * abre ese registro para corregirlo, sin reemplazarlo a ciegas.
 */
@Component({
  selector: 'app-attendance-record-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ButtonComponent,
    FormsModule,
    InputComponent,
    ModalComponent,
    SelectorComponent,
    SpinnerComponent,
  ],
  template: `
    <app-modal
      [isOpen]="true"
      [title]="row()?.user_name ?? 'Registrar asistencia'"
      [subtitle]="row() ? date(row()!.work_date) : ''"
      size="md"
      [fullScreenOnMobile]="true"
      (cancel)="closed.emit()"
    >
      <div class="space-y-5">
        @if (record()?.record_id) {
          <section aria-label="Historial">
            <h3 class="mb-2 text-sm font-bold text-text-primary">Historial</h3>
            @if (history.isLoading()) {
              <div class="flex justify-center p-6"><app-spinner size="md" /></div>
            } @else if (history.error()) {
              <div class="flex items-center justify-between gap-4" role="alert">
                <p class="text-sm text-text-secondary">No pudimos cargar el historial.</p>
                <app-button variant="outline" size="sm" (clicked)="history.reload()"
                  >Reintentar</app-button
                >
              </div>
            } @else {
              <ol class="divide-y divide-border rounded-2xl border border-border">
                @for (mark of marks(); track mark.id) {
                  <li class="px-4 py-3" data-testid="attendance-history">
                    <p class="text-sm font-semibold text-text-primary">
                      {{ kinds[mark.kind] }} {{ at(mark.at) }}
                    </p>
                    <p class="text-xs text-text-secondary">{{ source(mark) }}</p>
                    @if (mark.source === 'correction') {
                      <p class="text-xs text-text-secondary">
                        Antes: {{ mark.previous_at ? at(mark.previous_at) : 'sin marca' }}
                      </p>
                      <p class="text-xs text-text-primary">Motivo: {{ mark.reason }}</p>
                    }
                    @if (mark.risk_flags.length) {
                      <p class="text-xs font-medium text-warning">Ubicación para revisar</p>
                    }
                  </li>
                }
              </ol>
            }
          </section>
        }

        @if (record()?.unscored_note; as note) {
          <p class="text-sm text-text-secondary" data-testid="attendance-unscored">{{ note }}</p>
        }

        @if (canCorrect()) {
          <section class="space-y-3" aria-label="Corregir">
            @if (row()) {
              <h3 class="text-sm font-bold text-text-primary">Corregir</h3>
            } @else {
              <div class="grid gap-3 sm:grid-cols-2">
                <app-selector
                  label="Persona"
                  placeholder="Elige a quién"
                  [searchable]="true"
                  [options]="options()"
                  [ngModel]="person()"
                  (ngModelChange)="person.set($event)"
                />
                <app-input
                  label="Día"
                  type="date"
                  [max]="today()"
                  [ngModel]="workDate()"
                  (ngModelChange)="workDate.set($event)"
                />
              </div>
            }
            @if (existing(); as found) {
              <p
                class="rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-text-primary"
                role="alert"
                data-testid="attendance-existing"
              >
                {{ found.user_name }} ya tiene {{ marksOf(found) }}. Si guardas, corriges ese
                registro.
              </p>
            }
            <div class="grid gap-3 sm:grid-cols-2">
              <app-input
                label="Entrada"
                type="datetime-local"
                [ngModel]="checkIn()"
                (ngModelChange)="checkIn.set($event)"
              />
              <app-input
                label="Salida"
                type="datetime-local"
                [ngModel]="checkOut()"
                (ngModelChange)="checkOut.set($event)"
              />
            </div>
            <app-input
              label="Motivo"
              [required]="true"
              [maxlength]="300"
              [ngModel]="reason()"
              (ngModelChange)="reason.set($event)"
            />
          </section>
        }
      </div>

      <div slot="footer" class="flex w-full justify-end gap-3">
        <app-button variant="outline" (clicked)="closed.emit()">Cerrar</app-button>
        @if (canCorrect()) {
          <app-button
            variant="primary"
            [disabled]="!ready()"
            [loading]="saving()"
            (clicked)="save()"
          >
            {{ record() ? 'Guardar corrección' : 'Registrar' }}
          </app-button>
        }
      </div>
    </app-modal>
  `,
})
export class AttendanceRecordModalComponent {
  private readonly api = inject(AttendanceApiService);
  private readonly auth = inject(AuthFacade);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly row = input<AttendanceRow | null>(null);
  readonly people = input<readonly AttendancePerson[]>([]);
  readonly closed = output<void>();
  readonly corrected = output<void>();

  protected readonly kinds = KIND;
  protected readonly date = day;
  protected readonly saving = signal(false);
  protected readonly canCorrect = computed(() => this.auth.hasPermission(ATTENDANCE_CORRECT));
  protected readonly today = computed(() => storeToday(this.api.timezone()));
  protected readonly options = computed(() =>
    this.people().map(({ id, name }) => ({ value: id, label: name })),
  );

  protected readonly person = linkedSignal<number | null>(() => this.row()?.user_id ?? null);
  protected readonly workDate = linkedSignal<string>(() => this.row()?.work_date ?? this.today());

  /** Al registrar: lo que esa persona ya marcó ese día. */
  private readonly lookup = rxResource({
    params: () => {
      const user_id = this.person();
      const work_date = this.workDate();
      return !this.row() && user_id && work_date ? { user_id, work_date } : undefined;
    },
    stream: ({ params }) => this.findMarked(params.user_id, params.work_date),
  });
  protected readonly existing = computed(() =>
    this.lookup.hasValue() ? (this.lookup.value() ?? null) : null,
  );
  /** El registro que se corrige: el que abrieron o el que ya existía. */
  protected readonly record = computed(() => this.row() ?? this.existing());

  protected readonly checkIn = linkedSignal(() => this.wallClock(this.record()?.check_in_at));
  protected readonly checkOut = linkedSignal(() => this.wallClock(this.record()?.check_out_at));
  protected readonly reason = signal('');

  /** Solo viaja lo que cambió: lo demás conserva su marca y su origen. */
  private readonly changes = computed(() => ({
    ...(this.checkIn() &&
      this.checkIn() !== this.wallClock(this.record()?.check_in_at) && { check_in: this.checkIn() }),
    ...(this.checkOut() &&
      this.checkOut() !== this.wallClock(this.record()?.check_out_at) && {
        check_out: this.checkOut(),
      }),
  }));
  protected readonly ready = computed(
    () =>
      !!this.person() &&
      !!this.workDate() &&
      !!this.checkIn() &&
      Object.keys(this.changes()).length > 0 &&
      !!this.reason().trim() &&
      !this.lookup.isLoading(),
  );

  protected readonly history = rxResource({
    params: () => this.record()?.record_id ?? undefined,
    stream: ({ params }) => (params ? this.api.history(params) : of(undefined)),
  });
  protected readonly marks = computed(() =>
    this.history.hasValue() ? (this.history.value()?.marks ?? []) : [],
  );

  protected at(iso: string): string {
    return formatPanelDateTime(iso, this.api.timezone(), {
      day: '2-digit',
      month: '2-digit',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });
  }

  protected source({ source, actor_name, distance_m, created_at }: AttendanceMark): string {
    if (source === 'correction')
      return `Corregida por ${actor_name ?? 'el administrador'} el ${this.at(created_at)}`;
    if (source !== 'person') return 'Automática';
    return distance_m === null ? 'Marcada' : `Marcada a ${distanceText(distance_m)} del punto`;
  }

  protected marksOf({ check_in_at, check_out_at }: AttendanceRow): string {
    const zone = this.api.timezone();
    return [
      check_in_at && `entrada a las ${clock(check_in_at, zone)}`,
      check_out_at && `salida a las ${clock(check_out_at, zone)}`,
    ]
      .filter(Boolean)
      .join(' y ');
  }

  private findMarked(user_id: number, day: string): Observable<AttendanceRow | null> {
    return this.api
      .records({ user_id, date_from: day, date_to: day, limit: 1 })
      .pipe(
        map(({ rows }) => rows.find((row) => row.check_in_at || row.check_out_at) ?? null),
      );
  }

  protected save(): void {
    const user_id = this.person();
    if (!user_id || !this.ready() || this.saving()) return;
    this.saving.set(true);
    const correction = {
      user_id,
      work_date: this.workDate(),
      ...this.changes(),
      reason: this.reason().trim(),
    };
    const correcting = !!this.record();
    // La persona pudo marcar con esta ventana abierta: se mira otra vez al registrar.
    const appeared = correcting ? of(null) : this.findMarked(user_id, correction.work_date);
    appeared
      .pipe(
        tap((found) => found && this.lookup.set(found)),
        switchMap((found) => (found ? of(null) : this.api.correct(correction))),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (saved) => {
          if (!saved) {
            this.saving.set(false);
            return;
          }
          this.toast.success(correcting ? 'Asistencia corregida' : 'Asistencia registrada');
          this.corrected.emit();
        },
        error: (error) => {
          this.saving.set(false);
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }

  private wallClock(iso: string | null | undefined): string {
    return iso ? toStoreWallClock(iso, this.api.timezone()) : '';
  }
}
