import { HttpErrorResponse } from '@angular/common/http';
import { PLATFORM_ID, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { NoticeSoundPreferenceService, readNoticeSound } from '../../../../core/services/notice-sound-preference.service';
import { NotificationSoundPlayerService } from '../../../../core/services/notification-sound-player.service';
import { NotificationSoundsCatalogService } from '../../../../core/services/notification-sounds-catalog.service';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../core/store/store-settings/store-settings.facade';
import { DialogService } from '../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { MyNoticeRulesComponent } from './my-notice-rules.component';
import { MyNoticeRules, MyNoticeRulesService, QuietSchedule } from './my-notice-rules.service';

const QUIET: QuietSchedule = {
  enabled: false, days: [0, 1, 2, 3, 4, 5, 6], start: '21:00', end: '07:00', applies_to: 'all',
};
const rules = (over: Partial<MyNoticeRules> = {}): MyNoticeRules => ({
  quiet: QUIET, paused_until: null, timezone: 'America/Bogota', whatsapp_connected: false, ...over,
});
const ON = { ...QUIET, enabled: true };
const SOUND_KEY = 'vendix_notice_sound:7';

describe('MyNoticeRulesComponent (QUI-1395)', () => {
  const user = signal<{ id: number } | null>(null);
  const store = signal({ sound_muted: false, sound_id: 'bell' as string | null, sound_volume: 55 });
  let api: jasmine.SpyObj<MyNoticeRulesService>;
  let player: jasmine.SpyObj<NotificationSoundPlayerService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let fixture: ComponentFixture<MyNoticeRulesComponent>;

  const el = (): HTMLElement => fixture.nativeElement;
  const text = (): string => el().textContent ?? '';
  const button = (name: string): HTMLButtonElement | undefined =>
    Array.from(el().querySelectorAll('button')).find((item) => item.textContent?.trim() === name);
  const labelled = (name: string) => el().querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);

  function render(mine: MyNoticeRules = rules()): MyNoticeRulesComponent {
    api.mine.and.returnValue(of(mine));
    fixture = TestBed.createComponent(MyNoticeRulesComponent);
    fixture.detectChanges();
    return fixture.componentInstance;
  }
  function click(target: HTMLElement | null | undefined): void {
    target!.click();
    fixture.detectChanges();
  }

  beforeEach(() => {
    localStorage.removeItem(SOUND_KEY);
    user.set({ id: 7 });
    store.set({ sound_muted: false, sound_id: 'bell', sound_volume: 55 });
    api = jasmine.createSpyObj<MyNoticeRulesService>('MyNoticeRulesService', ['mine', 'saveQuiet', 'pause', 'reset']);
    player = jasmine.createSpyObj<NotificationSoundPlayerService>('Player', ['preview', 'stopPreview']);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['error']);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    const catalog = [
      { id: 'bell', name: 'Campana', url: '/bell.mp3', sort_order: 1 },
      { id: 'chime', name: 'Timbre', url: '/chime.mp3', sort_order: 2 },
    ];
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: MyNoticeRulesService, useValue: api },
        { provide: NotificationSoundPlayerService, useValue: player },
        { provide: NotificationSoundsCatalogService, useValue: { getCatalog: () => of(catalog) } },
        { provide: AuthFacade, useValue: { user } },
        { provide: StoreSettingsFacade, useValue: { notifications: store } },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined } },
      ],
    });
  });

  afterEach(() => localStorage.removeItem(SOUND_KEY));

  it('de fábrica: sin pausa, sin horario y con el sonido de la tienda', () => {
    const component = render();
    expect(button('1 hora')).toBeDefined();
    expect(labelled('Lunes')).toBeNull();
    expect(text()).toContain('Volumen (55 %)');
    expect(button('Volver a los ajustes de fábrica')!.disabled).toBeTrue();
    expect(component.hasUnsavedChanges()).toBeFalse();
    expect(localStorage.getItem(SOUND_KEY)).toBeNull();
  });

  it('dice qué llega aunque los avisos estén en silencio, incluidos los correos del negocio', () => {
    render();
    expect(text()).toContain('algunos correos del negocio, como el cierre de caja, llegan siempre');
  });

  it('pausa, dice hasta cuándo y reanuda', () => {
    const component = render();
    expect(component.quietOn()).toBeFalse();
    const tomorrow = new Date(Date.now() + 24 * 3_600_000).toISOString();
    api.pause.and.returnValue(of(rules({ paused_until: tomorrow })));
    click(button('Hasta mañana'));
    expect(api.pause).toHaveBeenCalledOnceWith('tomorrow');
    expect(text()).toContain('En pausa hasta mañana,');
    expect(component.quietOn()).toBeTrue();
    api.pause.and.returnValue(of(rules()));
    click(button('Reanudar'));
    expect(api.pause).toHaveBeenCalledWith(null);
    expect(button('1 hora')).toBeDefined();
  });

  it('el interruptor guarda al instante; días y horas esperan «Guardar»', () => {
    const component = render();
    api.saveQuiet.and.returnValue(of(rules({ quiet: ON })));
    click(labelled('Horario sin molestar'));
    expect(api.saveQuiet).toHaveBeenCalledOnceWith(ON);
    expect(component.quietOn()).toBeTrue();
    expect(text()).toContain('Termina al día siguiente.');

    click(labelled('Domingo'));
    expect(component.hasUnsavedChanges()).toBeTrue();
    const saved = { ...ON, days: [1, 2, 3, 4, 5, 6] };
    api.saveQuiet.and.returnValue(of(rules({ quiet: saved })));
    click(button('Guardar'));
    expect(api.saveQuiet).toHaveBeenCalledWith(saved);
    expect(component.hasUnsavedChanges()).toBeFalse();
    expect(button('Guardar')).toBeUndefined();
  });

  it('no deja guardar un horario sin días ni con la misma hora', () => {
    const component = render(rules({ quiet: { ...ON, days: [1] } }));
    click(labelled('Lunes'));
    expect(button('Guardar')!.disabled).toBeTrue();
    expect(text()).toContain('Elige al menos un día.');
    click(labelled('Lunes'));
    component.edit({ end: '21:00' });
    fixture.detectChanges();
    expect(text()).toContain('a horas distintas');
    component.saveQuiet();
    expect(api.saveQuiet).not.toHaveBeenCalled();
  });

  it('las horas se leen completas en cada tamaño de interfaz y no se salen de la tarjeta', () => {
    const root = document.documentElement;
    const field = document.createElement('style');
    // Phones and touch screens keep the field letter at 16 px or more (ui-scale.scss).
    field.textContent = 'input[type="time"] { font-size: max(16px, 1rem) !important; }';
    document.head.append(field);
    try {
      render(rules({ quiet: ON }));
      for (const scale of ['small', 'compact', 'medium', 'normal', 'large']) {
        root.setAttribute('data-ui-scale', scale);
        for (const width of [328, 700, 1100]) {
          el().style.width = `${width}px`;
          const card = el().querySelector('section')!.getBoundingClientRect();
          const boxes = Array.from(el().querySelectorAll<HTMLInputElement>('input[type="time"]')).map((input) => {
            const box = input.getBoundingClientRect();
            // What the browser needs for the whole hour, with its «a. m.» or «p. m.».
            input.style.setProperty('width', 'max-content', 'important');
            const needed = input.getBoundingClientRect().width;
            input.style.removeProperty('width');
            expect(box.width).withContext(`${scale} ${width}`).toBeGreaterThanOrEqual(needed - 0.5);
            expect(box.right).withContext(`${scale} ${width}`).toBeLessThanOrEqual(card.right);
            return box;
          });
          expect(boxes.length).toBe(2);
          expect(boxes[1].left >= boxes[0].right || boxes[1].top >= boxes[0].bottom).toBeTrue();
        }
      }
    } finally {
      root.removeAttribute('data-ui-scale');
      field.remove();
    }
  });

  it('si no se guarda, vuelve a como estaba', () => {
    const component = render();
    api.saveQuiet.and.returnValue(throwError(() => new HttpErrorResponse({ status: 500 })));
    click(labelled('Horario sin molestar'));
    expect(component.quietOn()).toBeFalse();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('elige el canal solo quien usa WhatsApp de Vendix', () => {
    render(rules({ quiet: ON }));
    expect(text()).not.toContain('Solo WhatsApp');
    fixture.destroy();
    render(rules({ quiet: { ...ON, applies_to: 'whatsapp' }, whatsapp_connected: true }));
    expect(text()).toContain('Solo WhatsApp');
  });

  it('el sonido se guarda en este equipo y para esta persona', () => {
    const component = render();
    component.setTone('chime');
    expect(player.preview).toHaveBeenCalledOnceWith('/chime.mp3', 55);
    click(labelled('Sonido de los avisos'));
    expect(readNoticeSound(localStorage.getItem(SOUND_KEY))).toEqual({
      enabled: false, volume: null, sound_id: 'chime',
    });
    user.set({ id: 8 });
    fixture.detectChanges();
    expect(text()).toContain('Volumen (55 %)');
    expect(localStorage.getItem('vendix_notice_sound:8')).toBeNull();
  });

  it('lo que cambia otra pestaña de este equipo se aplica en esta', () => {
    render();
    const raw = '{"enabled":false,"volume":null,"sound_id":null}';
    localStorage.setItem(SOUND_KEY, raw);
    window.dispatchEvent(new StorageEvent('storage', { key: 'otra' }));
    fixture.detectChanges();
    expect(text()).toContain('Volumen');
    window.dispatchEvent(new StorageEvent('storage', { key: SOUND_KEY, newValue: raw }));
    fixture.detectChanges();
    expect(text()).not.toContain('Volumen');
  });

  it('al prerenderizar en el servidor no toca el navegador', () => {
    TestBed.overrideProvider(PLATFORM_ID, { useValue: 'server' });
    const listen = spyOn(window, 'addEventListener').and.callThrough();
    expect(TestBed.inject(NoticeSoundPreferenceService).isFactory()).toBeTrue();
    expect(listen.calls.allArgs().some(([type]) => (type as string) === 'storage')).toBeFalse();
  });

  it('sin tono general en la tienda, dice por qué no se puede elegir', () => {
    render();
    expect(text()).not.toContain('no tiene un tono general');
    store.set({ sound_muted: false, sound_id: null, sound_volume: 55 });
    fixture.detectChanges();
    expect(text()).toContain('Tu tienda no tiene un tono general');
    expect(button('Escuchar')).toBeUndefined();
  });

  it('si la tienda apagó el sonido, lo dice y no ofrece ajustes', () => {
    store.set({ sound_muted: true, sound_id: 'bell', sound_volume: 55 });
    render();
    expect(text()).toContain('Tu tienda tiene apagado el sonido');
    expect(labelled('Sonido de los avisos')!.disabled).toBeTrue();
    expect(text()).not.toContain('Volumen');
  });

  it('fábrica pide confirmar y borra lo de la cuenta y lo de este equipo', async () => {
    const component = render(rules({ quiet: ON }));
    component.setTone('chime');
    api.reset.and.returnValue(of(rules()));
    dialog.confirm.and.resolveTo(false);
    await component.reset();
    expect(api.reset).not.toHaveBeenCalled();
    dialog.confirm.and.resolveTo(true);
    await component.reset();
    expect(api.reset).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(SOUND_KEY)).toBeNull();
    expect(component.quietOn()).toBeFalse();
  });

  it('un valor dañado en el equipo cuenta como de fábrica', () => {
    for (const raw of [null, '{', '5', '{"volume":900,"sound_id":4}']) {
      expect(readNoticeSound(raw)).toEqual({ enabled: true, volume: null, sound_id: null });
    }
  });
});
