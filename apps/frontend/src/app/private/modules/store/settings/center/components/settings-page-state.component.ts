import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { SpinnerComponent } from '../../../../../../shared/components/spinner/spinner.component';

/** What a settings page shows while its values are not there: loading or a way to retry. */
@Component({
  selector: 'app-settings-page-state',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, SpinnerComponent],
  host: { class: 'block' },
  template: `
    <div class="flex flex-col items-center gap-3 rounded-2xl border border-border bg-surface p-6 text-center">
      @if (error(); as error) {
        <p class="text-sm text-text-secondary" role="alert">{{ error }}</p>
        <app-button variant="outline" size="sm" (clicked)="retry.emit()">Reintentar</app-button>
      } @else {
        <app-spinner size="md" />
      }
    </div>
  `,
})
export class SettingsPageStateComponent {
  readonly error = input<string | null>(null);
  readonly retry = output<void>();
}
