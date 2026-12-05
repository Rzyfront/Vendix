import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
} from '@angular/core';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { VEX_COPY } from '../../vex-copy';
import type { VexFiscalResponsibility } from '../../models/vex.models';

/**
 * FV0 · TV0.2 (R1, R8 · RV0.2) — fixed responsibility notice shown inside a
 * confirmation of a fiscal or accounting change. `strict` (fiscal) is the
 * reinforced variant. The level comes from the server registry, never from
 * the model; with no level the component renders nothing.
 */
@Component({
  selector: 'vendix-vex-responsibility-notice',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (level(); as lvl) {
      <div
        class="flex items-start gap-2 rounded-xl border px-3 py-2 text-xs"
        [class]="
          lvl === 'strict'
            ? 'border-error/40 bg-error/10 text-error font-medium'
            : 'border-warning/40 bg-warning/10 text-text-primary'
        "
        role="note"
        [attr.aria-label]="copy.label"
        [attr.data-level]="lvl"
      >
        <app-icon
          [name]="lvl === 'strict' ? 'shield-alert' : 'alert-triangle'"
          [size]="16"
          class="shrink-0 mt-0.5"
        ></app-icon>
        <p class="m-0">{{ text() }}</p>
      </div>
    }
  `,
})
export class VexResponsibilityNoticeComponent {
  protected readonly copy = VEX_COPY.responsibility;
  readonly level = input<VexFiscalResponsibility | null | undefined>(null);
  protected readonly text = computed(() =>
    this.level() === 'strict' ? this.copy.strict : this.copy.standard,
  );
}
