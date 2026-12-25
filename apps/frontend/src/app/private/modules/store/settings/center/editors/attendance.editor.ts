import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { MultiSelectorComponent } from '../../../../../../shared/components/multi-selector/multi-selector.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { ToggleComponent } from '../../../../../../shared/components/toggle/toggle.component';
import { roleLabel } from '../../../../../../shared/utils/role-label.util';
import { AddressMapPickerComponent } from '../../../../ecommerce/components/address-map-picker/address-map-picker.component';
import { GeocodingService } from '../../../../ecommerce/services/geocoding.service';
import {
  GeolocationError,
  GeolocationService,
} from '../../../../ecommerce/services/geolocation.service';
import { AttendanceExclusionsComponent } from '../../../attendance/components/attendance-exclusions.component';
import { distanceText } from '../../../attendance/attendance-format';
import { gpsHelp } from '../../../attendance/attendance-gps-help';
import type {
  AttendanceDay,
  AttendanceSettings,
  AttendanceSettingsView,
} from '../../../attendance/attendance.models';
import { AttendanceApiService } from '../../../attendance/services/attendance-api.service';
import {
  AttendanceSessionService,
  onDeviceClock,
  positionBody,
} from '../../../attendance/services/attendance-session.service';
import { SettingChoiceComponent } from '../components/setting-choice.component';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsGroupComponent } from '../components/settings-group.component';
import { SettingsPageStateComponent } from '../components/settings-page-state.component';
import { SettingsDraftService } from '../settings-draft.service';

