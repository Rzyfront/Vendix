import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CrmAgentStateView } from '../crm-inbox.interface';
import { AgentStatusChipComponent } from './agent-status-chip.component';

describe('AgentStatusChipComponent', () => {
  const state = (extra: Partial<CrmAgentStateView>): CrmAgentStateView => ({
    conversation_id: 1,
    status: 'active',
    pause_reason: null,
    paused_by_user_id: null,
    paused_at: null,
    silenced_until: null,
    human_replied_at: null,
    resumed_at: null,
    replies_count: 0,
    replies_cap: null,
    definition_id: 1,
    last_instance_id: null,
    handoff_summary: null,
    handoff_to_user_id: null,
    handed_off_at: null,
    ...extra,
  });

  let fixture: ComponentFixture<AgentStatusChipComponent>;

  async function text(value: CrmAgentStateView | null): Promise<string> {
    TestBed.configureTestingModule({
      imports: [AgentStatusChipComponent],
      providers: [provideZonelessChangeDetection()],
    });
    fixture = TestBed.createComponent(AgentStatusChipComponent);
    fixture.componentRef.setInput('state', value);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return (fixture.nativeElement as HTMLElement).textContent?.trim() ?? '';
  }

  it('active reads «IA activa»', async () => {
    expect(await text(state({}))).toContain('IA activa');
  });

  it('paused reads «IA en pausa»', async () => {
    expect(await text(state({ status: 'paused' }))).toContain('IA en pausa');
  });

  it('handed off reads «Pasó a una persona»', async () => {
    expect(await text(state({ status: 'handed_off' }))).toContain('Pasó a una persona');
  });

  it('active with a future silenced_until reads «IA en silencio»', async () => {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    expect(await text(state({ silenced_until: until }))).toContain('IA en silencio');
  });

  it('active with a past silenced_until reads «IA activa»', async () => {
    const until = new Date(Date.now() - 3_600_000).toISOString();
    expect(await text(state({ silenced_until: until }))).toContain('IA activa');
  });

  it('H16 · «IA en silencio» turns into «IA activa» on its own when the silence ends', () => {
    jasmine.clock().install();
    try {
      const start = new Date('2026-12-14T10:00:00.000Z');
      jasmine.clock().mockDate(start);
      TestBed.configureTestingModule({
        imports: [AgentStatusChipComponent],
        providers: [provideZonelessChangeDetection()],
      });
      fixture = TestBed.createComponent(AgentStatusChipComponent);
      fixture.componentRef.setInput(
        'state',
        state({ silenced_until: new Date(start.getTime() + 60_000).toISOString() }),
      );
      fixture.detectChanges();
      const host = fixture.nativeElement as HTMLElement;
      expect(host.textContent).toContain('IA en silencio');
      jasmine.clock().tick(59_000);
      fixture.detectChanges();
      expect(host.textContent).toContain('IA en silencio');
      jasmine.clock().tick(1_100);
      fixture.detectChanges();
      expect(host.textContent).toContain('IA activa');
      fixture.destroy();
    } finally {
      jasmine.clock().uninstall();
    }
  });

  describe('r2 H6 · the clock follows the state, not the creation time', () => {
    function mount(at: Date): HTMLElement {
      jasmine.clock().mockDate(at);
      TestBed.configureTestingModule({
        imports: [AgentStatusChipComponent],
        providers: [provideZonelessChangeDetection()],
      });
      fixture = TestBed.createComponent(AgentStatusChipComponent);
      fixture.componentRef.setInput('state', state({}));
      fixture.detectChanges();
      return fixture.nativeElement as HTMLElement;
    }

    beforeEach(() => jasmine.clock().install());
    afterEach(() => {
      fixture?.destroy();
      jasmine.clock().uninstall();
    });

    it('a silence that arrives later ends at its own time, with «hasta HH:MM»', () => {
      const created = new Date(2026, 11, 14, 9, 0);
      const host = mount(created);
      // One hour later a silence of 20 minutes arrives (10:00 → 10:20).
      jasmine.clock().mockDate(new Date(2026, 11, 14, 10, 0));
      const until = new Date(2026, 11, 14, 10, 20);
      fixture.componentRef.setInput('state', state({ silenced_until: until.toISOString() }));
      fixture.detectChanges();
      expect(host.textContent).toContain('IA en silencio hasta 10:20');
      jasmine.clock().tick(20 * 60_000 + 1_000);
      fixture.detectChanges();
      expect(host.textContent).toContain('IA activa');
    });

    it('a silence already over at the real time reads «IA activa»', () => {
      const host = mount(new Date(2026, 11, 14, 9, 0));
      jasmine.clock().mockDate(new Date(2026, 11, 14, 10, 0));
      const until = new Date(2026, 11, 14, 9, 30);
      fixture.componentRef.setInput('state', state({ silenced_until: until.toISOString() }));
      fixture.detectChanges();
      expect(host.textContent).toContain('IA activa');
    });
  });

  it('without state draws nothing', async () => {
    expect(await text(null)).toBe('');
  });
});
