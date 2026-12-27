import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';

import {
  DEFAULT_VEX_PREFERENCES,
  VexPreferencesService,
  normalizeVexPreferences,
} from './vex-preferences.service';

describe('VexPreferencesService (QUI-1446)', () => {
  const settings = signal<unknown>(null);
  let dispatch: jasmine.Spy;
  let service: VexPreferencesService;
  let http: HttpTestingController;

  const flush = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };
  const request = () =>
    http.expectOne((r) => r.url.endsWith('/auth/vex-preferences'));

  beforeEach(() => {
    settings.set({ config: {} });
    dispatch = jasmine
      .createSpy('dispatch')
      .and.callFake(({ vex }: { vex: unknown }) =>
        settings.set({ config: { vex } }),
      );
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: Store,
          useValue: { selectSignal: () => settings, dispatch },
        },
      ],
    });
    service = TestBed.inject(VexPreferencesService);
    http = TestBed.inject(HttpTestingController);
  });

  it('sin nada guardado, o con algo desconocido, queda como de fábrica', () => {
    expect(service.preferences()).toEqual(DEFAULT_VEX_PREFERENCES);
    expect(
      normalizeVexPreferences({ size_desktop: 'toString', voice_notice: 1 }),
    ).toEqual(DEFAULT_VEX_PREFERENCES);
  });

  it('se ve antes de guardar y queda en la sesión al guardar', async () => {
    const saved = service.save({ size_desktop: 'large' });
    expect(service.preferences().size_desktop).toBe('large');
    await flush();
    const req = request();
    expect(req.request.body).toEqual({ size_desktop: 'large' });
    req.flush({ data: { vex: { size_desktop: 'large' } } });
    await saved;
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(service.preferences().size_desktop).toBe('large');
  });

  it('si no se pudo guardar, vuelve a como estaba', async () => {
    const saved = service.save({ size_mobile: 'xlarge' });
    await flush();
    request().flush(null, { status: 500, statusText: 'x' });
    await expectAsync(saved).toBeRejected();
    expect(service.preferences().size_mobile).toBe('medium');
  });

  it('lo que llega de la cuenta no pisa lo que se eligió mientras tanto', () => {
    const late = service.beginSync();
    void service.save({ size_desktop: 'small' }).catch(() => undefined);
    late({ size_desktop: 'xlarge' });
    expect(dispatch).not.toHaveBeenCalled();
    service.beginSync()({ size_mobile: 'large' });
    expect(service.preferences().size_mobile).toBe('large');
  });
});
