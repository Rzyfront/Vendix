import { SlicePipe } from '@angular/common';
import { CurrencyPipe } from '../../pipes/currency/currency.pipe';
import { ProviderNamePipe } from '../../pipes/provider-name/provider-name.pipe';
import { providerDisplayName } from '../../utils/provider-display-name';
import {
  Component,
  computed,
  effect,
  inject,
  output,
  signal,
  input,
  DestroyRef,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { of } from 'rxjs';
import { catchError, distinctUntilChanged, map, switchMap, tap } from 'rxjs/operators';
import { extractApiErrorMessage } from '../../../core/utils/api-error-handler';
import { FormsModule } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { IconComponent } from '../icon/icon.component';
import { ButtonComponent } from '../button/button.component';
import { BadgeComponent } from '../badge/badge.component';
import { ModalComponent as AppModalComponent } from '../modal/modal.component';
import { ToastService } from '../toast/toast.service';
import { toLocalDateString } from '../../utils/date.util';
import { endsOnLaterDayLabel, entryEndDate, isLongServiceSpan } from '../../utils/schedule-window.util';
import { environment } from '../../../../environments/environment';
import { StepsLineComponent, StepsLineItem } from '../steps-line/steps-line.component';
import {
  dayServiceFallbackTimes,
  formatArrivalTime,
  isDateOnlyBookingService,
} from '../../../private/modules/store/reservations/utils/service-duration.util';
import { InputsearchComponent } from '../inputsearch/inputsearch.component';
import {
  PlanQuote,
  isBookedPlan,
  planPaxError,
  planPaxLimits,
  planPaxRangeText,
  toPaxCount,
  type PlanQuoteBody,
} from '../../utils/plan-quote.util';
import {
  PlanDeparture,
  ServicePlansService,
} from '../../../private/modules/store/products/services/service-plans.service';
import { BookingPriceEditComponent } from './booking-price-edit.component';
import { bookingPriceEditFields, type BookingPriceEdit } from '../../utils/booking-price-edit.util';
import { PanelClockPipe } from '../../pipes/panel-clock.pipe';

export type SchedulerWizardStep = 'date_time' | 'provider' | 'customer' | 'confirm';
export type CalendarViewMode = 'day' | 'week' | 'month';

interface ProviderOption {
  id: number;
  display_name?: string;
  avatar_url?: string | null;
  employee?: {
    first_name?: string | null;
    last_name?: string | null;
  } | null;
  user?: {
    first_name?: string | null;
    last_name?: string | null;
  } | null;
}

interface AvailabilitySlotOption {
  date: string;
  start_time: string;
  end_time: string;
  station_id?: number;
  station_name?: string;
  available_providers: Array<{
    id: number;
    display_name?: string;
    avatar_url?: string | null;
  }>;
  total_available: number;
  is_booked?: boolean;
}

interface StationOption {
  id: number;
  name: string;
}

interface SimpleCustomer {
  id: number;
  first_name: string;
  last_name?: string;
  email?: string;
  phone?: string;
  document_number?: string;
}

interface CalendarDayCell {
  date: Date;
  dateStr: string;
  dayNumber: number;
  dayName: string;
  isCurrentMonth: boolean;
  isToday: boolean;
  isSelected: boolean;
  isPast: boolean;
}

/**
 * Helper to add minutes to HH:mm string.
 */
function addMinutes(hhmm: string, minutes: number): string {
  if (!hhmm || !hhmm.includes(':')) return hhmm;
  const [hStr, mStr] = hhmm.split(':');
  const h = parseInt(hStr, 10);
  const m = parseInt(mStr, 10);
  const total = h * 60 + m + minutes;
  const newH = Math.floor(total / 60) % 24;
  const newM = total % 60;
  return `${String(newH).padStart(2, '0')}:${String(newM).padStart(2, '0')}`;
}

/** Minutes since midnight of an HH:mm string. */
function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map((part) => parseInt(part, 10));
  return h * 60 + m;
}

/**
 * Helper to compute the default slot based on current local time.
 * Rounds to current / nearest 30-minute boundary within 08:00–20:00 range.
 */
function resolveDefaultCurrentSlot(durationMinutes: number = 30): { start: string; end: string } {
  const now = new Date();
  const currentTotal = now.getHours() * 60 + now.getMinutes();

  const minTotal = 8 * 60; // 08:00 (480 mins)
  const maxTotal = 20 * 60 - durationMinutes; // 20:00 minus duration

  let chosenMinutes: number;
  if (currentTotal <= minTotal) {
    chosenMinutes = minTotal;
  } else if (currentTotal >= maxTotal) {
    chosenMinutes = Math.max(minTotal, maxTotal);
  } else {
    // Round to current 30-min block (e.g. 10:15 -> 10:00; 10:35 -> 10:30)
    const slotStep = 30;
    chosenMinutes = Math.floor(currentTotal / slotStep) * slotStep;
    if (chosenMinutes < minTotal) chosenMinutes = minTotal;
    if (chosenMinutes > maxTotal) chosenMinutes = maxTotal;
  }

  const h = Math.floor(chosenMinutes / 60);
  const m = chosenMinutes % 60;
  const start = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  const end = addMinutes(start, durationMinutes);
  return { start, end };
}

/**
 * QUI-1155 pulido: default time when the scheduler opens or moves to today. A service of
 * 12 h or more gets none — its clamped default (08:00) is usually past or not offered and
 * would read «100% Completo»; the cashier picks one of the offered entries instead.
 */
function defaultSlotFor(durationMinutes: number): { start: string; end: string } {
  return isLongServiceSpan(durationMinutes) ? { start: '', end: '' } : resolveDefaultCurrentSlot(durationMinutes);
}

const MONTH_NAMES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
];

const WEEK_DAYS_SHORT = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];

