import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { VexFabClearDirective } from '../../../../../../shared/components/vex-floating-avatar/vex-fab-clear.directive';
import { SettingsDraftService } from '../settings-draft.service';

/** «Guardar cambios / Descartar»: only there while something is unsaved. */
@Component({
  selector: 'app-settings-save-bar',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, VexFabClearDirective],
  host: { class: 'sticky bottom-0 z-20 block' },
  template: `
    @if (drafts.dirty()) {
      <div
        appVexFabClear
        class="mb-2 flex items-center justify-end gap-2 rounded-2xl border border-border bg-surface p-3 shadow-md"
        role="region"
        aria-label="Cambios sin guardar"
      >
        <app-button variant="outline" [disabled]="drafts.saving()" (clicked)="drafts.discard()">
          Descartar
        </app-button>
        <app-button
          variant="primary"
          [loading]="drafts.saving()"
          [disabled]="!drafts.canSave()"
          (clicked)="drafts.save()"
        >
          Guardar cambios
        </app-button>
      </div>
    }
  `,
})
export class SettingsSaveBarComponent {
  protected readonly drafts = inject(SettingsDraftService);
}
