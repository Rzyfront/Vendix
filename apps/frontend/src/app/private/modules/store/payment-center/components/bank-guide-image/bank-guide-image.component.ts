import { ChangeDetectionStrategy, Component, computed, input, linkedSignal } from '@angular/core';
import { GUIDE_SCENES, GuideImageSlug, GuideScene } from './bank-guide-scenes';

const ROW = 50;

/**
 * QUI-1447 · Imagen de un paso: la que Vendix haya subido con ese nombre o,
 * si no hay (o no carga), la ilustración dibujada aquí.
 */
@Component({
  selector: 'app-bank-guide-image',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  styles: `
    svg { font-family: inherit; }
    .paper { fill: var(--color-surface); stroke: var(--color-border); }
    .bar { fill: var(--color-background); }
    .line { stroke: var(--color-border); }
    .ink { fill: var(--color-text-primary); }
    .soft { fill: var(--color-text-secondary); }
    .box { fill: var(--color-surface); stroke: var(--color-border); stroke-width: 1.5; }
    .hl { fill: color-mix(in srgb, var(--color-primary) 12%, var(--color-surface)); stroke: var(--color-primary); stroke-width: 2.5; }
    .on { fill: var(--color-primary); stroke: var(--color-primary); }
    .bold { font-weight: 700; }
  `,
  template: `
    <figure class="mx-auto w-full max-w-md">
      @if (src(); as url) {
        <img [src]="url" [alt]="uploadedAlt()" class="w-full rounded-xl border border-border" loading="lazy" (error)="src.set(null)" />
      } @else {
        <svg viewBox="0 0 400 220" class="block w-full" role="img" [attr.aria-label]="scene().alt">
          <rect class="paper" [attr.x]="frame().x" y="2" [attr.width]="frame().w" height="216" rx="12" />
          <rect class="bar" [attr.x]="frame().x + 1" y="3" [attr.width]="frame().w - 2" height="34" rx="11" />
          <line class="line" [attr.x1]="frame().x" y1="38" [attr.x2]="frame().x + frame().w" y2="38" />
          <text class="soft" [attr.x]="frame().x + 16" y="25" font-size="13">{{ scene().bar }}</text>
          @for (row of rows(); track $index) {
            @let item = row.item;
            @switch (item.kind) {
              @case ('title') {
                <text class="ink bold" [attr.x]="row.x" [attr.y]="row.y + 24" font-size="16">{{ item.text }}</text>
              }
              @case ('text') {
                <text class="soft" [attr.x]="row.x" [attr.y]="row.y + 24" font-size="14">{{ item.text }}</text>
              }
              @case ('button') {
                <rect [attr.class]="item.hl ? 'hl' : 'box'" [attr.x]="row.x" [attr.y]="row.y" [attr.width]="row.w" height="38" rx="10" />
                <text class="ink bold" [attr.x]="row.x + 12" [attr.y]="row.y + 24" font-size="14">{{ item.text }}</text>
              }
              @case ('field') {
                <text class="soft" [attr.x]="row.x" [attr.y]="row.y + 24" font-size="13">{{ item.text }}</text>
                <rect [attr.class]="item.hl ? 'hl' : 'box'" [attr.x]="row.x + 82" [attr.y]="row.y" [attr.width]="row.w - 82" height="38" rx="8" />
                <text class="ink" [attr.x]="row.x + 92" [attr.y]="row.y + 24" font-size="14">{{ $any(item).value }}</text>
              }
              @default {
                @if (item.hl) {
                  <rect class="hl" [attr.x]="row.x" [attr.y]="row.y" [attr.width]="row.w" height="38" rx="8" />
                }
                @if (item.kind === 'toggle') {
                  <rect [attr.class]="$any(item).on ? 'on' : 'box'" [attr.x]="row.x + 10" [attr.y]="row.y + 10" width="32" height="18" rx="9" />
                  <circle class="paper" [attr.cx]="row.x + ($any(item).on ? 33 : 19)" [attr.cy]="row.y + 19" r="7" />
                } @else {
                  <rect
                    [attr.class]="$any(item).on ? 'on' : 'box'"
                    [attr.x]="row.x + 14" [attr.y]="row.y + 10" width="18" height="18"
                    [attr.rx]="item.kind === 'radio' ? 9 : 4"
                  />
                }
                <text class="ink" [attr.x]="row.x + 52" [attr.y]="row.y + 24" font-size="14">{{ item.text }}</text>
              }
            }
          }
        </svg>
      }
      <figcaption class="mt-1 text-center text-[11px] text-text-secondary">{{ src() ? 'Imagen de guía.' : 'Ilustración de guía con datos de ejemplo.' }}</figcaption>
    </figure>
  `,
})
export class BankGuideImageComponent {
  readonly slug = input.required<GuideImageSlug>();
  readonly images = input<Record<string, string>>({});

  readonly scene = computed<GuideScene>(() => GUIDE_SCENES[this.slug()]);
  /** An uploaded image can be a real screen: it is not announced as an illustration. */
  readonly uploadedAlt = computed(() => this.scene().alt.replace('Ilustración', 'Imagen'));
  readonly src = linkedSignal<string | null>(() => this.images()[this.slug()] ?? null);
  readonly frame = computed(() => (this.scene().frame === 'phone' ? { x: 75, w: 250 } : { x: 2, w: 396 }));
  readonly rows = computed(() => {
    const { x, w } = this.frame();
    return this.scene().items.map((item, i) => ({ item, x: x + 14, w: w - 28, y: 50 + i * (this.scene().items.length > 3 ? 42 : ROW) }));
  });
}