@Component({
  selector: 'app-booking-scheduler-modal',
  standalone: true,
  imports: [PanelClockPipe, ProviderNamePipe, SlicePipe, CurrencyPipe,
   
    FormsModule,
    IconComponent,
    ButtonComponent,
    BadgeComponent,
    AppModalComponent,
    StepsLineComponent,
    InputsearchComponent,
    BookingPriceEditComponent,
  ],
  template: `
    <app-modal
      [isOpen]="true"
      [title]="modalTitle()"
      [showCloseButton]="!confirmBusy()"
      [closeOnEscape]="!confirmBusy()"
      size="lg"
      (closed)="onCancel()"
    >
      <div class="flex flex-col gap-3 w-full">
        <!-- Reusable System Steps Line (Compact) -->
        <div class="border-b border-border/60 pb-1 -mt-1 w-full">
          <app-steps-line
            [steps]="wizardSteps()"
            [currentStep]="currentStepIndex()"
            [clickable]="true"
            size="sm"
            (stepClicked)="onStepLineClicked($event)"
          ></app-steps-line>
        </div>

        <!-- STEP 1: FECHA Y HORA (CALENDARIO + TIMELINE DE HORARIOS DIA EN 30M) -->
        @if (currentStep() === 'date_time') {
          <div class="space-y-3 w-full">
            <!-- Barra Superior del Calendario: Vistas, Navegación y Modalidad -->
            <div class="flex flex-wrap items-center justify-between gap-2 bg-muted/40 px-3 py-2 rounded-xl border border-border/70">
              <!-- Navegación Mes / Día -->
              <div class="flex items-center gap-1.5">
                <button
                  type="button"
                  (click)="prevPeriod()"
                  class="w-7 h-7 rounded-lg border border-border bg-surface flex items-center justify-center text-text-secondary hover:text-text-primary hover:bg-muted transition-colors"
                  aria-label="Período anterior"
                >
                  <app-icon name="chevron-left" [size]="14"></app-icon>
                </button>

                <span class="text-xs sm:text-sm font-bold text-text-primary min-w-[115px] text-center">
                  {{ currentCalendarTitle() }}
                </span>

                <button
                  type="button"
                  (click)="nextPeriod()"
                  class="w-7 h-7 rounded-lg border border-border bg-surface flex items-center justify-center text-text-secondary hover:text-text-primary hover:bg-muted transition-colors"
                  aria-label="Período siguiente"
                >
                  <app-icon name="chevron-right" [size]="14"></app-icon>
                </button>

                <button
                  type="button"
                  (click)="goToToday()"
                  class="px-2 py-0.5 text-[11px] font-semibold rounded-lg border border-border bg-surface text-primary hover:bg-primary/5 transition-colors"
                >
                  Hoy
                </button>
              </div>

              <!-- Selector de Modos de Vista (Día / Semana / Mes) -->
              <div class="flex items-center gap-0.5 bg-surface p-0.5 rounded-lg border border-border">
                <button
                  type="button"
                  (click)="calendarViewMode.set('month')"
                  class="px-2.5 py-0.5 text-xs font-semibold rounded-md transition-colors"
                  [class]="calendarViewMode() === 'month' ? 'bg-primary text-white shadow-xs' : 'text-text-secondary hover:text-text-primary'"
                >
                  Mes
                </button>
                <button
                  type="button"
                  (click)="calendarViewMode.set('week')"
                  class="px-2.5 py-0.5 text-xs font-semibold rounded-md transition-colors"
                  [class]="calendarViewMode() === 'week' ? 'bg-primary text-white shadow-xs' : 'text-text-secondary hover:text-text-primary'"
                >
                  Semana
                </button>
                <button
                  type="button"
                  (click)="calendarViewMode.set('day')"
                  class="px-2.5 py-0.5 text-xs font-semibold rounded-md transition-colors"
                  [class]="calendarViewMode() === 'day' ? 'bg-primary text-white shadow-xs' : 'text-text-secondary hover:text-text-primary'"
                >
                  Día
                </button>
              </div>

              <!-- Selector de Modalidad (En tienda vs Domicilio) -->
              @if (isHomeServiceEligible()) {
                <div class="flex items-center gap-1.5">
                  <span class="text-[11px] font-semibold text-text-secondary">Modalidad:</span>
                  <div class="inline-flex rounded-lg border border-border bg-surface p-0.5">
                    <button
                      type="button"
                      (click)="serviceLocationType.set('shop')"
                      class="px-2 py-0.5 text-xs font-semibold rounded-md flex items-center gap-1 transition-colors"
                      [class]="serviceLocationType() === 'shop' ? 'bg-primary/10 text-primary font-bold' : 'text-text-secondary hover:text-text-primary'"
                    >
                      <app-icon name="store" [size]="12"></app-icon>
                      En tienda
                    </button>
                    <button
                      type="button"
                      (click)="serviceLocationType.set('home')"
                      class="px-2 py-0.5 text-xs font-semibold rounded-md flex items-center gap-1 transition-colors"
                      [class]="serviceLocationType() === 'home' ? 'bg-primary/10 text-primary font-bold' : 'text-text-secondary hover:text-text-primary'"
                    >
                      <app-icon name="truck" [size]="12"></app-icon>
                      A domicilio
                    </button>
                  </div>
                </div>
              }
            </div>

            <!-- Cuerpo: Calendario (Izquierda) + Timeline de Horarios Día en 30m (Derecha) -->
            <div class="grid grid-cols-1 md:grid-cols-12 gap-3 w-full items-start">
              <!-- Columna Izquierda: Vista del Calendario Interactivo -->
              <div class="md:col-span-7 space-y-2">
                <!-- VISTA MODO MES -->
                @if (calendarViewMode() === 'month') {
                  <div class="rounded-xl border border-border bg-surface p-2.5 shadow-2xs">
                    <!-- Días de la semana header -->
                    <div class="grid grid-cols-7 gap-1 text-center mb-1">
                      @for (dayName of weekDaysHeader; track dayName) {
                        <span class="text-[10px] font-bold text-text-secondary py-0.5 uppercase">
                          {{ dayName }}
                        </span>
                      }
                    </div>

                    <!-- Días del mes cuadrícula -->
                    <div class="grid grid-cols-7 gap-1 text-center">
                      @for (cell of monthCalendarDays(); track cell.dateStr) {
                        <button
                          type="button"
                          [disabled]="cell.isPast"
                          (click)="onSelectDate(cell.dateStr)"
                          class="h-8 w-full rounded-lg text-xs font-semibold flex flex-col items-center justify-center transition-all relative"
                          [class.opacity-30]="!cell.isCurrentMonth"
                          [class.opacity-40]="cell.isPast"
                          [class.cursor-not-allowed]="cell.isPast"
                          [class.bg-primary]="cell.isSelected"
                          [class.text-white]="cell.isSelected"
                          [class.shadow-xs]="cell.isSelected"
                          [class.ring-2]="cell.isSelected"
                          [class.ring-primary/40]="cell.isSelected"
                          [class.hover:bg-primary/10]="!cell.isSelected && !cell.isPast"
                          [class.text-text-primary]="!cell.isSelected && !cell.isPast"
                          [class.border]="cell.isToday && !cell.isSelected"
                          [class.border-primary]="cell.isToday && !cell.isSelected"
                        >
                          <span>{{ cell.dayNumber }}</span>
                          @if (cell.isToday && !cell.isSelected) {
                            <span class="w-1 h-1 rounded-full bg-primary absolute bottom-0.5"></span>
                          }
                        </button>
                      }
                    </div>
                  </div>
                }

                <!-- VISTA MODO SEMANA (STRIP HORIZONTAL) -->
                @if (calendarViewMode() === 'week') {
                  <div class="rounded-xl border border-border bg-surface p-2.5 shadow-2xs space-y-1.5">
                    <span class="text-[11px] font-bold text-text-secondary uppercase">Semana en curso</span>
                    <div class="grid grid-cols-7 gap-1">
                      @for (cell of weekCalendarDays(); track cell.dateStr) {
                        <button
                          type="button"
                          [disabled]="cell.isPast"
                          (click)="onSelectDate(cell.dateStr)"
                          class="py-2.5 px-0.5 rounded-lg text-center flex flex-col items-center justify-center gap-0.5 transition-all"
                          [class.opacity-40]="cell.isPast"
                          [class.cursor-not-allowed]="cell.isPast"
                          [class.bg-primary]="cell.isSelected"
                          [class.text-white]="cell.isSelected"
                          [class.shadow-xs]="cell.isSelected"
                          [class.border]="!cell.isSelected"
                          [class.border-border]="!cell.isSelected"
                          [class.hover:border-primary]="!cell.isSelected && !cell.isPast"
                        >
                          <span class="text-[9px] font-bold uppercase tracking-wider" [class.text-white/80]="cell.isSelected" [class.text-text-secondary]="!cell.isSelected">
                            {{ cell.dayName }}
                          </span>
                          <span class="text-xs font-extrabold">{{ cell.dayNumber }}</span>
                          @if (cell.isToday) {
                            <span class="w-1 h-1 rounded-full" [class.bg-white]="cell.isSelected" [class.bg-primary]="!cell.isSelected"></span>
                          }
                        </button>
                      }
                    </div>
                  </div>
                }

                <!-- VISTA MODO DÍA -->
                @if (calendarViewMode() === 'day') {
                  <div class="rounded-xl border border-border bg-surface p-3 shadow-2xs flex items-center justify-between">
                    <div>
                      <span class="text-[10px] font-bold text-text-secondary uppercase">Día Seleccionado</span>
                      <h4 class="text-sm font-extrabold text-text-primary mt-0.5">{{ formattedSelectedDate() }}</h4>
                    </div>
                    <app-badge variant="primary" size="sm">Activo</app-badge>
                  </div>
                }
              </div>

              @if (isDaysService()) {
                <!-- QUI-1090 D: a day-long service is scheduled by start date only; no time is asked nor validated. -->
                <div class="md:col-span-5 space-y-1.5" data-testid="scheduler-days-service">
                  <label class="text-[11px] font-bold text-text-primary uppercase tracking-wider">Fecha de inicio</label>
                  <div class="rounded-xl border border-border bg-surface shadow-2xs p-3 space-y-1.5 text-xs">
                    <p class="font-bold text-text-primary">{{ formattedSelectedDate() }}</p>
                    @if (arrivalLabel(); as arrival) {
                      <p class="text-text-secondary" data-testid="scheduler-arrival-time">Hora de llegada: {{ arrival }}</p>
                    }
                    <p class="text-text-secondary">Este servicio dura días: solo se elige la fecha de inicio, sin horario.</p>
                  </div>
                </div>
              } @else if (eventTime(); as evt) {
                <!-- An event with a departure time fixes the start; the end follows the duration. -->
                <div class="md:col-span-5 space-y-1.5" data-testid="scheduler-event-time">
                  <label class="text-[11px] font-bold text-text-primary uppercase tracking-wider">Hora del evento</label>
                  <div class="rounded-xl border border-border bg-surface shadow-2xs p-3 space-y-1.5 text-xs">
                    <p class="font-bold text-text-primary font-mono">{{ evt.start | panelClock }} – {{ evt.end | panelClock }}</p>
                    <p class="text-text-secondary">El evento sale a esta hora; no se elige franja.</p>
                  </div>
                </div>
              } @else {
              <!-- Columna Derecha: Timeline del Día (Particionado en 30 minutos) -->
              <div class="md:col-span-5 space-y-1.5">
                <div class="flex items-center justify-between">
                  <label class="text-[11px] font-bold text-text-primary uppercase tracking-wider">
                    Horarios Disponibles
                  </label>
                  <span class="text-[10px] text-primary font-bold">
                    {{ formattedDuration() }} por cita
                  </span>
                </div>

                <!-- Timeline contenedor con scroll interno exclusivo (mismo alto que el calendario) -->
                <div class="rounded-xl border border-border bg-surface shadow-2xs h-[235px] overflow-y-auto divide-y divide-border/40 p-1">
                  @if (slotsLoading()) {
                    <div class="h-full flex items-center justify-center text-xs text-text-secondary">
                      Cargando horarios...
                    </div>
                  } @else if (slotsError()) {
                    <div class="h-full flex items-center justify-center text-xs text-text-secondary text-center px-4">
                      No se pudo cargar la disponibilidad. Cambia de día o intenta de nuevo.
                    </div>
                  } @else if (serviceId() && availableTimeSlots().length === 0) {
                    <div class="h-full flex items-center justify-center text-xs text-text-secondary text-center px-4">
                      No hay horarios disponibles para este día.
                    </div>
                  }
                  @for (slot of availableTimeSlots(); track slot.start) {
                    <button
                      type="button"
                      [id]="'slot-' + slot.start"
                      (click)="onSelectTimeSlot(slot.start)"
                      class="w-full px-2.5 py-1.5 rounded-lg text-xs font-medium transition-all flex items-center justify-between text-left group"
                      [class.bg-primary]="startTime() === slot.start"
                      [class.text-white]="startTime() === slot.start"
                      [class.shadow-xs]="startTime() === slot.start"
                      [class.hover:bg-primary/5]="startTime() !== slot.start"
                      [class.text-text-primary]="startTime() !== slot.start"
                    >
                      <div class="flex items-center gap-2">
                        <span class="font-bold font-mono text-xs" [class.text-white]="startTime() === slot.start" [class.text-primary]="startTime() !== slot.start">
                          {{ slot.start | panelClock }}
                        </span>
                        <span class="text-[10px]" [class.text-white/80]="startTime() === slot.start" [class.text-text-secondary]="startTime() !== slot.start">
                          hasta {{ slot.end | panelClock }}
                        </span>
                        @if (endDayLabel(slot.start, slot.end); as endsOn) {
                          <span
                            class="text-[10px] font-semibold"
                            [class.text-white]="startTime() === slot.start"
                            [class.text-amber-700]="startTime() !== slot.start"
                            data-testid="scheduler-slot-ends-on"
                          >{{ endsOn }}</span>
                        }
                      </div>

                      <div class="flex items-center gap-1 text-[10px]">
                        @if (isCurrentTimeSlot(slot.start)) {
                          <span
                            class="font-bold px-1.5 py-0.5 rounded border"
                            [class.border-white/60]="startTime() === slot.start"
                            [class.text-white]="startTime() === slot.start"
                            [class.border-primary/40]="startTime() !== slot.start"
                            [class.text-primary]="startTime() !== slot.start"
                            data-testid="scheduler-current-slot"
                          >Actual</span>
                        }
                        @if (startTime() === slot.start) {
                          <span class="font-bold flex items-center gap-1 bg-white/20 px-1.5 py-0.5 rounded text-white">
                            <app-icon name="check" [size]="11"></app-icon>
                            Elegido
                          </span>
                        } @else {
                          <span class="text-emerald-600 font-medium flex items-center gap-1 group-hover:underline">
                            <span class="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
                            Libre
                          </span>
                        }
                      </div>
                    </button>
                  }
                </div>
              </div>
              }
            </div>

            <!-- Barra de Progreso Dinámica e Informativa (Se llena progresivamente al completar Fecha y Hora) -->
            <div class="rounded-xl border border-primary/20 bg-gradient-to-r from-primary/5 via-surface to-emerald-500/5 p-2.5 shadow-2xs space-y-1.5 w-full">
              <!-- Indicador visual de llenado de barra -->
              <div class="flex items-center justify-between text-[11px]">
                <div class="flex items-center gap-1.5 font-bold text-text-primary">
                  <app-icon [name]="step1ProgressPercent() === 100 ? 'calendar-check' : 'calendar'" [size]="14" class="text-primary"></app-icon>
                  <span>{{ formattedSelectedDate() }}</span>
                  @if (isDaysService()) {
                    @if (arrivalLabel(); as arrival) {
                      <span class="text-text-secondary">•</span>
                      <span class="text-primary">Llegada {{ arrival }}</span>
                    }
                  } @else if (isTimeSelected()) {
                    <span class="text-text-secondary">•</span>
                    <span class="text-primary font-mono">{{ startTime() | panelClock }} – {{ endTime() | panelClock }}</span>
                    @if (endDayLabel(startTime(), endTime()); as endsOn) {
                      <span class="text-[10px] text-amber-700 font-semibold" data-testid="scheduler-ends-on">({{ endsOn }})</span>
                    }
                    <span class="text-[10px] text-emerald-700 bg-emerald-100 px-1.5 py-0.2 rounded font-semibold">({{ formattedDuration() }})</span>
                  }
                </div>
                <span class="text-[10px] font-bold" [class.text-emerald-600]="step1ProgressPercent() === 100" [class.text-text-secondary]="step1ProgressPercent() < 100">
                  {{ step1ProgressPercent() === 100 ? '100% Completo' : '50% Fecha seleccionada' }}
                </span>
              </div>

              <!-- Línea de progreso interactiva -->
              <div class="w-full h-1.5 bg-muted rounded-full overflow-hidden">
                <div
                  class="h-full bg-gradient-to-r from-primary to-emerald-500 transition-all duration-500 ease-out"
                  [style.width.%]="step1ProgressPercent()"
                ></div>
              </div>
            </div>

            @if (isPackage()) {
              <!-- Group package: people + server quote (the price never comes from the client) -->
              <div class="rounded-xl border border-border bg-surface p-3 shadow-2xs space-y-2" data-testid="scheduler-plan-pax">
                <div class="flex items-center justify-between">
                  <label class="text-[11px] font-bold text-text-primary uppercase tracking-wider">Personas</label>
                  @if (paxRangeText(); as range) {
                    <span class="text-[10px] text-text-secondary">{{ range }}</span>
                  }
                </div>
                <div class="grid grid-cols-2 gap-2">
                  <label class="text-[11px] font-semibold text-text-secondary">
                    Adultos
                    <input
                      type="number"
                      min="1"
                      inputmode="numeric"
                      data-testid="scheduler-pax-adults"
                      class="mt-1 w-full px-3 py-1.5 rounded-xl border border-border bg-surface text-xs focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-60"
                      [disabled]="isPlanReschedule()"
                      [ngModel]="paxAdults()"
                      (ngModelChange)="setPaxAdults($event)"
                    />
                  </label>
                  <label class="text-[11px] font-semibold text-text-secondary">
                    Niños
                    <input
                      type="number"
                      min="0"
                      inputmode="numeric"
                      data-testid="scheduler-pax-children"
                      class="mt-1 w-full px-3 py-1.5 rounded-xl border border-border bg-surface text-xs focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-60"
                      [disabled]="isPlanReschedule()"
                      [ngModel]="paxChildren()"
                      (ngModelChange)="setPaxChildren($event)"
                    />
                  </label>
                </div>
                @if (availableDepartures().length > 0) {
                  <label class="text-[11px] font-semibold text-text-secondary block">
                    Evento (salida)
                    <select
                      data-testid="scheduler-departure"
                      class="mt-1 w-full px-3 py-1.5 rounded-xl border border-border bg-surface text-xs focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-60"
                      [disabled]="isPlanReschedule()"
                      [ngModel]="departureIdText()"
                      (ngModelChange)="setDeparture($event)"
                    >
                      @if (planDepartureMode() !== 'fixed') {
                        <option value="">Sin evento (salida a demanda)</option>
                      } @else {
                        <option value="" disabled>Elige un evento</option>
                      }
                      @for (d of availableDepartures(); track d.id) {
                        <option [value]="d.id">
                          {{ d.departure_time ? (d.departure_time | panelClock) + ' · ' : '' }}{{ d.seats_available }} cupos
                        </option>
                      }
                    </select>
                  </label>
                }
                @if (isPlanReschedule()) {
                  <!-- Rescheduling keeps the group, event and price of the saved booking. -->
                  <p class="text-[11px] text-text-secondary" data-testid="scheduler-reschedule-note">
                    Al re-agendar se conservan las personas, el evento y el precio. Para cambiarlos, cancela la reserva y agenda de nuevo.
                  </p>
                } @else if (paxError(); as err) {
                  <p class="text-[11px] text-red-600" data-testid="scheduler-pax-error">{{ err }}</p>
                } @else if (quoteLoading()) {
                  <p class="text-[11px] text-text-secondary">Calculando precio…</p>
                } @else if (quoteError(); as qerr) {
                  <p class="text-[11px] text-red-600" data-testid="scheduler-quote-error">{{ qerr }}</p>
                } @else if (quote(); as q) {
                  <div class="flex items-center justify-between text-xs" data-testid="scheduler-quote">
                    <span class="text-text-secondary">{{ q.label }}</span>
                    <span class="font-extrabold text-text-primary">{{ q.final_price ?? q.price | currency }}</span>
                  </div>
                }
              </div>
            }

            <!-- Notas de la cita opcional -->
            <div>
              <label class="text-[11px] font-semibold text-text-secondary block mb-1">Notas de la cita (opcional)</label>
              <input
                type="text"
                placeholder="Instrucciones especiales o requerimientos del cliente..."
                class="w-full px-3 py-1.5 rounded-xl border border-border bg-surface text-xs focus:outline-none focus:ring-2 focus:ring-primary shadow-2xs"
                [ngModel]="notes()"
                (ngModelChange)="notes.set($event)"
              />
            </div>
          </div>
        }

        <!-- STEP 2: PROFESIONAL / ESPECIALISTA -->
        @if (currentStep() === 'provider') {
          <div class="space-y-3 w-full">
            <div class="flex items-center justify-between">
              <div>
                <h4 class="text-sm font-bold text-text-primary">Selecciona el Profesional</h4>
                <p class="text-xs text-text-secondary">
                  @if (isProviderRequired()) {
                    <span class="text-amber-600 font-semibold">* Requerido:</span> Este servicio exige asignar un especialista.
                  } @else if (isHybrid()) {
                    <span>Opcional:</span> Si eliges un profesional se valida su agenda; sin profesional se valida el cupo del servicio.
                  } @else {
                    <span>Opcional:</span> Puedes asignar un profesional específico o dejar asignación libre.
                  }
                </p>
              </div>
              @if (providersLoading()) {
                <span class="text-xs text-text-muted">Cargando especialistas...</span>
              }
            </div>

            <!-- QUI-970: Estación (solo servicios que la requieren) -->
            @if (requiresStation()) {
              <div class="space-y-2">
                <div class="flex items-center justify-between">
                  <h5 class="text-xs font-bold text-text-primary">
                    Estación <span class="text-amber-600">* Requerida</span>
                  </h5>
                  @if (slotsLoading()) {
                    <span class="text-xs text-text-muted">Cargando estaciones...</span>
                  }
                </div>
                @if (slotsError()) {
                  <div class="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800 text-center">
                    No se pudieron cargar las estaciones. Cambia de día o intenta de nuevo.
                  </div>
                } @else if (noStationsForSlot() && !slotsLoading()) {
                  <div class="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800 text-center">
                    No hay estaciones libres en este horario.
                  </div>
                } @else {
                  <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                    @for (s of stationsForSlot(); track s.id) {
                      <div
                        (click)="setStation(s.id)"
                        class="p-3 rounded-xl border cursor-pointer transition-all flex items-center gap-3"
                        [class]="stationId() === s.id ? 'border-primary bg-primary/5 ring-2 ring-primary/20' : 'border-border bg-surface hover:border-primary/40'"
                      >
                        <div class="w-9 h-9 rounded-full bg-amber-100 text-amber-700 flex items-center justify-center flex-shrink-0">
                          <app-icon name="warehouse" [size]="18"></app-icon>
                        </div>
                        <div class="min-w-0 flex-1">
                          <h5 class="text-xs font-bold text-text-primary truncate">{{ s.name }}</h5>
                          <p class="text-[10px] text-emerald-600 font-medium flex items-center gap-1">
                            <span class="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
                            Libre en este horario
                          </p>
                        </div>
                      </div>
                    }
                  </div>
                }
              </div>
            }

            <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
              <!-- Opción: Cualquier disponible (si no es obligatorio) -->
              @if (!isProviderRequired()) {
                <div
                  (click)="setProvider(null)"
                  class="p-3 rounded-xl border cursor-pointer transition-all flex items-center gap-3"
                  [class]="!providerId() ? 'border-primary bg-primary/5 ring-2 ring-primary/20' : 'border-border bg-surface hover:border-primary/40'"
                >
                  <div class="w-9 h-9 rounded-full bg-primary/10 text-primary flex items-center justify-center flex-shrink-0">
                    <app-icon name="users" [size]="18"></app-icon>
                  </div>
                  <div class="min-w-0 flex-1">
                    <h5 class="text-xs font-bold text-text-primary truncate">{{ isHybrid() ? 'Sin profesional' : isFreeBooking() ? 'Sin asignar' : 'Cualquiera disponible' }}</h5>
                    <p class="text-[10px] text-text-secondary truncate">{{ isHybrid() ? 'Se agenda con el cupo del servicio.' : isFreeBooking() ? 'Sin responsable fijo. Puedes asignarlo al re-agendar.' : 'Asignación automática' }}</p>
                  </div>
                </div>
              }

              <!-- Lista de especialistas (QUI-969: solo disponibles en fecha+hora; QUI-970: y en la estación elegida) -->
              @for (p of visibleProviders(); track p.id) {
                <div
                  (click)="setProvider(p.id)"
                  class="p-3 rounded-xl border cursor-pointer transition-all flex items-center gap-3 provider-card"
                  [class]="providerId() === p.id ? 'border-primary bg-primary/5 ring-2 ring-primary/20' : 'border-border bg-surface hover:border-primary/40'"
                >
                  <div class="w-9 h-9 rounded-full bg-violet-100 text-violet-700 flex items-center justify-center flex-shrink-0 font-bold text-xs">
                    {{ (p | providerName | slice: 0 : 2).toUpperCase() || 'E' }}
                  </div>
                  <div class="min-w-0 flex-1">
                    <h5 class="text-xs font-bold text-text-primary truncate">
                      {{ p | providerName }}
                    </h5>
                    <p class="text-[10px] text-emerald-600 font-medium flex items-center gap-1">
                      <span class="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
                      Disponible
                    </p>
                  </div>
                </div>
              }
            </div>

            @if (providers().length === 0 && !providersLoading()) {
              <div class="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800 text-center">
                No hay especialistas registrados específicamente para este servicio. Se asignará automáticamente.
              </div>
            } @else if (slotsError() && !providersLoading() && !slotsLoading()) {
              <div class="p-3.5 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800 text-center">
                No se pudo cargar la disponibilidad. Vuelve al paso anterior o intenta de nuevo.
              </div>
            } @else if (noAvailabilityForSlot() && !providersLoading() && !slotsLoading()) {
              <div class="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800 text-center">
                No hay profesionales libres en este horario. Elige otra hora.
              </div>
            }
          </div>
        }

        <!-- STEP 3: ASIGNAR CLIENTE (TOP 3 + BÚSQUEDA) -->
        @if (currentStep() === 'customer') {
          <div class="space-y-3 w-full">
            <div class="flex items-center justify-between">
              <div>
                <h4 class="text-sm font-bold text-text-primary">Cliente de la Reserva</h4>
                <p class="text-xs text-text-secondary">
                  Asigna el cliente a la cita (se sincroniza automáticamente con la orden del POS).
                </p>
              </div>
            </div>

            <!-- Cliente actualmente seleccionado -->
            @if (selectedCustomer()) {
              <div class="p-3 rounded-xl bg-primary/5 border border-primary/20 flex items-center justify-between gap-3">
                <div class="flex items-center gap-3 min-w-0">
                  <div class="w-9 h-9 rounded-full bg-primary text-white flex items-center justify-center font-bold text-xs">
                    {{ (selectedCustomer()?.first_name || 'C').slice(0, 1).toUpperCase() }}
                  </div>
                  <div class="min-w-0">
                    <h5 class="text-xs font-bold text-text-primary truncate">
                      {{ selectedCustomer()?.first_name }} {{ selectedCustomer()?.last_name || '' }}
                    </h5>
                    <p class="text-[10px] text-text-secondary truncate">
                      {{ selectedCustomer()?.document_number ? 'Doc: ' + selectedCustomer()?.document_number : (selectedCustomer()?.email || selectedCustomer()?.phone || 'Cliente frecuente') }}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  (click)="selectedCustomer.set(null)"
                  class="text-xs font-semibold text-text-secondary hover:text-destructive underline"
                >
                  Cambiar
                </button>
              </div>
            } @else {
              <!-- Buscador de cliente -->
              <div class="space-y-2.5">
                <app-inputsearch
                  placeholder="Buscar cliente por nombre, documento o teléfono..."
                  size="sm"
                  [showClear]="true"
                  (searchChange)="onCustomerSearch($event)"
                  (clear)="onCustomerSearch('')"
                ></app-inputsearch>

                <!-- Top 3 Clientes Frecuentes -->
                <div>
                  <span class="text-[10px] font-bold text-text-secondary uppercase tracking-wider block mb-1.5">
                    {{ customerSearchQuery() ? 'Resultados de búsqueda:' : 'Top Clientes Frecuentes:' }}
                  </span>
                  <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    @for (c of displayedCustomers(); track c.id) {
                      <div
                        (click)="onSelectCustomer(c)"
                        class="p-2.5 rounded-xl border border-border bg-surface hover:border-primary hover:bg-primary/5 cursor-pointer transition-all flex items-center gap-2.5 customer-card"
                      >
                        <div class="w-7 h-7 rounded-full bg-primary/10 text-primary flex items-center justify-center font-bold text-xs flex-shrink-0">
                          {{ c.first_name.slice(0, 1) }}
                        </div>
                        <div class="min-w-0 flex-1">
                          <h6 class="text-xs font-semibold text-text-primary truncate">
                            {{ c.first_name }} {{ c.last_name || '' }}
                          </h6>
                          <p class="text-[10px] text-text-secondary truncate">
                            {{ c.phone || c.document_number || c.email || 'Cliente' }}
                          </p>
                        </div>
                      </div>
                    }
                  </div>
                </div>

                <!-- Opción: Continuar como venta anónima / mostrador -->
                <div class="pt-1.5 flex items-center justify-between border-t border-border/50 text-xs">
                  <span class="text-text-secondary">¿Es un cliente ocasional de mostrador?</span>
                  <button
                    type="button"
                    (click)="selectedCustomer.set(null); goToStep('confirm')"
                    class="text-xs font-semibold text-primary hover:underline"
                  >
                    Continuar sin registrar cliente
                  </button>
                </div>
              </div>
            }
          </div>
        }

        <!-- STEP 4: CONFIRMACIÓN Y RESUMEN -->
        @if (currentStep() === 'confirm') {
          <div class="space-y-3 w-full">
            <div class="rounded-2xl bg-gradient-to-br from-violet-500/10 via-primary/5 to-surface border border-primary/20 p-4 space-y-3">
              <div class="flex items-center justify-between border-b border-border/60 pb-2.5">
                <div class="flex items-center gap-2.5">
                  <div class="w-8 h-8 rounded-xl bg-primary text-white flex items-center justify-center shadow-xs">
                    <app-icon name="calendar-check" [size]="16"></app-icon>
                  </div>
                  <div>
                    <h4 class="text-sm font-bold text-text-primary">
                      {{ resolvedProduct()?.name || 'Servicio Agendado' }}
                    </h4>
                    <p class="text-xs text-text-secondary">
                      Duración: {{ formattedDuration() }} | Modalidad: {{ serviceLocationType() === 'home' ? 'A Domicilio' : 'En Tienda' }}
                    </p>
                  </div>
                </div>
                <app-badge variant="success" size="sm">Listo para precargar</app-badge>
              </div>

              <!-- Matriz de datos de la reserva -->
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                <div class="p-2.5 rounded-xl bg-surface/80 border border-border/50">
                  <span class="text-[10px] text-text-muted flex items-center gap-1.5 font-semibold">
                    <app-icon name="calendar" [size]="13" class="text-primary"></app-icon>
                    {{ isDaysService() ? 'Fecha de inicio' : 'Fecha y Horario' }}
                  </span>
                  <p class="font-bold text-text-primary mt-0.5">
                    @if (isDaysService()) {
                      {{ formattedSelectedDate() }}
                      @if (arrivalLabel(); as arrival) {
                        | Llegada {{ arrival }}
                      }
                    } @else {
                      {{ formattedSelectedDate() }} | {{ startTime() | panelClock }} – {{ endTime() | panelClock }}
                      @if (endDayLabel(startTime(), endTime()); as endsOn) {
                        <span class="text-amber-700" data-testid="scheduler-confirm-ends-on">({{ endsOn }})</span>
                      }
                    }
                  </p>
                </div>

                <div class="p-2.5 rounded-xl bg-surface/80 border border-border/50">
                  <span class="text-[10px] text-text-muted flex items-center gap-1.5 font-semibold">
                    <app-icon name="user" [size]="13" class="text-violet-600"></app-icon>
                    Especialista Asignado
                  </span>
                  <p class="font-bold text-text-primary mt-0.5">
                    {{ providerName() || (isHybrid() ? 'Sin profesional' : isFreeBooking() ? 'Sin responsable fijo. Puedes asignarlo al re-agendar.' : 'Cualquiera disponible') }}
                  </p>
                </div>

                @if (requiresStation()) {
                  <div class="p-2.5 rounded-xl bg-surface/80 border border-border/50">
                    <span class="text-[10px] text-text-muted flex items-center gap-1.5 font-semibold">
                      <app-icon name="warehouse" [size]="13" class="text-amber-600"></app-icon>
                      Estación Asignada
                    </span>
                    <p class="font-bold text-text-primary mt-0.5">
                      {{ stationName() || 'Sin asignar' }}
                    </p>
                  </div>
                }

                @if (isPackage()) {
                  <div class="p-2.5 rounded-xl bg-surface/80 border border-border/50 sm:col-span-2" data-testid="scheduler-confirm-plan">
                    <span class="text-[10px] text-text-muted flex items-center gap-1.5 font-semibold">
                      <app-icon name="users" [size]="13" class="text-primary"></app-icon>
                      Personas y precio
                    </span>
                    <p class="font-bold text-text-primary mt-0.5">
                      {{ totalPax() }} {{ totalPax() === 1 ? 'persona' : 'personas' }}
                      ({{ paxAdults() }} {{ paxAdults() === 1 ? 'adulto' : 'adultos' }}@if (paxChildren() > 0) {, {{ paxChildren() }} {{ paxChildren() === 1 ? 'niño' : 'niños' }}})
                    </p>
                    @if (quote(); as q) {
                      <p class="text-text-secondary mt-0.5">{{ q.label }}</p>
                    }
                    <!-- QUI-1165: the agenda may edit the package price (POS rule, off in the POS itself). -->
                    @if (canEditPrice()) {
                      <div class="mt-2 pt-2 border-t border-border/50">
                        <app-booking-price-edit
                          [price]="quotedFinalPrice() ?? 0"
                          [edit]="priceEdit()"
                          (editChange)="onPriceEdit($event)"
                        />
                      </div>
                    }
                  </div>
                }

                <div class="p-2.5 rounded-xl bg-surface/80 border border-border/50">
                  <span class="text-[10px] text-text-muted flex items-center gap-1.5 font-semibold">
                    <app-icon name="users" [size]="13" class="text-primary"></app-icon>
                    Cliente Asignado
                  </span>
                  <p class="font-bold text-text-primary mt-0.5">
                    {{ selectedCustomer() ? (selectedCustomer()?.first_name + ' ' + (selectedCustomer()?.last_name || '')) : 'Cliente Mostrador / Anónimo' }}
                  </p>
                </div>

                <div class="p-2.5 rounded-xl bg-surface/80 border border-border/50">
                  <span class="text-[10px] text-text-muted flex items-center gap-1.5 font-semibold">
                    <app-icon [name]="serviceLocationType() === 'home' ? 'truck' : 'store'" [size]="13" class="text-amber-600"></app-icon>
                    Lugar de Atención
                  </span>
                  <p class="font-bold text-text-primary mt-0.5 flex items-center gap-1.5">
                    <app-icon [name]="serviceLocationType() === 'home' ? 'truck' : 'store'" [size]="14" class="text-text-secondary"></app-icon>
                    {{ serviceLocationType() === 'home' ? 'A domicilio (requiere dirección en orden)' : 'En tienda / local' }}
                  </p>
                </div>
              </div>
            </div>
          </div>
        }
      </div>

      <!-- WIZARD ACTIONS MOVED TO MODAL FOOTER SLOT WITH COMPONENT ICON SLOTS -->
      <div slot="footer" class="flex items-center justify-between w-full">
        <!-- Botón Cancelar / Atrás -->
        @if (currentStep() === 'date_time') {
          <app-button variant="outline-danger" size="sm" (clicked)="onCancel()">
            <app-icon slot="icon" name="x" [size]="14"></app-icon>
            Cancelar
          </app-button>
        } @else {
          <app-button variant="outline" size="sm" [disabled]="confirmBusy()" (clicked)="goPreviousStep()">
            <app-icon slot="icon" name="chevron-left" [size]="14"></app-icon>
            Atrás
          </app-button>
        }

        <!-- Botón Siguiente / Confirmar -->
        <div class="flex items-center gap-2">
          @if (currentStep() !== 'confirm') {
            <app-button
              variant="primary"
              size="sm"
              [disabled]="!canAdvanceStep()"
              (clicked)="goNextStep()"
            >
              Siguiente
              <app-icon slot="icon" name="chevron-right" [size]="14"></app-icon>
            </app-button>
          } @else {
            <app-button
              variant="primary"
              size="sm"
              [disabled]="confirmBusy()"
              (clicked)="onFinalConfirm()"
            >
              <app-icon slot="icon" name="check" [size]="14"></app-icon>
              Confirmar y precargar en carrito
            </app-button>
          }
        </div>
      </div>
    </app-modal>
  `,
})
export class BookingSchedulerModalComponent {
  private destroyRef = inject(DestroyRef);
  private http = inject(HttpClient);
  private toastService = inject(ToastService);
  private servicePlans = inject(ServicePlansService);

