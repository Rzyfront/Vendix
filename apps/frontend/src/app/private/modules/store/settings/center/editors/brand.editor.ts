import { ChangeDetectionStrategy, Component, computed, effect, inject, linkedSignal, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';

import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ImageSourceModalComponent } from '../../../../../../shared/components/image-source-modal/image-source-modal.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { dataUrlToFile } from '../../../../../../shared/utils/data-url.util';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsEditorComponent } from '../components/settings-editor.component';
import { type BrandImage, SettingsEditorStore } from '../settings-editor.store';
import { VENDIX_BRAND_COLORS } from '../../../../../../core/constants/vendix-brand-colors';

const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;
const MB = 1024 * 1024;

const IMAGES = [
  { kind: 'logo', id: 'logo-negocio', name: 'Logo del negocio', hint: 'En el panel y tus documentos', max: 2 },
  { kind: 'favicon', id: 'icono-negocio', name: 'Ícono', hint: 'El de la pestaña del navegador', max: 1 },
] as const;

const COLORS = [
  { key: 'primary_color', name: 'Color principal', hint: 'Botones y enlaces', fallback: VENDIX_BRAND_COLORS.primary },
  { key: 'secondary_color', name: 'Color secundario', hint: 'Acciones de apoyo', fallback: VENDIX_BRAND_COLORS.secondary },
  { key: 'accent_color', name: 'Color de acento', hint: 'Detalles y realces', fallback: VENDIX_BRAND_COLORS.accent },
] as const;

type ColorKey = (typeof COLORS)[number]['key'];

/** «Marca»: the logo of the business, its icon and its colors. The online store has its own logo (P4). */
@Component({
  selector: 'app-brand-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [SettingsEditorStore],
  imports: [
    FormsModule,
    ButtonComponent,
    IconComponent,
    ImageSourceModalComponent,
    InputComponent,
    SettingRowComponent,
    SettingsEditorComponent,
  ],
  template: `
    <app-settings-editor label="Marca">
      <ng-template #rows>
        @for (image of images(); track image.kind) {
          <app-setting-row [settingId]="image.id" [name]="image.name" [hint]="image.hint">
            <div class="flex items-center gap-2">
              @if (image.url) {
                <img
                  class="h-10 w-10 rounded-lg border border-border bg-background object-contain"
                  [src]="image.url"
                  [alt]="image.name"
                />
                <button
                  type="button"
                  class="inline-flex h-10 w-10 items-center justify-center rounded-xl text-text-secondary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  [attr.aria-label]="'Quitar ' + image.name"
                  (click)="store.setImage(image.kind, null)"
                >
                  <app-icon name="trash-2" [size]="16" />
                </button>
              }
              <app-button variant="outline" size="sm" (clicked)="picking.set(image.kind)">
                {{ image.url ? 'Cambiar' : 'Subir' }}
              </app-button>
            </div>
          </app-setting-row>
        }
        @for (color of colors; track color.key; let first = $first) {
          <app-setting-row
            [settingId]="first ? 'colores' : 'colores-' + color.key"
            entry="colores"
            [name]="color.name"
            [hint]="color.hint"
            [warning]="isHex(typed()[color.key]) ? '' : 'Usa un color como #2F6F4E'"
          >
            <div class="flex items-center gap-2" role="group" [attr.aria-label]="color.name">
              <input
                type="color"
                class="h-10 w-10 cursor-pointer rounded-lg border border-border bg-surface p-1"
                [attr.aria-label]="'Elegir ' + color.name"
                [value]="isHex(typed()[color.key]) ? typed()[color.key] : color.fallback"
                (input)="onColor(color.key, $any($event.target).value)"
              />
              <app-input
                class="block w-28"
                [maxlength]="7"
                [ngModel]="typed()[color.key]"
                (ngModelChange)="onColor(color.key, $event)"
              />
            </div>
          </app-setting-row>
        }
      </ng-template>
    </app-settings-editor>
    <app-image-source-modal
      [isOpen]="picking() !== null"
      (isOpenChange)="$event || picking.set(null)"
      [singleImage]="true"
      [remainingSlots]="1"
      [defaultAspect]="picking() === 'favicon' ? '1:1' : 'free'"
      (imagesAdded)="onImage($event)"
    />
  `,
})
export class BrandEditor {
  protected readonly store = inject(SettingsEditorStore);
  private readonly toast = inject(ToastService);

  protected readonly colors = COLORS;
  protected readonly picking = signal<BrandImage | null>(null);
  protected readonly images = computed(() =>
    IMAGES.map((image) => ({ ...image, url: this.store.value<string | null>(`app.${image.kind}_url`, null) })),
  );

  /** What is typed; only a whole color goes to the store. */
  protected readonly typed = linkedSignal<Record<ColorKey, string>>(() => {
    this.store.revision();
    const saved = this.store.stored()?.app;
    return Object.fromEntries(COLORS.map(({ key, fallback }) => [key, saved?.[key] || fallback])) as Record<
      ColorKey,
      string
    >;
  });

  constructor() {
    effect(() => {
      const typed = this.typed();
      const saved = this.store.stored()?.app;
      for (const { key, fallback } of COLORS) {
        const unchanged = typed[key] === (saved?.[key] || fallback);
        this.store.setValid(`color-${key}`, unchanged || this.isHex(typed[key]));
      }
    });
  }

  protected isHex(value: string): boolean {
    return HEX_COLOR.test(value);
  }

  protected onColor(key: ColorKey, value: string): void {
    this.typed.update((typed) => ({ ...typed, [key]: value }));
    const fallback = COLORS.find((color) => color.key === key)?.fallback;
    if (this.isHex(value)) this.store.set(`app.${key}`, value, fallback);
  }

  protected onImage([preview]: string[]): void {
    const image = IMAGES.find(({ kind }) => kind === this.picking());
    if (!preview || !image) return;
    const file = dataUrlToFile(preview, `${image.kind}-${Date.now()}.jpg`);
    if (file.size > image.max * MB) {
      this.toast.warning(`La imagen pesa más de ${image.max} MB`);
      return;
    }
    this.store.setImage(image.kind, { file, preview });
    this.picking.set(null);
  }
}
