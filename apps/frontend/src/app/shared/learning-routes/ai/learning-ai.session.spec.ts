import { Subject, of, throwError } from 'rxjs';
import type { LearningAiProposal } from '../learning-routes.contract';
import { LearningAiService, LearningProposalError, LearningProposalPending } from './learning-ai.service';
import { LearningAiSession } from './learning-ai.session';
import { FakeAi, FakeEditor, draftOf, proposalOf, settle, slideOf } from './learning-ai.testing';

/**
 * Como equipo de Vendix, quiero pedirle una ruta a Vex, revisarla y aplicarla, y que las
 * voces e imágenes lleguen solas sin perder mi trabajo.
 */
describe('Sesión de IA de una ruta (QUI-1503)', () => {
  let editor: FakeEditor;
  let api: FakeAi;
  let session: LearningAiSession;
  let detach: () => void;

  beforeEach(async () => {
    jasmine.clock().install();
    editor = new FakeEditor();
    api = new FakeAi();
    session = new LearningAiSession(editor, api as unknown as LearningAiService);
    detach = session.attach();
    session.openRoute(7);
    await settle();
  });
  afterEach(() => {
    detach();
    jasmine.clock().uninstall();
  });
  const tick = async () => {
    jasmine.clock().tick(2_500);
    await settle();
  };
  const offer = (proposal: LearningAiProposal, slideKey: string | null = null) => {
    api.propose.and.returnValue(of(proposal));
    session.ask('Cambia algo', slideKey);
  };

  it('proponer no toca el editor; aplicar guarda y pide voces de lo que cambió', async () => {
    const next = draftOf([slideOf('a'), slideOf('c', { script: 'Nuevo' }), slideOf('d', { script: '  ' })]);
    offer(proposalOf(next, ['c', 'd'], { image_prompts: [{ slide_key: 'c', prompt: 'Una mesa' }] }));
    expect(editor.calls).toEqual([]);
    expect(api.requestMedia).not.toHaveBeenCalled();

    expect(await session.apply()).toBeTrue();
    expect(editor.calls).toEqual(['apply', 'flush']);
    expect(editor.draft()?.slides.map((s) => s.key)).toEqual(['a', 'c', 'd']);
    expect(api.requested).toEqual([
      [
        { kind: 'audio', slide_key: 'c' },
        { kind: 'image', slide_key: 'c', prompt: 'Una mesa' },
      ],
    ]);
    expect(session.open()).toBeNull();
  });

  it('una voz que ya no dice el guion se pide aunque esté lista; la que viene en camino no', async () => {
    await session.create([{ kind: 'audio', slide_key: 'a' }]);
    const again = () => proposalOf(draftOf([slideOf('a', { title: 'Otro' }), slideOf('b')]), ['a']);
    editor.outdated.add('a');
    offer(again());
    await session.apply();
    expect(api.requested.length).toBe(1);

    api.finish('a', 'audio');
    await tick();
    offer(again());
    await session.apply();
    expect(api.requested.at(-1)).toEqual([{ kind: 'audio', slide_key: 'a' }]);
    expect(api.requested.length).toBe(2);
  });

  it('una pieza rechazada no aparece como lista porque el servidor recuerde la anterior', async () => {
    await session.create([{ kind: 'audio', slide_key: 'a' }]);
    api.finish('a', 'audio');
    await tick();
    api.requestMedia.and.returnValues(
      of([{ kind: 'audio', slide_key: 'a', status: 'failed', error: 'Escribe el guion.' }]),
      of([{ kind: 'audio', slide_key: 'b', status: 'pending', error: null }]),
    );
    await session.create([{ kind: 'audio', slide_key: 'a' }]);
    api.server = [...api.server, { kind: 'audio', slide_key: 'b', status: 'pending', error: null }];
    await session.create([{ kind: 'audio', slide_key: 'b' }]);
    await tick();
    expect(session.job('a', 'audio')).toEqual(
      jasmine.objectContaining({ status: 'failed', error: 'Escribe el guion.' }),
    );
  });

  it('descartar no cambia nada', () => {
    offer(proposalOf(draftOf([slideOf('z')]), ['z']));
    session.discard();
    expect(session.open()).toBeNull();
    expect(editor.calls).toEqual([]);
  });

  it('pedir otro cambio sin aplicar trabaja sobre la propuesta y conserva lo anterior', () => {
    const first = draftOf([slideOf('c'), slideOf('d')]);
    offer(proposalOf(first, ['c', 'd'], { image_prompts: [{ slide_key: 'c', prompt: 'Vieja' }, { slide_key: 'd', prompt: 'Sigue' }] }));
    const second = draftOf([slideOf('c', { script: 'Corto' }), slideOf('d')]);
    offer(proposalOf(second, ['c'], { image_prompts: [{ slide_key: 'c', prompt: 'Nueva' }] }));

    const request = api.propose.calls.mostRecent().args[1];
    expect(request.draft.slides.map((s: { key: string }) => s.key)).toEqual(['c', 'd']);
    expect(request.history.map((turn: { role: string }) => turn.role)).toEqual(['user', 'assistant']);
    const proposal = session.open()!.offer!.proposal;
    expect(proposal.changed_slides).toEqual(['c', 'd']);
    expect(proposal.image_prompts).toEqual([
      { slide_key: 'd', prompt: 'Sigue' },
      { slide_key: 'c', prompt: 'Nueva' },
    ]);
    expect(session.turns().filter((turn) => turn.state === 'open').length).toBe(1);
  });

  it('avisa si cambiaste la ruta mientras pensaba, y no por una imagen que llegó', () => {
    offer(proposalOf(draftOf([slideOf('a', { script: 'De Vex' }), slideOf('b')]), ['a']));
    editor.draft.set(draftOf([slideOf('a', { image_key: 'nueva' }), slideOf('b')], { revision: 9 }));
    expect(session.stale()).toBeFalse();
    editor.draft.set(draftOf([slideOf('a'), slideOf('b', { script: 'Mío' })]));
    expect(session.stale()).toBeTrue();
  });

  it('al cambiar una sola diapositiva respeta lo editado en las demás y su imagen', async () => {
    const mine = draftOf([slideOf('a', { image_key: 'llegó' }), slideOf('b', { script: 'Mío' })], { revision: 5 });
    offer(proposalOf(draftOf([slideOf('a', { script: 'De Vex' }), slideOf('b')]), ['a']), 'a');
    editor.draft.set(mine);
    expect(session.stale()).toBeFalse();
    await session.apply();
    expect(editor.draft()).toEqual({
      ...mine,
      slides: [slideOf('a', { script: 'De Vex', image_key: 'llegó' }), mine.slides[1]],
    });
  });

  it('un fallo se explica y se puede repetir el mismo pedido', () => {
    api.propose.and.returnValue(throwError(() => new LearningProposalError('Pide menos diapositivas.')));
    session.ask('Hazla larga', 'b');
    expect(session.turns().at(-1)).toEqual(jasmine.objectContaining({ failed: true, text: 'Pide menos diapositivas.' }));
    expect(session.busy()).toBeFalse();
    session.retryAsk();
    expect(api.propose.calls.mostRecent().args[1]).toEqual(
      jasmine.objectContaining({ instruction: 'Hazla larga', slide_key: 'b' }),
    );
  });

  it('un segundo envío mientras piensa no pide otra propuesta', () => {
    api.propose.and.returnValue(new Subject());
    session.ask('Uno', null);
    session.ask('Dos', null);
    expect(api.propose).toHaveBeenCalledTimes(1);
  });

  it('cada pieza llega sola: la imagen al editor, la voz al refrescar, y la fallida se reintenta sola', async () => {
    await session.create([
      { kind: 'audio', slide_key: 'a' },
      { kind: 'audio', slide_key: 'b' },
      { kind: 'image', slide_key: 'b', prompt: 'Una caja' },
    ]);
    editor.calls.length = 0;
    api.finish('a', 'audio');
    api.finish('b', 'image', { image: { key: 'k', url: 'u', replaces: null } });
    await tick();
    expect(editor.images).toEqual([{ slide: 'b', key: 'k' }]);
    expect(editor.calls).toEqual(['refreshMedia']);

    api.finish('b', 'audio', { status: 'failed', error: 'No se pudo crear la voz.' });
    await tick();
    // Ya no hay nada en curso: no se sigue preguntando.
    const asked = api.media.calls.count();
    await tick();
    expect(api.media.calls.count()).toBe(asked);
    // Y lo que ya se entregó no se vuelve a poner encima.
    expect(editor.images.length).toBe(1);

    await session.retryFailed();
    expect(api.requested.at(-1)).toEqual([{ kind: 'audio', slide_key: 'b' }]);
  });

  it('dos toques seguidos en «Generar audio» son un solo pedido', async () => {
    await Promise.all([
      session.create([{ kind: 'audio', slide_key: 'a' }]),
      session.create([{ kind: 'audio', slide_key: 'a' }]),
    ]);
    expect(api.requestMedia).toHaveBeenCalledTimes(1);
  });

  it('si la ruta no se pudo guardar no crea nada y lo deja listo para reintentar', async () => {
    editor.saves = false;
    await session.create([{ kind: 'audio', slide_key: 'a' }]);
    expect(api.requestMedia).not.toHaveBeenCalled();
    expect(session.notice()).toContain('No pudimos guardar');
    editor.saves = true;
    await session.retryUnsent();
    expect(api.requested).toEqual([[{ kind: 'audio', slide_key: 'a' }]]);
    expect(session.unsent()).toEqual([]);
  });

  it('la foto que la persona puso mientras tanto se queda y la de Vex se ofrece', async () => {
    await session.create([{ kind: 'image', slide_key: 'b', prompt: 'Una caja' }]);
    editor.setSlide('b', { image_key: 'mi-foto' });
    api.finish('b', 'image', { image: { key: 'k', url: 'u', replaces: null } });
    await tick();
    expect(editor.images).toEqual([]);
    expect(editor.draft()?.slides[1].image_key).toBe('mi-foto');
    expect(session.offered('b')?.image?.key).toBe('k');

    session.useOffered('b');
    expect(editor.images).toEqual([{ slide: 'b', key: 'k' }]);
    expect(session.offered('b')).toBeNull();
  });

  const applyImage = async () => {
    const before = editor.draft()!;
    offer(proposalOf(draftOf([slideOf('a'), slideOf('b')]), [], { image_prompts: [{ slide_key: 'b', prompt: 'Una caja' }] }));
    await session.apply();
    return before;
  };

  it('después de «Deshacer», la imagen que pidió esa propuesta no llega sola', async () => {
    editor.draft.set(await applyImage());
    session.watchUndo();
    expect(api.releaseImage).toHaveBeenCalledOnceWith(7, 'b');
    // Aunque se siga editando esa diapositiva y el aviso no haya llegado al servidor.
    editor.setSlide('b', { script: 'Mío' });
    api.finish('b', 'image', { image: { key: 'k', url: 'u', replaces: null } });
    await tick();
    expect(editor.images).toEqual([]);
    expect(session.offered('b')).not.toBeNull();
  });

  it('reintentar una imagen no la suelta de su propuesta: «Deshacer» sigue frenándola', async () => {
    const before = await applyImage();
    api.finish('b', 'image', { status: 'failed', error: 'No se pudo.' });
    await tick();
    await session.retryFailed();
    editor.draft.set(before);
    session.watchUndo();
    expect(api.releaseImage).toHaveBeenCalledOnceWith(7, 'b');
    api.finish('b', 'image', { image: { key: 'k', url: 'u', replaces: null } });
    await tick();
    expect(editor.images).toEqual([]);
    expect(session.offered('b')).not.toBeNull();
  });

  it('lo mismo si la ruta no se había podido guardar', async () => {
    editor.saves = false;
    const before = await applyImage();
    editor.saves = true;
    await session.retryUnsent();
    editor.draft.set(before);
    session.watchUndo();
    api.finish('b', 'image', { image: { key: 'k', url: 'u', replaces: null } });
    await tick();
    expect(editor.images).toEqual([]);
  });

  it('si ya se había deshecho, reintentar es un pedido de la persona y la imagen llega', async () => {
    const before = await applyImage();
    api.finish('b', 'image', { status: 'failed', error: 'No se pudo.' });
    await tick();
    editor.draft.set(before);
    session.watchUndo();
    await session.retryFailed();
    api.finish('b', 'image', { image: { key: 'k', url: 'u', replaces: null } });
    await tick();
    expect(editor.images).toEqual([{ slide: 'b', key: 'k' }]);
  });

  it('si el cambio deja la diapositiva sin imagen, la que estaba por crear ya no se pide', async () => {
    const image_prompts = ['c', 'd', 'e'].map((slide_key) => ({ slide_key, prompt: 'Una mesa' }));
    offer(proposalOf(draftOf([slideOf('c'), slideOf('d'), slideOf('e')]), ['c', 'd', 'e'], { image_prompts }));
    const next = [slideOf('c', { layout: 'text_only' }), slideOf('d', { kind: 'video', video_id: 10 }), slideOf('e')];
    offer(proposalOf(draftOf(next), ['c', 'd']));
    expect(session.open()!.offer!.proposal.image_prompts).toEqual([{ slide_key: 'e', prompt: 'Una mesa' }]);
    await session.apply();
    expect(api.requested.flat().filter((item) => item.kind === 'image').map((item) => item.slide_key)).toEqual(['e']);
  });

  it('si solo cambia la imagen no vuelve a pedir una voz que ya existe', async () => {
    await session.create([{ kind: 'audio', slide_key: 'a' }]);
    api.finish('a', 'audio');
    await tick();
    const image_prompts = [{ slide_key: 'a', prompt: 'Una mesa' }];
    offer(proposalOf(draftOf([slideOf('a'), slideOf('b')]), ['a', 'b'], { image_prompts }));
    await session.apply();
    // «b» no tiene voz: esa sí se crea.
    expect(api.requested.at(-1)).toEqual([
      { kind: 'audio', slide_key: 'b' },
      { kind: 'image', slide_key: 'a', prompt: 'Una mesa' },
    ]);
    offer(proposalOf(draftOf([slideOf('a', { script: 'Otro' }), slideOf('b')]), ['a']));
    await session.apply();
    expect(api.requested.at(-1)).toEqual([{ kind: 'audio', slide_key: 'a' }]);
  });

  it('sin «Deshacer», llega aunque se edite el texto de esa diapositiva', async () => {
    await applyImage();
    editor.setSlide('b', { script: 'Mío' });
    session.watchUndo();
    api.finish('b', 'image', { image: { key: 'k', url: 'u', replaces: null } });
    await tick();
    expect(api.releaseImage).not.toHaveBeenCalled();
    expect(editor.images).toEqual([{ slide: 'b', key: 'k' }]);
  });

  it('si se perdió la conexión, reintentar retoma el mismo pedido sin pagarlo otra vez', () => {
    api.propose.and.returnValue(throwError(() => new LearningProposalPending('5')));
    session.ask('Hazla corta', null);
    expect(session.turns().at(-1)).toEqual(jasmine.objectContaining({ failed: true }));

    api.follow.and.returnValue(of(proposalOf(draftOf([slideOf('a')]), ['a'])));
    session.retryAsk();
    expect(api.follow).toHaveBeenCalledOnceWith(7, '5');
    expect(api.propose).toHaveBeenCalledTimes(1);
    expect(session.open()?.offer?.proposal.changed_slides).toEqual(['a']);
  });

  it('al abrir la ruta ofrece una imagen lista que el editor no alcanzó a recibir', async () => {
    api.server = [
      { slide_key: 'a', kind: 'image', status: 'ready', error: null, image: { key: 'k', url: null, replaces: null } },
    ];
    session.openRoute(8);
    await settle();
    expect(editor.images).toEqual([]);
    expect(session.offered('a')?.image?.key).toBe('k');
    editor.setSlide('a', { image_key: 'k' });
    expect(session.offered('a')).toBeNull();
  });

  it('al abrir otra ruta empieza limpia y no pone imágenes viejas', async () => {
    offer(proposalOf(draftOf([slideOf('z')]), ['z']));
    api.server = [{ slide_key: 'a', kind: 'image', status: 'ready', error: null, image: { key: 'k', url: null, replaces: null } }];
    session.openRoute(8);
    await settle();
    expect(session.turns()).toEqual([]);
    expect(editor.images).toEqual([]);
    expect(session.pieces()).toEqual([]);
  });

  it('sin panel ni botones a la vista deja de preguntar, y al volver retoma', async () => {
    await session.create([{ kind: 'audio', slide_key: 'a' }]);
    detach();
    const asked = api.media.calls.count();
    await tick();
    expect(api.media.calls.count()).toBe(asked);
    api.finish('a', 'audio');
    editor.calls.length = 0;
    detach = session.attach();
    await settle();
    expect(editor.calls).toEqual(['refreshMedia']);
  });
});
