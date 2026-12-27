import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { ToastService } from '../../shared/components/toast/toast.service';
import {
  DEFAULT_VEX_PREFERENCES,
  VexPreferences,
  VexPreferencesService,
} from './vex-preferences.service';
import {
  VexTurnActivity,
  VexTurnActivityService,
  VexTurnStatus,
} from './vex-turn-activity.service';

const turn = (
  status: VexTurnStatus,
  conversation_id = 7,
): VexTurnActivity => ({
  conversation_id,
  title: 'Ventas',
  stream_id: 's',
  status,
});

describe('VexTurnActivityService', () => {
  let service: VexTurnActivityService;
  let http: HttpTestingController;
  let toast: { show: jasmine.Spy };
  let router: { navigateByUrl: jasmine.Spy };
  const preferences = signal<VexPreferences>(DEFAULT_VEX_PREFERENCES);

  beforeEach(() => {
    sessionStorage.removeItem('vendix:vex-left-in-voice');
    preferences.set(DEFAULT_VEX_PREFERENCES);
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 11, 23));
    toast = { show: jasmine.createSpy('show') };
    router = {
      navigateByUrl: jasmine.createSpy('go').and.resolveTo(true),
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ToastService, useValue: toast },
        { provide: Router, useValue: router },
        { provide: VexPreferencesService, useValue: { preferences } },
      ],
    });
    service = TestBed.inject(VexTurnActivityService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => {
    service.stop();
    service.stop();
    jasmine.clock().uninstall();
  });

  async function answer(...turns: VexTurnActivity[]): Promise<void> {
    http.expectOne((r) => r.url.endsWith('/ai-chat/turns')).flush({ data: turns });
    for (let i = 0; i < 8; i++) await Promise.resolve();
  }
  const idle = () => http.expectNone((r) => r.url.endsWith('/ai-chat/turns'));

  it('asks once and stays quiet while nothing works', async () => {
    service.start();
    await answer();
    jasmine.clock().tick(60_000);
    idle();
    expect(service.label()).toBeNull();
  });

  it('marks the work, announces the end once and opens that conversation', async () => {
    service.start();
    await answer(turn('running'));
    expect(service.label()).toBe('Vex está trabajando');
    jasmine.clock().tick(5_000);
    await answer(turn('done'));
    expect(toast.show).toHaveBeenCalledTimes(1);
    const shown = toast.show.calls.mostRecent().args[0];
    expect(shown.title).toBe('Vex terminó');
    shown.action.onClick();
    expect(router.navigateByUrl).toHaveBeenCalledWith('/admin/vex/c/7');
    expect(service.label()).toBe('Vex tiene una respuesta para ti');
    jasmine.clock().tick(60_000);
    idle();
  });

  it('says when it needs an approval, even if it ended before the first look', async () => {
    service.start();
    await answer();
    service.watch(7);
    await answer(turn('needs_approval'));
    expect(toast.show.calls.mostRecent().args[0].title).toBe(
      'Vex necesita tu aprobación',
    );
    expect(service.label()).toBe('Vex necesita tu aprobación');
  });

  it('an answer left from before only marks the button, without a notice', async () => {
    service.start();
    await answer(turn('done'));
    expect(toast.show).not.toHaveBeenCalled();
    expect(service.attention()).toBeTrue();
  });

  it('says nothing about the conversation on screen, nor after it was seen', async () => {
    service.start();
    service.setOpen(7);
    await answer(turn('running'));
    expect(service.label()).toBeNull();
    jasmine.clock().tick(5_000);
    await answer(turn('done'));
    expect(toast.show).not.toHaveBeenCalled();
    service.markSeen(7, 's');
    http.expectOne((r) => r.url.endsWith('/conversations/7/turn/seen')).flush({});
    service.setOpen(null);
    expect(service.label()).toBeNull();
  });

  it('stays on while someone still needs it, whoever leaves first', async () => {
    service.start(); // Panel header.
    await answer(turn('running'));
    service.start(); // Vex window.
    idle();
    service.stop();
    expect(service.label()).toBe('Vex está trabajando');
    jasmine.clock().tick(5_000);
    await answer(turn('running'));
    service.stop();
    expect(service.label()).toBeNull();
    jasmine.clock().tick(60_000);
    idle();
  });

  it('going from Vex to the panel still announces a turn that had just been sent', async () => {
    service.start();
    await answer();
    service.watch(7);
    service.stop();
    http.match((r) => r.url.endsWith('/ai-chat/turns'));
    service.start();
    await answer(turn('done'));
    expect(toast.show).toHaveBeenCalledTimes(1);
  });

  it('the Vex button leads to the approval, then the outcome, then the work, then Vex', async () => {
    const running = turn('running', 1);
    const done = turn('done', 2);
    const approval = turn('needs_approval', 3);
    service.start();
    await answer();
    expect(service.target()).toBe('/admin/vex');
    for (const [turns, id] of [
      [[running], 1],
      [[running, done], 2],
      [[running, done, approval], 3],
    ] as const) {
      void service.refresh();
      await answer(...turns);
      expect(service.target()).toBe(`/admin/vex/c/${id}`);
    }
  });

  it('a list asked before the person saw the answer does not bring the mark back', async () => {
    service.start();
    await answer(turn('done'));
    void service.refresh();
    const [late] = http.match((r) => r.url.endsWith('/ai-chat/turns'));
    service.markSeen(7, 's');
    late.flush({ data: [turn('done')] });
    http.expectOne((r) => r.url.endsWith('/conversations/7/turn/seen')).flush({});
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(service.label()).toBeNull();
    await answer();
    expect(service.label()).toBeNull();
  });

  it('what failed goes before what ended well, and everything is counted', async () => {
    service.start();
    await answer(
      turn('running', 1),
      turn('done', 2),
      turn('failed', 3),
      turn('running', 4),
    );
    expect(service.mood()).toBe('failed');
    expect(service.target()).toBe('/admin/vex/c/3');
    expect(service.tally()).toEqual({
      working: 2,
      ready: 1,
      needs: 0,
      failed: 1,
    });
  });

  it('a question is not announced as an approval', async () => {
    service.start();
    await answer();
    service.watch(7);
    await answer({ ...turn('needs_approval'), needs: 'answer' });
    expect(service.mood()).toBe('needs');
    expect(service.label()).toBe('Vex necesita tu respuesta');
    expect(toast.show.calls.mostRecent().args[0].title).toBe(
      'Vex necesita tu respuesta',
    );
  });

  describe('what has to be said aloud (QUI-1446)', () => {
    const leave = async (in_voice: boolean): Promise<void> => {
      service.start();
      await answer();
      service.watch(7, in_voice);
      await answer(turn('running'));
      jasmine.clock().tick(5_000);
      await answer(turn('done'));
    };

    it('by default, only what was left in voice mode, until it is said', async () => {
      await leave(true);
      expect(service.unsaid().length).toBe(1);
      expect(service.isWaiting(service.unsaid()[0])).toBeTrue();
      service.said(7);
      expect(service.unsaid()).toEqual([]);
    });

    it('left in writing: silent, unless the person asked for always', async () => {
      await leave(false);
      expect(service.unsaid()).toEqual([]);
    });

    it('always: also what was left in writing', async () => {
      preferences.set({ ...DEFAULT_VEX_PREFERENCES, voice_notice: 'always' });
      await leave(false);
      expect(service.unsaid().length).toBe(1);
    });

    it('never: not even what was left in voice mode', async () => {
      preferences.set({ ...DEFAULT_VEX_PREFERENCES, voice_notice: 'never' });
      await leave(true);
      expect(service.unsaid()).toEqual([]);
    });

    it('opening that conversation leaves nothing to say', async () => {
      await leave(true);
      service.setOpen(7);
      service.setOpen(null);
      expect(service.unsaid()).toEqual([]);
    });
  });
});
