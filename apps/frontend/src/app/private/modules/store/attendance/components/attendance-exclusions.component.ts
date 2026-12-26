import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';

import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { InputComponent } from '../../../../../shared/components/input/input.component';
import { SelectorComponent } from '../../../../../shared/components/selector/selector.component';
import { SpinnerComponent } from '../../../../../shared/components/spinner/spinner.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { SettingChoiceComponent } from '../../settings/center/components/setting-choice.component';
import { day } from '../attendance-format';
import type { AttendanceExclusion, AttendancePerson } from '../attendance.models';
import { AttendanceApiService } from '../services/attendance-api.service';

/**
 * QUI-1375 · Personas que no marcan aunque su rol sí. Cada cambio se guarda de
 * una vez. Con `userId` es la exclusión de esa persona (su ficha).
 */
@Component({
  selector: 'app-attendance-exclusions',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [
    ButtonComponent,
    FormsModule,
    InputComponent,
    SelectorComponent,
    SettingChoiceComponent,
    SpinnerComponent,
  ],
  template: `
    @if (error()) {
      <div class="flex items-center justify-between gap-4 px-4 py-3" role="alert">
        <p class="text-sm text-text-primary">{{ error() }}</p>
        <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
      </div>
    } @else if (rows() === null) {
      <div class="flex justify-center p-6"><app-spinner size="md" /></div>
    } @else {
      <ul class="divide-y divide-border">
        @for (row of shown(); track row.id) {
          <li class="flex items-center justify-between gap-4 px-4 py-3" data-testid="exclusion">
            <div class="min-w-0">
              @if (!userId()) {
                <p class="truncate text-sm font-semibold text-text-primary">{{ row.user_name }}</p>
              }
              <p class="text-xs text-text-secondary">
                {{ period(row) }}@if (row.reason) {<span> · {{ row.reason }}</span>}
              </p>
            </div>
            <app-button variant="outline-danger" size="sm" [disabled]="busy()" (clicked)="remove(row)">Quitar</app-button>
          </li>
        } @empty {
          <li class="px-4 py-3 text-sm text-text-secondary">
            {{ userId() ? 'Marca asistencia si su rol o la lista lo piden.' : 'Nadie está excluido.' }}
          </li>
        }
      </ul>

      @if (adding()) {
        <div class="space-y-3 border-t border-border p-4">
          @if (!userId()) {
            <app-selector
              label="Persona"
              placeholder="Elige a quién"
              [searchable]="true"
              [options]="options()"
              [ngModel]="person()"
              (ngModelChange)="person.set($event)"
            />
          }
          <app-setting-choice
            ariaLabel="Duración"
            [options]="modes"
            [value]="mode()"
            (changed)="mode.set($event)"
          />
          @if (mode() === 'dates') {
            <div class="grid grid-cols-2 gap-3">
              <app-input label="Desde" type="date" [ngModel]="from()" (ngModelChange)="from.set($event)" />
              <app-input label="Hasta" type="date" [ngModel]="to()" (ngModelChange)="to.set($event)" />
            </div>
          }
          <app-input
            label="Motivo (opcional)"
            [maxlength]="300"
            [ngModel]="reason()"
            (ngModelChange)="reason.set($event)"
          />
          <div class="flex justify-end gap-2">
            <app-button variant="outline" size="sm" (clicked)="adding.set(false)">Cancelar</app-button>
            <app-button variant="primary" size="sm" [disabled]="!ready()" [loading]="busy()" (clicked)="add()">Excluir</app-button>
          </div>
        </div>
      } @else {
        <div class="border-t border-border p-3">
          <app-button variant="outline" size="sm" data-testid="exclusion-add" (clicked)="start()">
            {{ userId() ? 'Excluir de asistencia' : 'Excluir a alguien' }}
          </app-button>
        </div>
      }
    }
  `,
})
export class AttendanceExclusionsComponent {
  private readonly api = inject(AttendanceApiService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly destroyRef = inject(DestroyRef);

  readonly userId = input<number | null>(null);
  readonly people = input<readonly AttendancePerson[]>([]);

  protected readonly rows = signal<AttendanceExclusion[] | null>(null);
  protected readonly error = signal('');
  protected readonly busy = signal(false);
  protected readonly adding = signal(false);
  protected readonly person = signal<number | null>(null);
  protected readonly mode = signal<'always' | 'dates'>('always');
  protected readonly from = signal('');
  protected readonly to = signal('');
  protected readonly reason = signal('');

  protected readonly modes = [
    { value: 'always' as const, label: 'Siempre' },
    { value: 'dates' as const, label: 'Entre fechas' },
  ];
  protected readonly shown = computed(() => {
    const id = this.userId();
    return (this.rows() ?? []).filter((row) => !id || row.user_id === id);
  });
  protected readonly options = computed(() =>
    this.people().map(({ id, name }) => ({ value: id, label: name })),
  );
  protected readonly ready = computed(() => {
    const dated = this.from() || this.to();
    const ordered = !this.from() || !this.to() || this.from() <= this.to();
    return !!(this.userId() ?? this.person()) && (this.mode() === 'always' || (!!dated && ordered));
  });

  constructor() {
    this.load();
  }

  protected load(): void {
    this.error.set('');
    this.api
      .exclusions()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => this.rows.set(rows),
        error: (error) => this.error.set(parseApiError(error).userMessage),
      });
  }

  protected period({ starts_on, ends_on }: AttendanceExclusion): string {
    if (starts_on && ends_on) return `Del ${day(starts_on)} al ${day(ends_on)}`;
    if (starts_on) return `Desde el ${day(starts_on)}`;
    return ends_on ? `Hasta el ${day(ends_on)}` : 'Siempre';
  }

  protected start(): void {
    this.person.set(null);
    this.mode.set('always');
    this.from.set('');
    this.to.set('');
    this.reason.set('');
    this.adding.set(true);
  }

  protected add(): void {
    const user_id = this.userId() ?? this.person();
    if (!user_id || !this.ready() || this.busy()) return;
    const dated = this.mode() === 'dates';
    this.save(
      this.api.exclude({
        user_id,
        starts_on: (dated && this.from()) || null,
        ends_on: (dated && this.to()) || null,
        reason: this.reason().trim() || null,
      }),
      'Persona excluida',
    );
  }

  protected async remove(row: AttendanceExclusion): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Quitar exclusión',
      message: `${row.user_name} volverá a marcar asistencia. Lo ya registrado no cambia.`,
      confirmText: 'Quitar',
    });
    if (confirmed) this.save(this.api.removeExclusion(row.id), 'Exclusión quitada');
  }

  private save(request: ReturnType<AttendanceApiService['exclusions']>, done: string): void {
    this.busy.set(true);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (rows) => {
        this.rows.set(rows);
        this.adding.set(false);
        this.busy.set(false);
        this.toast.success(done);
      },
      error: (error) => {
        this.busy.set(false);
        this.toast.error(parseApiError(error).userMessage);
      },
    });
  }
}
