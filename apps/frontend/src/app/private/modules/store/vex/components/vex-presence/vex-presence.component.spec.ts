import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { VexChatStore } from '../../state/vex-chat.store';
import { VexPresenceStore } from '../../state/vex-presence.store';
import { VexPresenceState } from '../../state/vex-presence.state';
import { VexPresenceComponent } from './vex-presence.component';

describe('VexPresenceComponent (one indicator per state)', () => {
  const presence = {
    state: signal<VexPresenceState>('silent'),
    reading_aloud: signal(false),
    speaking_message_id: signal<string | null>(null),
    recording_seconds: signal(0),
    mic_level: signal<number | null>(null),
    stopReading: jasmine.createSpy('stopReading'),
  };
  const chat = { stream_progress: signal('') };
  let fixture: ComponentFixture<VexPresenceComponent>;

  async function render(mark: boolean): Promise<HTMLElement> {
    fixture.componentRef.setInput('mark', mark);
    fixture.detectChanges();
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => {
    presence.state.set('silent');
    presence.reading_aloud.set(false);
    presence.speaking_message_id.set(null);
    presence.stopReading.calls.reset();
    TestBed.configureTestingModule({
      imports: [VexPresenceComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: VexPresenceStore, useValue: presence },
        { provide: VexChatStore, useValue: chat },
      ],
    });
    fixture = TestBed.createComponent(VexPresenceComponent);
  });

  it('draws the Vex avatar and the thinking orbit when the thread does not show the avatar', async () => {
    presence.state.set('thinking');
    const el = await render(true);
    expect(el.querySelectorAll('img').length).toBe(1);
    expect(el.querySelectorAll('.vex-orbit').length).toBe(1);
    expect(el.textContent).toContain('Pensando');
  });

  it('with the avatar already in the thread: no second avatar and no animation, only the label', async () => {
    presence.state.set('thinking');
    const el = await render(false);
    expect(el.querySelector('img')).toBeNull();
    expect(el.querySelector('.vex-orbit')).toBeNull();
    expect(el.textContent).toContain('Pensando');

    presence.state.set('silent');
    fixture.detectChanges();
    expect(el.querySelector('img')).toBeNull();
    expect(el.textContent).toContain('En silencio');
  });

  it('no «Detener» for the read-aloud when the message being read offers it', async () => {
    presence.state.set('speaking');
    presence.reading_aloud.set(true);
    presence.speaking_message_id.set('m-1');
    const el = await render(false);
    expect(el.querySelector('[data-testid="vex-presence-stop-reading"]')).toBeNull();
    expect(el.textContent).not.toContain('Detener');
    expect(el.textContent).toContain('Hablando');
  });

  it('keeps «Detener» only when no message on screen offers it, and it stops the voice', async () => {
    presence.state.set('speaking');
    presence.reading_aloud.set(true);
    presence.speaking_message_id.set(null);
    const el = await render(true);
    const stop = el.querySelector(
      '[data-testid="vex-presence-stop-reading"] button',
    ) as HTMLButtonElement | null;
    expect(stop).not.toBeNull();
    stop!.click();
    expect(presence.stopReading).toHaveBeenCalledTimes(1);
  });
});
