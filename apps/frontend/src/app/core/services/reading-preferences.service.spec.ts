import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { DestroyRef, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';

import { DEFAULT_READING_PREFERENCES, panelReading } from '../../shared/utils/panel-reading.util';
import { pageSizeChanged, readingPreferencesSynced } from '../store/auth/auth.actions';
import { ReadingPreferencesService } from './reading-preferences.service';

describe('ReadingPreferencesService (QUI-1395)', () => {
  const root = document.documentElement;
  let service: ReadingPreferencesService;
  let http: HttpTestingController;
  let dispatch: jasmine.Spy;
  let leave: () => void;
  const next = () => new Promise<void>((resolve) => queueMicrotask(resolve));
  const request = () => http.expectOne((r) => r.url.endsWith('/auth/reading-preferences'));

  beforeEach(() => {
    localStorage.removeItem('vendix_auth_state');
    dispatch = jasmine.createSpy('dispatch');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: Store, useValue: { dispatch } },
      ],
    });
    service = TestBed.inject(ReadingPreferencesService);
    http = TestBed.inject(HttpTestingController);
    service.applyWhile({ onDestroy: (fn: () => void) => (leave = fn) } as unknown as DestroyRef);
  });

  afterEach(() => {
    leave();
    http.verify();
  });

  it('solo rige dentro del panel', () => {
    service.setSaved({ density: 'compact', high_contrast: true, reduced_motion: true, time_format: '24h' });
    expect(root.getAttribute('data-list-density')).toBe('compact');
    expect(root.getAttribute('data-contrast')).toBe('more');
    expect(root.getAttribute('data-motion')).toBe('reduce');
    expect(panelReading().time_format).toBe('24h');
    leave();
    for (const name of ['data-list-density', 'data-contrast', 'data-motion']) expect(root.hasAttribute(name)).toBeFalse();
    expect(panelReading()).toEqual(DEFAULT_READING_PREFERENCES);
  });

  it('se ve al instante, manda solo el cambio y deja la sesión al día', async () => {
    service.save({ page_size: 50 }).subscribe();
    expect(panelReading().page_size).toBe(50);
    expect(dispatch).toHaveBeenCalledOnceWith(pageSizeChanged());
    await next();
    const sent = request();
    expect(sent.request.method).toBe('PATCH');
    expect(sent.request.body).toEqual({ page_size: 50 });
    const reading = { ...DEFAULT_READING_PREFERENCES, page_size: 50 as const };
    sent.flush({ success: true, data: { reading } });
    expect(dispatch).toHaveBeenCalledWith(readingPreferencesSynced({ reading }));
    expect(service.isFactory()).toBeFalse();
  });

  it('si falla, vuelve a lo guardado y avisa a quien llamó', async () => {
    const failed = jasmine.createSpy('failed');
    service.save({ density: 'compact' }).subscribe({ error: failed });
    await next();
    request().flush(null, { status: 500, statusText: 'x' });
    expect(failed).toHaveBeenCalled();
    expect(service.isFactory()).toBeTrue();
    expect(root.hasAttribute('data-list-density')).toBeFalse();
  });

  it('dos cambios seguidos van en orden y no se pisan', async () => {
    service.save({ time_format: '24h' }).subscribe();
    service.save({ high_contrast: true }).subscribe();
    await next();
    request().flush({ success: true, data: { reading: { time_format: '24h' } } });
    expect(service.preferences().high_contrast).toBeTrue();
    request().flush({ success: true, data: { reading: { time_format: '24h', high_contrast: true } } });
    expect(service.preferences()).toEqual({ ...DEFAULT_READING_PREFERENCES, time_format: '24h', high_contrast: true });
  });

  it('trae lo elegido en otro equipo y lo deja en la sesión guardada', () => {
    service.beginSync()({ page_size: 50, time_format: '24h' });
    const reading = { ...DEFAULT_READING_PREFERENCES, page_size: 50 as const, time_format: '24h' as const };
    expect(panelReading()).toEqual(reading);
    expect(service.isFactory()).toBeFalse();
    expect(dispatch).toHaveBeenCalledWith(readingPreferencesSynced({ reading }));
  });

  it('si se eligió algo aquí mientras llegaba la respuesta, manda lo de aquí', async () => {
    const sync = service.beginSync();
    service.save({ density: 'compact' }).subscribe();
    await next();
    request().flush({ success: true, data: { reading: { density: 'compact' } } });
    sync({ density: 'comfortable' });
    expect(service.preferences().density).toBe('compact');
  });

  it('refresh pide los ajustes a la cuenta; si falla, no cambia nada', () => {
    const settings = () => http.expectOne((r) => r.method === 'GET' && r.url.endsWith('/auth/settings'));
    service.refresh();
    settings().flush({ success: true, data: { config: { reading: { high_contrast: true } } } });
    expect(service.preferences().high_contrast).toBeTrue();
    service.refresh();
    settings().flush(null, { status: 500, statusText: 'x' });
    expect(service.preferences().high_contrast).toBeTrue();
  });
});
