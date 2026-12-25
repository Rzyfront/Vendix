import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { UnsavedWorkService } from '../../../../../core/app-update/unsaved-work.service';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import {
  type GeoFix,
  GeolocationError,
  type GeolocationErrorReason,
  GeolocationService,
} from '../../../ecommerce/services/geolocation.service';
import { judge } from '../attendance-format';
import type {
  AttendanceConsent,
  AttendanceStatus,
  MarkKind,
  PositionBody,
} from '../attendance.models';
import { AttendanceApiService } from './attendance-api.service';

/** Cada cuánto se mira si la persona ya llegó, con la app a la vista. */
const ARRIVAL_CHECK_MS = 3 * 60_000;
/** Con una lectura imprecisa se insiste antes, pocas veces. */
const IMPRECISE_CHECK_MS = 20_000;
/** Con la ventana abierta y sin buena ubicación, se vuelve a leer sola. */
const WINDOW_CHECK_MS = 10_000;
/** Tras una lectura imprecisa con la ventana abierta, se le da más tiempo al GPS. */
const WINDOW_WAIT_MS = 8_000;
/** Hay un cobro o un formulario a medias: se vuelve a mirar en un momento. */
const WORK_CHECK_MS = 3_000;
/** Una ubicación más nueva se usa tal cual al tocar «Marcar». */
const FRESH_FIX_MS = 60_000;
const STALE_STATUS_MS = 60_000;
const RETRY_STATUS_MS = 5 * 60_000;
/** Otro equipo pudo cambiar la configuración: un panel siempre abierto se entera. */
const MAX_TIMER_MS = 3_600_000;
/** Lecturas imprecisas seguidas antes de sugerir el teléfono. */
const IMPRECISE_LIMIT = 3;

export type MarkView =
  | 'loading'
  | 'error'
  | 'consent'
  | 'help'
  | 'mark'
  | 'marked'
  | 'done'
  | 'closed';

/** Lo que se arregla en el equipo o el navegador, no reintentando. */
const NEEDS_HELP: readonly GeolocationErrorReason[] = [
  'permission_denied',
  'position_unavailable',
  'unsupported',
  'insecure_context',
];

/**
 * La lectura se pide de hace máximo 30 s; una hora muy distinta es del reloj
 * del GPS, no de una ubicación vieja.
 */
export function onDeviceClock(reading: GeoFix): GeoFix {
  const now = Date.now();
  return Math.abs(now - reading.timestamp) > FRESH_FIX_MS
    ? { ...reading, timestamp: now }
    : reading;
}

export function positionBody(fix: GeoFix): PositionBody {
  return {
    latitude: fix.lat,
    longitude: fix.lng,
    accuracy_m: fix.accuracy_m,
    age_ms: Math.max(0, Date.now() - fix.timestamp),
    client_time: new Date().toISOString(),
  };
}

/**
 * QUI-1375 · La asistencia de quien tiene la sesión abierta: si debe marcar,
 * cuándo ofrecer la ventana y la marca misma.
 *
 * Solo se enciende con la función activa en la tienda (`start`). La ubicación
 * se lee de a una vez, con la app a la vista, y sin que la persona toque nada
 * solo mientras le falte la entrada y ya haya aceptado el aviso.
 */
@Injectable({ providedIn: 'root' })
export class AttendanceSessionService {
  private readonly api = inject(AttendanceApiService);
  private readonly geo = inject(GeolocationService);
  private readonly work = inject(UnsavedWorkService);
  private readonly doc = inject(DOCUMENT);

  readonly status = signal<AttendanceStatus | null>(null);
  readonly failed = signal(false);
  readonly consent = signal<AttendanceConsent | null>(null);
  readonly isOpen = signal(false);
  readonly locating = signal(false);
  readonly sending = signal(false);
  readonly fix = signal<GeoFix | null>(null);
  readonly problem = signal<GeolocationErrorReason | null>(null);
  /** Por qué no se pudo marcar, en palabras del servidor. */
  readonly message = signal<string | null>(null);
  readonly marked = signal<{ kind: MarkKind; already: boolean } | null>(null);
  private readonly imprecise = signal(0);

