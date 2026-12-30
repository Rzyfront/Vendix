import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { LearningEditorContext } from '../../../../../shared/learning-routes/learning-editor-ai';
import { LearningRoutesAdminService } from '../../../../../shared/learning-routes/learning-routes-admin.service';
import {
  LEARNING_LIMITS,
  learningPublishIssues,
  type LearningBlock,
  type LearningRouteDraft,
  type LearningRouteDraftInput,
  type LearningSlideInput,
  type LearningVideo,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import {
  EMPTY_MEDIA,
  docVideoIds,
  duplicateBlock,
  duplicateSlide,
  insertAt,
  mergeMedia,
  moveItem,
  slideAudio,
  splitDraft,
  type RouteDoc,
  type RouteMedia,
  type SlideAudio,
} from './learning-route-doc';
import {
  clearLocalDraft,
  localDraftKey,
  readLocalDraft,
  sameDoc,
  writeLocalDraft,
  type LocalRouteDraft,
} from './learning-route-local-draft';

export const AUTOSAVE_MS = 1200;
export const LOCAL_COPY_MS = 300;
/** Escribir seguido en el mismo campo es un solo paso de «Deshacer». */
export const MERGE_MS = 1000;
const HISTORY_LIMIT = 100;
const LINKS_MS = 12 * 60 * 60 * 1000;

/** `conflict`: otra persona guardó; no se vuelve a guardar hasta abrir la versión nueva. */
export type SaveState = 'idle' | 'saving' | 'error' | 'conflict';

type RouteHead = Pick<
  LearningRouteDraft,
  'id' | 'slug' | 'status' | 'has_unpublished_changes' | 'published_version' | 'published_at'
>;

/**
 * Estado del editor de una ruta (QUI-1503): documento, historia y autoguardado.
 * Vive con la página. Un guardado a la vez, con la `revision` que devolvió el anterior.
 */
@Injectable()
export class LearningRouteEditorStore extends LearningEditorContext {
  private readonly api = inject(LearningRoutesAdminService);
  private readonly auth = inject(AuthFacade);

  readonly loading = signal(true);
  readonly loadError = signal<string | null>(null);
  readonly head = signal<RouteHead | null>(null);
  readonly doc = signal<RouteDoc | null>(null);
  readonly media = signal<RouteMedia>(EMPTY_MEDIA);
  readonly selectedKey = signal<string | null>(null);
  readonly selectedBlockId = signal<string | null>(null);
  readonly saveState = signal<SaveState>('idle');
  readonly saveError = signal('');
  readonly savedOnce = signal(false);
  readonly localOffer = signal<LocalRouteDraft | null>(null);

  private readonly savedDoc = signal<RouteDoc | null>(null);
  private readonly revision = signal(0);
  /** Hay una operación en marcha, contando el guardado que hace antes. */
  private readonly operating = signal(false);
  /** Publicar y restaurar usan la revisión guardada: mientras tanto no se guarda. */
  private readonly held = signal(false);
  private readonly past = signal<readonly RouteDoc[]>([]);
  private readonly future = signal<readonly RouteDoc[]>([]);
  private lastMerge: { key: string; at: number } | null = null;
  private inFlight: Promise<boolean> | null = null;
  private linksAt = 0;
  private destroyed = false;

  readonly routeId = computed(() => this.head()?.id ?? null);
  readonly busy = this.operating.asReadonly();
  readonly dirty = computed(() => this.doc() !== this.savedDoc());
  readonly canUndo = computed(() => this.past().length > 0);
  readonly canRedo = computed(() => this.future().length > 0);
  readonly slides = computed(() => this.doc()?.slides ?? []);
  readonly selectedIndex = computed(() =>
    this.slides().findIndex((slide) => slide.key === this.selectedKey()),
  );
  readonly slide = computed<LearningSlideInput | null>(() => this.slides()[this.selectedIndex()] ?? null);
  readonly block = computed<LearningBlock | null>(
    () => this.slide()?.content.blocks.find((block) => block.id === this.selectedBlockId()) ?? null,
  );
  /** La copia ofrecida es de antes de la versión que está guardada ahora. */
  readonly offerOutdated = computed(() => (this.localOffer()?.revision ?? Infinity) < this.revision());
  readonly audio = computed<SlideAudio | null>(() => {
    const slide = this.slide();
    return slide ? slideAudio(slide, this.media().audio) : null;
  });
  readonly draft = computed<LearningRouteDraftInput | null>(() => {
    const doc = this.doc();
    return doc && { ...doc, revision: this.revision() };
  });
  readonly issues = computed(() => {
    const doc = this.doc();
    return doc ? learningPublishIssues(doc, new Set(this.media().videos.keys())) : [];
  });
  /** Saldrían sin voz si se publica ahora. */
  readonly outdatedSlides = computed(() =>
    this.slides().filter((slide) => slideAudio(slide, this.media().audio).state === 'outdated'),
  );

  voiceOutdated(slideKey: string): boolean {
    return this.outdatedSlides().some((slide) => slide.key === slideKey);
  }

  constructor() {
    super();
    inject(DestroyRef).onDestroy(() => (this.destroyed = true));
    effect((onCleanup) => {
      const doc = this.doc();
      const key = this.localKey();
      // La copia ofrecida no se pisa hasta que la persona decida qué hacer con ella.
      if (!doc || !key || this.localOffer()) return;
      if (!this.dirty()) {
        // Guardado o deshecho: ya no hay nada que recuperar.
        clearLocalDraft(key);
        return;
      }
      const timer = setTimeout(() => writeLocalDraft(key, doc, this.revision()), LOCAL_COPY_MS);
      onCleanup(() => clearTimeout(timer));
    });
    effect(() => {
      // Se deshizo lo que no se pudo guardar: el aviso ya no aplica.
      if (this.saveState() === 'error' && !this.dirty()) this.saveState.set('idle');
    });
    effect((onCleanup) => {
      // Lee `savedDoc` y no `dirty`: al terminar un guardado con más cambios escritos,
      // `dirty` sigue en `true` y el efecto no volvería a programar el siguiente.
      const doc = this.doc();
      if (!doc || doc === this.savedDoc() || this.held()) return;
      if (untracked(this.saveState) === 'conflict') return;
      const timer = setTimeout(() => void this.save(), AUTOSAVE_MS);
      onCleanup(() => clearTimeout(timer));
    });
  }

  // ── Carga ──

  async load(id: number): Promise<void> {
    this.loading.set(true);
    this.loadError.set(null);
    try {
      const route = await firstValueFrom(this.api.get(id));
      this.open(route);
    } catch (error) {
      this.loadError.set(parseApiError(error).userMessage);
    } finally {
      this.loading.set(false);
    }
  }

  /** Reemplaza todo lo que hay en pantalla y empieza una historia nueva. */
  private open(route: LearningRouteDraft): void {
    const { doc, media } = splitDraft(route);
    this.adoptHead(route);
    this.media.set(media);
    this.linksAt = Date.now();
    this.doc.set(doc);
    this.savedDoc.set(doc);
    this.past.set([]);
    this.future.set([]);
    this.lastMerge = null;
    this.saveState.set('idle');
    this.savedOnce.set(false);
    this.selectedBlockId.set(null);
    this.keepSelection();
    const key = this.localKey();
    const local = key ? readLocalDraft(key) : null;
    if (key && local && sameDoc(local.doc, doc)) clearLocalDraft(key);
    this.localOffer.set(local && !sameDoc(local.doc, doc) ? local : null);
  }

  private adoptHead(route: LearningRouteDraft): void {
    const { id, slug, status, has_unpublished_changes, published_version, published_at } = route;
    this.head.set({ id, slug, status, has_unpublished_changes, published_version, published_at });
    this.revision.set(route.revision);
  }

  /** Los enlaces duran 24 horas: con la pestaña abierta mucho tiempo se cambian por los nuevos. */
  private adoptMedia(route: LearningRouteDraft): void {
    const { doc, media } = splitDraft(route);
    const now = Date.now();
    const stale = now - this.linksAt > LINKS_MS;
    if (stale) this.linksAt = now;
    this.media.update((current) => mergeMedia(stale ? withoutLinks(current) : current, media, docVideoIds(doc)));
  }

  async refreshMedia(): Promise<void> {
    const id = this.routeId();
    if (id === null) return;
    try {
      const route = await firstValueFrom(this.api.get(id));
      if (this.routeId() === id) this.adoptMedia(route);
    } catch {
      // Lo que hay en pantalla sigue sirviendo; el próximo guardado lo actualiza.
    }
  }

  addImage(key: string, url: string | null): void {
    if (!url) return;
    this.media.update((media) => ({ ...media, images: new Map([...media.images, [key, url]]) }));
  }

  addVideo(video: LearningVideo): void {
    this.media.update((media) => ({ ...media, videos: new Map([...media.videos, [video.id, video]]) }));
  }

  // ── Edición ──

  /** `mergeKey`: campo que se está escribiendo; junta teclas seguidas en un paso. */
  commit(next: RouteDoc, mergeKey?: string): void {
    const current = this.doc();
    if (!current || next === current) return;
    const now = Date.now();
    const merge = !!mergeKey && this.lastMerge?.key === mergeKey && now - this.lastMerge.at < MERGE_MS;
    if (!merge) this.past.update((past) => [...past, current].slice(-HISTORY_LIMIT));
    this.lastMerge = mergeKey ? { key: mergeKey, at: now } : null;
    this.future.set([]);
    this.doc.set(next);
    this.keepSelection();
  }

  patch(patch: Partial<RouteDoc>, mergeKey?: string): void {
    const doc = this.doc();
    if (doc) this.commit({ ...doc, ...patch }, mergeKey);
  }

  undo(): void {
    this.travel(this.past, this.future);
  }

  redo(): void {
    this.travel(this.future, this.past);
  }

  private travel(from: typeof this.past, to: typeof this.past): void {
    const current = this.doc();
    const target = from().at(-1);
    if (!current || !target) return;
    from.update((list) => list.slice(0, -1));
    to.update((list) => [...list, current]);
    this.lastMerge = null;
    this.doc.set(target);
    this.keepSelection();
  }

  /** Si la diapositiva elegida ya no está, queda la que ocupa su lugar. */
  private keepSelection(): void {
    const slides = this.slides();
    if (!slides.some((slide) => slide.key === this.selectedKey())) {
      this.selectedKey.set(slides[Math.min(this.lastIndex, slides.length - 1)]?.key ?? null);
      this.selectedBlockId.set(null);
    }
    this.lastIndex = Math.max(0, this.selectedIndex());
  }
  private lastIndex = 0;

  select(key: string): void {
    if (key === this.selectedKey()) return;
    this.selectedKey.set(key);
    this.selectedBlockId.set(null);
    this.lastIndex = Math.max(0, this.selectedIndex());
  }

  patchSlide(key: string, patch: Partial<LearningSlideInput>, mergeField?: string): void {
    const slides = this.slides();
    if (!slides.some((slide) => slide.key === key)) return;
    this.patch(
      { slides: slides.map((slide) => (slide.key === key ? { ...slide, ...patch } : slide)) },
      mergeField && `${key}:${mergeField}`,
    );
  }

  /** Agrega después de la elegida. `false` si la ruta ya está llena. */
  addSlide(slide: LearningSlideInput): boolean {
    const slides = this.slides();
    if (slides.length >= LEARNING_LIMITS.slides) return false;
    this.patch({ slides: insertAt(slides, this.selectedIndex() + 1, slide) });
    this.select(slide.key);
    return true;
  }

  duplicateSlide(key: string): boolean {
    const source = this.slides().find((slide) => slide.key === key);
    if (!source) return false;
    this.select(key);
    return this.addSlide(duplicateSlide(source));
  }

  removeSlide(key: string): void {
    this.patch({ slides: this.slides().filter((slide) => slide.key !== key) });
  }

  moveSlide(from: number, to: number): void {
    if (from !== to) this.patch({ slides: moveItem(this.slides(), from, to) });
  }

  setBlocks(blocks: LearningBlock[], mergeField?: string): void {
    const slide = this.slide();
    if (slide) this.patchSlide(slide.key, { content: { ...slide.content, blocks } }, mergeField);
  }

  updateBlock(block: LearningBlock, mergeField?: string): void {
    const slide = this.slide();
    if (!slide) return;
    this.setBlocks(
      slide.content.blocks.map((item) => (item.id === block.id ? block : item)),
      mergeField && `${block.id}:${mergeField}`,
    );
  }

  /** Sin `index`, después del bloque elegido o al final. `false` si no cabe. */
  insertBlock(block: LearningBlock, index?: number): boolean {
    const blocks = this.slide()?.content.blocks;
    if (!blocks || blocks.length >= LEARNING_LIMITS.blocks) return false;
    const selected = blocks.findIndex((item) => item.id === this.selectedBlockId());
    this.setBlocks(insertAt(blocks, index ?? (selected < 0 ? blocks.length : selected + 1), block));
    this.selectedBlockId.set(block.id);
    return true;
  }

  duplicateBlock(): boolean {
    const block = this.block();
    return !!block && this.insertBlock(duplicateBlock(block));
  }

  removeBlock(): void {
    const id = this.selectedBlockId();
    const blocks = this.slide()?.content.blocks;
    if (!id || !blocks) return;
    this.setBlocks(blocks.filter((block) => block.id !== id));
    this.selectedBlockId.set(null);
  }

  moveBlock(from: number, to: number): void {
    const blocks = this.slide()?.content.blocks;
    if (blocks && from !== to && to >= 0 && to < blocks.length) this.setBlocks(moveItem(blocks, from, to));
  }

  // ── Para las piezas de IA ──

  applyDraft(draft: LearningRouteDraftInput): boolean {
    if (!this.doc() || this.saveState() === 'conflict') return false;
    const { revision: _revision, ...doc } = draft;
    this.commit(doc);
    return true;
  }

  useSlideImage(slideKey: string, image: { key: string; url: string | null; alt?: string }): void {
    const slide = this.slides().find((item) => item.key === slideKey);
    if (!slide) return;
    this.addImage(image.key, image.url);
    this.patchSlide(slideKey, { image_key: image.key, image_alt: image.alt ?? slide.image_alt });
  }

  // ── Guardado ──

  /** Guarda lo que hay ahora. Con uno en curso, devuelve ese. */
  save(): Promise<boolean> {
    if (this.inFlight) return this.inFlight;
    const doc = this.doc();
    const id = this.routeId();
    if (!doc || id === null || this.held() || this.destroyed) return Promise.resolve(false);
    if (this.saveState() === 'conflict') return Promise.resolve(false);
    if (doc === this.savedDoc()) return Promise.resolve(true);
    this.saveState.set('saving');
    this.inFlight = this.send(id, doc).finally(() => (this.inFlight = null));
    return this.inFlight;
  }

  private async send(id: number, doc: RouteDoc): Promise<boolean> {
    try {
      const route = await firstValueFrom(this.api.saveDraft(id, { ...doc, revision: this.revision() }));
      if (this.routeId() !== id) return true;
      this.adoptHead(route);
      this.adoptMedia(route);
      this.savedDoc.set(doc);
      this.saveState.set('idle');
      this.savedOnce.set(true);
      if (!this.dirty()) this.dropLocal();
      return true;
    } catch (error) {
      const parsed = parseApiError(error);
      this.saveError.set(parsed.userMessage);
      this.saveState.set(isConflict(error) ? 'conflict' : 'error');
      return false;
    }
  }

  /** Guarda todo lo pendiente, también lo que se escriba mientras tanto. */
  async flush(): Promise<boolean> {
    if (this.inFlight) await this.inFlight;
    while (this.dirty()) {
      if (!(await this.save())) return false;
    }
    return true;
  }

  /**
   * Publicar, despublicar o restaurar: guarda antes y frena el autoguardado, para
   * que la revisión no cambie a mitad de camino. Lanza el error de la operación.
   */
  async exclusive<T>(run: (id: number, revision: number) => Promise<T>): Promise<T | null> {
    const id = this.routeId();
    if (id === null || this.operating()) return null;
    // Desde el primer toque: un segundo toque mientras se guarda no repite la operación.
    this.operating.set(true);
    try {
      if (!(await this.flush())) return null;
      this.held.set(true);
      return await run(id, this.revision());
    } catch (error) {
      if (isConflict(error)) {
        this.saveError.set(parseApiError(error).userMessage);
        this.saveState.set('conflict');
      }
      throw error;
    } finally {
      this.held.set(false);
      this.operating.set(false);
    }
  }

  /** Después de publicar o despublicar: el documento no cambió. */
  adoptPublished(route: LearningRouteDraft): void {
    this.adoptHead(route);
    this.adoptMedia(route);
  }

  /** Una versión restaurada queda guardada y se puede deshacer. */
  adoptRestored(route: LearningRouteDraft): void {
    const { doc } = splitDraft(route);
    this.adoptHead(route);
    this.adoptMedia(route);
    this.commit(doc);
    this.savedDoc.set(doc);
    this.dropLocal();
  }

  // ── Copia en este equipo ──

  recoverLocal(): void {
    const offer = this.localOffer();
    if (!offer) return;
    this.localOffer.set(null);
    this.commit(offer.doc);
  }

  discardLocal(): void {
    const offer = this.localOffer();
    const key = this.localKey();
    this.localOffer.set(null);
    // Si ya se siguió editando, la copia guardada es la de ahora y se queda.
    if (offer && key && readLocalDraft(key)?.saved_at === offer.saved_at) clearLocalDraft(key);
  }

  private dropLocal(): void {
    const key = this.localKey();
    if (key && !this.localOffer()) clearLocalDraft(key);
  }

  /** Al salir con un guardado fallido: que lo último escrito quede en este equipo. */
  keepLocal(): void {
    const doc = this.doc();
    const key = this.localKey();
    if (doc && key && this.dirty()) writeLocalDraft(key, doc, this.revision());
  }

  private localKey(): string | null {
    const id = this.routeId();
    return id === null ? null : localDraftKey(this.auth.userId(), id);
  }
}

/** Sin enlaces viejos con los que comparar, `mergeMedia` toma los recién firmados. */
function withoutLinks(media: RouteMedia): RouteMedia {
  return {
    images: new Map(),
    // El video se queda aunque la respuesta no lo traiga: sin él contaría como no publicado.
    videos: new Map([...media.videos].map(([id, video]) => [id, { ...video, video_url: '', thumbnail_url: null }])),
    audio: new Map([...media.audio].map(([key, voice]) => [key, { ...voice, url: null }])),
  };
}

function isConflict(error: unknown): boolean {
  return (error as { status?: number } | null)?.status === 409;
}