  readonly weekDaysHeader = WEEK_DAYS_SHORT;

  // ── Inputs ──
  readonly product = input<any>(null);
  readonly productVariantId = input<number | null>(null);
  readonly cartItem = input<any>(null);
  readonly existingBooking = input<any>(null);
  /**
   * Parent-owned in-flight flag for async schedule persists (QUI-970
   * station flow keeps the modal open during the HTTP round-trip).
   * While true, Confirm is disabled and re-emits are ignored so a
   * double click can't duplicate the booking. The parent clears it
   * on persist error (success closes the modal).
   */
  readonly confirmBusy = input<boolean>(false);
  readonly modalTitleOverride = input<string | null>(null);
  readonly posCustomer = input<any>(null);
  /**
   * QUI-1165: the host lets the user edit the package price (same rule as the POS cart
   * line: `allow_pos_price_override` + `store:pos:price_override`). Off by default: the POS
   * edits the price on its cart line, so its payload never carries an edit from here.
   */
  readonly priceEditable = input<boolean>(false);

  // ── Outputs ──
  readonly scheduled = output<any>();
  readonly cancelled = output<void>();
  readonly customerSelected = output<any>();

  // ── Wizard State ──
  readonly currentStep = signal<SchedulerWizardStep>('date_time');
  readonly calendarViewMode = signal<CalendarViewMode>('month');

