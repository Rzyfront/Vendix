import {
  EnvironmentInjector,
  createEnvironmentInjector,
  provideZonelessChangeDetection,
  runInInjectionContext,
} from '@angular/core';
import { DatePipe } from '@angular/common';
import { TestBed } from '@angular/core/testing';

import { PanelDatePipe } from '../pipes/panel-date.pipe';
import { formatPanelDateTime, formatStoreDateTime } from './date.util';
import {
  DEFAULT_READING_PREFERENCES,
  ReadingPreferences,
  initialPageSize,
  normalizeReading,
  pageSizeOptions,
  reloadOnPageSizeChange,
  panelClock,
  panelDateFormat,
  panelHour,
  panelReading,
} from './panel-reading.util';

describe('Lectura del panel (QUI-1395)', () => {
  const choose = (changes: Partial<ReadingPreferences>) =>
    panelReading.set({ ...DEFAULT_READING_PREFERENCES, ...changes });
  const plain = (text: string | null) => (text ?? '').replace(/[\u00a0\u202f]/g, ' ');

  afterEach(() => panelReading.set(DEFAULT_READING_PREFERENCES));

  it('lo desconocido vuelve a fábrica', () => {
    expect(normalizeReading({ page_size: 7, density: 'x', time_format: '1', high_contrast: 'si' })).toEqual({
      ...DEFAULT_READING_PREFERENCES,
    });
    expect(normalizeReading(null)).toEqual({ ...DEFAULT_READING_PREFERENCES });
  });

  it('registros por página: sin elección la de cada lista; elegida, sin pasar del máximo', () => {
    expect(initialPageSize(15)).toBe(15);
    choose({ page_size: 100 });
    expect(initialPageSize(15)).toBe(100);
    expect(initialPageSize(15, 50)).toBe(50);
    expect(pageSizeOptions([10, 20, 50, 100], 25)).toEqual([10, 20, 25, 50, 100]);
    expect(pageSizeOptions([10, 20, 50, 100], 50)).toEqual([10, 20, 50, 100]);
  });

  it('la lista abierta se recarga solo cuando cambia la cantidad, y no después de cerrarla', () => {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    const reload = jasmine.createSpy('reload');
    const screen = createEnvironmentInjector([], TestBed.inject(EnvironmentInjector));
    runInInjectionContext(screen, () => reloadOnPageSizeChange(reload));
    TestBed.tick();
    choose({ time_format: '24h' });
    TestBed.tick();
    expect(reload).not.toHaveBeenCalled();
    choose({ time_format: '24h', page_size: 50 });
    TestBed.tick();
    expect(reload).toHaveBeenCalledTimes(1);
    screen.destroy();
    choose({ page_size: 10 });
    TestBed.tick();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('sin elección las opciones de hora son las mismas', () => {
    const options: Intl.DateTimeFormatOptions = { hour: '2-digit', hour12: true };
    expect(panelHour(options)).toBe(options);
    expect(panelHour()).toBeUndefined();
    choose({ time_format: '24h' });
    const dateOnly: Intl.DateTimeFormatOptions = { day: 'numeric' };
    expect(panelHour(dateOnly)).toBe(dateOnly);
    expect(panelHour(options)).toEqual({ hour: '2-digit', hourCycle: 'h23' });
  });

  it('un reloj suelto: propio, 24 y 12 horas', () => {
    expect(panelClock('14:30')).toBe('14:30');
    expect(panelClock('14:30', '2:30 PM')).toBe('2:30 PM');
    choose({ time_format: '24h' });
    expect(panelClock('14:30:00', '2:30 PM')).toBe('14:30');
    expect(panelClock('9:05')).toBe('09:05');
    expect(panelClock('Cerrado')).toBe('Cerrado');
    choose({ time_format: '12h' });
    expect(panelClock('14:30')).toBe('2:30 p. m.');
    expect(panelClock('00:15')).toBe('12:15 a. m.');
    expect(panelClock('14:30', '2:30 PM')).toBe('2:30 PM');
  });

  it('los formatos de fecha cambian solo la hora', () => {
    for (const format of ['short', 'medium', 'dd/MM/yyyy HH:mm']) expect(panelDateFormat(format)).toBe(format);
    choose({ time_format: '24h' });
    expect(panelDateFormat('short')).toBe('M/d/yy, HH:mm');
    expect(panelDateFormat('d MMM y, h:mm a')).toBe('d MMM y, HH:mm');
    for (const format of ['shortDate', 'mediumDate', 'longDate', 'fullDate', 'dd/MM/yyyy', 'dd/MM/yyyy HH:mm']) {
      expect(panelDateFormat(format)).toBe(format);
    }
    choose({ time_format: '12h' });
    expect(panelDateFormat('HH:mm:ss')).toBe('h:mm:ss a');
    expect(panelDateFormat('dd/MM/yyyy HH:mm')).toBe('dd/MM/yyyy h:mm a');
    expect(panelDateFormat('short')).toBe('short');
    expect(panelDateFormat('dd/MM/yyyy')).toBe('dd/MM/yyyy');
  });

  it('la fecha y hora del panel cambia y la de documentos no', () => {
    const at = '2026-12-10T19:30:00Z';
    const document = formatStoreDateTime(at, 'America/Bogota');
    expect(formatPanelDateTime(at, 'America/Bogota')).toBe(document);
    choose({ time_format: '12h' });
    expect(formatPanelDateTime(at, 'America/Bogota')).toBe('10/12/2026 2:30 p. m.');
    expect(formatPanelDateTime('nada', 'America/Bogota')).toBe('');
    expect(formatStoreDateTime(at, 'America/Bogota')).toBe(document);
    choose({ time_format: '24h' });
    expect(plain(formatPanelDateTime(at, 'America/Bogota', { hour: 'numeric', minute: '2-digit', hour12: true }))).toBe(
      '14:30',
    );
  });

  it('la pipe da lo mismo que `date` sin elección y sigue el cambio', () => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), PanelDatePipe, { provide: DatePipe, useValue: new DatePipe('en-US') }],
    });
    const pipe = TestBed.inject(PanelDatePipe);
    const date = TestBed.inject(DatePipe);
    const at = new Date(2026, 11, 10, 14, 30);
    for (const format of ['short', 'medium', 'shortTime', 'dd/MM/yyyy HH:mm']) {
      expect(pipe.transform(at, format)).toBe(date.transform(at, format));
    }
    expect(pipe.transform(null, 'short')).toBeNull();
    choose({ time_format: '24h' });
    expect(pipe.transform(at, 'short')).toBe('12/10/26, 14:30');
    expect(pipe.transform(at, 'shortDate')).toBe('12/10/26');
    expect(pipe.transform(at, 'mediumDate')).toBe('Dec 10, 2026');
    choose({ time_format: '12h' });
    expect(pipe.transform(at, 'dd/MM/yyyy HH:mm')).toBe('10/12/2026 2:30 PM');
  });
});