  /** Varias lecturas imprecisas: un computador sin GPS no va a mejorar. */
  readonly suggestPhone = computed(() => this.imprecise() >= IMPRECISE_LIMIT);

  readonly kind = computed<MarkKind | null>(() => {
    const state = this.status()?.state;
    return state === 'can_check_in' ? 'check_in' : state === 'can_check_out' ? 'check_out' : null;
  });

  readonly position = computed(() => {
    const fix = this.fix();
    const place = this.status()?.place;
    return fix && place ? judge(fix, place) : null;
  });

  readonly view = computed<MarkView>(() => {
    if (this.marked()) return 'marked';
    const status = this.status();
    if (!status) return this.failed() ? 'error' : 'loading';
    if (status.state === 'done') return 'done';
    if (!this.kind()) return 'closed';
    if (status.needs_consent) return 'consent';
    const problem = this.problem();
    return problem && NEEDS_HELP.includes(problem) ? 'help' : 'mark';
  });

  /** Hay algo que hacer o que decir hoy: el acceso de la cabecera. */
  readonly hasAccess = computed(() => {
    const status = this.status();
    // Sin la primera respuesta, la ventana es donde está «Reintentar».
    if (!status) return this.failed() || this.isOpen();
    return (
      !!this.kind() ||
      status.state === 'done' ||
      (status.state === 'closed' && status.closed_reason === 'too_late')
    );
  });

  /** Diferencia con el reloj del servidor, para mostrar su hora. */
  private clockOffset = 0;
  private statusAt = 0;
  /** Cambia al apagar o cambiar de tienda: lo que llegue tarde se descarta. */
  private run = 0;
  private active = false;
  /** Cerró la ventana estando en el lugar: se le vuelve a ofrecer si sale y llega. */
  private dismissed = false;
  /** Ya se le pidió o explicó la ubicación en esta jornada. */
  private asked = false;
  /** El navegador ya dejó leer la ubicación: otra lectura no le pregunta nada. */
  private allowed = false;
  /** Ya se intentó leer sin saber si hay permiso: no se repite sola. */
  private tried = false;
  /** Solo decide la última revisión que empezó. */
  private turn = 0;
  private reader: AbortController | null = null;
  private timers: Partial<Record<'status' | 'arrival' | 'work', ReturnType<typeof setTimeout>>> =
    {};

  /** Hora del servidor. */
  now(): number {
    return Date.now() + this.clockOffset;
  }

  start(): void {
    this.stop();
    this.active = true;
    this.doc.addEventListener('visibilitychange', this.onVisible);
    void this.refresh();
  }

  stop(): void {
    this.run++;
    this.active = false;
    this.doc.removeEventListener('visibilitychange', this.onVisible);
    this.clear('status', 'arrival', 'work');
    this.reader?.abort();
    this.isOpen.set(false);
    this.locating.set(false);
    this.sending.set(false);
    this.status.set(null);
    this.consent.set(null);
    this.failed.set(false);
    this.newDay();
  }

  async refresh(): Promise<void> {
    const run = this.run;
    try {
      const status = await firstValueFrom(this.api.status());
      if (run !== this.run) return;
      // Una consulta lenta no deshace lo que se marcó mientras llegaba.
      const current = this.status();
      if (!current || Date.parse(status.server_time) >= Date.parse(current.server_time)) {
        this.apply(status);
      }
    } catch {
      if (run !== this.run) return;
      this.failed.set(true);
      this.after('status', RETRY_STATUS_MS, () => this.refresh());
      return;
    }
    await this.consider();
  }

  /** Desde el acceso de la cabecera o porque la persona ya está en el lugar. */
  open(): void {
    this.clear('arrival', 'work');
    this.marked.set(null);
    this.message.set(null);
    this.isOpen.set(true);
    if (!this.status()) this.failed.set(false);
    this.consent.set(null);
    void this.enter();
  }

