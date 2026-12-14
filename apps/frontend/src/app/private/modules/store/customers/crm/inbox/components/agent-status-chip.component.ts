import { Component, computed, effect, input, linkedSignal } from '@angular/core';
import { BadgeComponent, IconComponent } from '../../../../../../../shared/components';
import { CrmAgentStateView } from '../crm-inbox.interface';
import { agentChip, agentSilenceEndsAt } from '../crm-inbox.utils';

/** setTimeout keeps delays up to 2^31-1 ms; longer silences re-check every hour. */
const MAX_TIMER_MS = 3_600_000;

/**
 * QUI-1215 · Chip with the AI state of a chat («IA activa», «IA en pausa»,
 * «Pasó a una persona», «IA en silencio hasta HH:MM»). Draws nothing without an AI state.
 * «IA en silencio» ends on its own: a clock signal is refreshed when the
 * silence expires (H16, review r1); the timer is cleared when the state
 * changes or the chip is destroyed.
 */
@Component({
  selector: 'app-crm-agent-status-chip',
  standalone: true,
  imports: [BadgeComponent, IconComponent],
  template: `
    @if (chip(); as c) {
      <app-badge [variant]="c.variant" size="xsm" data-testid="agent-chip">
        <span class="inline-flex items-center gap-1">
          <app-icon [name]="c.icon" [size]="11"></app-icon>
          {{ c.label }}
        </span>
      </app-badge>
    }
  `,
})
export class AgentStatusChipComponent {
  readonly state = input<CrmAgentStateView | null | undefined>(null);
  /**
   * Clock of the chip: re-read whenever the state changes (r2 H6: a silence
   * arriving later is measured from the real time, not from the creation of
   * the chip) and refreshed by the timer when the silence ends.
   */
  private readonly now = linkedSignal({ source: this.state, computation: () => Date.now() });
  protected readonly chip = computed(() => agentChip(this.state(), this.now()));

  constructor() {
    effect((onCleanup) => {
      const now = this.now();
      const endsAt = agentSilenceEndsAt(this.state(), now);
      if (endsAt === null) return;
      const timer = setTimeout(() => this.now.set(Date.now()), Math.min(endsAt - now + 1, MAX_TIMER_MS));
      onCleanup(() => clearTimeout(timer));
    });
  }
}
