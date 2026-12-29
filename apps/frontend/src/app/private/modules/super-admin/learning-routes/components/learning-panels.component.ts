import { CdkDrag, CdkDropList } from '@angular/cdk/drag-drop';
import { NgComponentOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, linkedSignal, output } from '@angular/core';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { ToggleComponent } from '../../../../../shared/components/toggle/toggle.component';
import { INDUSTRY_OPTIONS } from '../../../../../shared/constants/industry-modules.constant';
import { LEARNING_EDITOR_AI } from '../../../../../shared/learning-routes/learning-editor-ai';
import {
  LEARNING_EFFECTS,
  LEARNING_LAYOUTS,
  LEARNING_LIMITS,
  LEARNING_ROLES,
  LEARNING_THEMES,
  isLearningHref,
  type LearningAdvance,
  type LearningBlockType,
  type LearningEffect,
  type LearningExamQuestion,
  type LearningIndustry,
  type LearningRole,
  type LearningTheme,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import {
  BLOCK_PALETTE,
  EMPTY_EXAM,
  THEME_LABELS,
  newExamQuestion,
  removeExamOption,
  toggleExam,
} from '../state/learning-route-doc';
import { LearningRouteEditorStore } from '../state/learning-route-editor.store';
import {
  CHIP_OFF,
  CHIP_ON,
  DANGER_BUTTON,
  FIELD_CLASS,
  ICON_BUTTON_CLASS,
  LABEL_CLASS,
  SECONDARY_BUTTON,
  valueOf,
} from './learning-field';
import { LearningAudioBarComponent } from './learning-audio-bar.component';
import { CANVAS_DROP_ID } from './learning-slide-canvas.component';

const PANEL_HOST = { class: 'flex flex-col gap-4' };

/** «Bloques»: paleta para arrastrar o tocar, diseño, entrada y avance de la diapositiva. */
@Component({
  selector: 'app-learning-blocks-panel',
  standalone: true,
  imports: [CdkDrag, CdkDropList, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: PANEL_HOST,
  template: `
    @if (store.slide(); as slide) {
      <section>
        <h3 [class]="label">Arrastra un bloque o tócalo para agregarlo</h3>
        <div
          cdkDropList
          cdkDropListSortingDisabled
          [cdkDropListConnectedTo]="[canvas]"
          [cdkDropListEnterPredicate]="never"
          class="grid grid-cols-3 gap-2"
        >
          @for (item of palette; track item.type) {
            <button
              type="button"
              cdkDrag
              [cdkDragData]="item.type"
              [cdkDragStartDelay]="dragDelay"
              class="flex min-h-16 flex-col items-center justify-center gap-1 rounded-xl border border-border bg-surface text-xs font-semibold text-text-primary transition-colors hover:border-primary/25 hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 disabled:cursor-not-allowed disabled:opacity-50"
              [attr.data-testid]="'palette-' + item.type"
              [disabled]="full()"
              [cdkDragDisabled]="full()"
              (click)="add.emit(item.type)"
            >
              <app-icon [name]="item.icon" [size]="16" />
              {{ item.label }}
            </button>
          }
        </div>
        @if (full()) {
          <p class="mt-1 text-xs text-text-primary">Esta diapositiva ya tiene {{ limits.blocks }} bloques, el máximo.</p>
        }
      </section>

      <section>
        <h3 [class]="label">Diseño de la diapositiva</h3>
        <div class="grid grid-cols-3 gap-2" role="group" aria-label="Diseño de la diapositiva">
          @for (layout of layouts(); track layout.key) {
            <button
              type="button"
              class="flex flex-col gap-1 rounded-xl border bg-surface p-1.5 text-left text-xs text-text-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
              [class.border-primary]="slide.layout === layout.key"
              [class.border-border]="slide.layout !== layout.key"
              [attr.aria-pressed]="slide.layout === layout.key"
              [attr.data-testid]="'layout-' + layout.key"
              (click)="store.patchSlide(slide.key, { layout: layout.key })"
            >
              <span class="mini" [attr.data-layout]="layout.key" aria-hidden="true"><i></i><b></b></span>
              {{ slide.kind === 'video' ? layout.label.replace('Imagen', 'Video') : layout.label }}
            </button>
          }
        </div>
      </section>

      <label class="block">
        <span [class]="label">Entrada</span>
        <select [class]="field" data-testid="slide-effect" [value]="slide.effect" (change)="setEffect(slide.key, $event)">
          @for (effect of effects; track effect.key) {
            <option [value]="effect.key" [selected]="effect.key === slide.effect">{{ effect.label }}</option>
          }
        </select>
      </label>
      <label class="block">
        <span [class]="label">Avanza</span>
        <select [class]="field" data-testid="slide-advance" [value]="slide.advance" (change)="setAdvance(slide.key, $event)">
          <option value="auto" [selected]="slide.advance === 'auto'">
            {{ slide.kind === 'video' ? 'Sola, al terminar el video' : 'Sola, al terminar la voz' }}
          </option>
          <option value="manual" [selected]="slide.advance === 'manual'">Cuando la persona toque «Siguiente»</option>
        </select>
      </label>
    } @else {
      <p class="text-sm text-text-primary">Agrega una diapositiva para empezar.</p>
    }
  `,
  styles: `
    .mini { display: grid; grid-template-columns: 1fr 1fr; gap: 0.125rem; height: 2.25rem; padding: 0.125rem; border-radius: var(--radius-icon); background: var(--color-surface-secondary); }
    .mini i { border-radius: var(--radius-sm); background: rgba(var(--color-primary-rgb), 0.45); }
    .mini b { margin: auto 0.125rem; height: 0.75rem; border-block: 2px solid var(--color-text-secondary); }
    .mini[data-layout='image_right'] i { order: 2; }
    .mini[data-layout='image_top'] { grid-template-columns: 1fr; grid-template-rows: 1fr 1fr; }
    .mini[data-layout='text_only'] { grid-template-columns: 1fr; }
    .mini[data-layout='text_only'] i { display: none; }
    .mini[data-layout='image_full'] { grid-template-columns: 1fr; }
    .mini[data-layout='image_full'] > * { grid-area: 1 / 1; }
    .mini[data-layout='image_full'] b { width: 60%; margin-inline: auto; }
    .cdk-drag-preview { box-shadow: var(--shadow-card); }
  `,
})
export class LearningBlocksPanelComponent {
  protected readonly store = inject(LearningRouteEditorStore);
  readonly add = output<LearningBlockType>();
  protected readonly palette = BLOCK_PALETTE;
  protected readonly effects = LEARNING_EFFECTS;
  protected readonly limits = LEARNING_LIMITS;
  protected readonly canvas = CANVAS_DROP_ID;
  protected readonly label = LABEL_CLASS;
  protected readonly field = FIELD_CLASS;
  protected readonly dragDelay = { touch: 250, mouse: 0 };
  /** Nada se suelta de vuelta en la paleta. */
  protected readonly never = () => false;
  protected readonly full = computed(
    () => (this.store.slide()?.content.blocks.length ?? 0) >= LEARNING_LIMITS.blocks,
  );
  protected readonly layouts = computed(() =>
    this.store.slide()?.kind === 'video'
      ? LEARNING_LAYOUTS.filter((layout) => layout.key !== 'text_only' && layout.key !== 'image_full')
      : LEARNING_LAYOUTS,
  );

  protected setEffect(key: string, event: Event): void {
    this.store.patchSlide(key, { effect: valueOf(event) as LearningEffect });
  }

  protected setAdvance(key: string, event: Event): void {
    this.store.patchSlide(key, { advance: valueOf(event) as LearningAdvance });
  }
}

/** «Estilo»: nombre y fondo de la diapositiva, su imagen y lo propio del bloque elegido. */
@Component({
  selector: 'app-learning-style-panel',
  standalone: true,
  imports: [IconComponent, NgComponentOutlet, ToggleComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: PANEL_HOST,
  template: `
    @if (store.slide(); as slide) {
      <label class="block">
        <span [class]="label">Nombre de la diapositiva</span>
        <input
          type="text"
          [class]="field"
          data-testid="slide-title"
          [maxlength]="limits.slide_title"
          [value]="slide.title"
          (input)="store.patchSlide(slide.key, { title: value($event) }, 'title')"
        />
      </label>

      <section>
        <h3 [class]="label">Fondo</h3>
        <div class="grid grid-cols-4 gap-2" role="group" aria-label="Fondo">
          @for (theme of themes; track theme) {
            <button
              type="button"
              class="flex flex-col items-center gap-1 rounded-xl border bg-surface p-1.5 text-xs text-text-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
              [class.border-primary]="slide.content.theme === theme"
              [class.border-border]="slide.content.theme !== theme"
              [attr.aria-pressed]="slide.content.theme === theme"
              [attr.data-testid]="'theme-' + theme"
              (click)="setTheme(theme)"
            >
              <span class="tone h-7 w-full rounded-md border border-border" [attr.data-tone]="theme" aria-hidden="true"></span>
              {{ themeLabels[theme] }}
            </button>
          }
        </div>
      </section>

      <section class="flex flex-col gap-2">
        <h3 [class]="label">{{ slide.kind === 'video' ? 'Video' : 'Imagen principal' }}</h3>
        <button type="button" [class]="secondary" data-testid="style-media" (click)="media.emit()">
          <app-icon [name]="slide.kind === 'video' ? 'video' : 'image'" [size]="14" />
          {{ slide.kind === 'video' ? 'Cambiar video' : slide.image_key ? 'Cambiar imagen' : 'Agregar imagen' }}
        </button>
        @if (slide.kind === 'text') {
          @if (ai?.imageActions; as actions) {
            <ng-container [ngComponentOutlet]="actions" />
          }
          @if (slide.image_key) {
            <label class="block">
              <span [class]="label">Qué muestra la imagen</span>
              <input
                type="text"
                [class]="field"
                placeholder="Ej.: Un mesero sirve un plato"
                [maxlength]="limits.image_alt"
                [value]="slide.image_alt"
                (input)="store.patchSlide(slide.key, { image_alt: value($event) }, 'image_alt')"
              />
              <span class="mt-1 block text-xs text-text-primary">La oyen quienes no pueden verla.</span>
            </label>
            <button type="button" [class]="danger" (click)="store.patchSlide(slide.key, { image_key: null, image_alt: '' })">
              <app-icon name="trash-2" [size]="14" /> Quitar imagen
            </button>
          }
        }
      </section>

      @if (store.block(); as block) {
        @switch (block.type) {
          @case ('list') {
            <section class="flex items-center justify-between gap-2 border-t border-border pt-3">
              <span class="text-sm text-text-primary">Lista numerada</span>
              <app-toggle ariaLabel="Lista numerada" [checked]="!!block.ordered" (toggled)="setOrdered($event)" />
            </section>
          }
          @case ('image') {
            <section class="flex flex-col gap-2 border-t border-border pt-3">
              <label class="block">
                <span [class]="label">Qué muestra la imagen del bloque</span>
                <input type="text" [class]="field" [maxlength]="limits.image_alt" [value]="block.alt" (input)="setAlt(value($event))" />
              </label>
              <button type="button" [class]="secondary" (click)="blockMedia.emit()">
                <app-icon name="image" [size]="14" /> Cambiar la imagen del bloque
              </button>
            </section>
          }
          @case ('video') {
            <section class="border-t border-border pt-3">
              <button type="button" [class]="secondary" (click)="blockMedia.emit()">
                <app-icon name="video" [size]="14" /> Cambiar el video del bloque
              </button>
            </section>
          }
          @case ('button') {
            <section class="flex flex-col gap-2 border-t border-border pt-3">
              <label class="block">
                <span [class]="label">Al tocar el botón</span>
                <select [class]="field" data-testid="button-action" [value]="linking() ? 'link' : block.action" (change)="setAction(value($event))">
                  <option value="next" [selected]="block.action === 'next' && !linking()">Pasa a la siguiente diapositiva</option>
                  <option value="link" [selected]="block.action === 'link' || linking()">Abre una pantalla o una página</option>
                </select>
              </label>
              @if (block.action === 'link' || linking()) {
                <label class="block">
                  <span [class]="label">Enlace</span>
                  <input
                    type="text"
                    inputmode="url"
                    [class]="field"
                    placeholder="/admin/pos o https://…"
                    data-testid="button-href"
                    [maxlength]="limits.href"
                    [value]="block.href ?? ''"
                    [attr.aria-invalid]="badHref()"
                    (input)="setHref(value($event))"
                  />
                  <span class="mt-1 block text-xs" [class.text-error]="badHref()" [class.text-text-primary]="!badHref()">
                    {{ badHref() ? 'Escribe una pantalla de Vendix (/admin/…) o una página que empiece por https://. El enlace anterior se conserva.' : 'Una pantalla de Vendix (/admin/…) o una página https.' }}
                  </span>
                </label>
              }
            </section>
          }
        }
      }
    } @else {
      <p class="text-sm text-text-primary">Agrega una diapositiva para empezar.</p>
    }
  `,
  styles: `
    .tone { background: var(--color-surface); }
    .tone[data-tone='brand_dark'] { background: color-mix(in srgb, var(--color-secondary) 60%, black); }
    .tone[data-tone='brand'] { background: color-mix(in srgb, var(--color-primary) 52%, black); }
    .tone[data-tone='accent'] { background: var(--color-primary-100); }
  `,
})
export class LearningStylePanelComponent {
  protected readonly store = inject(LearningRouteEditorStore);
  protected readonly ai = inject(LEARNING_EDITOR_AI, { optional: true });
  /** Cambiar la imagen o el video de la diapositiva. */
  readonly media = output<void>();
  /** Cambiar la imagen o el video del bloque elegido. */
  readonly blockMedia = output<void>();

  protected readonly themes = LEARNING_THEMES;
  protected readonly themeLabels = THEME_LABELS;
  protected readonly limits = LEARNING_LIMITS;
  protected readonly label = LABEL_CLASS;
  protected readonly field = FIELD_CLASS;
  protected readonly value = valueOf;
  protected readonly secondary = SECONDARY_BUTTON;
  protected readonly danger = DANGER_BUTTON;

  /** El botón se está volviendo enlace y todavía no hay una dirección que se pueda guardar. */
  protected readonly linking = linkedSignal({ source: this.store.selectedBlockId, computation: () => false });
  protected readonly badHref = linkedSignal({ source: this.store.selectedBlockId, computation: () => false });

  protected setTheme(theme: LearningTheme): void {
    const slide = this.store.slide();
    if (slide) this.store.patchSlide(slide.key, { content: { ...slide.content, theme } });
  }

  protected setOrdered(ordered: boolean): void {
    const block = this.store.block();
    if (block?.type === 'list') this.store.updateBlock({ ...block, ordered });
  }

  protected setAlt(alt: string): void {
    const block = this.store.block();
    if (block?.type === 'image') this.store.updateBlock({ ...block, alt }, 'alt');
  }

  protected setAction(action: string): void {
    const block = this.store.block();
    if (block?.type !== 'button') return;
    this.badHref.set(false);
    this.linking.set(action === 'link');
    if (action === 'link') return;
    if (block.action === 'link')
      this.store.updateBlock({ id: block.id, type: 'button', label: block.label, action: 'next' });
  }

  /** Solo entra al documento un enlace que se puede abrir: uno a medias frenaría el guardado. */
  protected setHref(text: string): void {
    const block = this.store.block();
    if (block?.type !== 'button') return;
    const href = text.trim();
    if (!isLearningHref(href)) {
      this.badHref.set(true);
      return;
    }
    this.badHref.set(false);
    this.linking.set(false);
    this.store.updateBlock({ ...block, action: 'link', href }, 'href');
  }
}

/** «Voz»: lo que se dice, que también es el subtítulo, y el reproductor. */
@Component({
  selector: 'app-learning-voice-panel',
  standalone: true,
  imports: [IconComponent, LearningAudioBarComponent, NgComponentOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: PANEL_HOST,
  template: `
    @if (store.slide(); as slide) {
      <label class="block">
        <span [class]="label">Qué se dice en esta diapositiva</span>
        <textarea
          rows="10"
          [class]="field"
          data-testid="slide-script"
          placeholder="Escribe como si se lo contaras a la persona."
          [maxlength]="limits.script"
          [value]="slide.script"
          (input)="store.patchSlide(slide.key, { script: value($event) }, 'script')"
        ></textarea>
        <span class="mt-1 flex justify-between gap-2 text-xs text-text-primary">
          <span>También se muestra como subtítulo.</span>
          <span>{{ slide.script.length }}/{{ limits.script }}</span>
        </span>
      </label>
      <app-learning-audio-bar [audio]="store.audio()" />
      @if (ai?.voiceActions; as actions) {
        <ng-container [ngComponentOutlet]="actions" />
      }
      <p class="flex items-start gap-1.5 text-xs text-text-primary">
        <app-icon name="info" [size]="14" class="mt-px shrink-0" />
        La voz se guarda en la ruta: oírla no vuelve a generarla.
      </p>
    } @else {
      <p class="text-sm text-text-primary">Agrega una diapositiva para empezar.</p>
    }
  `,
})
export class LearningVoicePanelComponent {
  protected readonly store = inject(LearningRouteEditorStore);
  protected readonly ai = inject(LEARNING_EDITOR_AI, { optional: true });
  protected readonly limits = LEARNING_LIMITS;
  protected readonly label = LABEL_CLASS;
  protected readonly field = FIELD_CLASS;
  protected readonly value = valueOf;
}

/** «Examen»: opcional, de 3 a 5 preguntas de selección con explicación corta. */
@Component({
  selector: 'app-learning-exam-panel',
  standalone: true,
  imports: [IconComponent, ToggleComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: PANEL_HOST,
  template: `
    <div class="flex items-start justify-between gap-3">
      <div>
        <h3 class="text-sm font-semibold text-text-primary">Examen al final</h3>
        <p class="text-xs text-text-primary">Opcional para quien aprende: puede saltarlo o repetirlo, y no cambia su avance.</p>
      </div>
      <app-toggle ariaLabel="Examen al final" data-testid="exam-toggle" [checked]="exam().enabled" (toggled)="toggle($event)" />
    </div>
    @if (exam().enabled) {
      @for (question of exam().questions; track question.id; let index = $index) {
        <fieldset class="flex flex-col gap-2 rounded-xl border border-border p-3" [attr.data-testid]="'exam-question-' + index">
          <div class="flex items-center justify-between">
            <legend class="float-left text-xs font-bold text-text-primary">Pregunta {{ index + 1 }}</legend>
            <button type="button" [class]="iconButton" [attr.aria-label]="'Quitar la pregunta ' + (index + 1)" (click)="remove(question.id)">
              <app-icon name="trash-2" [size]="14" class="text-error" />
            </button>
          </div>
          <textarea
            rows="2"
            [class]="field"
            [maxlength]="limits.exam_text"
            placeholder="Escribe la pregunta"
            [attr.aria-label]="'Pregunta ' + (index + 1)"
            [value]="question.question"
            (input)="update(question, { question: value($event) }, 'question')"
          ></textarea>
          @for (option of question.options; track $index; let position = $index) {
            <div class="flex items-center gap-2">
              <input
                type="radio"
                class="radio h-4 w-4 shrink-0"
                [name]="'correcta-' + question.id"
                [checked]="question.correct === position"
                [attr.aria-label]="'La respuesta ' + (position + 1) + ' es la correcta'"
                (change)="update(question, { correct: position })"
              />
              <input
                type="text"
                [class]="field"
                [maxlength]="limits.exam_text"
                [placeholder]="'Respuesta ' + (position + 1)"
                [attr.aria-label]="'Respuesta ' + (position + 1)"
                [value]="option"
                (input)="setOption(question, position, value($event))"
              />
              @if (question.options.length > limits.exam_min_options) {
                <button type="button" [class]="iconButton" [attr.aria-label]="'Quitar la respuesta ' + (position + 1)" (click)="removeOption(question, position)">
                  <app-icon name="x" [size]="14" />
                </button>
              }
            </div>
          }
          <p class="text-xs text-text-primary">Marca el círculo de la respuesta correcta.</p>
          @if (question.options.length < limits.exam_max_options) {
            <button type="button" [class]="secondary" (click)="addOption(question)">
              <app-icon name="plus" [size]="14" /> Respuesta
            </button>
          }
          <input
            type="text"
            [class]="field"
            [maxlength]="limits.exam_text"
            placeholder="Explicación corta"
            [attr.aria-label]="'Explicación de la pregunta ' + (index + 1)"
            [value]="question.explanation"
            (input)="update(question, { explanation: value($event) }, 'explanation')"
          />
        </fieldset>
      }
      @if (exam().questions.length < limits.exam_max_questions) {
        <button type="button" [class]="secondary" data-testid="exam-add" (click)="add()">
          <app-icon name="plus" [size]="14" /> Pregunta
        </button>
      }
      <p class="text-xs text-text-primary">De {{ limits.exam_min_questions }} a {{ limits.exam_max_questions }} preguntas.</p>
    }
  `,
  styles: `
    .radio { accent-color: var(--color-primary); }
  `,
})
export class LearningExamPanelComponent {
  private readonly store = inject(LearningRouteEditorStore);
  protected readonly exam = computed(() => this.store.doc()?.exam ?? EMPTY_EXAM);
  protected readonly limits = LEARNING_LIMITS;
  protected readonly field = FIELD_CLASS;
  protected readonly iconButton = ICON_BUTTON_CLASS;
  protected readonly secondary = SECONDARY_BUTTON;
  protected readonly value = valueOf;

  protected toggle(enabled: boolean): void {
    this.store.patch({ exam: toggleExam(this.exam(), enabled) });
  }

  protected add(): void {
    this.setQuestions([...this.exam().questions, newExamQuestion()]);
  }

  protected remove(id: string): void {
    this.setQuestions(this.exam().questions.filter((question) => question.id !== id));
  }

  protected update(question: LearningExamQuestion, patch: Partial<LearningExamQuestion>, field?: string): void {
    this.setQuestions(
      this.exam().questions.map((item) => (item.id === question.id ? { ...item, ...patch } : item)),
      field && `exam:${question.id}:${field}`,
    );
  }

  protected setOption(question: LearningExamQuestion, index: number, text: string): void {
    const options = question.options.map((option, position) => (position === index ? text : option));
    this.update(question, { options }, `option-${index}`);
  }

  protected addOption(question: LearningExamQuestion): void {
    this.update(question, { options: [...question.options, ''] });
  }

  protected removeOption(question: LearningExamQuestion, index: number): void {
    this.update(question, removeExamOption(question, index));
  }

  private setQuestions(questions: LearningExamQuestion[], mergeKey?: string): void {
    this.store.patch({ exam: { ...this.exam(), questions } }, mergeKey);
  }
}

/** «Ruta»: nombre, resumen, portada y para quién es. */
@Component({
  selector: 'app-learning-route-panel',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: PANEL_HOST,
  template: `
    @if (store.doc(); as doc) {
      <label class="block">
        <span [class]="label">Nombre de la ruta</span>
        <input type="text" [class]="field" data-testid="route-title" [maxlength]="limits.title" [value]="doc.title" (input)="store.patch({ title: value($event) }, 'title')" />
      </label>
      <label class="block">
        <span [class]="label">Resumen</span>
        <textarea rows="2" [class]="field" placeholder="Qué va a aprender la persona, en una frase" [maxlength]="limits.summary" [value]="doc.summary" (input)="store.patch({ summary: value($event) }, 'summary')"></textarea>
      </label>
      <label class="block">
        <span [class]="label">Descripción (opcional)</span>
        <textarea rows="3" [class]="field" [maxlength]="limits.description" [value]="doc.description" (input)="store.patch({ description: value($event) }, 'description')"></textarea>
      </label>
      <section class="flex flex-col gap-2">
        <h3 [class]="label">Portada</h3>
        @if (coverUrl(); as url) {
          <img class="aspect-video w-full rounded-xl border border-border object-cover" [src]="url" alt="Portada de la ruta" />
        } @else {
          <p class="text-xs text-text-primary">Sin portada se usa la primera imagen de las diapositivas.</p>
        }
        <div class="flex flex-wrap gap-2">
          <button type="button" [class]="secondary" (click)="cover.emit()">
            <app-icon name="image" [size]="14" /> {{ doc.thumbnail_key ? 'Cambiar portada' : 'Agregar portada' }}
          </button>
          @if (doc.thumbnail_key) {
            <button type="button" [class]="danger" (click)="store.patch({ thumbnail_key: null })">
              <app-icon name="trash-2" [size]="14" /> Quitar
            </button>
          }
        </div>
      </section>
      <section>
        <h3 [class]="label">Industria</h3>
        <div class="flex flex-wrap gap-2" role="group" aria-label="Industria">
          @for (industry of industries; track industry.value) {
            <button type="button" [class]="doc.industries.includes(industry.value) ? chipOn : chipOff" [attr.aria-pressed]="doc.industries.includes(industry.value)" [attr.data-testid]="'industry-' + industry.value" (click)="toggleIndustry(industry.value)">
              {{ industry.label }}
            </button>
          }
        </div>
        <p class="mt-1 text-xs text-text-primary">Sin escoger ninguna, sirve para todas.</p>
      </section>
      <section>
        <h3 [class]="label">Rol</h3>
        <div class="flex flex-wrap gap-2" role="group" aria-label="Rol">
          @for (role of roles; track role.key) {
            <button type="button" [class]="doc.roles.includes(role.key) ? chipOn : chipOff" [attr.aria-pressed]="doc.roles.includes(role.key)" [attr.data-testid]="'role-' + role.key" (click)="toggleRole(role.key)">
              {{ role.label }}
            </button>
          }
        </div>
        <p class="mt-1 text-xs text-text-primary">Quien tenga este rol la ve primero.</p>
      </section>
    }
  `,
})
export class LearningRoutePanelComponent {
  protected readonly store = inject(LearningRouteEditorStore);
  readonly cover = output<void>();
  protected readonly industries = INDUSTRY_OPTIONS;
  protected readonly roles = LEARNING_ROLES;
  protected readonly limits = LEARNING_LIMITS;
  protected readonly label = LABEL_CLASS;
  protected readonly field = FIELD_CLASS;
  protected readonly secondary = SECONDARY_BUTTON;
  protected readonly danger = DANGER_BUTTON;
  protected readonly chipOn = CHIP_ON;
  protected readonly chipOff = CHIP_OFF;
  protected readonly value = valueOf;
  protected readonly coverUrl = computed(() => {
    const key = this.store.doc()?.thumbnail_key;
    return key ? (this.store.media().images.get(key) ?? null) : null;
  });

  protected toggleIndustry(industry: LearningIndustry): void {
    this.store.patch({ industries: toggled(this.store.doc()?.industries ?? [], industry) });
  }

  protected toggleRole(role: LearningRole): void {
    this.store.patch({ roles: toggled(this.store.doc()?.roles ?? [], role) });
  }
}

function toggled<T>(list: readonly T[], item: T): T[] {
  return list.includes(item) ? list.filter((other) => other !== item) : [...list, item];
}