  /** Lo que la ventana necesita al abrirse o al volver a la app. */
  private async enter(): Promise<void> {
    const run = this.run;
    if (this.isStale()) await this.refresh();
    if (run !== this.run || !this.isOpen()) return;
    if (!this.status()?.needs_consent) await this.preview();
    else if (!this.consent()) await this.loadConsent();
  }

  close(): void {
    if (!this.isOpen()) return;
    this.isOpen.set(false);
    this.clear('arrival');
    this.marked.set(null);
    this.message.set(null);
    if (this.kind() !== 'check_in') return;
    // Solo la descarta quien ya está en el local; a los demás se les ofrece al llegar.
    this.dismissed = this.position()?.verdict === 'in_range';
    this.asked = true;
    if (this.allowed) this.after('arrival', ARRIVAL_CHECK_MS, () => this.check());
  }

  async loadConsent(): Promise<void> {
    const run = this.run;
    this.message.set(null);
    try {
      const consent = await firstValueFrom(this.api.consent());
      if (run === this.run) this.consent.set(consent);
    } catch (error) {
      if (run === this.run) this.message.set(errorText(error));
    }
  }

  async acceptConsent(): Promise<void> {
    const consent = this.consent();
    if (!consent || this.sending()) return;
    const run = this.run;
    this.sending.set(true);
    this.message.set(null);
    try {
      await firstValueFrom(this.api.acceptConsent(consent.version));
      if (run !== this.run) return;
      this.status.update((status) => status && { ...status, needs_consent: false });
      void this.preview();
    } catch (error) {
      if (run !== this.run) return;
      const text = errorText(error);
      // El aviso pudo cambiar mientras lo leía.
      await this.loadConsent();
      this.message.set(text);
    } finally {
      if (run === this.run) this.sending.set(false);
    }
  }

  /** «Ya la activé». */
  async retryLocation(): Promise<void> {
    this.message.set(null);
    await this.locate();
    this.insist();
  }

  /** Un toque: ubicación y marca. Repetirlo no crea otra: el servidor devuelve la que hay. */
  async mark(): Promise<void> {
    const kind = this.kind();
    if (!kind || this.sending()) return;
    const run = this.run;
    this.clear('arrival');
    this.sending.set(true);
    this.message.set(null);
    try {
      let fix = this.freshFix() ?? (await this.locate());
      if (fix && this.position()?.verdict === 'low_accuracy') fix = await this.locate();
      if (!fix || run !== this.run) return;
      const { already_marked, status } = await firstValueFrom(
        this.api.mark(kind, positionBody(fix)),
      );
      if (run !== this.run) return;
      this.apply(status);
      this.imprecise.set(0);
      this.marked.set({ kind, already: already_marked });
    } catch (error) {
      if (run === this.run) await this.onMarkError(error, kind);
    } finally {
      if (run === this.run) {
        this.sending.set(false);
        this.insist();
      }
    }
  }

  private async onMarkError(error: unknown, kind: MarkKind): Promise<void> {
    const text = errorText(error);
    const code = parseApiError(error).errorCode;
    if (code === 'ATTENDANCE_LOW_ACCURACY_001') {
      // Si la lectura ya se vio imprecisa, `locate` la contó.
      if (this.position()?.verdict !== 'low_accuracy') this.imprecise.update((count) => count + 1);
      this.fix.set(null);
      this.message.set(text);
      return;
    }
    if (code === 'ATTENDANCE_OUT_OF_RANGE_001') {
      // La lectura se conserva para mostrar la distancia; al tocar se toma otra.
      this.expireFix();
      this.message.set(text);
      return;
    }
    // Sin respuesta la marca pudo quedar guardada: manda lo que diga el servidor.
    const run = this.run;
    try {
      const status = await firstValueFrom(this.api.status());
      if (run !== this.run) return;
      this.apply(status);
      const saved = kind === 'check_in' ? status.record?.check_in_at : status.record?.check_out_at;
      if (saved) {
        this.marked.set({ kind, already: false });
        return;
      }
    } catch {
      if (run !== this.run) return;
    }
    this.message.set(text);
  }

