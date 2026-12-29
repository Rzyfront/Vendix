import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

/**
 * Poses of Vex in the importer. The large ones live in `assets/vex/importador`;
 * the small ones reuse the poses of the floating avatar.
 */
export const IMPORT_VEX_POSES = {
  hello: { src: 'assets/vex/importador/saludo.webp', width: 365, height: 480 },
  working: { src: 'assets/vex/importador/trabajando.webp', width: 325, height: 480 },
  done: { src: 'assets/vex/importador/listo.webp', width: 349, height: 480 },
  sorry: { src: 'assets/vex/importador/error.webp', width: 277, height: 480 },
  checklist: { src: 'assets/vex/fab/listo-4.webp', width: 156, height: 224 },
} as const;

export type ImportVexPose = keyof typeof IMPORT_VEX_POSES;

/**
 * Vex, decorative: the text next to it always says the same thing, so screen
 * readers skip it. It only moves when the person did not ask for less motion.
 */
@Component({
  selector: 'app-import-vex',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block shrink-0', 'aria-hidden': 'true' },
  template: `
    <img
      alt=""
      decoding="async"
      class="block h-full w-auto select-none"
      draggable="false"
      [class.vex-float]="animated()"
      [src]="image().src"
      [attr.width]="image().width"
      [attr.height]="image().height"
    />
  `,
  styles: `
    @media (prefers-reduced-motion: no-preference) {
      .vex-float {
        animation: import-vex-float 3.6s ease-in-out infinite;
      }
    }

    @keyframes import-vex-float {
      50% {
        transform: translateY(-3%);
      }
    }
  `,
})
export class ImportVexComponent {
  readonly pose = input.required<ImportVexPose>();
  readonly animated = input(true);
  readonly image = computed(() => IMPORT_VEX_POSES[this.pose()]);
}
