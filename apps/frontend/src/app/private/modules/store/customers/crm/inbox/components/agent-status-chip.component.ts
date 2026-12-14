import { Component, computed, input } from '@angular/core';
import { BadgeComponent, IconComponent } from '../../../../../../../shared/components';
import { CrmAgentStateView } from '../crm-inbox.interface';
import { agentChip } from '../crm-inbox.utils';

/**
 * QUI-1215 · Chip with the AI state of a chat («IA activa», «IA en pausa»,
 * «Pasó a una persona», «IA en silencio»). Draws nothing without an AI state.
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
  protected readonly chip = computed(() => agentChip(this.state()));
}