  private apply(status: AttendanceStatus): void {
    const previous = this.status()?.workday?.work_date;
    if (previous && previous !== status.workday?.work_date) this.newDay();
    this.status.set(status);
    this.failed.set(false);
    this.statusAt = Date.now();
    this.clockOffset = Date.parse(status.server_time) - this.statusAt;
    this.clear('status');
    // Sin próximo cambio (tienda suspendida, persona excluida) también se vuelve a mirar.
    const wait = status.next_change_at
      ? Date.parse(status.next_change_at) - Date.parse(status.server_time) + 1_000
      : MAX_TIMER_MS;
    this.after('status', Math.min(Math.max(wait, 5_000), MAX_TIMER_MS), () => this.refresh());
  }

  private newDay(): void {
    this.dismissed = false;
    this.asked = false;
    this.allowed = false;
    this.tried = false;
    this.fix.set(null);
    this.problem.set(null);
    this.message.set(null);
    this.marked.set(null);
    this.imprecise.set(0);
  }

  private isStale(): boolean {
    return !this.status() || Date.now() - this.statusAt > STALE_STATUS_MS;
  }

  /** Antes de leer la ubicación u ofrecer, confirma que a la persona todavía le toca marcar. */
  private async check(): Promise<void> {
    if (!this.active || this.doc.hidden) return;
    if (this.isStale()) await this.refresh();
    else await this.consider();
  }

  /** Decide si ofrecer la ventana. Nunca en segundo plano ni con la entrada ya marcada. */
  private async consider(): Promise<void> {
    const turn = ++this.turn;
    const status = this.status();
    if (this.isOpen()) return;
    this.clear('arrival');
    if (!this.active || status?.state !== 'can_check_in' || this.doc.hidden) return;
    if (status.needs_consent) {
      // Sin aceptar el aviso no se consulta la ubicación, ni siquiera para saber si llegó.
      if (!this.asked) this.offer();
      return;
    }
    // La primera lectura puede hacer que el navegador pregunte: no en medio de un cobro.
    if (!this.allowed && this.work.hasWork()) {
      this.waitForWork();
      return;
    }
    const run = this.run;
    const silent = await this.canLocateSilently();
    if (run !== this.run || turn !== this.turn || this.isOpen() || this.doc.hidden) return;
    if (!silent) {
      if (!this.dismissed && !this.asked) this.offer();
      return;
    }
    await this.locate();
    if (run !== this.run || turn !== this.turn || this.isOpen() || this.doc.hidden) return;
    if (this.kind() !== 'check_in') return;
    const verdict = this.position()?.verdict;
    if (verdict === 'in_range' && !this.dismissed) {
      this.offer();
      return;
    }
    if (verdict === 'out_of_range') this.dismissed = false;
    const problem = this.problem();
    if (problem && NEEDS_HELP.includes(problem) && !this.dismissed && !this.asked) {
      this.offer();
      return;
    }
    const insist = verdict === 'low_accuracy' && this.imprecise() < IMPRECISE_LIMIT;
    this.after('arrival', insist ? IMPRECISE_CHECK_MS : ARRIVAL_CHECK_MS, () => this.check());
  }

  /** Espera a que termine el cobro o el formulario que haya a medias. */
  private offer(): void {
    if (!this.active || this.isOpen() || this.kind() !== 'check_in' || this.doc.hidden) return;
    if (this.work.hasWork()) {
      this.waitForWork();
      return;
    }
    this.asked = true;
    this.open();
  }

  /** Al terminar se decide de nuevo: la persona pudo irse o quedar excluida mientras tanto. */
  private waitForWork(): void {
    this.after('work', WORK_CHECK_MS, () =>
      this.work.hasWork() ? this.waitForWork() : this.check(),
    );
  }

  /** Con la ventana abierta, dice si está en el rango. Para la salida se espera al toque. */
  private async preview(): Promise<void> {
    const run = this.run;
    if (this.kind() !== 'check_in' || this.freshFix()) return;
    const silent = await this.canLocateSilently();
    // Si ya tocó «Marcar», esa lectura manda.
    if (run !== this.run || !this.isOpen() || this.doc.hidden || this.sending()) return;
    if (!silent) return;
    await this.locate();
    if (run !== this.run) return;
    if (this.position()?.verdict === 'in_range') this.message.set(null);
    this.insist();
  }

