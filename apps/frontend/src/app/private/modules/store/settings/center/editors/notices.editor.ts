import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';

import { NotificationFlowsComponent } from '../../general/components/notification-flows/notification-flows.component';
import type { NotificationFlowAudience } from '../../general/components/notification-flows/notification-flows.interface';
import { SettingsGroupComponent } from '../components/settings-group.component';

/** Which notices the store has and who gets them (P7). Each one is saved on its own. */
@Component({
  selector: 'app-notices-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NotificationFlowsComponent, SettingsGroupComponent],
  template: `
    <app-settings-group label="Avisos" [titled]="false">
      <div class="p-4"><app-notification-flows [audience]="audience" /></div>
    </app-settings-group>
  `,
})
export class NoticesEditor {
  protected readonly audience = inject(ActivatedRoute).snapshot.data['audience'] as NotificationFlowAudience;
}
