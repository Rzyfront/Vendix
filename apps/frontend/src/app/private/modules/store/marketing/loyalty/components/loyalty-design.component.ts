import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { ReactiveFormsModule } from '@angular/forms';

import {
  ButtonComponent,
  IconComponent,
  InputComponent,
} from '../../../../../../shared/components';
import type { IconName } from '../../../../../../shared/components/icon/icons.registry';
import { LoyaltyEditorStore } from '../services/loyalty-editor.store';
import { readableOn } from '../utils/loyalty-card.util';

const ICONS: ReadonlyArray<{ name: IconName; label: string }> = [
  { name: 'star', label: 'Estrella' },
  { name: 'heart', label: 'Corazón' },
  { name: 'coffee', label: 'Taza' },
  { name: 'utensils', label: 'Cubiertos' },
  { name: 'gift', label: 'Regalo' },
  { name: 'scissors', label: 'Tijeras' },
  { name: 'shopping-bag', label: 'Bolsa' },
];

const COLORS = [
  { key: 'bg_color', label: 'Color de fondo' },
  { key: 'fg_color', label: 'Color del texto' },
  { key: 'accent_color', label: 'Color de los sellos' },
] as const;

const HEX = /^#[0-9a-f]{6}$/i;

/** How the card looks. It changes for everyone, including the cards already given. */
@Component({
  selector: 'app-loyalty-design',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ReactiveFormsModule, ButtonComponent, IconComponent, InputComponent],
  host: { class: 'block' },
  template: `
    <section
      class="space-y-4 rounded-2xl border border-border bg-surface p-4 md:p-6"
      aria-labelledby="loyalty-design"
      [formGroup]="editor.form"
    >
      <h2 id="loyalty-design" class="text-base font-bold text-text-primary">Cómo se ve</h2>
      <div class="grid gap-4 sm:grid-cols-2">
        <app-input
          formControlName="name"
          label="Nombre"
          helperText="Para reconocerla en Vendix"
          [maxlength]="80"
          [required]="true"
        />
        <app-input
          formControlName="card_title"
          label="Título en la tarjeta"
          placeholder="Tarjeta de fidelidad"
          [maxlength]="40"
        />
      </div>

      <div class="grid gap-4 sm:grid-cols-3">
        @for (color of colors; track color.key) {
          <div>
            <div class="flex items-end gap-2">
              <input
                type="color"
                class="h-11 w-11 shrink-0 cursor-pointer rounded-xl border border-border bg-surface p-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
                [attr.aria-label]="color.label + ': abrir la paleta'"
                [value]="editor.design()[color.key]"
                (input)="use(color.key, palette.value.toUpperCase())"
                #palette
              />
              <app-input
                class="min-w-0 flex-1"
                [label]="color.label"
                [formControlName]="color.key"
                [maxlength]="7"
              />
            </div>
          </div>
        }
      </div>
      <div aria-live="polite" class="space-y-2">
        @for (warning of warnings(); track warning.key) {
          <div
            class="flex flex-wrap items-center gap-2 rounded-xl border border-warning/25 bg-warning/10 p-3"
            [attr.data-testid]="'loyalty-contrast-' + warning.key"
          >
            <p class="min-w-0 flex-1 text-sm text-text-primary">{{ warning.message }}</p>
            @if (warning.proposal; as proposal) {
              <span
                class="h-6 w-6 rounded-full border border-border"
                [style.background-color]="proposal"
                aria-hidden="true"
              ></span>
              <app-button variant="outline" size="sm" (clicked)="use(warning.key, proposal)">
                Usar {{ proposal }}
              </app-button>
            }
          </div>
        }
      </div>

      <fieldset>
        <legend class="mb-2 text-sm font-medium text-text-primary">Dibujo del sello</legend>
        <div class="flex flex-wrap gap-2">
          @for (icon of icons; track icon.name) {
            <label
              class="flex h-11 w-11 cursor-pointer items-center justify-center rounded-xl border has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-primary"
              [class]="
                editor.design().icon === icon.name
                  ? 'border-primary bg-primary/10 text-primary-on-tint'
                  : 'border-border text-text-secondary hover:bg-primary/5'
              "
              [title]="icon.label"
            >
              <input
                type="radio"
                class="sr-only"
                formControlName="icon"
                [value]="icon.name"
                [attr.aria-label]="icon.label"
              />
              <app-icon [name]="icon.name" [size]="18" />
            </label>
          }
        </div>
      </fieldset>
    </section>
  `,
})
export class LoyaltyDesignComponent {
  protected readonly editor = inject(LoyaltyEditorStore);
  protected readonly icons = ICONS;
  protected readonly colors = COLORS;

  readonly warnings = computed(() => {
    const { bg_color, fg_color, accent_color } = this.editor.design();
    if (!HEX.test(bg_color)) {
      return [{ key: 'bg_color' as const, message: 'Escribe el fondo como #1F2937.', proposal: null }];
    }
    const warn = (key: 'fg_color' | 'accent_color', color: string, what: string, example: string) =>
      HEX.test(color)
        ? { key, message: `${what} no se lee bien sobre ese fondo.`, proposal: readableOn(color, bg_color) }
        : { key, message: `Escribe el color como ${example}.`, proposal: null };
    return [
      ...(this.editor.textReads() ? [] : [warn('fg_color', fg_color, 'El texto', '#FFFFFF')]),
      ...(this.editor.stampsRead() ? [] : [warn('accent_color', accent_color, 'El sello', '#F5B83D')]),
    ];
  });

  use(key: 'bg_color' | 'fg_color' | 'accent_color', color: string): void {
    this.editor.form.controls[key].setValue(color);
  }
}