  readonly wizardSteps = computed<StepsLineItem[]>(() => [
    { label: this.isDaysService() ? 'Fecha' : 'Fecha y Hora', completed: this.isDateTimeConfigured() },
    { label: 'Especialista', completed: this.isProviderConfigured() },
    { label: 'Cliente', completed: !!this.selectedCustomer() },
    { label: 'Confirmación', completed: false },
  ]);

  readonly currentStepIndex = computed<number>(() => {
    const s = this.currentStep();
    switch (s) {
      case 'date_time': return 0;
      case 'provider': return 1;
      case 'customer': return 2;
      case 'confirm': return 3;
      default: return 0;
    }
  });

  onStepLineClicked(index: number): void {
    if (index === 0) {
      this.goToStep('date_time');
    } else if (index === 1 && this.isDateTimeConfigured()) {
      this.goToStep('provider');
    } else if (index === 2 && this.isDateTimeConfigured()) {
      this.goToStep('customer');
    } else if (index === 3 && this.canConfirm()) {
      this.goToStep('confirm');
    }
  }

  // ── Calendar Internal Navigation State ──
  readonly cursorDate = signal<Date>(new Date());
  readonly date = signal<string>(toLocalDateString(new Date()));
  readonly startTime = signal<string>(resolveDefaultCurrentSlot(30).start);
  readonly endTime = signal<string>(resolveDefaultCurrentSlot(30).end);
  readonly serviceLocationType = signal<'shop' | 'home'>('shop');
  readonly notes = signal<string>('');
  readonly providerIdText = signal<string>('');

