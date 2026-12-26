import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { DialogService } from '../../../../shared/components/dialog/dialog.service';
import { UserMenuShortcutService } from '../../../../shared/components/user-dropdown/user-menu-shortcut.service';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { ReportDownloadService } from '../../../../shared/services/report-download.service';
import { UserUiService } from '../../../../shared/services/user-ui.service';
import type { AttendanceRow, AttendanceStatus } from './attendance.models';
import { AttendanceExclusionsComponent } from './components/attendance-exclusions.component';
import { AttendanceHostComponent } from './components/attendance-host.component';
import { AttendanceMarkModalComponent } from './components/attendance-mark-modal.component';
import { AttendanceRecordModalComponent } from './components/attendance-record-modal.component';
import { MyAttendanceComponent } from './components/my-attendance.component';
import { AttendanceReportPage } from './pages/attendance-report.page';
import { AttendanceApiService } from './services/attendance-api.service';
import { AttendanceSessionService } from './services/attendance-session.service';

const ROW: AttendanceRow = {
  record_id: 9,
  work_date: '2027-05-03',
  user_id: 7,
  user_name: 'Ana Ruiz',
  status: 'late',
  check_in_at: '2027-05-03T13:12:00Z',
  check_out_at: '2027-05-03T22:12:00Z',
  worked_minutes: 540,
  late_minutes: 12,
  is_open: false,
  automatic_check_out: true,
  corrected: true,
};

