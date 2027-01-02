import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

/**
 * The ONE progress bar of the importer (ODD §14.4 «Analizando»): Subir,
 * Analizando, Cargando, Deshacer and the Vex block reuse it. It shows no time
 * of its own: the screen passes `valueText` built from the server `eta_range`.
 */
@Component({
  selector: 'app-import-progress-bar',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <div
      role="progressbar"
      aria-valuemin="0"
      aria-valuemax="100"
      [attr.aria-valuenow]="value()"
      [attr.aria-valuetext]="valueText() || value() + ' %'"
      [attr.aria-label]="label() || null"
      class="w-full overflow-hidden rounded-full bg-primary/10"
      [class.h-1]="compact()"
      [class.h-2]="!compact() && !large()"
      [class.h-3]="large()"
    >
      <div
        class="h-full w-full origin-left rounded-full bg-primary motion-safe:transition-transform motion-safe:duration-500"
        [style.transform]="'scaleX(' + value() / 100 + ')'"
      ></div>
    </div>
  `,
})
export class ImportProgressBarComponent {
  /** 0..100; anything else is clamped. */
  readonly percent = input<number>(0);
  /** «58 %, faltan 1 a 2 minutos». */
  readonly valueText = input<string>('');
  readonly label = input<string>('');
  /** Thin version of the file list. */
  readonly compact = input<boolean>(false);

  /** Thick version, when following it is all the screen is for. */
  readonly large = input<boolean>(false);

  readonly value = computed(() => {
    const raw = this.percent();
    if (!Number.isFinite(raw)) return 0;
    return Math.round(Math.min(100, Math.max(0, raw)));
  });
}