  // ── Providers State ──
  readonly providers = signal<ProviderOption[]>([]);
  readonly providersLoading = signal<boolean>(false);

  // ── Day availability (QUI-969/QUI-970) ──
  // Real slots for the selected service+date, from
  // GET /store/reservations/availability/:productId. The time grid,
  // the provider list (QUI-969) and station picking (QUI-970) derive
  // from this — never from a hardcoded 08:00–20:00 range.
  readonly daySlots = signal<AvailabilitySlotOption[]>([]);
  readonly slotsLoading = signal<boolean>(false);
  readonly slotsLoadedFor = signal<string>('');
  readonly slotsError = signal<boolean>(false);
  private daySlotsRequestKey = '';

  // ── Station State (QUI-970) ──
  readonly stationIdText = signal<string>('');

  // ── Customers State ──
  readonly selectedCustomer = signal<SimpleCustomer | null>(null);
  readonly customerSearchQuery = signal<string>('');
  readonly topCustomers = signal<SimpleCustomer[]>([]);
  readonly searchResults = signal<SimpleCustomer[]>([]);

  // ── Group package (plan) state ──
  readonly paxAdults = signal<number>(1);
  readonly paxChildren = signal<number>(0);
  readonly departureIdText = signal<string>('');
  readonly planDepartures = signal<PlanDeparture[]>([]);
  private readonly planMinPax = signal<number | null>(null);
  private readonly planMaxPax = signal<number | null>(null);
  private paxTouched = false;
  readonly quote = signal<PlanQuote | null>(null);
  readonly quoteLoading = signal<boolean>(false);
  readonly quoteError = signal<string | null>(null);
  /** Price edit and the quote it was made on (QUI-1165). */
  private readonly priceEditState = signal<{ edit: BookingPriceEdit; quoted: number } | null>(null);
  /** What the package charges without an edit (taxes included), as the quote shows it. */
  readonly quotedFinalPrice = computed<number | null>(() => {
    const q = this.quote();
    if (!q) return null;
    const price = Number(q.final_price ?? q.price);
    return Number.isFinite(price) ? price : null;
  });
  /** A new package booking whose host allows the edit and that the server already quoted. */
  readonly canEditPrice = computed<boolean>(
    () =>
      this.priceEditable() &&
      this.isPackage() &&
      !this.isPlanReschedule() &&
      this.quotedFinalPrice() !== null,
  );
  /** The edit holds for the quote it was made on: other people, date or event drop it. */
  readonly priceEdit = computed<BookingPriceEdit | null>(() => {
    const state = this.priceEditState();
    if (!state || !this.canEditPrice()) return null;
    return state.quoted === this.quotedFinalPrice() ? state.edit : null;
  });
  private planLoadedFor: number | null = null;
  readonly planDepartureMode = signal<string | null>(null);

  // ── Computed Service Properties ──
  readonly resolvedProduct = computed<any>(() => {
    return this.product() ?? this.cartItem()?.product ?? this.existingBooking()?.product ?? null;
  });

  readonly isHomeServiceEligible = computed<boolean>(() => {
    return this.resolvedProduct()?.is_eligible_for_home_service === true;
  });

  readonly isProviderRequired = computed<boolean>(() => {
    return this.resolvedProduct()?.booking_mode === 'provider_required';
  });

  /** Free booking: the provider is optional and assigned when the service starts (QUI-1090 E). */
  readonly isFreeBooking = computed<boolean>(() => {
    return this.resolvedProduct()?.booking_mode === 'free_booking';
  });

  /**
   * Ticket B (agenda híbrida): the provider is optional; the slots without one
   * follow the service seats and only the providers free at the chosen time
   * are offered (the server validates the chosen one's agenda).
   */
  readonly isHybrid = computed<boolean>(() => {
    return this.resolvedProduct()?.booking_mode === 'hybrid';
  });

  /**
   * QUI-1090 D / P1-2 (single rule, `isDateOnlyBookingService`): a service booked by date
   * (one day or more, free booking, no station) asks only the start date; no time is asked
   * nor validated against slots. With a provider the slots and the provider's agenda are
   * kept; a station service keeps its slots (the station is allocated per time range).
   */
  readonly isDaysService = computed<boolean>(() => isDateOnlyBookingService(this.resolvedProduct()));

  /**
   * Variant the sale carries (POS selection, cart line or booking being edited), with its
   * service overrides; null when the product has no variant.
   */
  readonly selectedVariant = computed<{
    service_pricing_type?: string | null;
    service_duration_minutes?: number | string | null;
  } | null>(() => {
    const product = this.resolvedProduct();
    if (product?.selected_variant) return product.selected_variant;
    const id = this.productVariantId() ?? this.cartItem()?.variant_id ?? this.existingBooking()?.product_variant_id ?? null;
    if (!id) return null;
    const list: Array<{
      id?: number | string;
      service_pricing_type?: string | null;
      service_duration_minutes?: number | string | null;
    }> =
      product?.product_variants ?? product?.variants ?? [];
    return list.find((v) => Number(v.id) === Number(id)) ?? this.existingBooking()?.product_variant ?? null;
  });

  /** A group package (plan) in any duration unit and variant: asks for people and shows the server quote. */
  readonly isPackage = computed<boolean>(() => isBookedPlan(this.resolvedProduct(), this.selectedVariant()));

  readonly paxLimits = computed(() =>
    planPaxLimits(
      this.planMinPax() ?? this.resolvedProduct()?.plan_min_pax,
      this.planMaxPax() ?? this.resolvedProduct()?.plan_max_pax,
    ),
  );

  readonly paxRangeText = computed<string>(() => {
    const { min, max } = this.paxLimits();
    return planPaxRangeText(min, max);
  });

  readonly totalPax = computed<number>(() => toPaxCount(this.paxAdults()) + toPaxCount(this.paxChildren()));

  readonly paxError = computed<string | null>(() => {
    const { min, max } = this.paxLimits();
    return planPaxError(this.paxAdults(), this.paxChildren(), min, max);
  });

  /**
   * Rescheduling a saved plan booking: only date/time/provider/notes change. People and
   * event stay as saved (the reschedule body never carries them), so they are read-only
   * and no new quote is required.
   */
  readonly isPlanReschedule = computed<boolean>(() => {
    const eb = this.existingBooking();
    return this.isPackage() && !!(eb?.booking_id ?? eb?.id);
  });

  /**
   * QUI-1100: saved booking being rescheduled (list «Reprogramar» or a POS line with a
   * saved booking). It does not occupy its own time, so that time stays offered.
   * A new cart line has no saved booking: availability is asked exactly as before.
   */
  readonly rescheduledBookingId = computed<number | null>(() => {
    const eb = this.existingBooking();
    const n = Number(eb?.booking_id ?? eb?.id);
    return Number.isInteger(n) && n > 0 ? n : null;
  });

  /** QUI-1155 pulido: «termina mañana 3:00 a. m.» when an entry ends on a later day; null otherwise. */
  endDayLabel(start: string, end: string): string | null {
    const date = this.date();
    if (!date || !start || !end) return null;
    return endsOnLaterDayLabel(date, entryEndDate(date, start, this.durationMinutes()), end);
  }

  /** QUI-1100: the slot is the current time of the booking being rescheduled. */
  isCurrentTimeSlot(start: string): boolean {
    const eb = this.existingBooking();
    if (this.rescheduledBookingId() === null || !eb?.date || !eb?.start_time) return false;
    return String(eb.date).slice(0, 10) === this.date() && eb.start_time === start;
  }

  /** Event of the booking being rescheduled: always offered, even when it is full. */
  private readonly ownDepartureId = computed<number | null>(() => {
    if (!this.isPlanReschedule()) return null;
    const n = Number(this.existingBooking()?.departure_id);
    return Number.isFinite(n) && n > 0 ? n : null;
  });

  /** Open events of the plan on the selected date that still have seats (or the booking's own). */
  readonly availableDepartures = computed<PlanDeparture[]>(() => {
    const day = this.date();
    const own = this.ownDepartureId();
    return this.planDepartures().filter(
      (d) =>
        (d.id === own || (d.status === 'open' && d.seats_available > 0)) &&
        String(d.departure_date).slice(0, 10) === day,
    );
  });

