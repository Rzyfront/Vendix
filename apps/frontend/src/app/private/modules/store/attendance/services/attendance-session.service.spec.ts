import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';

import { UnsavedWorkService } from '../../../../../core/app-update/unsaved-work.service';
import {
  type GeoFix,
  GeolocationError,
  GeolocationService,
} from '../../../ecommerce/services/geolocation.service';
import type { AttendanceStatus, MarkResult } from '../attendance.models';
import { AttendanceApiService } from './attendance-api.service';
import { AttendanceSessionService } from './attendance-session.service';

const NOW = Date.parse('2027-05-03T13:00:00Z');
const PLACE = {
  latitude: 4.6,
  longitude: -74.08,
  radius_m: 100,
  label: 'Calle 1',
  max_accuracy_m: 100,
};

function status(over: Partial<AttendanceStatus> = {}): AttendanceStatus {
  return {
    enabled: true,
    state: 'can_check_in',
    closed_reason: null,
    needs_consent: false,
    server_time: new Date(NOW).toISOString(),
    timezone: 'America/Bogota',
    next_change_at: null,
    workday: {
      work_date: '2027-05-03',
      expected_start_at: '2027-05-03T13:00:00Z',
      mark_from_at: '2027-05-03T12:00:00Z',
      mark_until_at: '2027-05-03T18:00:00Z',
      ends_at: '2027-05-04T09:00:00Z',
    },
    record: null,
    place: PLACE,
    ...over,
  };
}

const inside = (over: Partial<GeoFix> = {}): GeoFix => ({
  lat: 4.6,
  lng: -74.08,
  accuracy_m: 10,
  timestamp: Date.now(),
  ...over,
});
const outside = (): GeoFix => inside({ lat: 4.7 });
const marked = (already_marked = false): MarkResult => ({
  already_marked,
  status: status({
    state: 'can_check_out',
    record: {
      id: 1,
      check_in_at: '2027-05-03T13:00:00Z',
      check_out_at: null,
      auto_close_at: null,
      late_minutes: 0,
    },
  }),
});
const refusal = (error_code: string, message: string) =>
  throwError(() => new HttpErrorResponse({ status: 422, error: { error_code, message } }));

/** Deja correr las promesas pendientes sin mover el reloj. */
async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