describe('Asistencia · pantallas (QUI-1375)', () => {
  let api: jasmine.SpyObj<AttendanceApiService>;
  let permitted: boolean;
  let downloads: { download: jasmine.Spy };
  let userUi: { openProfile: jasmine.Spy };

  const text = (fixture: ComponentFixture<unknown>): string =>
    (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');
  const button = (fixture: ComponentFixture<unknown>, label: string): HTMLButtonElement =>
    [...(fixture.nativeElement as HTMLElement).querySelectorAll('button')].find((el) =>
      el.textContent!.trim().startsWith(label),
    )!;
  async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  beforeEach(() => {
    permitted = true;
    downloads = { download: jasmine.createSpy('download') };
    userUi = { openProfile: jasmine.createSpy('openProfile') };
    api = jasmine.createSpyObj<AttendanceApiService>(
      'api',
      [
        'status',
        'consent',
        'mark',
        'myRecords',
        'records',
        'export',
        'live',
        'people',
        'history',
        'correct',
        'exclusions',
        'exclude',
        'removeExclusion',
      ],
      { timezone: signal('America/Bogota') },
    );
    const page = {
      rows: [ROW],
      total: 1,
      totalPages: 1,
      summary: { total: 1, late: 1, absent: 0, worked_minutes: 540 },
    };
    api.records.and.returnValue(of(page));
    api.myRecords.and.returnValue(of(page));
    api.people.and.returnValue(of([{ id: 7, name: 'Ana Ruiz' }]));
    api.export.and.returnValue(of(new Blob()));
    api.correct.and.returnValue(of(ROW));
    api.live.and.returnValue(
      of({
        enabled: true,
        server_time: '',
        timezone: 'America/Bogota',
        work_date: '2027-05-03',
        present: [ROW],
        finished: [],
        pending: [],
        absent: [],
      }),
    );
    api.history.and.returnValue(
      of({
        record: ROW,
        marks: [
          {
            id: 1,
            kind: 'check_in',
            source: 'person',
            at: '2027-05-03T13:40:00Z',
            previous_at: null,
            distance_m: 35,
            accuracy_m: 10,
            risk_flags: [],
            actor_name: null,
            reason: null,
            created_at: '2027-05-03T13:40:00Z',
          },
          {
            id: 2,
            kind: 'check_in',
            source: 'correction',
            at: '2027-05-03T13:12:00Z',
            previous_at: '2027-05-03T13:40:00Z',
            distance_m: null,
            accuracy_m: null,
            risk_flags: [],
            actor_name: 'Luis Gómez',
            reason: 'Se quedó sin batería',
            created_at: '2027-05-04T13:00:00Z',
          },
        ],
      }),
    );
    const exclusion = {
      id: 3,
      user_id: 7,
      user_name: 'Ana Ruiz',
      starts_on: '2027-05-01',
      ends_on: '2027-05-15',
      reason: 'Vacaciones',
      created_at: '',
    };
    api.exclusions.and.returnValue(
      of([exclusion, { ...exclusion, id: 4, user_id: 8, user_name: 'Beto' }]),
    );
    api.exclude.and.returnValue(of([exclusion]));
    api.removeExclusion.and.returnValue(of([]));

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AttendanceApiService, useValue: api },
        {
          provide: CurrencyFormatService,
          useValue: { currencyDecimals: () => 0, currencyFormatStyle: () => 'comma_dot' },
        },
        { provide: AuthFacade, useValue: { hasPermission: () => permitted } },
        { provide: ReportDownloadService, useValue: downloads },
        { provide: UserUiService, useValue: userUi },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('toast', ['success', 'error', 'warning']),
        },
        { provide: DialogService, useValue: { confirm: async () => true } },
      ],
    });
  });

  describe('reporte', () => {
    let fixture: ComponentFixture<AttendanceReportPage>;
    beforeEach(async () => {
      fixture = TestBed.createComponent(AttendanceReportPage);
      await settle(fixture);
    });
    const page = (): any => fixture.componentInstance;

    it('muestra las mismas columnas del Excel, en el mismo orden', () => {
      expect(page().columns.map((column: { label: string }) => column.label)).toEqual([
        'Fecha',
        'Persona',
        'Entrada',
        'Salida',
        'Tiempo total',
        'Estado',
        'Retraso',
        'Motivo',
        'Tipo de salida',
        'Corregida',
      ]);
      expect(page().rows()[0]).toEqual(
        jasmine.objectContaining({
          work_date: '03/05/2027',
          user_name: 'Ana Ruiz',
          worked: '9:00',
          status: 'Tarde',
          late: '12 min',
          unscored_note: '—',
          check_out_type: 'Automática',
          corrected: 'Sí',
        }),
      );
    });

    it('filtra por fecha, persona y estado, y el Excel sale con los mismos filtros', async () => {
      page().page.set(3);
      page().onRange({ start_date: '2027-05-01', end_date: '' });
      page().onFilters({ person: '7', status: 'late' });
      await settle(fixture);
      const query = { date_from: '2027-05-01', user_id: 7, status: 'late' };
      expect(api.records.calls.mostRecent().args[0]).toEqual({
        ...query,
        page: 1,
        limit: 25,
      } as never);
      page().download();
      expect(api.export).toHaveBeenCalledOnceWith(query as never);
      expect(downloads.download.calls.mostRecent().args[1].base).toBe('asistencia');
    });

    it('si falla lo dice con el texto del servidor y deja reintentar', async () => {
      api.records.and.returnValue(
        throwError(() => new HttpErrorResponse({ status: 500, error: { message: 'x' } })),
      );
      page().onFilters({ person: '7' });
      await settle(fixture);
      expect(fixture.nativeElement.querySelector('[role=alert]')).toBeTruthy();
      expect(button(fixture, 'Reintentar')).toBeTruthy();
    });

    it('«Quién está ahora» agrupa a las personas', async () => {
      page().tab.set('ahora');
      await settle(fixture);
      expect(text(fixture)).toContain('En la tienda 1');
      expect(text(fixture)).toContain('Ausentes 0');
      expect(text(fixture)).toContain('Ana Ruiz');
    });

    it('«Registrar» solo aparece con permiso de corregir', () => {
      expect(page().headerActions().length).toBe(1);
      permitted = false;
      const other = TestBed.createComponent(AttendanceReportPage);
      expect((other.componentInstance as any).headerActions()).toEqual([]);
    });
  });

  describe('detalle y corrección', () => {
    async function open(
      row: AttendanceRow | null,
    ): Promise<ComponentFixture<AttendanceRecordModalComponent>> {
      const fixture = TestBed.createComponent(AttendanceRecordModalComponent);
      fixture.componentRef.setInput('row', row);
      fixture.componentRef.setInput('people', [{ id: 7, name: 'Ana Ruiz' }]);
      await settle(fixture);
      return fixture;
    }

    it('conserva la marca original y dice quién corrigió y por qué', async () => {
      const content = text(await open(ROW));
      expect(content).toContain('Marcada a 35 m del punto');
      expect(content).toContain('Corregida por Luis Gómez');
      expect(content).toContain('Antes: 3/5, 8:40');
      expect(content).toContain('Motivo: Se quedó sin batería');
    });

    it('exige motivo y manda solo lo que cambió', async () => {
      const fixture = await open(ROW);
      const modal: any = fixture.componentInstance;
      expect(modal.checkIn()).toBe('2027-05-03T08:12');
      modal.checkOut.set('2027-05-03T18:00');
      expect(modal.ready()).toBeFalse();
      modal.reason.set('  Olvidó salir ');
      expect(modal.ready()).toBeTrue();
      modal.save();
      expect(api.correct).toHaveBeenCalledOnceWith({
        user_id: 7,
        work_date: '2027-05-03',
        check_out: '2027-05-03T18:00',
        reason: 'Olvidó salir',
      });
    });

    it('sin permiso se ve el historial y no el formulario', async () => {
      permitted = false;
      const fixture = await open(ROW);
      expect(text(fixture)).toContain('Historial');
      expect(button(fixture, 'Guardar corrección')).toBeUndefined();
    });

    const nobody = { rows: [], total: 0, totalPages: 0, summary: null };

    it('al registrar a quien ya marcó, lo avisa y corrige ese registro', async () => {
      const fixture = await open(null);
      const modal: any = fixture.componentInstance;
      modal.person.set(7);
      modal.workDate.set('2027-05-03');
      await settle(fixture);
      expect(api.records).toHaveBeenCalledWith({
        user_id: 7,
        date_from: '2027-05-03',
        date_to: '2027-05-03',
        limit: 1,
      });
      expect(text(fixture)).toContain('Ana Ruiz ya tiene entrada a las 8:12');
      expect(text(fixture)).toContain('Historial');
      expect(modal.checkIn()).toBe('2027-05-03T08:12');
      expect(button(fixture, 'Registrar')).toBeUndefined();
      expect(button(fixture, 'Guardar corrección')).toBeDefined();
    });

    it('si marcó con la ventana abierta, no lo reemplaza: primero avisa', async () => {
      api.records.and.returnValue(of(nobody));
      const fixture = await open(null);
      const modal: any = fixture.componentInstance;
      modal.person.set(7);
      modal.workDate.set('2027-05-03');
      await settle(fixture);
      modal.checkIn.set('2027-05-03T09:00');
      modal.reason.set('Sin teléfono');
      api.records.and.returnValue(of({ ...nobody, rows: [ROW] }));
      modal.save();
      await settle(fixture);
      expect(api.correct).not.toHaveBeenCalled();
      expect(modal.saving()).toBeFalse();
      expect(text(fixture)).toContain('ya tiene entrada a las 8:12');
      modal.checkIn.set('2027-05-03T09:00');
      modal.save();
      expect(api.correct).toHaveBeenCalledTimes(1);
    });

    it('registra el día de quien no marcó', async () => {
      // Una ausencia ya guardada no es una marca.
      const absent = { ...ROW, status: 'absent' as const, check_in_at: null, check_out_at: null };
      api.records.and.returnValue(of({ ...nobody, rows: [absent] }));
      const fixture = await open(null);
      const modal: any = fixture.componentInstance;
      expect(api.history).not.toHaveBeenCalled();
      modal.person.set(7);
      modal.workDate.set('2027-05-02');
      await settle(fixture);
      modal.checkIn.set('2027-05-02T08:00');
      modal.reason.set('Sin teléfono');
      modal.save();
      expect(api.correct).toHaveBeenCalledOnceWith({
        user_id: 7,
        work_date: '2027-05-02',
        check_in: '2027-05-02T08:00',
        reason: 'Sin teléfono',
      });
    });
  });

  it('«Mi asistencia» usa solo los registros propios', async () => {
    const fixture = TestBed.createComponent(MyAttendanceComponent);
    await settle(fixture);
    expect(api.myRecords).toHaveBeenCalled();
    expect(api.records).not.toHaveBeenCalled();
    expect(text(fixture)).toContain('12 min tarde');
    expect(text(fixture)).toContain('(automática)');
    expect(text(fixture)).toContain('9:00 h');
  });

  it('T101 · perfil, tablero y reporte muestran el motivo o el retraso en horas', async () => {
    const note = 'No cuenta: la asistencia se activó a la 1:33 p. m.';
    const rows: AttendanceRow[] = [
      { ...ROW, status: 'unscored', late_minutes: 0, unscored_note: note },
      { ...ROW, user_id: 8, work_date: '2027-05-04', late_minutes: 330 },
      { ...ROW, user_id: 9, work_date: '2027-05-05', status: 'on_time', late_minutes: 0 },
    ];
    const page = { rows, total: 3, totalPages: 1, summary: null };
    api.myRecords.and.returnValue(of(page));
    api.records.and.returnValue(of(page));
    api.live.and.returnValue(
      of({
        enabled: true,
        server_time: '',
        timezone: 'America/Bogota',
        work_date: '2027-05-03',
        present: rows,
        finished: [],
        pending: [],
        absent: [],
      }),
    );
    const report = TestBed.createComponent(AttendanceReportPage);
    await settle(report);
    const cells = (report.componentInstance as any)
      .rows()
      .map((row: any) => [row.status, row.late, row.unscored_note]);
    expect(cells).toEqual([
      ['Sin evaluar', '—', note],
      ['Tarde', '5 h 30 min', '—'],
      ['A tiempo', '—', '—'],
    ]);
    (report.componentInstance as any).tab.set('ahora');
    await settle(report);
    const mine = TestBed.createComponent(MyAttendanceComponent);
    await settle(mine);
    for (const screen of [report, mine]) {
      const content = text(screen);
      expect(content).toContain(note);
      expect(content).toContain('Sin evaluar');
      expect(content).toContain('5 h 30 min tarde');
      expect(content.match(/A tiempo/g)?.length).toBe(1);
    }
  });

  describe('exclusiones', () => {
    async function open(
      userId: number | null,
    ): Promise<ComponentFixture<AttendanceExclusionsComponent>> {
      const fixture = TestBed.createComponent(AttendanceExclusionsComponent);
      fixture.componentRef.setInput('userId', userId);
      await settle(fixture);
      return fixture;
    }

    it('en la configuración lista a todos; en la ficha, solo a esa persona', async () => {
      const all = await open(null);
      expect(all.nativeElement.querySelectorAll('[data-testid=exclusion]').length).toBe(2);
      const one = await open(7);
      expect(one.nativeElement.querySelectorAll('[data-testid=exclusion]').length).toBe(1);
      expect(text(one)).toContain('Del 01/05/2027 al 15/05/2027');
      expect(text(one)).toContain('Vacaciones');
    });

    it('excluye siempre o entre fechas, sin fechas al revés', async () => {
      const list: any = (await open(7)).componentInstance;
      list.start();
      expect(list.ready()).toBeTrue();
      list.mode.set('dates');
      expect(list.ready()).toBeFalse();
      list.from.set('2027-06-10');
      list.to.set('2027-06-01');
      expect(list.ready()).toBeFalse();
      list.to.set('2027-06-20');
      list.add();
      expect(api.exclude).toHaveBeenCalledOnceWith({
        user_id: 7,
        starts_on: '2027-06-10',
        ends_on: '2027-06-20',
        reason: null,
      });
    });

    it('se puede quitar', async () => {
      const fixture = await open(7);
      button(fixture, 'Quitar').click();
      await settle(fixture);
      expect(api.removeExclusion).toHaveBeenCalledOnceWith(3);
      expect(text(fixture)).toContain('Marca asistencia si su rol');
    });
  });

  describe('ventana de marcar', () => {
    const status = (over: Partial<AttendanceStatus>): AttendanceStatus => ({
      enabled: true,
      state: 'can_check_in',
      closed_reason: null,
      needs_consent: false,
      server_time: '2027-05-03T13:00:00Z',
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
      place: {
        latitude: 4.6,
        longitude: -74.08,
        radius_m: 100,
        label: 'Calle 1',
        max_accuracy_m: 100,
      },
      ...over,
    });
    async function open(
      value: Partial<AttendanceStatus>,
    ): Promise<ComponentFixture<AttendanceMarkModalComponent>> {
      TestBed.inject(AttendanceSessionService).status.set(status(value));
      const fixture = TestBed.createComponent(AttendanceMarkModalComponent);
      fixture.detectChanges();
      return fixture;
    }

    it('un solo botón para la entrada, con la hora esperada y el estado del rango', async () => {
      const session = TestBed.inject(AttendanceSessionService);
      session.fix.set({ lat: 4.6, lng: -74.08, accuracy_m: 10, timestamp: Date.now() });
      const fixture = await open({});
      expect(button(fixture, 'Marcar entrada')).toBeTruthy();
      expect(button(fixture, 'Marcar salida')).toBeUndefined();
      expect(text(fixture)).toContain('Tu entrada es a las 8:00');
      expect(text(fixture)).toContain('Estás a 0 m, dentro del rango');
    });

    it('para la salida dice desde cuándo está', async () => {
      const fixture = await open({
        state: 'can_check_out',
        record: {
          id: 1,
          check_in_at: '2027-05-03T13:12:00Z',
          check_out_at: null,
          auto_close_at: null,
          late_minutes: 12,
        },
      });
      expect(button(fixture, 'Marcar salida')).toBeTruthy();
      expect(text(fixture)).toContain('Entraste 8:12');
    });

    it('con la ubicación apagada enseña a activarla', async () => {
      TestBed.inject(AttendanceSessionService).problem.set('permission_denied');
      const fixture = await open({});
      expect(text(fixture)).toContain('Activa tu ubicación');
      expect(fixture.nativeElement.querySelectorAll('ol li').length).toBeGreaterThan(2);
      expect(button(fixture, 'Marcar entrada')).toBeUndefined();
    });

    describe('resultado de la entrada', () => {
      const NOTE =
        'Hoy no cuenta: la asistencia se activó a la 1:33 p. m. Desde mañana se registra si llegas a tiempo o tarde.';
      const marked = (over: Partial<NonNullable<AttendanceStatus['record']>>) => {
        TestBed.inject(AttendanceSessionService).marked.set({ kind: 'check_in', already: false });
        return open({
          state: 'can_check_out',
          record: {
            id: 1,
            check_in_at: '2027-05-03T18:34:00Z',
            check_out_at: null,
            auto_close_at: null,
            late_minutes: 0,
            ...over,
          },
        });
      };

      it('T101 · sin calificar explica el motivo y no dice «A tiempo»', async () => {
        const content = text(await marked({ status: 'unscored', unscored_note: NOTE }));
        expect(content).toContain(NOTE);
        expect(content).not.toContain('A tiempo');
      });

      it('dice «A tiempo» o el retraso en horas solo si el servidor lo calificó', async () => {
        expect(text(await marked({ status: 'on_time' }))).toContain('A tiempo');
        expect(text(await marked({ status: 'late', late_minutes: 330 }))).toContain(
          '5 h 30 min tarde',
        );
        expect(text(await marked({}))).not.toContain('A tiempo');
      });
    });

    it('fuera de hora dice hasta cuándo se podía y lleva a «Mi asistencia»', async () => {
      const fixture = await open({ state: 'closed', closed_reason: 'too_late' });
      expect(text(fixture)).toContain('hasta las 1:00');
      button(fixture, 'Mi asistencia').click();
      expect(userUi.openProfile).toHaveBeenCalledOnceWith('asistencia');
    });

    it('ya marcada desde otro equipo: lo dice con su hora', async () => {
      TestBed.inject(AttendanceSessionService).marked.set({ kind: 'check_in', already: true });
      const fixture = await open({
        state: 'can_check_out',
        record: {
          id: 1,
          check_in_at: '2027-05-03T13:12:00Z',
          check_out_at: null,
          auto_close_at: null,
          late_minutes: 12,
        },
      });
      expect(text(fixture)).toContain('Ya habías marcado tu entrada');
      expect(text(fixture)).toContain('8:12');
    });

    describe('opción del menú de la foto', () => {
      const record = {
        id: 1,
        check_in_at: '2027-05-03T13:12:00Z',
        check_out_at: null as string | null,
        auto_close_at: null,
        late_minutes: 0,
      };
      const shortcut = () => TestBed.inject(UserMenuShortcutService).shortcut();
      let session: AttendanceSessionService;
      let host: ComponentFixture<AttendanceHostComponent>;

      function show(value: AttendanceStatus | null): void {
        session.status.set(value);
        host.detectChanges();
      }

      beforeEach(() => {
        session = TestBed.inject(AttendanceSessionService);
        spyOn(session, 'start');
        host = TestBed.createComponent(AttendanceHostComponent);
        host.componentRef.setInput('storeId', 1);
        host.detectChanges();
      });

      it('mismo texto e ícono según el estado, y punto solo con algo por marcar', () => {
        const cases: [Partial<AttendanceStatus>, string, string, string | null][] = [
          [{}, 'Marcar entrada', 'log-in', 'Falta marcar tu entrada'],
          [{ state: 'can_check_out', record }, 'Marcar salida', 'clock', 'Falta marcar tu salida'],
          [{ state: 'closed', closed_reason: 'too_late' }, 'Sin entrada hoy', 'clock', null],
        ];
        for (const [value, label, icon, pending] of cases) {
          show(status(value));
          expect(shortcut()).toEqual(
            jasmine.objectContaining({ label, icon, pending, ariaLabel: `Asistencia. ${label}` }),
          );
          // Fuera del menú no dibuja nada: ni botón en la cabecera ni ventana sin pedirla.
          expect(host.nativeElement.querySelector('button, app-attendance-mark-modal')).toBeNull();
        }
        show(status({ state: 'done', record: { ...record, check_out_at: '2027-05-03T18:34:00Z' } }));
        expect(shortcut()!.label.replace(/\s/g, ' ')).toBe('Salida 1:34 p. m.');
        expect(shortcut()!.icon).toBe('user-check');
        expect(shortcut()!.pending).toBeNull();
      });

      it('no sale sin nada que marcar o mostrar: cargando, muy temprano o persona excluida', () => {
        expect(shortcut()).toBeNull();
        show(status({ state: 'closed', closed_reason: 'too_early' }));
        expect(shortcut()).toBeNull();
        show(status({ state: 'not_required' }));
        expect(shortcut()).toBeNull();
      });

      it('si falló la carga queda «Asistencia», que abre la ventana para reintentar', () => {
        session.failed.set(true);
        show(null);
        expect(shortcut()).toEqual(
          jasmine.objectContaining({ label: 'Asistencia', ariaLabel: 'Asistencia', pending: null }),
        );
        const opened = spyOn(session, 'open');
        shortcut()!.action();
        expect(opened).toHaveBeenCalledTimes(1);
      });

      it('al apagarse la función o salir de la tienda, desaparece', () => {
        show(status({}));
        expect(shortcut()).not.toBeNull();
        host.destroy();
        expect(shortcut()).toBeNull();
      });
    });
  });
});
