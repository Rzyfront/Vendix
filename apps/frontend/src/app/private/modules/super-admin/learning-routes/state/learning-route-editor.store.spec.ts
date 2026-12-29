import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { LearningRoutesAdminService } from '../../../../../shared/learning-routes/learning-routes-admin.service';
import type {
  LearningRouteDraft,
  LearningRouteDraftInput,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import { EMPTY_EXAM, newBlock, newTextSlide } from './learning-route-doc';
import { AUTOSAVE_MS, LOCAL_COPY_MS, LearningRouteEditorStore, MERGE_MS } from './learning-route-editor.store';
import { localDraftKey, readLocalDraft, writeLocalDraft } from './learning-route-local-draft';

const KEY = localDraftKey(5, 7)!;

function route(patch: Partial<LearningRouteDraft> = {}): LearningRouteDraft {
  return {
    id: 7,
    slug: 'ruta',
    title: 'Ruta de ejemplo',
    summary: '',
    description: '',
    thumbnail_key: null,
    thumbnail_url: null,
    status: 'draft',
    has_unpublished_changes: false,
    published_version: null,
    published_at: null,
    industries: [],
    roles: [],
    duration_seconds: 10,
    updated_at: '2026-12-29T15:00:00.000Z',
    revision: 1,
    exam: EMPTY_EXAM,
    slides: ['Uno', 'Dos'].map((title) => ({
      ...newTextSlide({ title, script: `Guion ${title}` }),
      image_url: null,
      video: null,
      audio_state: 'current' as const,
      audio_url: `https://archivos.test/${title}.mp3?f=1`,
      audio_seconds: 9,
      audio_voice: 'nova',
      duration_seconds: 9,
    })),
    ...patch,
  };
}

/** Lo que respondería el servidor al guardar. */
function echo(input: LearningRouteDraftInput, base: LearningRouteDraft): LearningRouteDraft {
  return {
    ...base,
    title: input.title,
    revision: input.revision + 1,
    slides: input.slides.map((slide) => ({
      ...slide,
      image_url: null,
      video: null,
      audio_state: 'none' as const,
      audio_url: null,
      audio_seconds: null,
      audio_voice: null,
      duration_seconds: 5,
    })),
  };
}

describe('LearningRouteEditorStore (QUI-1503)', () => {
  let api: jasmine.SpyObj<LearningRoutesAdminService>;
  let store: LearningRouteEditorStore;
  let base: LearningRouteDraft;

  beforeEach(async () => {
    localStorage.removeItem(KEY);
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-29T15:00:00Z'));
    base = route();
    api = jasmine.createSpyObj<LearningRoutesAdminService>('api', ['get', 'saveDraft']);
    api.get.and.callFake(() => of(base));
    api.saveDraft.and.callFake((_id, input) => of(echo(input, base)));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        LearningRouteEditorStore,
        { provide: LearningRoutesAdminService, useValue: api },
        { provide: AuthFacade, useValue: { userId: signal(5) } },
      ],
    });
    store = TestBed.inject(LearningRouteEditorStore);
    await store.load(7);
    TestBed.tick();
  });

  afterEach(() => {
    jasmine.clock().uninstall();
    localStorage.removeItem(KEY);
  });

  const titles = () => store.slides().map((slide) => slide.title);
  /** Corre los efectos, deja pasar el tiempo y espera las promesas del guardado. */
  async function pass(ms: number): Promise<void> {
    TestBed.tick();
    jasmine.clock().tick(ms);
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    TestBed.tick();
  }

  it('abre con la primera diapositiva elegida y sin nada por guardar', async () => {
    expect(store.selectedIndex()).toBe(0);
    expect(store.dirty()).toBeFalse();
    await pass(AUTOSAVE_MS * 2);
    expect(api.saveDraft).not.toHaveBeenCalled();
  });

  it('guarda solo, con la revisión que devolvió el guardado anterior', async () => {
    store.patch({ title: 'Otro nombre' });
    await pass(AUTOSAVE_MS);
    expect(api.saveDraft.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({ title: 'Otro nombre', revision: 1 }));
    expect(store.dirty()).toBeFalse();
    store.patch({ title: 'Y otro' });
    await pass(AUTOSAVE_MS);
    expect(api.saveDraft.calls.mostRecent().args[1].revision).toBe(2);
  });

  it('un guardado a la vez; lo escrito mientras tanto sale después', async () => {
    const pending = new Subject<LearningRouteDraft>();
    api.saveDraft.and.returnValue(pending);
    store.patch({ title: 'Primero' });
    await pass(AUTOSAVE_MS);
    store.patch({ title: 'Segundo' });
    await pass(AUTOSAVE_MS);
    expect(api.saveDraft).toHaveBeenCalledTimes(1);
    api.saveDraft.and.callFake((_id, input) => of(echo(input, base)));
    pending.next(echo(api.saveDraft.calls.first().args[1], base));
    pending.complete();
    await pass(0);
    expect(store.doc()?.title).toBe('Segundo');
    await pass(AUTOSAVE_MS);
    expect(api.saveDraft.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({ title: 'Segundo', revision: 2 }));
  });

  it('ordena, duplica y quita; deshacer y rehacer recorren cada paso', () => {
    store.moveSlide(0, 1);
    expect(titles()).toEqual(['Dos', 'Uno']);
    store.duplicateSlide(store.slides()[0].key);
    expect(titles()).toEqual(['Dos', 'Dos', 'Uno']);
    expect(store.selectedIndex()).toBe(1);
    store.removeSlide(store.slides()[1].key);
    expect(titles()).toEqual(['Dos', 'Uno']);
    expect(store.slide()?.title).toBe('Uno');
    store.undo();
    store.undo();
    store.undo();
    expect(titles()).toEqual(['Uno', 'Dos']);
    expect(store.canUndo()).toBeFalse();
    expect(store.dirty()).toBeFalse();
    store.redo();
    expect(titles()).toEqual(['Dos', 'Uno']);
  });

  it('escribir seguido es un solo paso de deshacer; una pausa abre otro', () => {
    const key = store.slides()[0].key;
    for (const title of ['H', 'Ho', 'Hola']) store.patchSlide(key, { title }, 'title');
    jasmine.clock().tick(MERGE_MS + 1);
    store.patchSlide(key, { title: 'Hola a todos' }, 'title');
    store.undo();
    expect(titles()[0]).toBe('Hola');
    store.undo();
    expect(titles()[0]).toBe('Uno');
  });

  it('cambiar un guion desactualiza solo la voz de esa diapositiva', () => {
    const [one, two] = store.slides();
    store.patchSlide(one.key, { script: 'Otra cosa' }, 'script');
    expect(store.outdatedSlides().map((slide) => slide.key)).toEqual([one.key]);
    store.select(two.key);
    expect(store.audio()?.state).toBe('current');
  });

  it('si otra persona guardó, se detiene y lo escrito se puede recuperar', async () => {
    api.saveDraft.and.returnValue(throwError(() => ({ status: 409, error: { message: 'x' } })));
    store.patch({ title: 'Lo mío' });
    await pass(AUTOSAVE_MS);
    expect(store.saveState()).toBe('conflict');
    store.patch({ title: 'Lo mío, más' });
    await pass(AUTOSAVE_MS);
    expect(api.saveDraft).toHaveBeenCalledTimes(1);
    expect(readLocalDraft(KEY)?.doc.title).toBe('Lo mío, más');

    base = route({ title: 'Lo de la otra persona', revision: 9 });
    await store.load(7);
    expect(store.doc()?.title).toBe('Lo de la otra persona');
    api.saveDraft.and.callFake((_id, input) => of(echo(input, base)));
    store.recoverLocal();
    await pass(AUTOSAVE_MS);
    expect(api.saveDraft.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({ title: 'Lo mío, más', revision: 9 }));
    expect(readLocalDraft(KEY)).toBeNull();
  });

  it('un error de guardado no repite solo ni pierde lo escrito', async () => {
    api.saveDraft.and.returnValue(throwError(() => ({ status: 500 })));
    store.patch({ title: 'Sin conexión' });
    await pass(LOCAL_COPY_MS);
    expect(readLocalDraft(KEY)?.doc.title).toBe('Sin conexión');
    await pass(AUTOSAVE_MS * 5);
    expect(store.saveState()).toBe('error');
    expect(api.saveDraft).toHaveBeenCalledTimes(1);
    expect(await store.flush()).toBeFalse();
    api.saveDraft.and.callFake((_id, input) => of(echo(input, base)));
    expect(await store.flush()).toBeTrue();
    expect(store.saveState()).toBe('idle');
  });

  it('deshacer lo que no se pudo guardar quita el aviso', async () => {
    api.saveDraft.and.returnValue(throwError(() => ({ status: 500 })));
    store.patch({ title: 'Sin conexión' });
    await pass(AUTOSAVE_MS);
    expect(store.saveState()).toBe('error');
    store.undo();
    await pass(0);
    expect(store.dirty()).toBeFalse();
    expect(store.saveState()).toBe('idle');
  });

  it('lo deshecho antes de guardarse no se ofrece después', async () => {
    store.patch({ title: 'Me arrepentí' });
    await pass(LOCAL_COPY_MS);
    expect(readLocalDraft(KEY)?.doc.title).toBe('Me arrepentí');
    store.undo();
    await pass(LOCAL_COPY_MS);
    expect(readLocalDraft(KEY)).toBeNull();
    await store.load(7);
    expect(store.localOffer()).toBeNull();
  });

  it('avisa cuando la copia es de antes de la versión guardada', async () => {
    writeLocalDraft(KEY, { ...store.doc()!, title: 'Lo mío' }, 1);
    await store.load(7);
    expect(store.offerOutdated()).toBeFalse();
    base = route({ title: 'Lo de la otra persona', revision: 9 });
    await store.load(7);
    expect(store.localOffer()?.doc.title).toBe('Lo mío');
    expect(store.offerOutdated()).toBeTrue();
  });

  it('con la pestaña abierta más de un día, el enlace del video se renueva', async () => {
    const signed = (signature: string) => {
      const video = {
        id: 4,
        title: 'Video',
        video_url: `https://archivos.test/v.mp4?f=${signature}`,
        video_source: 'DIRECT_S3',
        external_id: null,
        duration_seconds: 60,
        thumbnail_url: null,
      };
      return route({
        slides: base.slides.map((slide) => ({ ...slide, kind: 'video' as const, video_id: 4, video })),
      });
    };
    base = signed('1');
    await store.load(7);
    base = signed('2');
    await store.refreshMedia();
    expect(store.media().videos.get(4)?.video_url).toContain('f=1');
    jasmine.clock().tick(25 * 60 * 60 * 1000);
    await store.refreshMedia();
    expect(store.media().videos.get(4)?.video_url).toContain('f=2');
  });

  it('la copia ofrecida no se pisa mientras la persona no decida', async () => {
    writeLocalDraft(KEY, { ...store.doc()!, title: 'De ayer' });
    await store.load(7);
    expect(store.localOffer()?.doc.title).toBe('De ayer');
    store.patch({ title: 'De hoy' });
    await pass(AUTOSAVE_MS);
    expect(readLocalDraft(KEY)?.doc.title).toBe('De ayer');
    store.discardLocal();
    expect(readLocalDraft(KEY)).toBeNull();
  });

  it('una copia igual a lo guardado no se ofrece', async () => {
    writeLocalDraft(KEY, store.doc()!);
    await store.load(7);
    expect(store.localOffer()).toBeNull();
    expect(readLocalDraft(KEY)).toBeNull();
  });

  it('publicar guarda antes y usa la revisión de ese guardado', async () => {
    store.patch({ title: 'Lista' });
    const run = jasmine.createSpy('run').and.resolveTo('ok');
    expect(await store.exclusive(run)).toBe('ok');
    expect(run).toHaveBeenCalledOnceWith(7, 2);
    expect(store.busy()).toBeFalse();
  });

  it('un segundo toque mientras se guarda no repite la operación', async () => {
    const pending = new Subject<LearningRouteDraft>();
    api.saveDraft.and.returnValue(pending);
    store.patch({ title: 'Lista' });
    const run = jasmine.createSpy('run').and.resolveTo('ok');
    const first = store.exclusive(run);
    expect(store.busy()).toBeTrue();
    expect(await store.exclusive(run)).toBeNull();
    pending.next(echo(api.saveDraft.calls.first().args[1], base));
    pending.complete();
    expect(await first).toBe('ok');
    expect(run).toHaveBeenCalledTimes(1);
    expect(store.busy()).toBeFalse();
  });

  it('sin poder guardar, no publica', async () => {
    api.saveDraft.and.returnValue(throwError(() => ({ status: 500 })));
    store.patch({ title: 'Lista' });
    const run = jasmine.createSpy('run');
    expect(await store.exclusive(run)).toBeNull();
    expect(run).not.toHaveBeenCalled();
    expect(store.busy()).toBeFalse();
  });

  it('una versión restaurada queda guardada y se puede deshacer', async () => {
    store.adoptRestored(route({ title: 'Versión 1', revision: 4 }));
    expect(store.doc()?.title).toBe('Versión 1');
    expect(store.dirty()).toBeFalse();
    store.undo();
    expect(store.doc()?.title).toBe('Ruta de ejemplo');
    await pass(AUTOSAVE_MS);
    expect(api.saveDraft.calls.mostRecent().args[1].revision).toBe(4);
  });

  it('una propuesta de IA entra como un paso y no cambia la revisión', () => {
    const draft = store.draft()!;
    expect(store.applyDraft({ ...draft, revision: 99, title: 'Propuesta', slides: [] })).toBeTrue();
    expect(store.draft()?.revision).toBe(1);
    expect(store.selectedKey()).toBeNull();
    store.undo();
    expect(store.slides().length).toBe(2);
  });

  it('respeta el máximo de bloques', () => {
    while (store.insertBlock(newBlock('text')));
    expect(store.slide()?.content.blocks.length).toBe(20);
  });
});