  /** The chosen event only counts while it is open on the selected date. */
  readonly departureId = computed<number | null>(() => {
    const n = Number(this.departureIdText());
    if (!Number.isFinite(n) || n <= 0) return null;
    return this.availableDepartures().some((d) => d.id === n) ? n : null;
  });

  /**
   * Chosen event with a departure time: the booking starts then and lasts the service
   * duration (the server stores that time anyway), so no slot is picked.
   */
  readonly eventTime = computed<{ start: string; end: string } | null>(() => {
    const id = this.departureId();
    if (id == null) return null;
    const start = this.planDepartures().find((d) => d.id === id)?.departure_time;
    if (!start) return null;
    const hhmm = String(start).slice(0, 5);
    return { start: hhmm, end: addMinutes(hhmm, this.durationMinutes()) };
  });

  /** A package is configured once the group fits the plan and the server returned a price. */
  readonly isPlanConfigured = computed<boolean>(() => {
    if (!this.isPackage()) return true;
    // Rescheduling keeps the saved group and price: nothing to quote again.
    if (this.isPlanReschedule()) return true;
    return this.paxError() === null && this.quote() !== null && !this.quoteLoading();
  });

  setPaxAdults(value: unknown): void {
    this.paxTouched = true;
    this.paxAdults.set(toPaxCount(value));
  }

  setPaxChildren(value: unknown): void {
    this.paxTouched = true;
    this.paxChildren.set(toPaxCount(value));
  }

  setDeparture(value: string): void {
    this.departureIdText.set(value ?? '');
  }

  /** Arrival time of a day-long service («6:00 a. m.»), when configured. */
  readonly arrivalLabel = computed<string | null>(() => formatArrivalTime(this.resolvedProduct()));

  /** Service id behind this scheduling flow, from any input shape. */
  readonly serviceId = computed<number | null>(() => {
    const p = this.resolvedProduct();
    const pid = p?.id ?? this.existingBooking()?.product_id;
    const n = Number(pid);
    return Number.isFinite(n) && n > 0 ? n : null;
  });

  /** Station-required services must pick a free station (QUI-970). */
  readonly requiresStation = computed<boolean>(() => {
    return this.resolvedProduct()?.requires_station === true;
  });

  readonly durationMinutes = computed<number>(() => {
    const p = this.resolvedProduct();
    // QUI-1155 pulido: a variant with its own duration rules the end and the label (as the server).
    const dur = Number(
      this.selectedVariant()?.service_duration_minutes ?? p?.service_duration_minutes ?? p?.duration_minutes ?? 30,
    );
    return Number.isFinite(dur) && dur > 0 ? dur : 30;
  });

  readonly formattedDuration = computed<string>(() => {
    const total = this.durationMinutes();
    const h = Math.floor(total / 60);
    const m = total % 60;
    if (h > 0 && m > 0) return `${h}h ${m}m`;
    if (h > 0) return `${h}h`;
    return `${m}m`;
  });

  readonly providerId = computed<number | null>(() => {
    const v = this.providerIdText();
    if (!v) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  });

  readonly providerName = computed<string>(() => {
    const id = this.providerId();
    if (!id) return '';
    const p = this.providers().find((item) => item.id === id);
    return providerDisplayName(p);
  });

  readonly stationId = computed<number | null>(() => {
    const v = this.stationIdText();
    if (!v) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  });

  readonly stationName = computed<string>(() => {
    const id = this.stationId();
    if (!id) return '';
    return (
      this.stationsForSlot().find((s) => s.id === id)?.name || ''
    );
  });

  /**
   * Stations assigned to the service and free at the selected
   * date+time (QUI-970). Derived from the station-annotated
   * availability slots for the day.
   */
  readonly stationsForSlot = computed<StationOption[]>(() => {
    if (!this.requiresStation()) return [];
    if (!this.serviceId() || this.slotsLoadedFor() !== this.date()) return [];
    const seen = new Map<number, string>();
    for (const s of this.daySlots()) {
      if (s.start_time !== this.startTime()) continue;
      if ((s.total_available ?? 0) <= 0) continue;
      if (s.station_id == null) continue;
      if (!seen.has(s.station_id)) {
        seen.set(s.station_id, s.station_name || `Estación ${s.station_id}`);
      }
    }
    return [...seen.entries()].map(([id, name]) => ({ id, name }));
  });

  /** True when the service needs a station but none is free at the slot. */
  readonly noStationsForSlot = computed<boolean>(() => {
    return (
      this.requiresStation() &&
      !!this.serviceId() &&
      this.slotsLoadedFor() === this.date() &&
      this.stationsForSlot().length === 0
    );
  });

  /**
   * Specialists shown in the provider step. For station services the
   * list narrows to professionals free at the chosen station+time
   * (before a station is picked, to those free at the time in any
   * station); other services keep the QUI-969 date+time list
   * (`availableProvidersForSlot`).
   */
  readonly visibleProviders = computed<ProviderOption[]>(() => {
    // QUI-969: start from the specialists available at the date+time.
    const all = this.availableProvidersForSlot();
    if (!this.requiresStation()) return all;
    if (!this.serviceId() || this.slotsLoadedFor() !== this.date()) return all;
    const chosen = this.stationId();
    const ids = new Set<number>();
    for (const s of this.daySlots()) {
      if (s.start_time !== this.startTime()) continue;
      if ((s.total_available ?? 0) <= 0) continue;
      if (chosen != null && s.station_id !== chosen) continue;
      for (const p of s.available_providers ?? []) ids.add(p.id);
    }
    // Availability unknown for this time (e.g. static grid time with
    // no matching slot): keep the full list instead of flashing empty.
    if (ids.size === 0 && this.daySlots().length > 0) {
      const anyForTime = this.daySlots().some(
        (s) => s.start_time === this.startTime() && (s.total_available ?? 0) > 0,
      );
      if (!anyForTime) return all;
    }
    return all.filter((p) => ids.has(p.id));
  });

  readonly modalTitle = computed<string>(() => {
    if (this.modalTitleOverride()) return this.modalTitleOverride()!;
    const name = this.resolvedProduct()?.name || 'Servicio';
    return `Agendar ${name}`;
  });

  readonly currentCalendarTitle = computed<string>(() => {
    const d = this.cursorDate();
    return `${MONTH_NAMES[d.getMonth()]} ${d.getFullYear()}`;
  });

  readonly formattedSelectedDate = computed<string>(() => {
    const dStr = this.date();
    if (!dStr) return '';
    const [y, m, d] = dStr.split('-').map(Number);
    const dateObj = new Date(y, m - 1, d);
    const dayName = WEEK_DAYS_SHORT[dateObj.getDay()];
    const monthName = MONTH_NAMES[dateObj.getMonth()];
    return `${dayName}, ${d} de ${monthName} de ${y}`;
  });

  /** Month view calendar grid cells (42 cells: past month trailing + current + next month leading) */
  readonly monthCalendarDays = computed<CalendarDayCell[]>(() => {
    const cursor = this.cursorDate();
    const year = cursor.getFullYear();
    const month = cursor.getMonth();

    const firstDayOfMonth = new Date(year, month, 1);
    const lastDayOfMonth = new Date(year, month + 1, 0);

    const startDayIndex = firstDayOfMonth.getDay(); // 0 = Dom
    const totalDays = lastDayOfMonth.getDate();

    const todayStr = toLocalDateString(new Date());
    const selectedDateStr = this.date();

    const cells: CalendarDayCell[] = [];

    // Días del mes anterior
    const prevMonthLastDay = new Date(year, month, 0).getDate();
    for (let i = startDayIndex - 1; i >= 0; i--) {
      const d = prevMonthLastDay - i;
      const prevDate = new Date(year, month - 1, d);
      const dStr = toLocalDateString(prevDate);
      cells.push({
        date: prevDate,
        dateStr: dStr,
        dayNumber: d,
        dayName: WEEK_DAYS_SHORT[prevDate.getDay()],
        isCurrentMonth: false,
        isToday: dStr === todayStr,
        isSelected: dStr === selectedDateStr,
        isPast: dStr < todayStr,
      });
    }

    // Días del mes actual
    for (let d = 1; d <= totalDays; d++) {
      const curDate = new Date(year, month, d);
      const dStr = toLocalDateString(curDate);
      cells.push({
        date: curDate,
        dateStr: dStr,
        dayNumber: d,
        dayName: WEEK_DAYS_SHORT[curDate.getDay()],
        isCurrentMonth: true,
        isToday: dStr === todayStr,
        isSelected: dStr === selectedDateStr,
        isPast: dStr < todayStr,
      });
    }

    // Días del próximo mes para completar filas de 7
    const remaining = (7 - (cells.length % 7)) % 7;
    for (let d = 1; d <= remaining; d++) {
      const nextDate = new Date(year, month + 1, d);
      const dStr = toLocalDateString(nextDate);
      cells.push({
        date: nextDate,
        dateStr: dStr,
        dayNumber: d,
        dayName: WEEK_DAYS_SHORT[nextDate.getDay()],
        isCurrentMonth: false,
        isToday: dStr === todayStr,
        isSelected: dStr === selectedDateStr,
        isPast: false,
      });
    }

    return cells;
  });

  /** Week view calendar days (7 days around current selected or cursor date) */
  readonly weekCalendarDays = computed<CalendarDayCell[]>(() => {
    const cur = new Date(this.cursorDate());
    const dayOfWeek = cur.getDay(); // 0 = Dom
    const sunday = new Date(cur);
    sunday.setDate(cur.getDate() - dayOfWeek);

    const todayStr = toLocalDateString(new Date());
    const selectedDateStr = this.date();
    const cells: CalendarDayCell[] = [];

    for (let i = 0; i < 7; i++) {
      const d = new Date(sunday);
      d.setDate(sunday.getDate() + i);
      const dStr = toLocalDateString(d);
      cells.push({
        date: d,
        dateStr: dStr,
        dayNumber: d.getDate(),
        dayName: WEEK_DAYS_SHORT[d.getDay()],
        isCurrentMonth: true,
        isToday: dStr === todayStr,
        isSelected: dStr === selectedDateStr,
        isPast: dStr < todayStr,
      });
    }
    return cells;
  });


  /**
   * Time slots for the selected day, from real availability (QUI-969).
   * Only slots with capacity left are shown — a professional without
   * schedule for this day produces no slots, so the grid can no longer
   * offer phantom 08:00–20:00 hours. Without service context (no
   * product resolved) it keeps the legacy static grid.
   */
  /**
   * Day slots normalized by start time. The station route emits one slot
   * per (station, start), so the same start repeats once per station;
   * the grid tracks by `slot.start` (duplicate keys throw NG0955) and
   * the provider lookup would only see the first station. Merging
   * providers across stations per start keeps station services working
   * here until they get their station picker (QUI-970). No-op for
   * non-station routes (one slot per start).
   */
  readonly mergedDaySlots = computed<AvailabilitySlotOption[]>(() => {
    const byStart = new Map<string, AvailabilitySlotOption>();
    for (const s of this.daySlots()) {
      const prev = byStart.get(s.start_time);
      if (!prev) {
        byStart.set(s.start_time, {
          ...s,
          available_providers: [...(s.available_providers ?? [])],
        });
        continue;
      }
      const ids = new Set(prev.available_providers.map((p) => p.id));
      for (const p of s.available_providers ?? []) {
        if (!ids.has(p.id)) {
          ids.add(p.id);
          prev.available_providers.push(p);
        }
      }
      prev.total_available = (prev.total_available ?? 0) + (s.total_available ?? 0);
    }
    return [...byStart.values()];
  });

