import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { LEARNING_EDITOR_AI, type LearningEditorAi } from '../../../../../shared/learning-routes/learning-editor-ai';
import { LearningRoutesAdminService } from '../../../../../shared/learning-routes/learning-routes-admin.service';
import type { LearningRouteDraft } from '../../../../../shared/learning-routes/learning-routes.contract';
import { VideoLibraryAdminService } from '../../video-library/services/video-library-admin.service';
import { EMPTY_EXAM } from '../state/learning-route-doc';
import { LearningRouteEditorPage } from './learning-route-editor.page';

@Component({ standalone: true, template: '<p data-testid="ai-piece">IA</p>' })
class AiPieceComponent {}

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
    duration_seconds: 0,
    updated_at: '2026-12-29T15:00:00.000Z',
    revision: 1,
    exam: EMPTY_EXAM,
    slides: [],
    ...patch,
  };
}

describe('LearningRouteEditorPage (QUI-1503)', () => {
  let fixture: ComponentFixture<LearningRouteEditorPage>;
  let api: jasmine.SpyObj<LearningRoutesAdminService>;

  async function open(ai?: LearningEditorAi): Promise<void> {
    api = jasmine.createSpyObj<LearningRoutesAdminService>('api', [
      'get',
      'saveDraft',
      'publish',
      'unpublish',
      'versions',
      'restore',
      'duplicate',
      'uploadImage',
    ]);
    api.get.and.returnValue(of(route()));
    api.saveDraft.and.callFake((_id, input) =>
      of(
        route({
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
        }),
      ),
    );
    api.publish.and.callFake(() =>
      of({ route: route({ status: 'published', published_version: 1, revision: 2 }), silenced_slides: [] }),
    );
    TestBed.configureTestingModule({
      imports: [LearningRouteEditorPage],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            paramMap: of(convertToParamMap({ id: '7' })),
            snapshot: { queryParamMap: convertToParamMap({ inicio: 'meseros' }) },
          },
        },
        { provide: LearningRoutesAdminService, useValue: api },
        { provide: VideoLibraryAdminService, useValue: {} },
        { provide: AuthFacade, useValue: { userId: signal(null) } },
        ...(ai ? [{ provide: LEARNING_EDITOR_AI, useValue: ai }] : []),
      ],
    });
    fixture = TestBed.createComponent(LearningRouteEditorPage);
    await settle();
  }

  async function settle(): Promise<void> {
    for (let turn = 0; turn < 3; turn++) await fixture.whenStable();
  }

  const byId = (id: string) =>
    (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const openPanel = async (id: string) => {
    byId(`template-editor-panel-${id}`)!.querySelector('button')!.click();
    await settle();
  };
  const publish = async () => {
    const button = Array.from<HTMLButtonElement>(fixture.nativeElement.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Publicar',
    )!;
    button.click();
    await settle();
  };

  it('una ruta nueva empieza con el diseño escogido en la galería', async () => {
    await open();
    expect(fixture.nativeElement.querySelectorAll('[data-testid="slide-strip"] > li').length).toBe(5);
    expect(byId('slide-blocks')?.textContent).toContain('Bienvenidos a la ruta de meseros');
  });

  it('sin las piezas de IA, ni el panel ni los botones aparecen', async () => {
    await open();
    expect(byId('template-editor-panel-ai')).toBeNull();
    expect(byId('ai-piece')).toBeNull();
    // Se guarda solo: no hay botón Guardar.
    expect(fixture.nativeElement.textContent).not.toContain('Guardar');
  });

  it('con las piezas de IA, el editor les da su lugar', async () => {
    await open({ panel: AiPieceComponent, voiceActions: AiPieceComponent });
    expect(byId('template-editor-panel-ai')).not.toBeNull();
    if (innerWidth >= 1280) expect(byId('palette-list')).toBeNull();
    expect(byId('audio-bar')?.querySelector('[data-testid="ai-piece"]')).not.toBeNull();
  });

  it('guarda lo pendiente antes de publicar y publica esa revisión', async () => {
    await open();
    await publish();
    byId('publish-confirm')!.querySelector('button')!.click();
    await settle();
    expect(api.saveDraft).toHaveBeenCalledTimes(1);
    expect(api.publish).toHaveBeenCalledOnceWith(7, 2, undefined);
  });

  it('un examen a medias no deja publicar y dice qué falta', async () => {
    await open();
    await openPanel('exam');
    byId('exam-toggle')!.querySelector('button')!.click();
    await settle();
    expect(byId('exam-question-2')).not.toBeNull();
    await publish();
    expect(byId('publish-issues')?.textContent).toContain('Examen, pregunta 1');
    expect(byId('publish-confirm')!.querySelector('button')!.disabled).toBeTrue();
  });

  it('si dejó de guardar, el encabezado lo dice aunque un panel tape el lienzo', async () => {
    await open();
    api.saveDraft.and.returnValue(throwError(() => new Error('sin conexión')));
    await publish();
    byId('publish-confirm')!.querySelector('button')!.click();
    await settle();
    expect(byId('save-problem')).not.toBeNull();
    const header = (fixture.nativeElement as HTMLElement).querySelector('app-sticky-header')!;
    const badge = header.textContent!.match(/Cambios sin guardar/g) ?? [];
    expect(badge.length).toBeGreaterThanOrEqual(2);
  });

  it('agrega un bloque desde la paleta y deshacer lo quita', async () => {
    await open();
    const blocks = () => fixture.nativeElement.querySelectorAll('[data-testid^="block-"].ls-block').length;
    const before = blocks();
    if (!byId('palette-list')) await openPanel('blocks');
    byId('palette-list')!.click();
    await settle();
    expect(blocks()).toBe(before + 1);
    byId('undo')!.click();
    await settle();
    expect(blocks()).toBe(before);
  });
});
