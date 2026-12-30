import { NgComponentOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import type { StickyHeaderActionButton } from '../../../../../shared/components/sticky-header/sticky-header.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { LEARNING_EDITOR_AI, LearningEditorContext } from '../../../../../shared/learning-routes/learning-editor-ai';
import { LearningRoutesAdminService } from '../../../../../shared/learning-routes/learning-routes-admin.service';
import type {
  LearningBlockType,
  LearningIssue,
  LearningVideo,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import type { TemplateCardAction } from '../../../store/settings/templates/shared/template-card.component';
import {
  TemplateEditorLayoutComponent,
  type TemplateEditorMobileView,
  type TemplateEditorSidePanel,
  type TemplateEditorStatus,
} from '../../../store/settings/templates/shared/template-editor-layout.component';
import { formatTemplateDate, isPhoneWidth } from '../../../store/settings/templates/shared/templates-ui';
import { warnOnUnload } from '../../../store/settings/templates/shared/unsaved-changes.guard';
import { LearningAudioBarComponent, stopLearningAudio } from '../components/learning-audio-bar.component';
import { ICON_BUTTON_CLASS } from '../components/learning-field';
import { LearningFormatBarComponent } from '../components/learning-format-bar.component';
import { LearningImageDialogComponent, type PickedImage } from '../components/learning-image-dialog.component';
import {
  LearningBlocksPanelComponent,
  LearningExamPanelComponent,
  LearningRoutePanelComponent,
  LearningStylePanelComponent,
  LearningVoicePanelComponent,
} from '../components/learning-panels.component';
import { LearningPublishDialogComponent } from '../components/learning-publish-dialog.component';
import { LearningRouteGalleryComponent } from '../components/learning-route-gallery.component';
import { LearningRouteHistoryComponent } from '../components/learning-route-history.component';
import { LearningRoutePreviewComponent } from '../components/learning-route-preview.component';
import type { BlockChange } from '../components/learning-slide-block.component';
import { LearningSlideCanvasComponent } from '../components/learning-slide-canvas.component';
import { LearningSlideStripComponent } from '../components/learning-slide-strip.component';
import { LearningVideoPickerComponent } from '../components/learning-video-picker.component';
import {
  LEARNING_ROUTES_URL,
  imageBlock,
  newBlock,
  newTextSlide,
  newVideoSlide,
  videoBlock,
} from '../state/learning-route-doc';
import { LearningRouteEditorStore } from '../state/learning-route-editor.store';
import { findStarter } from '../state/learning-route-starters';

/** Para qué se está escogiendo una imagen o un video. */
type MediaTarget =
  | { for: 'slide' }
  | { for: 'block'; id: string }
  | { for: 'new-block'; index?: number }
  | { for: 'new-slide' }
  | { for: 'cover' };

/**
 * QUI-1503 · Editor de una ruta de aprendizaje, sobre el mismo marco del editor de
 * plantillas de correo: diapositivas, lienzo con edición directa y paneles.
 * Guarda solo; publicar es siempre decisión de una persona.
 */
@Component({
  selector: 'app-learning-route-editor-page',
  standalone: true,
  imports: [
    ButtonComponent,
    IconComponent,
    LearningAudioBarComponent,
    LearningBlocksPanelComponent,
    LearningExamPanelComponent,
    LearningFormatBarComponent,
    LearningImageDialogComponent,
    LearningPublishDialogComponent,
    LearningRouteGalleryComponent,
    LearningRouteHistoryComponent,
    LearningRoutePanelComponent,
    LearningRoutePreviewComponent,
    LearningSlideCanvasComponent,
    LearningSlideStripComponent,
    LearningStylePanelComponent,
    LearningVideoPickerComponent,
    LearningVoicePanelComponent,
    NgComponentOutlet,
    TemplateEditorLayoutComponent,
  ],
  providers: [
    LearningRouteEditorStore,
    { provide: LearningEditorContext, useExisting: LearningRouteEditorStore },
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:keydown)': 'onKeydown($event)' },
  template: `
    <app-template-editor-layout
      [title]="store.doc()?.title || 'Ruta de aprendizaje'"
      [subtitle]="saveLabel()"
      icon="book-open"
      [backRoute]="listUrl"
      [status]="status()"
      [showSave]="false"
      [singlePane]="true"
      [dockSide]="true"
      [loading]="store.loading()"
      [error]="store.loadError()"
      errorTitle="No pudimos abrir la ruta"
      [actions]="headerActions()"
      [menuActions]="menuActions()"
      [sidePanels]="panels"
      [sidePanel]="panel()"
      (sidePanelChange)="panel.set($event)"
      [keepSideMounted]="!!ai?.panel"
      [(mobileView)]="view"
      (actionClicked)="onAction($event)"
      (retry)="reload()"
    >
      <div templateEditorToolbar class="flex items-center gap-1" role="group" aria-label="Deshacer y rehacer">
        <button type="button" [class]="iconButton" aria-label="Deshacer" title="Deshacer (Ctrl+Z)" data-testid="undo" [disabled]="!store.canUndo()" (click)="store.undo()">
          <app-icon name="undo-2" [size]="16" />
        </button>
        <button type="button" [class]="iconButton" aria-label="Rehacer" title="Rehacer (Ctrl+Mayús+Z)" data-testid="redo" [disabled]="!store.canRedo()" (click)="store.redo()">
          <app-icon name="redo-2" [size]="16" />
        </button>
      </div>

      <div templateEditorMain class="flex flex-col gap-3">
        @if (store.localOffer(); as offer) {
          <div class="flex flex-col gap-2 rounded-xl border border-warning/25 bg-warning/10 px-3 py-2 text-sm text-text-primary sm:flex-row sm:items-center sm:justify-between" role="status" data-testid="local-offer">
            <span class="flex items-start gap-2">
              <app-icon name="history" [size]="16" class="mt-0.5 shrink-0 text-warning" />
              <span>
                Tienes cambios de esta ruta que no llegaron a guardarse ({{ date(offer.saved_at) }}).
                @if (store.offerOutdated()) {
                  <strong class="block font-semibold" data-testid="local-outdated">Después se guardó otra versión. Si los recuperas, la reemplazan completa en el borrador. Puedes volver con Deshacer mientras sigas aquí.</strong>
                }
              </span>
            </span>
            <span class="flex shrink-0 gap-2">
              <app-button size="sm" variant="outline" (clicked)="store.discardLocal()">Descartar</app-button>
              <app-button size="sm" variant="primary" data-testid="local-recover" (clicked)="store.recoverLocal()">Recuperar borrador</app-button>
            </span>
          </div>
        }
        @if (store.saveState() === 'error' || store.saveState() === 'conflict') {
          <div class="flex flex-col gap-2 rounded-xl border border-error/25 bg-error/10 px-3 py-2 text-sm text-text-primary sm:flex-row sm:items-center sm:justify-between" role="alert" data-testid="save-problem">
            <span class="flex items-start gap-2">
              <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-error" />
              @if (store.saveState() === 'conflict') {
                Otra persona guardó cambios en esta ruta. Abre la versión más reciente; lo tuyo queda en este equipo y podrás recuperarlo.
              } @else {
                No pudimos guardar. {{ store.saveError() }}
              }
            </span>
            @if (store.saveState() === 'conflict') {
              <app-button size="sm" variant="outline" data-testid="open-latest" (clicked)="reload()">Abrir la más reciente</app-button>
            } @else {
              <app-button size="sm" variant="outline" (clicked)="store.save()">Reintentar</app-button>
            }
          </div>
        }

        <div class="grid grid-cols-1 items-start gap-3 md:gap-4 xl:grid-cols-[170px_minmax(0,1fr)]">
          <app-learning-slide-strip class="min-w-0" (addText)="addTextSlide()" (addVideo)="pickVideo({ for: 'new-slide' })" />
          <div class="flex min-w-0 flex-col gap-3">
            @if (store.slide(); as slide) {
              <app-learning-format-bar />
              <app-learning-slide-canvas
                mode="edit"
                [slide]="slide"
                [media]="store.media()"
                [device]="phone() ? 'mobile' : 'desktop'"
                [selectedBlockId]="store.selectedBlockId()"
                (blockSelected)="store.selectedBlockId.set($event)"
                (blockChanged)="onBlock($event)"
                (blockMoved)="store.moveBlock($event.from, $event.to)"
                (blockDropped)="addBlock($event.type, $event.index)"
                (mediaRequested)="pickSlideMedia()"
              />
              <app-learning-audio-bar [audio]="store.audio()">
                @if (ai?.voiceActions; as actions) {
                  <ng-container [ngComponentOutlet]="actions" />
                }
                <app-button size="sm" variant="ghost" (clicked)="panel.set('voice')">
                  <app-icon slot="icon" name="pencil" [size]="14" /> Guion
                </app-button>
              </app-learning-audio-bar>
            } @else {
              <div class="flex flex-col items-center gap-3 rounded-2xl border border-dashed border-border bg-surface px-4 py-16 text-center">
                <p class="text-sm text-text-primary">La ruta todavía no tiene diapositivas.</p>
                <app-button variant="outline" (clicked)="galleryOpen.set(true)">
                  <app-icon slot="icon" name="layout-template" [size]="16" /> Elegir un punto de partida
                </app-button>
              </div>
            }
          </div>
        </div>
      </div>

      <div templateEditorPreview class="mx-auto w-full max-w-5xl">
        @if (view() === 'preview') {
          <app-learning-route-preview />
        }
      </div>

      <div templateEditorSide class="h-full">
        @if (ai?.panel; as aiPanel) {
          <div class="h-full" [class.hidden]="panel() !== 'ai'">
            <ng-container [ngComponentOutlet]="aiPanel" />
          </div>
        }
        @switch (panel()) {
          @case ('blocks') {
            <app-learning-blocks-panel (add)="addBlock($event)" />
          }
          @case ('style') {
            <app-learning-style-panel (media)="pickSlideMedia()" (blockMedia)="pickBlockMedia()" />
          }
          @case ('voice') {
            <app-learning-voice-panel />
          }
          @case ('exam') {
            <app-learning-exam-panel />
          }
          @case ('route') {
            <app-learning-route-panel (cover)="pickImage({ for: 'cover' })" />
          }
        }
      </div>
    </app-template-editor-layout>

    <app-learning-image-dialog
      [(isOpen)]="imageOpen"
      [title]="target().for === 'cover' ? 'Portada de la ruta' : 'Imagen'"
      [withAlt]="target().for !== 'cover'"
      [initialAlt]="initialAlt()"
      (picked)="onImage($event)"
    />
    <app-learning-video-picker [(isOpen)]="videoOpen" (picked)="onVideo($event)" />
    <app-learning-route-gallery [(isOpen)]="galleryOpen" [creating]="false" (chosen)="useStarter($event.starter)" />
    <app-learning-publish-dialog [(isOpen)]="publishOpen" (publish)="publish($event)" (issueOpened)="goToIssue($event)" />
    @if (store.routeId(); as id) {
      <app-learning-route-history [(isOpen)]="historyOpen" [routeId]="id" [busy]="store.busy()" (restore)="restore($event)" />
    }
  `,
})
export class LearningRouteEditorPage {
  protected readonly store = inject(LearningRouteEditorStore);
  protected readonly ai = inject(LEARNING_EDITOR_AI, { optional: true });
  private readonly api = inject(LearningRoutesAdminService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);

  protected readonly listUrl = LEARNING_ROUTES_URL;
  protected readonly iconButton = ICON_BUTTON_CLASS;
  protected readonly date = (value: string) => formatTemplateDate(value);

  protected readonly view = signal<TemplateEditorMobileView>('edit');
  /** «Con IA» primero, que es como empieza una ruta; en celular taparía el lienzo. */
  protected readonly panel = signal<string | null>(
    isPhoneWidth() ? null : this.ai?.panel ? 'ai' : 'blocks',
  );
  protected readonly phone = signal(false);
  protected readonly imageOpen = signal(false);
  protected readonly videoOpen = signal(false);
  protected readonly galleryOpen = signal(false);
  protected readonly publishOpen = signal(false);
  protected readonly historyOpen = signal(false);
  protected readonly target = signal<MediaTarget>({ for: 'slide' });
  private readonly duplicating = signal(false);
  private currentId = Number.NaN;

  protected readonly panels: TemplateEditorSidePanel[] = [
    ...(this.ai?.panel ? [{ id: 'ai', label: 'Con IA', icon: 'sparkles' }] : []),
    { id: 'blocks', label: 'Bloques', icon: 'layout' },
    { id: 'style', label: 'Estilo', icon: 'palette' },
    { id: 'voice', label: 'Voz', icon: 'volume-2' },
    { id: 'exam', label: 'Examen', icon: 'list-checks' },
    { id: 'route', label: 'Ruta', icon: 'settings' },
  ];

  protected readonly status = computed<TemplateEditorStatus>(() => {
    // Con un panel abierto en celular, el aviso del lienzo queda tapado.
    const saving = this.store.saveState();
    if (saving === 'error' || saving === 'conflict') return { text: 'Cambios sin guardar', color: 'red' };
    const head = this.store.head();
    if (head?.status !== 'published') return { text: 'Borrador', color: 'gray' };
    return head.has_unpublished_changes || this.store.dirty()
      ? { text: 'Cambios sin publicar', color: 'yellow' }
      : { text: 'Publicada', color: 'green' };
  });

  protected readonly saveLabel = computed(() => {
    const state = this.store.saveState();
    if (state === 'error' || state === 'conflict') return 'Cambios sin guardar';
    if (state === 'saving' || this.store.dirty()) return 'Guardando…';
    return this.store.savedOnce() ? 'Borrador guardado' : 'El borrador se guarda solo';
  });

  protected readonly headerActions = computed<StickyHeaderActionButton[]>(() => {
    const unavailable = this.store.loading() || !!this.store.loadError();
    return [
      { id: 'history', label: 'Historial', variant: 'outline', icon: 'history', disabled: unavailable },
      { id: 'publish', label: 'Publicar', variant: 'primary', icon: 'rocket', disabled: unavailable, loading: this.store.busy() },
    ];
  });

  protected readonly menuActions = computed<TemplateCardAction[]>(() =>
    this.store.doc()
      ? [
          { id: 'duplicate', label: 'Duplicar ruta', icon: 'copy' },
          { id: 'gallery', label: 'Cambiar el punto de partida', icon: 'layout-template' },
          ...(this.store.head()?.status === 'published'
            ? [{ id: 'unpublish', label: 'Despublicar', icon: 'eye-off', danger: true }]
            : []),
        ]
      : [],
  );

  protected readonly initialAlt = computed(() => {
    const target = this.target();
    const slide = this.store.slide();
    if (target.for === 'slide') return slide?.image_alt ?? '';
    if (target.for !== 'block') return '';
    const block = slide?.content.blocks.find((item) => item.id === target.id);
    return block?.type === 'image' ? block.alt : '';
  });

  constructor() {
    warnOnUnload(this.store.dirty);
    this.watchPhone();
    // La voz del lienzo no puede seguir sonando encima de la vista previa.
    effect(() => {
      if (this.view() !== 'edit') stopLearningAudio();
    });
    // «Duplicar» abre la copia en la misma página: se recarga con cada id distinto.
    this.route.paramMap.pipe(takeUntilDestroyed()).subscribe((params) => void this.open(Number(params.get('id'))));
  }

  /** Lo llama la guarda de salida. `false`: quedó una copia en este equipo. */
  async saveBeforeLeaving(): Promise<boolean> {
    if (await this.store.flush()) return true;
    this.store.keepLocal();
    return false;
  }

  private async open(id: number): Promise<void> {
    if (id === this.currentId) return;
    if (this.store.dirty()) await this.saveBeforeLeaving();
    this.currentId = id;
    if (!Number.isInteger(id) || id <= 0) {
      this.store.loadError.set('La dirección no corresponde a ninguna ruta.');
      this.store.loading.set(false);
      return;
    }
    await this.store.load(id);
    // Ruta recién creada desde la galería: el diseño elegido entra una sola vez.
    const starter = this.route.snapshot.queryParamMap.get('inicio');
    if (!starter || !this.store.doc()) return;
    if (!this.store.slides().length && !this.store.localOffer()) this.useStarter(starter);
    void this.router.navigate([], { relativeTo: this.route, queryParams: {}, replaceUrl: true });
  }

  protected reload(): Promise<void> {
    this.store.keepLocal();
    return this.store.load(this.currentId);
  }

  protected onAction(id: string): void {
    switch (id) {
      case 'publish':
        this.publishOpen.set(true);
        return;
      case 'history':
        this.historyOpen.set(true);
        return;
      case 'gallery':
        this.galleryOpen.set(true);
        return;
      case 'duplicate':
        void this.duplicate();
        return;
      case 'unpublish':
        void this.unpublish();
        return;
    }
  }

  /** Dentro de un campo manda el «Deshacer» del campo; en el lienzo, el del editor. */
  protected onKeydown(event: KeyboardEvent): void {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || this.view() !== 'edit') return;
    const key = event.key.toLowerCase();
    if (key !== 'z' && key !== 'y') return;
    const target = event.target as HTMLElement | null;
    if (target?.closest?.('input, textarea, select, [role="dialog"]')) return;
    event.preventDefault();
    if (key === 'y' || event.shiftKey) this.store.redo();
    else this.store.undo();
  }

  // ── Diapositivas y bloques ──

  protected addTextSlide(): void {
    this.store.addSlide(newTextSlide());
  }

  protected addBlock(type: LearningBlockType, index?: number): void {
    if (type === 'image') this.pickImage({ for: 'new-block', index });
    else if (type === 'video') this.pickVideo({ for: 'new-block', index });
    else this.store.insertBlock(newBlock(type), index);
    // En celular el panel tapa el lienzo: se cierra para ver lo que se agregó.
    if (isPhoneWidth()) this.panel.set(null);
  }

  protected onBlock(change: BlockChange): void {
    this.store.updateBlock(change.block, change.field);
  }

  protected useStarter(id: string): void {
    const starter = findStarter(id);
    if (!starter) return;
    const { summary, industries, roles, slides } = starter.build();
    const doc = this.store.doc();
    this.galleryOpen.set(false);
    // El nombre es de la persona; industria y rol solo se llenan si no los ha escogido.
    this.store.patch({
      slides,
      summary: doc?.summary || summary,
      industries: doc?.industries.length ? doc.industries : industries,
      roles: doc?.roles.length ? doc.roles : roles,
    });
    this.store.select(slides[0].key);
  }

  // ── Imagen y video ──

  protected pickImage(target: MediaTarget): void {
    this.target.set(target);
    this.imageOpen.set(true);
  }

  protected pickVideo(target: MediaTarget): void {
    this.target.set(target);
    this.videoOpen.set(true);
  }

  protected pickSlideMedia(): void {
    if (this.store.slide()?.kind === 'video') this.pickVideo({ for: 'slide' });
    else this.pickImage({ for: 'slide' });
  }

  protected pickBlockMedia(): void {
    const block = this.store.block();
    if (block?.type === 'image') this.pickImage({ for: 'block', id: block.id });
    else if (block?.type === 'video') this.pickVideo({ for: 'block', id: block.id });
  }

  protected onImage(image: PickedImage): void {
    const target = this.target();
    const slide = this.store.slide();
    this.store.addImage(image.key, image.url);
    if (target.for === 'cover') this.store.patch({ thumbnail_key: image.key });
    else if (target.for === 'new-block') this.store.insertBlock(imageBlock(image.key, image.alt), target.index);
    else if (target.for === 'block')
      this.store.updateBlock({ id: target.id, type: 'image', image_key: image.key, alt: image.alt });
    else if (slide)
      this.store.patchSlide(slide.key, {
        image_key: image.key,
        image_alt: image.alt,
        // «Solo texto» no tiene dónde mostrarla.
        ...(slide.layout === 'text_only' && { layout: 'image_right' as const }),
      });
  }

  protected onVideo(video: LearningVideo): void {
    const target = this.target();
    const slide = this.store.slide();
    this.store.addVideo(video);
    if (target.for === 'new-slide') this.store.addSlide(newVideoSlide(video));
    else if (target.for === 'new-block') this.store.insertBlock(videoBlock(video.id), target.index);
    else if (target.for === 'block') this.store.updateBlock({ id: target.id, type: 'video', video_id: video.id });
    else if (slide) this.store.patchSlide(slide.key, { video_id: video.id });
  }

  // ── Publicar, historial y duplicar ──

  protected goToIssue(issue: LearningIssue): void {
    this.view.set('edit');
    if (issue.slide_key) {
      this.store.select(issue.slide_key);
      if (isPhoneWidth()) this.panel.set(null);
    } else if (issue.message.startsWith('Examen') || issue.message.startsWith('El examen')) this.panel.set('exam');
    else this.panel.set('route');
  }

  protected async publish(note: string): Promise<void> {
    await this.run(async (id, revision) => {
      const result = await firstValueFrom(this.api.publish(id, revision, note || undefined));
      this.store.adoptPublished(result.route);
      this.publishOpen.set(false);
      const silenced = result.silenced_slides.length;
      if (silenced)
        this.toast.warning(
          `Ruta publicada. ${silenced === 1 ? 'Una diapositiva salió' : `${silenced} diapositivas salieron`} sin voz porque el guion cambió.`,
        );
      else this.toast.success('Ruta publicada. Las tiendas ya la ven.');
    });
  }

  private async unpublish(): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Despublicar la ruta',
      message: 'Las tiendas dejan de verla. El borrador, el historial y el avance de las personas se conservan.',
      confirmText: 'Despublicar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    await this.run(async (id) => {
      this.store.adoptPublished(await firstValueFrom(this.api.unpublish(id)));
      this.toast.success('Ruta despublicada.');
    });
  }

  protected async restore(version: number): Promise<void> {
    await this.run(async (id, revision) => {
      this.store.adoptRestored(await firstValueFrom(this.api.restore(id, version, revision)));
      this.historyOpen.set(false);
      this.toast.success(`La versión ${version} quedó en el borrador.`);
    });
  }

  private async duplicate(): Promise<void> {
    if (this.duplicating()) return;
    this.duplicating.set(true);
    try {
      await this.run(async (id) => {
        const copy = await firstValueFrom(this.api.duplicate(id));
        this.toast.success('Ruta duplicada. Estás en la copia.');
        await this.router.navigate([LEARNING_ROUTES_URL, copy.id]);
      });
    } finally {
      this.duplicating.set(false);
    }
  }

  /** Con lo pendiente ya guardado; el error se dice y no cambia lo que hay en pantalla. */
  private async run(action: (id: number, revision: number) => Promise<void>): Promise<void> {
    if (this.store.busy()) return;
    try {
      const done = await this.store.exclusive(async (id, revision) => {
        await action(id, revision);
        return true;
      });
      if (!done) this.toast.error('Guarda los cambios antes de continuar. Revisa el aviso del editor.');
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  private watchPhone(): void {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const query = window.matchMedia('(max-width: 639.98px)');
    this.phone.set(query.matches);
    const onChange = (event: MediaQueryListEvent) => this.phone.set(event.matches);
    query.addEventListener('change', onChange);
    inject(DestroyRef).onDestroy(() => query.removeEventListener('change', onChange));
  }
}