  /** Mientras la ventana siga abierta y la ubicación no sirva, se vuelve a leer sola. */
  private insist(): void {
    if (!this.isOpen() || this.sending() || this.doc.hidden) return;
    if (this.kind() !== 'check_in' || this.imprecise() === 0) return;
    this.after('arrival', WINDOW_CHECK_MS, () => this.preview());
  }

  /**
   * Si se puede leer la ubicación sin un toque. Safari responde `prompt` en cada
   * carga aunque ya haya permiso, y solo leyendo se sabe: con el aviso aceptado
   * se intenta una vez. Si de verdad falta el permiso, el navegador lo pide ahí.
   */
  private async canLocateSilently(): Promise<boolean> {
    const run = this.run;
    const permission = await this.geo.getPermissionState();
    if (run !== this.run) return false;
    if (permission === 'denied') this.problem.set('permission_denied');
    if (permission === 'unsupported') this.problem.set('unsupported');
    if (permission === 'granted' && this.problem() === 'permission_denied') this.problem.set(null);
    return permission === 'granted' || (permission === 'prompt' && (this.allowed || !this.tried));
  }

  private async locate(): Promise<GeoFix | null> {
    const run = this.run;
    const reader = new AbortController();
    // Una lectura a la vez: la nueva reemplaza a la que esté en curso.
    this.reader?.abort();
    this.reader = reader;
    this.tried = true;
    this.locating.set(true);
    const maxWaitMs = this.isOpen() && this.imprecise() > 0 ? WINDOW_WAIT_MS : undefined;
    try {
      const reading = await this.geo.getPreciseFix({
        targetAccuracyM: 30,
        maxWaitMs,
        signal: reader.signal,
      });
      if (run !== this.run || reader !== this.reader) return null;
      const fix = onDeviceClock(reading);
      this.fix.set(fix);
      this.problem.set(null);
      this.allowed = true;
      const verdict = this.position()?.verdict;
      this.imprecise.update((count) => (verdict === 'low_accuracy' ? count + 1 : 0));
      return fix;
    } catch (error) {
      // Se cortó porque la app quedó en segundo plano: no es una falla del GPS.
      if (run !== this.run || reader !== this.reader) return null;
      if (reader.signal.aborted) {
        this.tried = false;
        return null;
      }
      const reason = error instanceof GeolocationError ? error.reason : 'position_unavailable';
      // Sin señal o sin respuesta a tiempo: el permiso ya estaba dado.
      if (reason === 'timeout' || reason === 'position_unavailable') this.allowed = true;
      this.fix.set(null);
      this.problem.set(reason);
      if (reason === 'timeout') this.imprecise.update((count) => count + 1);
      return null;
    } finally {
      if (run === this.run && reader === this.reader) this.locating.set(false);
    }
  }

  private freshFix(): GeoFix | null {
    const fix = this.fix();
    const fresh = fix && Date.now() - fix.timestamp < FRESH_FIX_MS;
    return fresh && this.position()?.verdict === 'in_range' ? fix : null;
  }

  private expireFix(): void {
    this.fix.update((fix) => fix && { ...fix, timestamp: 0 });
  }

  private readonly onVisible = (): void => {
    if (this.doc.hidden) {
      this.clear('arrival', 'work');
      this.reader?.abort();
      return;
    }
    if (this.isOpen()) void this.enter();
    else void this.check();
  };

  private after(name: keyof typeof this.timers, ms: number, run: () => unknown): void {
    this.clear(name);
    this.timers[name] = setTimeout(() => void run(), ms);
  }

  private clear(...names: (keyof typeof this.timers)[]): void {
    for (const name of names) {
      clearTimeout(this.timers[name]);
      delete this.timers[name];
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof HttpErrorResponse && error.status === 0
    ? 'Sin conexión. Intenta de nuevo.'
    : parseApiError(error).userMessage;
}