  readonly availableTimeSlots = computed<Array<{ start: string; end: string }>>(() => {
    if (!this.serviceId()) return this.legacyStaticSlots();
    if (this.slotsLoadedFor() !== this.date()) return [];
    return this.mergedDaySlots()
      .filter((s) => (s.total_available ?? 0) > 0)
      .map((s) => ({ start: s.start_time, end: s.end_time }));
  });

  /** Legacy static grid, only when no service is resolved. */
  private legacyStaticSlots(): Array<{ start: string; end: string }> {
    const dur = this.durationMinutes();
    const slots: Array<{ start: string; end: string }> = [];
    const stepMinutes = 30;
    let currentTotalMinutes = 8 * 60;
    const maxTotalMinutes = 20 * 60;
    while (currentTotalMinutes + dur <= maxTotalMinutes) {
      const h = Math.floor(currentTotalMinutes / 60);
      const m = currentTotalMinutes % 60;
      const hhmm = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
      slots.push({ start: hhmm, end: addMinutes(hhmm, dur) });
      currentTotalMinutes += stepMinutes;
    }
    return slots;
  }

  /**
   * Providers actually available at the selected date+time (QUI-969).
   * For `provider_required` services this intersects the specialists
   * offering the service with the chosen slot's `available_providers`;
   * a professional without schedule never appears. Free-booking
   * services keep the full list (capacity-based, no per-provider
   * schedule applies). While availability is loading, the full list
   * is shown to avoid flashing an empty state.
   */
  readonly availableProvidersForSlot = computed<ProviderOption[]>(() => {
    const all = this.providers();
    if ((!this.isProviderRequired() && !this.isHybrid()) || this.isDaysService()) return all;
    if (!this.serviceId() || this.slotsLoadedFor() !== this.date()) return all;
    const slot = this.mergedDaySlots().find((s) => s.start_time === this.startTime());
    if (!slot) return [];
    const ids = new Set((slot.available_providers ?? []).map((p) => p.id));
    return all.filter((p) => ids.has(p.id));
  });

  /** True when specialists exist but none covers the chosen slot. */
  readonly noAvailabilityForSlot = computed<boolean>(() => {
    return (
      this.isProviderRequired() &&
      !this.isDaysService() &&
      !!this.serviceId() &&
      !this.slotsError() &&
      this.slotsLoadedFor() === this.date() &&
      this.providers().length > 0 &&
      this.availableProvidersForSlot().length === 0
    );
  });

  /**
   * A start and an end are picked. QUI-1155: a service whose duration runs past midnight
   * ends on a later day at an earlier or equal clock time (12 h: `15:00 → 03:00`; 2 days:
   * `09:00 → 09:00`), like the backend's `end_time <= start_time` (S21). Such a pair only
   * counts for a start the server offered, the event fixes or the booking being
   * rescheduled holds, so the untouched default (`08:00 → 08:00` on 2 days) still asks
   * for a time (QUI-1090 P1-2); any other `end <= start` pair keeps blocking the step.
   */
  readonly isTimeSelected = computed<boolean>(() => {
    const start = this.startTime();
    const end = this.endTime();
    if (!start || !end) return false;
    if (start < end) return true;
    if (hhmmToMinutes(start) + this.durationMinutes() < 24 * 60) return false;
    return (
      this.availableTimeSlots().some((slot) => slot.start === start) ||
      this.eventTime()?.start === start ||
      this.existingBooking()?.start_time === start
    );
  });

  readonly step1ProgressPercent = computed<number>(() => {
    if (this.date() && (this.isDaysService() || this.isTimeSelected())) return 100;
    if (this.date()) return 50;
    return 0;
  });

  readonly isDateTimeConfigured = computed<boolean>(() => {
    const base = this.isDaysService() ? !!this.date() : !!this.date() && this.isTimeSelected();
    return base && this.isPlanConfigured();
  });

  readonly isStationConfigured = computed<boolean>(() => {
    if (!this.requiresStation()) return true;
    return this.stationId() !== null;
  });

  readonly isProviderConfigured = computed<boolean>(() => {
    if (this.isProviderRequired()) {
      return this.providerId() !== null;
    }
    return true;
  });

  readonly canAdvanceStep = computed<boolean>(() => {
    const step = this.currentStep();
    if (step === 'date_time') return this.isDateTimeConfigured();
    if (step === 'provider')
      return this.isProviderConfigured() && this.isStationConfigured();
    if (step === 'customer') return true;
    return true;
  });

  readonly canConfirm = computed<boolean>(() => {
    return (
      this.isDateTimeConfigured() &&
      this.isProviderConfigured() &&
      this.isStationConfigured()
    );
  });

  readonly displayedCustomers = computed<SimpleCustomer[]>(() => {
    if (this.customerSearchQuery().trim()) {
      return this.searchResults();
    }
    return this.topCustomers();
  });

