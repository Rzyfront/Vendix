import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import {
  DEFAULT_VEX_PREFERENCES,
  VexPreferences,
  VexPreferencesService,
} from '../../../../../core/services/vex-preferences.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { VexAvatarPreferencesComponent } from './vex-avatar-preferences.component';

describe('VexAvatarPreferencesComponent (QUI-1446)', () => {
  async function setup(current: Partial<VexPreferences> = {}) {
    const preferences = signal<VexPreferences>({
      ...DEFAULT_VEX_PREFERENCES,
      ...current,
    });
    const save = jasmine
      .createSpy('save')
      .and.callFake(async (changes: Partial<VexPreferences>) =>
        preferences.update((value) => ({ ...value, ...changes })),
      );
    const error = jasmine.createSpy('error');
    TestBed.configureTestingModule({
      imports: [VexAvatarPreferencesComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: VexPreferencesService, useValue: { preferences, save } },
        { provide: ToastService, useValue: { error } },
      ],
    });
    const fixture = TestBed.createComponent(VexAvatarPreferencesComponent);
    await fixture.whenStable();
    const get = (id: string) =>
      fixture.nativeElement.querySelector(
        `[data-testid="${id}"]`,
      ) as HTMLElement;
    return { fixture, save, error, get };
  }

  it('de fábrica: el tamaño de siempre y voz solo en modo voz', async () => {
    const { get } = await setup();
    for (const id of [
      'size_desktop-medium',
      'size_mobile-medium',
      'voice-voice_mode',
    ])
      expect(get(id).getAttribute('aria-pressed')).toBe('true');
    expect(get('preview-size_mobile').style.width).toBe('36px');
  });

  it('elegir un tamaño guarda solo ese equipo y la muestra crece al instante', async () => {
    const { fixture, save, get } = await setup();
    get('size_mobile-xlarge').click();
    await fixture.whenStable();
    expect(save).toHaveBeenCalledOnceWith({ size_mobile: 'xlarge' });
    expect(get('preview-size_mobile').style.width).toBe('63px');
    expect(get('preview-size_desktop').style.width).toBe('40px');
    get('size_mobile-xlarge').click();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('con la voz en «Nunca» no pregunta qué puede decir', async () => {
    const { fixture, get } = await setup();
    expect(get('voice-discreet')).not.toBeNull();
    get('voice-never').click();
    await fixture.whenStable();
    expect(get('voice-discreet')).toBeNull();
  });

  it('si no se guarda, lo dice', async () => {
    const { fixture, save, error, get } = await setup();
    save.and.rejectWith(new Error('x'));
    get('size_desktop-large').click();
    await fixture.whenStable();
    await Promise.resolve();
    expect(error).toHaveBeenCalled();
  });
});