describe('AttendanceSessionService (QUI-1375)', () => {
  let api: jasmine.SpyObj<AttendanceApiService>;
  let geo: jasmine.SpyObj<GeolocationService>;
  let work: { hasWork: jasmine.Spy };
  let hidden: jasmine.Spy;
  let session: AttendanceSessionService;

  async function pass(ms: number): Promise<void> {
    jasmine.clock().tick(ms);
    await settle();
  }
  async function start(): Promise<void> {
    session.start();
    await settle();
  }

  beforeEach(() => {
    jasmine.clock().install().mockDate(new Date(NOW));
    hidden = spyOnProperty(document, 'hidden').and.returnValue(false);
    api = jasmine.createSpyObj<AttendanceApiService>('api', [
      'status',
      'consent',
      'acceptConsent',
      'mark',
    ]);
    api.status.and.returnValue(of(status()));
    api.consent.and.returnValue(
      of({ version: 'v2', title: 'Tu ubicación', text: 'a\n\nb', accepted: false }),
    );
    api.acceptConsent.and.returnValue(of({ version: 'v2', title: '', text: '', accepted: true }));
    api.mark.and.returnValue(of(marked()));
    geo = jasmine.createSpyObj<GeolocationService>('geo', ['getPermissionState', 'getPreciseFix']);
    geo.getPermissionState.and.resolveTo('granted');
    geo.getPreciseFix.and.callFake(async () => inside());
    work = { hasWork: jasmine.createSpy('hasWork').and.returnValue(false) };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AttendanceApiService, useValue: api },
        { provide: GeolocationService, useValue: geo },
        { provide: UnsavedWorkService, useValue: work },
      ],
    });
    session = TestBed.inject(AttendanceSessionService);
  });

  afterEach(() => {
    session.stop();
    jasmine.clock().uninstall();
  });

  it('sin encenderla no consulta nada ni toca el GPS', async () => {
    await pass(600_000);
    expect(api.status).not.toHaveBeenCalled();
    expect(geo.getPermissionState).not.toHaveBeenCalled();
  });

  it('ofrece la ventana a quien está en el local y le falta la entrada', async () => {
    await start();
    expect(session.isOpen()).toBeTrue();
    expect(session.view()).toBe('mark');
    expect(session.position()?.verdict).toBe('in_range');
  });

  for (const state of ['off', 'not_required', 'closed', 'can_check_out', 'done'] as const) {
    it(`«${state}»: ni ventana ni ubicación`, async () => {
      api.status.and.returnValue(of(status({ state })));
      await start();
      await pass(600_000);
      expect(session.isOpen()).toBeFalse();
      expect(geo.getPreciseFix).not.toHaveBeenCalled();
    });
  }

  it('el acceso queda a mano para marcar tarde, salir y ver el día completo', async () => {
    const cases: [Partial<AttendanceStatus>, boolean][] = [
      [{ state: 'can_check_in' }, true],
      [{ state: 'can_check_out' }, true],
      [{ state: 'done' }, true],
      [{ state: 'closed', closed_reason: 'too_late' }, true],
      [{ state: 'closed', closed_reason: 'too_early' }, false],
      [{ state: 'closed', closed_reason: 'not_workday' }, false],
      [{ state: 'not_required' }, false],
      [{ state: 'off' }, false],
    ];
    for (const [value, expected] of cases) {
      session.status.set(status(value));
      expect(session.hasAccess()).withContext(JSON.stringify(value)).toBe(expected);
    }
  });

  it('si falla la primera consulta, el acceso sale igual y desde ahí se reintenta', async () => {
    api.status.and.returnValue(throwError(() => new HttpErrorResponse({ status: 0 })));
    await start();
    expect(session.hasAccess()).toBeTrue();
    session.open();
    expect(session.hasAccess()).toBeTrue();
    await settle();
    expect(session.view()).toBe('error');

    api.status.and.returnValue(of(status()));
    session.open();
    await settle();
    expect(session.view()).toBe('mark');
  });

  it('antes de la primera respuesta no hay acceso', () => {
    api.status.and.returnValue(new Subject<AttendanceStatus>());
    session.start();
    expect(session.hasAccess()).toBeFalse();
  });

  it('antes de aceptar el aviso no consulta la ubicación', async () => {
    api.status.and.returnValue(of(status({ needs_consent: true })));
    await start();
    expect(session.view()).toBe('consent');
    expect(session.consent()?.version).toBe('v2');
    expect(geo.getPreciseFix).not.toHaveBeenCalled();
    expect(geo.getPermissionState).not.toHaveBeenCalled();

    await session.acceptConsent();
    await settle();
    expect(api.acceptConsent).toHaveBeenCalledOnceWith('v2');
    expect(session.view()).toBe('mark');
    expect(geo.getPreciseFix).toHaveBeenCalledTimes(1);
  });

  it('si el aviso cambió mientras lo leía, muestra el nuevo', async () => {
    api.status.and.returnValue(of(status({ needs_consent: true })));
    await start();
    api.acceptConsent.and.returnValue(refusal('X', 'El aviso cambió'));
    api.consent.and.returnValue(of({ version: 'v3', title: '', text: '', accepted: false }));
    await session.acceptConsent();
    expect(session.consent()?.version).toBe('v3');
    expect(session.message()).toBeTruthy();
    expect(session.view()).toBe('consent');
  });

  it('espera a que termine el cobro o el formulario a medias', async () => {
    work.hasWork.and.returnValue(true);
    await start();
    expect(session.isOpen()).toBeFalse();
    await pass(30_000);
    expect(session.isOpen()).toBeFalse();
    work.hasWork.and.returnValue(false);
    await pass(3_000);
    expect(session.isOpen()).toBeTrue();
  });

  it('lejos del local no interrumpe, y ofrece al llegar', async () => {
    geo.getPreciseFix.and.callFake(async () => outside());
    await start();
    expect(session.isOpen()).toBeFalse();
    expect(session.hasAccess()).toBeTrue();
    geo.getPreciseFix.and.callFake(async () => inside());
    await pass(3 * 60_000);
    expect(session.isOpen()).toBeTrue();
  });

  it('cerrada en el local no insiste; si sale y vuelve, se ofrece otra vez', async () => {
    await start();
    session.close();
    await pass(6 * 60_000);
    expect(session.isOpen()).toBeFalse();
    geo.getPreciseFix.and.callFake(async () => outside());
    await pass(3 * 60_000);
    geo.getPreciseFix.and.callFake(async () => inside());
    await pass(3 * 60_000);
    expect(session.isOpen()).toBeTrue();
  });

  it('«Ahora no» con la ubicación bloqueada en casa: al activarla en el local se ofrece', async () => {
    geo.getPermissionState.and.resolveTo('denied');
    await start();
    session.close();
    geo.getPermissionState.and.resolveTo('granted');
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(session.isOpen()).toBeTrue();
    expect(session.view()).toBe('mark');
  });

  it('una consulta lenta no deshace la marca', async () => {
    await start();
    const slow = new Subject<AttendanceStatus>();
    api.status.and.returnValue(slow);
    const pending = session.refresh();
    const result = marked();
    api.mark.and.returnValue(
      of({
        ...result,
        status: { ...result.status, server_time: new Date(NOW + 5_000).toISOString() },
      }),
    );
    await session.mark();
    slow.next(status());
    slow.complete();
    await pending;
    expect(session.kind()).toBe('check_out');
  });

  it('al ocultarse apaga el GPS que estaba leyendo, sin contarlo como falla', async () => {
    let signal: AbortSignal | undefined;
    geo.getPreciseFix.and.callFake(
      (opts) =>
        new Promise((_, reject) => {
          signal = opts?.signal;
          signal?.addEventListener('abort', () => reject(new GeolocationError('timeout', '')));
        }),
    );
    await start();
    expect(signal?.aborted).toBeFalse();
    hidden.and.returnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(signal?.aborted).toBeTrue();
    expect(session.problem()).toBeNull();
    expect(session.locating()).toBeFalse();
  });

  it('en segundo plano no lee la ubicación', async () => {
    geo.getPreciseFix.and.callFake(async () => outside());
    await start();
    geo.getPreciseFix.calls.reset();
    hidden.and.returnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await pass(30 * 60_000);
    expect(geo.getPreciseFix).not.toHaveBeenCalled();
    hidden.and.returnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(geo.getPreciseFix).toHaveBeenCalledTimes(1);
  });

  it('Safari (`prompt` en cada carga): lejos del local no abre la ventana, y al llegar sí', async () => {
    geo.getPermissionState.and.resolveTo('prompt');
    geo.getPreciseFix.and.callFake(async () => outside());
    await start();
    expect(session.isOpen()).toBeFalse();
    geo.getPreciseFix.and.callFake(async () => inside());
    await pass(3 * 60_000);
    expect(session.isOpen()).toBeTrue();
  });

  it('Safari: abierta desde la cabecera en casa y cerrada, al llegar se ofrece', async () => {
    geo.getPermissionState.and.resolveTo('prompt');
    geo.getPreciseFix.and.callFake(async () => outside());
    await start();
    session.open();
    await settle();
    session.close();
    await pass(3 * 60_000);
    expect(session.isOpen()).toBeFalse();
    geo.getPreciseFix.and.callFake(async () => inside());
    await pass(3 * 60_000);
    expect(session.isOpen()).toBeTrue();
  });

  it('si descarta la pregunta del navegador, enseña a activarla y no le pregunta otra vez', async () => {
    geo.getPermissionState.and.resolveTo('prompt');
    geo.getPreciseFix.and.rejectWith(new GeolocationError('permission_denied', ''));
    await start();
    expect(session.view()).toBe('help');
    session.close();
    await pass(30 * 60_000);
    await session.refresh();
    expect(session.isOpen()).toBeFalse();
    expect(geo.getPreciseFix).toHaveBeenCalledTimes(1);
  });

  it('en medio de un cobro el navegador no pregunta por la ubicación', async () => {
    geo.getPermissionState.and.resolveTo('prompt');
    work.hasWork.and.returnValue(true);
    await start();
    await pass(3_000);
    expect(geo.getPreciseFix).not.toHaveBeenCalled();
    work.hasWork.and.returnValue(false);
    await pass(3_000);
    expect(geo.getPreciseFix).toHaveBeenCalledTimes(1);
    expect(session.isOpen()).toBeTrue();
  });

  it('si la excluyen con Vendix abierto, en la siguiente revisión ya no se lee su ubicación', async () => {
    geo.getPreciseFix.and.callFake(async () => outside());
    await start();
    geo.getPreciseFix.calls.reset();
    geo.getPreciseFix.and.callFake(async () => inside());
    api.status.and.returnValue(of(status({ state: 'not_required' })));
    await pass(3 * 60_000);
    expect(geo.getPreciseFix).not.toHaveBeenCalled();
    expect(session.isOpen()).toBeFalse();
    expect(session.hasAccess()).toBeFalse();
  });

  it('si la excluyen mientras cobraba, al terminar no se le ofrece', async () => {
    await start();
    session.close();
    session.stop();
    work.hasWork.and.returnValue(true);
    await start();
    api.status.and.returnValue(of(status({ state: 'not_required' })));
    for (let i = 0; i < 25; i++) await pass(3_000);
    work.hasWork.and.returnValue(false);
    await pass(3_000);
    expect(session.isOpen()).toBeFalse();
  });

  it('tienda suspendida: sin próximo cambio, igual se entera cuando se reactiva', async () => {
    api.status.and.returnValue(of(status({ state: 'off', workday: null, place: null })));
    await start();
    api.status.and.returnValue(of(status()));
    await pass(3_600_000);
    expect(session.isOpen()).toBeTrue();
  });

  it('con mala precisión, la ventana abierta reintenta sola y con más espera', async () => {
    geo.getPreciseFix.and.callFake(async () => inside({ accuracy_m: 900 }));
    await start();
    session.open();
    await settle();
    expect(session.position()?.verdict).toBe('low_accuracy');
    geo.getPreciseFix.and.callFake(async () => inside());
    await pass(10_000);
    expect(session.position()?.verdict).toBe('in_range');
    expect(geo.getPreciseFix.calls.mostRecent().args[0]?.maxWaitMs).toBe(8_000);
    geo.getPreciseFix.calls.reset();
    await pass(60_000);
    expect(geo.getPreciseFix).not.toHaveBeenCalled();
  });

  it('al tocar con mala precisión toma otra lectura antes de marcar', async () => {
    geo.getPreciseFix.and.callFake(async () => outside());
    await start();
    session.open();
    await settle();
    geo.getPreciseFix.and.returnValues(
      Promise.resolve(inside({ accuracy_m: 900 })),
      Promise.resolve(inside()),
    );
    await session.mark();
    expect(api.mark).toHaveBeenCalledTimes(1);
    expect(api.mark.calls.mostRecent().args[1].accuracy_m).toBe(10);
    expect(session.view()).toBe('marked');
  });

  it('ubicación bloqueada: ayuda una sola vez, y sigue cuando la activa', async () => {
    geo.getPermissionState.and.resolveTo('denied');
    await start();
    expect(session.view()).toBe('help');
    session.close();
    await session.refresh();
    expect(session.isOpen()).toBeFalse();

    session.open();
    await settle();
    geo.getPermissionState.and.resolveTo('granted');
    await session.retryLocation();
    expect(session.view()).toBe('mark');
  });

  it('un toque marca con la ubicación, y otro mientras envía no repite', async () => {
    await start();
    const answer = new Subject<MarkResult>();
    api.mark.and.returnValue(answer);
    void session.mark();
    void session.mark();
    await settle();
    expect(api.mark).toHaveBeenCalledTimes(1);
    const [kind, body] = api.mark.calls.mostRecent().args;
    expect(kind).toBe('check_in');
    expect(body).toEqual(
      jasmine.objectContaining({ latitude: 4.6, longitude: -74.08, accuracy_m: 10 }),
    );
    expect(body.age_ms).toBeGreaterThanOrEqual(0);
    answer.next(marked());
    answer.complete();
    await settle();
    expect(session.view()).toBe('marked');
    expect(session.marked()).toEqual({ kind: 'check_in', already: false });
    expect(session.sending()).toBeFalse();
  });

  it('N1: si ya estaba marcada (otro equipo), lo dice', async () => {
    api.mark.and.returnValue(of(marked(true)));
    await start();
    await session.mark();
    expect(session.marked()).toEqual({ kind: 'check_in', already: true });
  });

  it('la salida pide la ubicación solo al tocar', async () => {
    api.status.and.returnValue(of(marked().status));
    await start();
    session.open();
    await settle();
    expect(geo.getPreciseFix).not.toHaveBeenCalled();
    await session.mark();
    expect(api.mark.calls.mostRecent().args[0]).toBe('check_out');
    expect(geo.getPreciseFix).toHaveBeenCalledTimes(1);
  });

  it('fuera del rango dice la distancia del servidor y vuelve a ubicar al reintentar', async () => {
    await start();
    api.mark.and.returnValue(refusal('ATTENDANCE_OUT_OF_RANGE_001', 'Estás a 250 m'));
    await session.mark();
    expect(session.message()).toBeTruthy();
    expect(session.marked()).toBeNull();
    geo.getPreciseFix.calls.reset();
    await session.mark();
    expect(geo.getPreciseFix).toHaveBeenCalledTimes(1);
  });

  it('N3: tras varias lecturas imprecisas sugiere el teléfono', async () => {
    geo.getPreciseFix.and.callFake(async () => inside({ accuracy_m: 900 }));
    api.mark.and.returnValue(refusal('ATTENDANCE_LOW_ACCURACY_001', 'No es precisa'));
    await start();
    expect(session.suggestPhone()).toBeFalse();
    session.open();
    await settle();
    await session.mark();
    await session.mark();
    expect(session.suggestPhone()).toBeTrue();
  });

  it('si se cayó la red pero la marca quedó, muestra que quedó', async () => {
    await start();
    api.mark.and.returnValue(throwError(() => new HttpErrorResponse({ status: 0 })));
    api.status.and.returnValue(of(marked().status));
    await session.mark();
    expect(session.marked()).toEqual({ kind: 'check_in', already: false });
  });

  it('sin red y sin marca, invita a intentar de nuevo', async () => {
    await start();
    const offline = throwError(() => new HttpErrorResponse({ status: 0 }));
    api.mark.and.returnValue(offline);
    api.status.and.returnValue(offline);
    await session.mark();
    expect(session.message()).toContain('Sin conexión');
    expect(session.kind()).toBe('check_in');
  });

  it('tiempo agotado buscando el GPS: no marca y se puede reintentar', async () => {
    geo.getPermissionState.and.resolveTo('prompt');
    geo.getPreciseFix.and.rejectWith(new GeolocationError('timeout', ''));
    await start();
    await session.mark();
    expect(api.mark).not.toHaveBeenCalled();
    expect(session.problem()).toBe('timeout');
    expect(session.view()).toBe('mark');
  });

  it('en la renovación vuelve a preguntar', async () => {
    api.status.and.returnValue(
      of(
        status({
          ...marked().status,
          state: 'done',
          next_change_at: new Date(NOW + 60_000).toISOString(),
        }),
      ),
    );
    await start();
    expect(session.isOpen()).toBeFalse();
    const tomorrow = status({ server_time: new Date(NOW + 61_000).toISOString() });
    api.status.and.returnValue(
      of({ ...tomorrow, workday: { ...tomorrow.workday!, work_date: '2027-05-04' } }),
    );
    await pass(61_000);
    expect(session.isOpen()).toBeTrue();
  });

  it('al apagarla descarta lo que llegue tarde', async () => {
    const late = new Subject<AttendanceStatus>();
    api.status.and.returnValue(late);
    session.start();
    session.stop();
    late.next(status());
    late.complete();
    await settle();
    expect(session.status()).toBeNull();
    expect(session.isOpen()).toBeFalse();
  });
});
