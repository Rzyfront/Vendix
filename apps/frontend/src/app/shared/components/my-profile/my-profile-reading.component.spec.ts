import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { ReadingPreferencesService } from '../../../core/services/reading-preferences.service';
import { DEFAULT_READING_PREFERENCES, ReadingPreferences } from '../../utils/panel-reading.util';
import { ToastService } from '../toast/toast.service';
import { MyProfileReadingComponent } from './my-profile-reading.component';

describe('MyProfileReadingComponent (QUI-1395)', () => {
  async function setup(current: Partial<ReadingPreferences> = {}) {
    const preferences = signal<ReadingPreferences>({ ...DEFAULT_READING_PREFERENCES, ...current });
    const save = jasmine.createSpy('save').and.returnValue(of(preferences()));
    const error = jasmine.createSpy('error');
    TestBed.configureTestingModule({
      imports: [MyProfileReadingComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: ReadingPreferencesService,
          useValue: { preferences, isFactory: signal(Object.keys(current).length === 0), save },
        },
        { provide: ToastService, useValue: { error } },
      ],
    });
    const fixture = TestBed.createComponent(MyProfileReadingComponent);
    await fixture.whenStable();
    const get = (id: string) =>
      fixture.nativeElement.querySelector(`[data-testid="reading-${id}"]`) as HTMLButtonElement;
    return { fixture, save, error, get };
  }

  it('de fábrica: todo como hoy, y lo dice de la persona', async () => {
    const { fixture, get } = await setup();
    for (const id of ['page-size-own', 'density-comfortable', 'time-own']) {
      expect(get(id).getAttribute('aria-pressed')).toBe('true');
    }
    expect(get('reset').disabled).toBeTrue();
    expect(fixture.nativeElement.textContent).toContain('Solo para ti');
    expect(fixture.nativeElement.textContent).toContain('en todos tus equipos');
  });

  it('cada elección guarda solo lo suyo; repetir la misma no guarda', async () => {
    const { save, get } = await setup();
    get('page-size-50').click();
    get('density-compact').click();
    get('time-24h').click();
    (get('contrast').querySelector('button') as HTMLButtonElement).click();
    get('time-own').click();
    expect(save.calls.allArgs()).toEqual([
      [{ page_size: 50 }],
      [{ density: 'compact' }],
      [{ time_format: '24h' }],
      [{ high_contrast: true }],
    ]);
  });

  it('«Volver a los ajustes de fábrica» los devuelve todos', async () => {
    const { save, get } = await setup({ page_size: 100, reduced_motion: true });
    get('reset').click();
    expect(save).toHaveBeenCalledOnceWith({ ...DEFAULT_READING_PREFERENCES });
  });

  it('si no se guarda, lo dice', async () => {
    const { save, error, get } = await setup();
    save.and.returnValue(throwError(() => new Error('x')));
    get('density-compact').click();
    expect(error).toHaveBeenCalled();
  });
});
