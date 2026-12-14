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

  it('without state draws nothing', async () => {
    expect(await text(null)).toBe('');
  });
});