  constructor() {
    // Group package: load min/max people and the plan events once per product.
    effect(() => {
      if (!this.isPackage()) return;
      const pid = this.serviceId();
      if (!pid || this.planLoadedFor === pid) return;
      this.planLoadedFor = pid;
      this.servicePlans
        .get(pid)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (plan) => {
            this.planMinPax.set(plan?.plan_min_pax ?? null);
            this.planMaxPax.set(plan?.plan_max_pax ?? null);
            this.planDepartures.set(plan?.departures ?? []);
            this.planDepartureMode.set(plan?.plan_departure_mode ?? null);
            this.applyMinAdults();
          },
          error: () => this.applyMinAdults(),
        });
    });

    // Adults start at the plan minimum (or at the booking being rescheduled).
    effect(() => {
      if (!this.isPackage()) return;
      const eb = this.existingBooking();
      if (eb?.pax_adults !== undefined && eb?.pax_adults !== null) {
        this.paxTouched = true;
        this.paxAdults.set(toPaxCount(eb.pax_adults));
        this.paxChildren.set(toPaxCount(eb.pax_children));
        if (eb.departure_id) this.departureIdText.set(String(eb.departure_id));
      } else {
        this.applyMinAdults();
      }
    });

    // Server quote: every change of people/date/event asks the server again; a newer
    // request cancels the previous one (switchMap), so a late answer never wins.
    const quoteRequest = computed<{ key: string; pid: number; body: PlanQuoteBody } | null>(() => {
      if (!this.isPackage() || this.isPlanReschedule()) return null;
      const pid = this.serviceId();
      const date = this.date();
      if (!pid || !date || this.paxError() !== null) return null;
      const adults = toPaxCount(this.paxAdults());
      const children = toPaxCount(this.paxChildren());
      const departureId = this.departureId();
      const variantId = this.productVariantId() ?? this.cartItem()?.variant_id ?? this.existingBooking()?.product_variant_id ?? null;
      return {
        key: `${pid}|${date}|${adults}|${children}|${departureId ?? ''}|${variantId ?? ''}`,
        pid,
        body: {
          date,
          departure_id: departureId ?? undefined,
          pax_adults: adults,
          pax_children: children,
          ...(variantId ? { product_variant_id: Number(variantId) } : {}),
        },
      };
    });
    toObservable(quoteRequest)
      .pipe(
        distinctUntilChanged((a, b) => (a?.key ?? '') === (b?.key ?? '')),
        tap((req) => {
          this.quoteError.set(null);
          this.quoteLoading.set(req !== null);
          if (req === null) this.quote.set(null);
        }),
        switchMap((req) =>
          req === null
            ? of(null)
            : this.servicePlans.quote(req.pid, req.body).pipe(
                map((quote) => ({ quote, error: null as string | null })),
                catchError((err) =>
                  of({
                    quote: null,
                    error: extractApiErrorMessage(err) || 'No se pudo calcular el precio del plan.',
                  }),
                ),
              ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((result) => {
        if (result === null) return;
        this.quote.set(result.quote);
        this.quoteError.set(result.error);
        this.quoteLoading.set(false);
      });

    // An event with a departure time fixes the slot: start = event time, end = start + duration.
    effect(() => {
      this.date();
      const evt = this.eventTime();
      if (!evt) return;
      this.startTime.set(evt.start);
      this.endTime.set(evt.end);
    });

    effect(() => {
      const p = this.resolvedProduct();
      const pid = p?.id ?? this.existingBooking()?.product_id;
      if (pid) {
        this.loadProviders(Number(pid));
      }
    });

    effect(() => {
      const eb = this.existingBooking();
      const dur = this.durationMinutes();
      if (eb?.date) {
        const dateStr = String(eb.date).slice(0, 10);
        this.date.set(dateStr);
        const [y, m, d] = dateStr.split('-').map(Number);
        this.cursorDate.set(new Date(y, m - 1, d));
      }
      if (eb?.start_time) {
        this.startTime.set(eb.start_time);
        this.endTime.set(eb.end_time || addMinutes(eb.start_time, dur));
      } else {
        const def = defaultSlotFor(dur);
        this.startTime.set(def.start);
        this.endTime.set(def.end);
      }
      if (eb?.provider_id) {
        this.providerIdText.set(String(eb.provider_id));
      }
      if (eb?.station_id) {
        this.stationIdText.set(String(eb.station_id));
      }
      if (eb?.service_location_type) {
        this.serviceLocationType.set(eb.service_location_type);
      }
      if (eb?.notes) {
        this.notes.set(eb.notes);
      }
      this.scrollToSelectedSlot();
    });

    effect(() => {
      const eb = this.existingBooking();
      const item = this.cartItem();
      const posCust = this.posCustomer();

      const custObj =
        eb?.customer ||
        item?.booking?.customer ||
        item?.customer ||
        posCust;

      if (custObj && custObj.id) {
        this.selectedCustomer.set({
          id: custObj.id,
          first_name: custObj.first_name || custObj.name || '',
          last_name: custObj.last_name || '',
          email: custObj.email || '',
          phone: custObj.phone || '',
          document_number: custObj.document_number || '',
        });
      } else {
        const custId =
          eb?.customer_id ||
          item?.booking?.customer_id ||
          item?.customer_id;
        if (custId && !this.selectedCustomer()) {
          this.loadCustomerById(Number(custId));
        }
      }
    });

    // QUI-969/QUI-970: reload day availability whenever the service
    // or the selected date changes.
    effect(() => {
      const pid = this.serviceId();
      const dateStr = this.date();
      // A day-long service has no slots to load: nothing blocks its start date.
      if (pid && dateStr && !this.isDaysService()) {
        this.loadDaySlots(pid, dateStr);
      }
    });

    // QUI-970: drop a selected station that is no longer free at the
    // chosen date+time.
    effect(() => {
      if (!this.requiresStation()) return;
      if (!this.serviceId() || this.slotsLoadedFor() !== this.date()) return;
      const id = this.stationId();
      if (
        id !== null &&
        !this.stationsForSlot().some((s) => s.id === id)
      ) {
        this.stationIdText.set('');
      }
    });

    // QUI-969/QUI-970: drop a selected provider that is no longer
    // available at the chosen date+time (e.g. the user moved to a day
    // the professional doesn't work) or at the chosen station.
    effect(() => {
      if (!this.isProviderRequired() && !this.isHybrid() && !this.requiresStation()) return;
      if (this.isDaysService()) return;
      if (!this.serviceId() || this.slotsLoadedFor() !== this.date()) return;
      if (this.slotsError()) return;
      const id = this.providerId();
      if (
        id !== null &&
        !this.visibleProviders().some((p) => p.id === id)
      ) {
        this.providerIdText.set('');
      }
    });

    this.loadTopCustomers();
    this.scrollToSelectedSlot();
  }

  private loadDaySlots(productId: number, dateStr: string): void {
    const key = `${productId}|${dateStr}`;
    this.daySlotsRequestKey = key;
    this.slotsLoading.set(true);
    this.slotsError.set(false);
    const params: Record<string, string> = {
      date_from: dateStr,
      date_to: dateStr,
    };
    const variantId =
      this.productVariantId() ??
      this.cartItem()?.variant_id ??
      this.existingBooking()?.product_variant_id;
    if (variantId) params['product_variant_id'] = String(variantId);
    // QUI-1100: the booking being rescheduled keeps its own time selectable.
    const ownBookingId = this.rescheduledBookingId();
    if (ownBookingId !== null) params['exclude_booking_id'] = String(ownBookingId);
    this.http
      .get<any>(
        `${environment.apiUrl}/store/reservations/availability/${productId}`,
        { params },
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (resp) => {
          if (this.daySlotsRequestKey !== key) return;
          const list = resp?.data ?? resp ?? [];
          this.daySlots.set(Array.isArray(list) ? list : []);
          this.slotsLoadedFor.set(dateStr);
          this.slotsLoading.set(false);
        },
        error: () => {
          if (this.daySlotsRequestKey !== key) return;
          this.daySlots.set([]);
          this.slotsLoadedFor.set(dateStr);
          this.slotsLoading.set(false);
          this.slotsError.set(true);
        },
      });
  }

  private loadCustomerById(customerId: number): void {
    if (!customerId) return;
    this.http
      .get<any>(`${environment.apiUrl}/store/customers/${customerId}`)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (resp) => {
          const c = resp?.data ?? resp;
          if (c?.id) {
            this.selectedCustomer.set({
              id: c.id,
              first_name: c.first_name || c.name || '',
              last_name: c.last_name || '',
              email: c.email || '',
              phone: c.phone || '',
              document_number: c.document_number || '',
            });
          }
        },
        error: () => {},
      });
  }

  private scrollToSelectedSlot(): void {
    if (typeof window === 'undefined') return;
    setTimeout(() => {
      const el = document.getElementById(`slot-${this.startTime()}`);
      if (el) {
        el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }, 120);
  }

  private loadProviders(productId: number): void {
    this.providersLoading.set(true);
    this.http
      .get<any>(`${environment.apiUrl}/store/reservations/providers/for-service/${productId}`)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (resp) => {
          this.providersLoading.set(false);
          const list = resp?.data ?? resp ?? [];
          this.providers.set(list);
          if (list.length === 1 && this.isProviderRequired() && !this.providerIdText()) {
            this.providerIdText.set(String(list[0].id));
          }
        },
        error: () => {
          this.providersLoading.set(false);
          this.providers.set([]);
        },
      });
  }

  private loadTopCustomers(): void {
    this.http
      .get<any>(`${environment.apiUrl}/store/customers?limit=3`)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (resp) => {
          const list = resp?.data?.customers ?? resp?.data ?? resp ?? [];
          this.topCustomers.set(
            Array.isArray(list)
              ? list.slice(0, 3).map((c: any) => ({
                  id: c.id,
                  first_name: c.first_name || c.name || 'Cliente',
                  last_name: c.last_name || '',
                  email: c.email || '',
                  phone: c.phone || '',
                  document_number: c.document_number || '',
                }))
              : [],
          );
        },
        error: () => this.topCustomers.set([]),
      });
  }

  onCustomerSearch(query: string): void {
    this.customerSearchQuery.set(query);
    if (!query || query.length < 2) {
      this.searchResults.set([]);
      return;
    }
    this.http
      .get<any>(`${environment.apiUrl}/store/customers?search=${encodeURIComponent(query)}&limit=5`)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (resp) => {
          const list = resp?.data?.customers ?? resp?.data ?? resp ?? [];
          this.searchResults.set(
            Array.isArray(list)
              ? list.map((c: any) => ({
                  id: c.id,
                  first_name: c.first_name || c.name || 'Cliente',
                  last_name: c.last_name || '',
                  email: c.email || '',
                  phone: c.phone || '',
                  document_number: c.document_number || '',
                }))
              : [],
          );
        },
      });
  }

  onSelectCustomer(c: SimpleCustomer): void {
    this.selectedCustomer.set(c);
    this.customerSelected.emit(c);
    this.goToStep('confirm');
  }

  onSelectDate(dateStr: string): void {
    this.date.set(dateStr);
    const [y, m, d] = dateStr.split('-').map(Number);
    this.cursorDate.set(new Date(y, m - 1, d));

    const todayStr = toLocalDateString(new Date());
    if (dateStr === todayStr && !this.existingBooking()?.start_time) {
      const def = defaultSlotFor(this.durationMinutes());
      this.startTime.set(def.start);
      this.endTime.set(def.end);
    }
    this.scrollToSelectedSlot();
  }

  onSelectTimeSlot(startTime: string): void {
    this.startTime.set(startTime);
    this.endTime.set(addMinutes(startTime, this.durationMinutes()));
    this.scrollToSelectedSlot();
  }

  prevPeriod(): void {
    const cur = new Date(this.cursorDate());
    const mode = this.calendarViewMode();
    if (mode === 'month') {
      cur.setMonth(cur.getMonth() - 1);
    } else if (mode === 'week') {
      cur.setDate(cur.getDate() - 7);
    } else {
      cur.setDate(cur.getDate() - 1);
    }
    this.cursorDate.set(cur);
  }

  nextPeriod(): void {
    const cur = new Date(this.cursorDate());
    const mode = this.calendarViewMode();
    if (mode === 'month') {
      cur.setMonth(cur.getMonth() + 1);
    } else if (mode === 'week') {
      cur.setDate(cur.getDate() + 7);
    } else {
      cur.setDate(cur.getDate() + 1);
    }
    this.cursorDate.set(cur);
  }

  goToToday(): void {
    const today = new Date();
    this.cursorDate.set(today);
    this.date.set(toLocalDateString(today));
    if (!this.existingBooking()?.start_time) {
      const def = defaultSlotFor(this.durationMinutes());
      this.startTime.set(def.start);
      this.endTime.set(def.end);
    }
    this.scrollToSelectedSlot();
  }

  setProvider(id: number | null): void {
    this.providerIdText.set(id ? String(id) : '');
  }

  setStation(id: number | null): void {
    this.stationIdText.set(id ? String(id) : '');
  }

  goToStep(step: SchedulerWizardStep): void {
    this.currentStep.set(step);
  }

  goNextStep(): void {
    const step = this.currentStep();
    if (step === 'date_time') {
      this.currentStep.set('provider');
    } else if (step === 'provider') {
      this.currentStep.set('customer');
    } else if (step === 'customer') {
      this.currentStep.set('confirm');
    }
  }

  goPreviousStep(): void {
    const step = this.currentStep();
    if (step === 'provider') {
      this.currentStep.set('date_time');
    } else if (step === 'customer') {
      this.currentStep.set('provider');
    } else if (step === 'confirm') {
      this.currentStep.set('customer');
    }
  }

  /** Adults start at the plan minimum until the user types a number. */
  private applyMinAdults(): void {
    if (this.paxTouched) return;
    this.paxAdults.set(this.paxLimits().min);
  }

  /** Package fields of the scheduled payload (people, event and the server quote). */
  private planPayload(): Record<string, unknown> {
    if (!this.isPackage()) return {};
    const q = this.quote();
    return {
      pax_adults: toPaxCount(this.paxAdults()),
      pax_children: toPaxCount(this.paxChildren()),
      departure_id: this.departureId() ?? undefined,
      plan_price_mode: q?.price_mode,
      quoted_price: q?.price,
      quoted_unit_price: q?.unit_price,
      quoted_total_pax: q?.total_pax,
      plan_group_sized: q?.group_sized,
      quoted_label: q?.label,
      return_date: q?.return_date ?? undefined,
    };
  }

  /** QUI-1165: price edited in the confirm step; null goes back to the quoted price. */
  onPriceEdit(edit: BookingPriceEdit | null): void {
    const quoted = this.quotedFinalPrice();
    this.priceEditState.set(edit && quoted !== null ? { edit, quoted } : null);
  }

  onCancel(): void {
    // QUI-649 (r4 P1-1) — while "Agendando" the booking and its order are
    // being saved: closing now would leave the adoption half done.
    if (this.confirmBusy()) return;
    this.cancelled.emit();
  }

  onFinalConfirm(): void {
    if (this.confirmBusy()) return;
    const prodId = this.resolvedProduct()?.id ? Number(this.resolvedProduct()!.id) : undefined;
    const variantId = this.productVariantId() ?? this.cartItem()?.variant_id ?? this.existingBooking()?.product_variant_id ?? undefined;
    // QUI-1090 D: a day-long service carries no chosen time. `timeless` lets the POS omit
    // the time on POST /store/reservations (the backend derives it); the order editor still
    // requires one, so the shared fallback travels for it.
    const timeless = this.isDaysService();
    const times = timeless
      ? dayServiceFallbackTimes(this.resolvedProduct())
      : { start_time: this.startTime(), end_time: this.endTime() };
    const payload = {
      product_id: prodId,
      product_variant_id: variantId,
      // POS cart blocks key their persisted booking as `booking_id`
      // (no `id`); backend rows use `id`. Both shapes reschedule.
      booking_id: this.existingBooking()?.booking_id ?? this.existingBooking()?.id ?? undefined,
      date: this.date(),
      start_time: times.start_time,
      end_time: times.end_time,
      timeless: timeless || undefined,
      provider_id: this.providerId(),
      provider_name: this.providerName() || undefined,
      station_id: this.stationId() ?? undefined,
      station_name: this.stationName() || undefined,
      service_location_type: this.serviceLocationType(),
      notes: this.notes() || undefined,
      customer_id: this.selectedCustomer()?.id ?? undefined,
      customer: this.selectedCustomer() ?? undefined,
      ...this.planPayload(),
      // QUI-1165: only a host with `priceEditable` gets here with an edit.
      ...bookingPriceEditFields(this.priceEdit()),
    };

    if (this.selectedCustomer()) {
      this.customerSelected.emit(this.selectedCustomer());
    }

    this.scheduled.emit(payload);
  }
}