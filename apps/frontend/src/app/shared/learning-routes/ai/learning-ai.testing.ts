import { signal } from '@angular/core';
import { of } from 'rxjs';
import { LearningEditorContext } from '../learning-editor-ai';
import type {
  LearningAiProposal,
  LearningMediaJob,
  LearningMediaRequest,
  LearningRouteDraftInput,
  LearningSlideInput,
} from '../learning-routes.contract';

/** Datos de prueba de la IA de las rutas. Solo lo importan los `.spec.ts`. */
export const slideOf = (key: string, over: Partial<LearningSlideInput> = {}): LearningSlideInput => ({
  key,
  kind: 'text',
  title: `Diapositiva ${key}`,
  content: { version: 1, theme: 'brand_dark', blocks: [{ id: 't', type: 'title', text: `Título ${key}` }] },
  layout: 'image_right',
  effect: 'fade',
  advance: 'auto',
  image_key: null,
  image_alt: '',
  video_id: null,
  script: `Guion ${key}`,
  ...over,
});

export const draftOf = (
  slides: LearningSlideInput[],
  over: Partial<LearningRouteDraftInput> = {},
): LearningRouteDraftInput => ({
  revision: 1,
  title: 'Ruta',
  summary: '',
  description: '',
  thumbnail_key: null,
  industries: [],
  roles: [],
  slides,
  exam: { enabled: false, questions: [] },
  ...over,
});

export const proposalOf = (
  draft: LearningRouteDraftInput,
  changed_slides: string[],
  over: Partial<LearningAiProposal> = {},
): LearningAiProposal => ({
  message: 'Preparé una propuesta.',
  draft,
  changed_slides,
  video_ids: [],
  videos: [],
  duration_seconds: 540,
  image_prompts: [],
  ...over,
});

/** El editor de mentira: cuenta lo que la IA le pide. */
export class FakeEditor extends LearningEditorContext {
  readonly routeId = signal<number | null>(7);
  readonly draft = signal<LearningRouteDraftInput | null>(draftOf([slideOf('a'), slideOf('b')]));
  readonly selectedKey = signal<string | null>('a');
  readonly calls: string[] = [];
  readonly images: { slide: string; key: string }[] = [];
  /** Diapositivas cuya voz quedó vieja. */
  readonly outdated = new Set<string>();
  saves = true;

  applyDraft(draft: LearningRouteDraftInput): boolean {
    this.calls.push('apply');
    this.draft.set(draft);
    return true;
  }
  async flush(): Promise<boolean> {
    this.calls.push('flush');
    return this.saves;
  }
  async refreshMedia(): Promise<void> {
    this.calls.push('refreshMedia');
  }
  voiceOutdated(slideKey: string): boolean {
    return this.outdated.has(slideKey);
  }
  useSlideImage(slide: string, image: { key: string; url: string | null }): void {
    this.images.push({ slide, key: image.key });
    this.setSlide(slide, { image_key: image.key });
  }
  /** Lo que hace una persona en el editor. */
  setSlide(key: string, over: Partial<LearningSlideInput>): void {
    this.draft.update(
      (draft) =>
        draft && { ...draft, slides: draft.slides.map((s) => (s.key === key ? { ...s, ...over } : s)) },
    );
  }
}

/** El servidor de mentira: ninguna prueba llama a una IA. */
export class FakeAi {
  /** Lo que respondería la lista de voces e imágenes. */
  server: LearningMediaJob[] = [];
  readonly requested: LearningMediaRequest[][] = [];

  readonly propose = jasmine.createSpy('propose');
  readonly follow = jasmine.createSpy('follow');
  readonly releaseImage = jasmine.createSpy('releaseImage').and.callFake(() => of(null));
  readonly media = jasmine.createSpy('media').and.callFake(() => of(this.server));
  readonly requestMedia = jasmine
    .createSpy('requestMedia')
    .and.callFake((_id: number, items: LearningMediaRequest[]) => {
      this.requested.push(items);
      const jobs = items.map(
        (item): LearningMediaJob => ({ ...item, status: 'pending', error: null }),
      );
      const asked = new Set(jobs.map((job) => job.slide_key + job.kind));
      this.server = [...this.server.filter((job) => !asked.has(job.slide_key + job.kind)), ...jobs];
      return of(jobs);
    });

  finish(slide_key: string, kind: 'audio' | 'image', over: Partial<LearningMediaJob> = {}): void {
    this.server = this.server.map((job) =>
      job.slide_key === slide_key && job.kind === kind ? { ...job, status: 'ready', ...over } : job,
    );
  }
}

export const settle = async (): Promise<void> => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
};