const WEEKDAYS = ['', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'];
const MAX_TOLERANCE = 720;
const MAX_LABEL = 255;
/** Error del GPS que el servidor siempre acepta, aunque el rango sea menor. */
const GPS_MARGIN_M = 100;

type Unit = 'm' | 'km';

/** Entero escrito a mano, o `null` si no lo es o se sale de los límites. */
function wholeNumber(text: unknown, min: number, max: number): number | null {
  const clean = String(text ?? '').trim();
  const value = Number(clean);
  return /^\d+$/.test(clean) && value >= min && value <= max ? value : null;
}

/** QUI-1375 · «Asistencia»: si se lleva, dónde, cuándo y quiénes marcan. */
@Component({
  selector: 'app-attendance-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AddressMapPickerComponent,
    AttendanceExclusionsComponent,
    ButtonComponent,
    FormsModule,
    InputComponent,
    MultiSelectorComponent,
    SettingChoiceComponent,
    SettingRowComponent,
    SettingsGroupComponent,
    SettingsPageStateComponent,
    ToggleComponent,
  ],
  template: `
    @if (form(); as value) {
      <div class="space-y-4" [inert]="saving()">
        <app-settings-group label="Asistencia" [titled]="false">
          <app-setting-row
            settingId="asistencia-activa"
            name="Llevar asistencia"
            hint="Tu equipo marca entrada y salida desde el local"
          >
            <app-toggle
              ariaLabel="Llevar asistencia"
              [checked]="value.enabled"
              (toggled)="patch({ enabled: $event })"
            />
          </app-setting-row>
        </app-settings-group>

        @if (value.enabled) {
          <app-settings-group label="Dónde se marca">
            <app-setting-row
              settingId="asistencia-lugar"
              name="Punto de referencia"
              [hint]="value.place_label ?? (center() ? 'Punto en el mapa' : '')"
              [warning]="center() ? '' : 'Elige el punto en el mapa'"
              layout="stacked"
            >
              <div class="w-full space-y-3">
                <form class="flex items-end gap-2" (ngSubmit)="search()">
                  <app-input
                    class="block flex-1"
                    ariaLabel="Buscar otra dirección"
                    placeholder="Buscar otra dirección"
                    name="address"
                    [ngModel]="query()"
                    (ngModelChange)="query.set($event)"
                  />
                  <app-button
                    type="submit"
                    variant="outline"
                    [disabled]="!query().trim()"
                    [loading]="searching()"
                    >Buscar</app-button
                  >
                </form>
                @if (suggested(); as place) {
                  <app-button variant="outline" size="sm" (clicked)="usePlace(place)"
                    >Usar la dirección de la tienda</app-button
                  >
                }
                <app-address-map-picker
                  class="block"
                  [center]="center()"
                  [radiusM]="radiusValid() ? value.radius_m : null"
                  hint="Toca el mapa o mueve el pin para ajustar el punto."
                  failedText="No pudimos mostrar el mapa. Usa tu ubicación o busca la dirección."
                  (located)="onLocated($event)"
                />
              </div>
            </app-setting-row>

            <app-setting-row
              settingId="asistencia-rango"
              name="Rango"
              [hint]="radiusHint()"
              [warning]="radiusValid() ? '' : radiusLimits()"
              layout="field"
            >
              <div class="flex w-full items-center justify-end gap-2">
                <app-input
                  class="block w-24"
                  ariaLabel="Rango"
                  inputMode="decimal"
                  [ngModel]="radiusText()"
                  (ngModelChange)="onRadius($event)"
                />
                <app-setting-choice
                  ariaLabel="Unidad del rango"
                  [options]="units"
                  [value]="unit()"
                  (changed)="onUnit($event)"
                />
              </div>
            </app-setting-row>

            <app-setting-row
              settingId="asistencia-probar"
              name="Probar mi ubicación"
              [hint]="testText()"
              layout="field"
            >
              <app-button
                variant="outline"
                size="sm"
                [disabled]="!center() || !radiusValid()"
                [loading]="testing()"
                (clicked)="test()"
              >
                Probar
              </app-button>
            </app-setting-row>
            @if (testSteps().length) {
              <ol class="list-decimal space-y-1 py-3 pl-9 pr-4 text-xs text-text-secondary">
                @for (step of testSteps(); track step) {
                  <li>{{ step }}</li>
                }
              </ol>
            }
          </app-settings-group>

          <app-settings-group label="Horario">
            @for (row of value.schedule; track row.weekday) {
              <app-setting-row
                [settingId]="'asistencia-dia-' + row.weekday"
                entry="asistencia-horario"
                [name]="weekdays[row.weekday]"
                [hint]="row.works ? '' : 'No se marca'"
                [warning]="dayProblem(row)"
                layout="stacked"
              >
                <div class="w-full space-y-3">
                  <app-toggle
                    [ariaLabel]="'Se trabaja el ' + weekdays[row.weekday].toLowerCase()"
                    [checked]="row.works"
                    (toggled)="patchDay(row.weekday, { works: $event })"
                  />
                  @if (row.works) {
                    <div class="grid grid-cols-2 gap-3 md:grid-cols-4">
                      <app-input
                        label="Entrada"
                        type="time"
                        [ngModel]="row.start"
                        (ngModelChange)="patchDay(row.weekday, { start: $event })"
                      />
                      <app-input
                        label="Tolerancia (min)"
                        inputMode="numeric"
                        [ngModel]="toleranceText(row)"
                        (ngModelChange)="onTolerance(row.weekday, $event)"
                      />
                      <app-input
                        label="Marcar desde"
                        type="time"
                        [ngModel]="row.mark_from"
                        (ngModelChange)="patchDay(row.weekday, { mark_from: $event })"
                      />
                      <app-input
                        label="Marcar hasta"
                        type="time"
                        [ngModel]="row.mark_until"
                        (ngModelChange)="patchDay(row.weekday, { mark_until: $event })"
                      />
                    </div>
                    <button
                      type="button"
                      class="min-h-8 text-xs font-semibold text-primary-on-tint hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                      (click)="copyDay(row)"
                    >
                      Usar estas horas todos los días
                    </button>
                  }
                </div>
              </app-setting-row>
            }
            <app-setting-row
              settingId="asistencia-renovacion"
              name="Hora de renovación"
              hint="A esta hora empieza otro día y se vuelve a pedir la entrada"
              layout="field"
            >
              <app-input
                class="block w-36"
                ariaLabel="Hora de renovación"
                type="time"
                [ngModel]="value.renewal_time"
                (ngModelChange)="patch({ renewal_time: $event })"
              />
            </app-setting-row>
            <app-setting-row
              settingId="asistencia-cierre"
              name="Salida automática"
              hint="Horas después de la entrada, si alguien olvida salir"
              [warning]="autoCloseProblem()"
              layout="field"
            >
              <app-input
                class="block w-24"
                ariaLabel="Horas para la salida automática"
                inputMode="numeric"
                [ngModel]="autoCloseText()"
                (ngModelChange)="onAutoClose($event)"
              />
            </app-setting-row>
          </app-settings-group>

          <app-settings-group label="Quién marca">
            <app-setting-row
              settingId="asistencia-roles"
              name="Roles"
              [warning]="roleWarning()"
              layout="stacked"
            >
              <div class="flex flex-wrap gap-2" role="group" aria-label="Roles que marcan">
                @for (role of roles(); track role.id) {
                  <button
                    type="button"
                    class="min-h-10 rounded-full border px-3 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                    [class]="
                      value.role_ids.includes(role.id)
                        ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                        : 'border-border bg-surface text-text-secondary hover:bg-text-secondary/10'
                    "
                    [attr.aria-pressed]="value.role_ids.includes(role.id)"
                    (click)="toggleRole(role.id)"
                  >
                    {{ role.label }}
                  </button>
                }
              </div>
            </app-setting-row>
            <app-setting-row
              settingId="asistencia-personas"
              name="También estas personas"
              hint="Aunque su rol no marque"
              layout="field"
            >
              <app-multi-selector
                class="w-full"
                placeholder="Agregar personas"
                [options]="people()"
                [ngModel]="value.user_ids"
                (ngModelChange)="patch({ user_ids: $event ?? [] })"
              />
            </app-setting-row>
          </app-settings-group>

          <app-settings-group label="No marcan">
            <app-attendance-exclusions [people]="view()?.people ?? []" />
          </app-settings-group>
        }
      </div>
    } @else {
      <app-settings-page-state [error]="error()" (retry)="load()" />
    }
  `,
})
export class AttendanceEditor {
  private readonly api = inject(AttendanceApiService);
  private readonly auth = inject(AuthFacade);
  private readonly session = inject(AttendanceSessionService);
  private readonly geo = inject(GeolocationService);
  private readonly geocoding = inject(GeocodingService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly weekdays = WEEKDAYS;
  protected readonly units = [
    { value: 'm' as const, label: 'm' },
    { value: 'km' as const, label: 'km' },
  ];

  protected readonly view = signal<AttendanceSettingsView | null>(null);
  /** Un número mal escrito queda en `NaN`: se ve el aviso y no se guarda. */
  protected readonly form = signal<AttendanceSettings | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly saving = signal(false);

  protected readonly query = signal('');
  protected readonly searching = signal(false);
  protected readonly unit = signal<Unit>('m');
  protected readonly radiusText = signal('');
  protected readonly autoCloseText = signal('');
  private readonly toleranceTexts = signal<Readonly<Record<number, string>>>({});
  protected readonly testing = signal(false);
  protected readonly testText = signal('');
  protected readonly testSteps = signal<readonly string[]>([]);

  protected readonly center = computed(() => {
    const { latitude, longitude } = this.form() ?? {};
    return latitude != null && longitude != null ? { lat: latitude, lng: longitude } : null;
  });
  protected readonly suggested = computed(() => {
    const place = this.view()?.suggested_place;
    const center = this.center();
    return place && (center?.lat !== place.latitude || center?.lng !== place.longitude)
      ? place
      : null;
  });
  protected readonly radiusValid = computed(() => {
    const radius = this.form()?.radius_m ?? NaN;
    const limits = this.view()?.limits;
    return !!limits && radius >= limits.radius_min_m && radius <= limits.radius_max_m;
  });
  protected readonly radiusLimits = computed(() => {
    const limits = this.view()?.limits;
    return limits
      ? `Entre ${distanceText(limits.radius_min_m)} y ${limits.radius_max_m / 1_000} km`
      : '';
  });
  protected readonly radiusHint = computed(() =>
    this.radiusValid() && (this.form()?.radius_m ?? 0) < GPS_MARGIN_M
      ? `El GPS puede fallar hasta ${GPS_MARGIN_M} m: alguien cerca podría marcar`
      : 'Distancia máxima al punto',
  );
  protected readonly roles = computed(() =>
    (this.view()?.roles ?? []).map(({ id, name }) => ({ id, label: roleLabel(name) })),
  );
  protected readonly people = computed(() =>
    (this.view()?.people ?? []).map(({ id, name }) => ({ value: id, label: name })),
  );
  protected readonly roleWarning = computed(() => {
    const { role_ids = [], user_ids = [] } = this.form() ?? {};
    if (role_ids.length + user_ids.length === 0) return 'Elige al menos un rol o una persona';
    // El rol de administrador es de la organización: llega a quienes administran todas las tiendas.
    const admin = this.view()?.roles.find((role) => role.name === 'admin');
    return admin && role_ids.includes(admin.id)
      ? 'Administrador incluye a quienes administran toda la organización. Para que marquen solo algunos, agrégalos como personas.'
      : '';
  });
  protected readonly autoCloseProblem = computed(() => {
    const limits = this.view()?.limits;
    return limits && Number.isNaN(this.form()?.auto_close_hours)
      ? `Entre ${limits.auto_close_min_hours} y ${limits.auto_close_max_hours}`
      : '';
  });

  private readonly dirty = computed(
    () => !!this.form() && JSON.stringify(this.form()) !== JSON.stringify(this.view()?.settings),
  );
  private readonly valid = computed(() => {
    const form = this.form();
    if (!form) return false;
    // Apagada solo se guarda el interruptor: lo demás vuelve a lo guardado.
    if (!form.enabled) return true;
    return (
      !!this.center() &&
      this.radiusValid() &&
      !this.autoCloseProblem() &&
      !!form.renewal_time &&
      form.role_ids.length + form.user_ids.length > 0 &&
      form.schedule.some((row) => row.works) &&
      form.schedule.every((row) => !this.dayProblem(row))
    );
  });

  constructor() {
    inject(SettingsDraftService).register({
      dirty: this.dirty,
      saving: this.saving,
      valid: this.valid,
      save: () => this.save(),
      discard: () => this.reset(),
    });
    this.load();
  }

  protected load(): void {
    this.error.set(null);
    this.api
      .settings()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (view) => this.show(view),
        error: (error) => this.error.set(parseApiError(error).userMessage),
      });
  }

  protected patch(change: Partial<AttendanceSettings>): void {
    this.form.update((form) => form && { ...form, ...change });
  }

  protected patchDay(weekday: number, change: Partial<AttendanceDay>): void {
    this.form.update(
      (form) =>
        form && {
          ...form,
          schedule: form.schedule.map((row) =>
            row.weekday === weekday ? { ...row, ...change } : row,
          ),
        },
    );
  }

  /** Las horas de un día, en todos; qué días se trabaja no cambia. */
  protected copyDay({ start, tolerance_minutes, mark_from, mark_until }: AttendanceDay): void {
    this.toleranceTexts.set({});
    this.form.update(
      (form) =>
        form && {
          ...form,
          schedule: form.schedule.map((row) => ({
            ...row,
            start,
            tolerance_minutes,
            mark_from,
            mark_until,
          })),
        },
    );
  }

  protected dayProblem(row: AttendanceDay): string {
    if (!row.works) return '';
    if (!row.start || !row.mark_from || !row.mark_until) return 'Completa las horas';
    if (Number.isNaN(row.tolerance_minutes)) return `Tolerancia entre 0 y ${MAX_TOLERANCE}`;
    return this.startsInWindow(row) ? '' : 'La entrada debe quedar entre «desde» y «hasta»';
  }

  /** La regla del servidor (`scheduleProblems`): las horas se cuentan desde la renovación. */
  private startsInWindow(row: AttendanceDay): boolean {
    const renewal = this.form()?.renewal_time;
    if (!renewal) return true;
    const minutes = (time: string): number => {
      const [hours, mins] = time.split(':').map(Number);
      return hours * 60 + mins;
    };
    const since = (time: string): number => (minutes(time) - minutes(renewal) + 1_440) % 1_440;
    const start = since(row.start);
    return since(row.mark_from) <= start && start <= (since(row.mark_until) || 1_440);
  }

  protected toleranceText(row: AttendanceDay): string {
    return this.toleranceTexts()[row.weekday] ?? String(row.tolerance_minutes);
  }

  protected onTolerance(weekday: number, text: string): void {
    this.toleranceTexts.update((texts) => ({ ...texts, [weekday]: text }));
    this.patchDay(weekday, { tolerance_minutes: wholeNumber(text, 0, MAX_TOLERANCE) ?? NaN });
  }

  protected onAutoClose(text: string): void {
    const limits = this.view()?.limits;
    if (!limits) return;
    this.autoCloseText.set(text);
    this.patch({
      auto_close_hours:
        wholeNumber(text, limits.auto_close_min_hours, limits.auto_close_max_hours) ?? NaN,
    });
  }

  protected onRadius(text: string): void {
    this.radiusText.set(text);
    const clean = String(text ?? '')
      .trim()
      .replace(',', '.');
    const value = /^\d+(\.\d+)?$/.test(clean) ? Number(clean) : NaN;
    this.patch({ radius_m: Math.round(this.unit() === 'km' ? value * 1_000 : value) });
    this.clearTest();
  }

  /** Cambia cómo se escribe, no el rango. */
  protected onUnit(unit: Unit): void {
    this.unit.set(unit);
    const radius = this.form()?.radius_m ?? NaN;
    if (!Number.isNaN(radius)) this.showRadius(radius, unit);
  }

  protected toggleRole(id: number): void {
    const { role_ids = [] } = this.form() ?? {};
    this.patch({
      role_ids: role_ids.includes(id)
        ? role_ids.filter((other) => other !== id)
        : [...role_ids, id],
    });
  }

  protected usePlace(place: { label: string; latitude: number; longitude: number }): void {
    this.patch({
      place_label: place.label.slice(0, MAX_LABEL),
      latitude: place.latitude,
      longitude: place.longitude,
    });
    this.clearTest();
  }

  protected onLocated({ lat, lng }: { lat: number; lng: number }): void {
    this.patch({ latitude: lat, longitude: lng, place_label: null });
    this.clearTest();
    this.geocoding
      .reverse(lat, lng)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (address) => {
          const center = this.center();
          // El pin se pudo mover otra vez mientras respondía.
          if (address?.address_line1 && center?.lat === lat && center.lng === lng) {
            this.patch({ place_label: address.address_line1.slice(0, MAX_LABEL) });
          }
        },
        // Sin nombre el punto sirve igual.
        error: () => undefined,
      });
  }

  protected search(): void {
    const query = this.query().trim();
    if (!query || this.searching()) return;
    this.searching.set(true);
    this.geocoding
      .forward(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ lat, lng, label }) => {
          this.searching.set(false);
          if (lat === null || lng === null) {
            this.toast.warning('No encontramos esa dirección. Márcala en el mapa.');
            return;
          }
          this.usePlace({ label: label || query, latitude: lat, longitude: lng });
        },
        error: () => {
          this.searching.set(false);
          this.toast.error('No pudimos buscar la dirección. Márcala en el mapa.');
        },
      });
  }

  /** «Estás a 35 m, dentro del rango», con lo que hay en pantalla aunque no esté guardado. */
  protected async test(): Promise<void> {
    const center = this.center();
    const radius_m = this.form()?.radius_m;
    if (!center || !radius_m || this.testing()) return;
    this.testing.set(true);
    this.clearTest();
    try {
      const fix = await this.geo.getPreciseFix({ targetAccuracyM: 30 });
      const place = { latitude: center.lat, longitude: center.lng, radius_m };
      const { message } = await firstValueFrom(
        this.api.testLocation(positionBody(onDeviceClock(fix)), place),
      );
      this.testText.set(message);
    } catch (error) {
      if (!(error instanceof GeolocationError)) {
        this.testText.set(parseApiError(error).userMessage);
      } else if (error.reason === 'timeout') {
        this.testText.set('No logramos ubicarte. Intenta de nuevo.');
      } else {
        const help = gpsHelp(navigator);
        this.testText.set('Activa tu ubicación e intenta de nuevo');
        this.testSteps.set(error.reason === 'permission_denied' ? help.browser : help.device);
      }
    } finally {
      this.testing.set(false);
    }
  }

  private clearTest(): void {
    this.testText.set('');
    this.testSteps.set([]);
  }

  private async save(): Promise<boolean> {
    const form = this.form();
    const saved = this.view()?.settings;
    if (!form || !saved || this.saving()) return false;
    this.saving.set(true);
    try {
      const view = await firstValueFrom(
        this.api.saveSettings(form.enabled ? form : { ...saved, enabled: false }),
      );
      this.show(view);
      // Ya encendida, quien configura puede quedar o dejar de estar en la lista.
      if (saved.enabled && view.settings.enabled) void this.session.refresh();
      // La sesión ya abierta empieza o deja de pedir la marca sin volver a entrar.
      const session = this.auth.storeSettings();
      if (session) {
        this.auth.updateStoreSettings({
          ...session,
          attendance: { enabled: view.settings.enabled },
        });
      }
      this.toast.success('Asistencia guardada');
      return true;
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      return false;
    } finally {
      this.saving.set(false);
    }
  }

  private show(view: AttendanceSettingsView): void {
    this.view.set(view);
    this.reset();
  }

  private reset(): void {
    const settings = this.view()?.settings;
    if (!settings) return;
    this.form.set(structuredClone(settings));
    const unit: Unit = settings.radius_m >= 1_000 ? 'km' : 'm';
    this.unit.set(unit);
    this.showRadius(settings.radius_m, unit);
    this.autoCloseText.set(String(settings.auto_close_hours));
    this.toleranceTexts.set({});
    this.clearTest();
  }

  private showRadius(radius: number, unit: Unit): void {
    this.radiusText.set(String(unit === 'km' ? radius / 1_000 : radius).replace('.', ','));
  }
}
