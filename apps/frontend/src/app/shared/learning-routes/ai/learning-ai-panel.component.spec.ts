import { provideZonelessChangeDetection, type Type } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { of } from 'rxjs';
import { LearningEditorContext } from '../learning-editor-ai';
import { LEARNING_AI_PARTS } from './learning-ai-parts';
import { LearningAiService } from './learning-ai.service';
import { FakeAi, FakeEditor, draftOf, proposalOf, settle, slideOf } from './learning-ai.testing';

describe('Piezas de IA del editor de rutas (QUI-1503)', () => {
  let editor: FakeEditor;
  let api: FakeAi;

  beforeEach(() => {
    editor = new FakeEditor();
    api = new FakeAi();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: LearningEditorContext, useValue: editor },
        { provide: LearningAiService, useValue: api },
      ],
    });
  });

  const open = async (part: Type<unknown> | undefined) => {
    const fixture = TestBed.createComponent(part!);
    await stable(fixture);
    return fixture;
  };
  const stable = async (fixture: ComponentFixture<unknown>) => {
    await fixture.whenStable();
    await settle();
    await fixture.whenStable();
  };
  const find = (fixture: ComponentFixture<unknown>, id: string) =>
    (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const click = async (fixture: ComponentFixture<unknown>, id: string) => {
    const host = find(fixture, id)!;
    (host.querySelector('button') ?? host).click();
    await stable(fixture);
  };
  const write = async (fixture: ComponentFixture<unknown>, id: string, value: string) => {
    const field = find(fixture, id) as HTMLTextAreaElement;
    field.value = value;
    field.dispatchEvent(new Event('input'));
    await stable(fixture);
  };

  it('pide la ruta, muestra lo que preparó y solo cambia el editor al aplicar', async () => {
    const draft = draftOf([slideOf('c'), slideOf('d', { kind: 'video', video_id: 10 })], {
      industries: ['restaurant'],
      roles: ['waiter'],
      exam: {
        enabled: true,
        questions: [1, 2, 3].map((n) => ({ id: `q${n}`, question: '¿?', options: ['a', 'b'], correct: 0, explanation: '' })),
      },
    });
    api.propose.and.returnValue(
      of(proposalOf(draft, ['c', 'd'], { video_ids: [10], videos: [{ id: 10, title: 'Tomar un pedido' }] })),
    );
    const fixture = await open(LEARNING_AI_PARTS.panel);
    await write(fixture, 'ai-input', 'Ruta para meseros nuevos');
    await click(fixture, 'ai-send');

    expect(find(fixture, 'ai-said')?.textContent).toContain('Ruta para meseros nuevos');
    expect(find(fixture, 'ai-summary')?.textContent).toContain('Preparé 2 diapositivas · 9 min');
    const card = find(fixture, 'ai-proposal')?.textContent ?? '';
    for (const text of ['Diapositiva a, Diapositiva b', '¿?', 'Correcta', 'Restaurante', 'Mesero', 'Tomar un pedido', '3 preguntas']) expect(card).toContain(text);
    expect(fixture.nativeElement.querySelectorAll('[data-testid="ai-slide"]').length).toBe(2);
    expect(editor.calls).toEqual([]);

    await click(fixture, 'ai-apply');
    expect(editor.calls).toContain('apply');
    expect(find(fixture, 'ai-state')?.textContent).toContain('borrador');
    expect(find(fixture, 'ai-media')?.textContent).toContain('0 de 2 listas');
    // El panel no ofrece publicar.
    const buttons = [...(fixture.nativeElement as HTMLElement).querySelectorAll('button')];
    expect(buttons.some((button) => /publicar/i.test(button.textContent ?? ''))).toBeFalse();
    fixture.destroy();
  });

  it('dice si la propuesta quita el examen', async () => {
    editor.draft.set(draftOf([slideOf('a')], { exam: { enabled: true, questions: [] } }));
    api.propose.and.returnValue(of(proposalOf(draftOf([slideOf('a')]), [])));
    const fixture = await open(LEARNING_AI_PARTS.panel);
    await write(fixture, 'ai-input', 'Quita el examen');
    await click(fixture, 'ai-send');
    expect(find(fixture, 'ai-exam-removed')?.textContent).toContain('se quita');
    fixture.destroy();
  });

  it('las ideas rápidas se pueden pedir solo para la diapositiva elegida', async () => {
    api.propose.and.returnValue(of(proposalOf(draftOf([slideOf('a'), slideOf('b')]), ['a'])));
    const fixture = await open(LEARNING_AI_PARTS.panel);
    await click(fixture, 'ai-scope-slide');
    await click(fixture, 'ai-chip');
    expect(api.propose.calls.mostRecent().args[1]).toEqual(
      jasmine.objectContaining({ instruction: 'Hazla más corta', slide_key: 'a' }),
    );
    expect(find(fixture, 'ai-summary')?.textContent).toContain('diapositiva 1');
    fixture.destroy();
  });

  it('«Generar audio» pide solo la elegida y espera un guion', async () => {
    const fixture = await open(LEARNING_AI_PARTS.voiceActions);
    await click(fixture, 'voice-generate');
    expect(api.requested).toEqual([[{ kind: 'audio', slide_key: 'a' }]]);
    expect(find(fixture, 'voice-generate')?.textContent).toContain('Creando la voz');

    editor.draft.set(draftOf([slideOf('a', { script: ' ' })]));
    await stable(fixture);
    expect(find(fixture, 'voice-generate')?.querySelector('button')?.disabled).toBeTrue();
    fixture.destroy();
  });

  it('pedir una voz que ya está al día lo dice, y deja de decirlo al cambiar el guion', async () => {
    api.requestMedia.and.returnValue(of([{ slide_key: 'a', kind: 'audio', status: 'ready', error: null }]));
    const fixture = await open(LEARNING_AI_PARTS.voiceActions);
    expect(find(fixture, 'voice-ready')).toBeNull();
    await click(fixture, 'voice-generate');
    expect(find(fixture, 'voice-ready')).not.toBeNull();
    editor.setSlide('a', { script: 'Otro guion' });
    await stable(fixture);
    expect(find(fixture, 'voice-ready')).toBeNull();
    fixture.destroy();
  });

  it('la imagen que no se puso sola se ofrece y se puede usar', async () => {
    editor.setSlide('a', { image_key: 'mi-foto' });
    api.server = [
      { slide_key: 'a', kind: 'image', status: 'ready', error: null, image: { key: 'k', url: null, replaces: 'mi-foto' } },
    ];
    const fixture = await open(LEARNING_AI_PARTS.imageActions);
    expect(find(fixture, 'image-offer')).not.toBeNull();
    await click(fixture, 'image-use');
    expect(editor.images).toEqual([{ slide: 'a', key: 'k' }]);
    expect(find(fixture, 'image-offer')).toBeNull();
    fixture.destroy();
  });

  it('la imagen se crea con lo que se escribe y se cierra al cambiar de diapositiva', async () => {
    const fixture = await open(LEARNING_AI_PARTS.imageActions);
    await click(fixture, 'image-open');
    await write(fixture, 'image-prompt', 'Una mesera');
    await click(fixture, 'image-create');
    expect(api.requested).toEqual([[{ kind: 'image', slide_key: 'a', prompt: 'Una mesera' }]]);
    expect(find(fixture, 'image-working')).not.toBeNull();

    editor.selectedKey.set('b');
    await stable(fixture);
    await click(fixture, 'image-open');
    editor.selectedKey.set('a');
    await stable(fixture);
    expect(find(fixture, 'image-prompt')).toBeNull();
    fixture.destroy();
  });
});
