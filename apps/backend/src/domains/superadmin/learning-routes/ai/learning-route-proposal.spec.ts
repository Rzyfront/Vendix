import type {
  LearningRouteDraftInput,
  LearningSlideInput,
} from '../../../../common/learning-routes/learning-routes.contract';
import { buildProposal, designerContext, type DesignerAnswer } from './learning-route-proposal';

/**
 * Como equipo de Vendix en Súper Admin, quiero que Vex arme o cambie una ruta con lo
 * que existe de verdad, para revisar una propuesta y no una invención.
 */
const KEYS = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
const IMAGE = 'global/learning-routes/images/una.webp';

const slide = (key: string, title: string, over: Partial<LearningSlideInput> = {}): LearningSlideInput => ({
  key,
  kind: 'text',
  title,
  content: {
    version: 1,
    theme: 'brand_dark',
    blocks: [
      { id: 't', type: 'title', text: title, style: { size: 40, bold: true } },
      { id: 'i', type: 'image', image_key: IMAGE, alt: 'Mesero' },
    ],
  },
  layout: 'image_right',
  effect: 'fade',
  advance: 'auto',
  image_key: null,
  image_alt: '',
  video_id: null,
  script: `Guion de ${title}.`,
  ...over,
});
const draft = (slides: LearningSlideInput[]): LearningRouteDraftInput => ({
  revision: 4,
  title: 'Meseros',
  summary: '',
  description: '',
  thumbnail_key: null,
  industries: ['restaurant'],
  roles: ['waiter'],
  slides,
  exam: { enabled: false, questions: [] },
});
const route = () => draft([slide(KEYS[0], 'Hola'), slide(KEYS[1], 'Mesas'), slide(KEYS[2], 'Cierre')]);
const question = (n: number) => ({
  question: `¿Pregunta ${n}?`,
  options: ['Sí', 'No', 'Tal vez'],
  correct: n % 3,
  explanation: 'Porque así se hace.',
});
const PUBLISHED = new Map([
  [10, { title: 'Tomar un pedido', duration_seconds: 120 }],
  [11, { title: 'Cobrar', duration_seconds: 60 }],
]);

const ok = (result: ReturnType<typeof buildProposal>) => {
  if (!result.ok) throw new Error(result.errors.join('\n'));
  return result.proposal;
};
const errors = (result: ReturnType<typeof buildProposal>) => (result.ok ? [] : result.errors);

describe('Propuesta de Vex para una ruta (QUI-1503)', () => {
  it('arma «Meseros» completa desde una ruta vacía, con videos, imágenes y examen', () => {
    const answer: DesignerAnswer = {
      message: 'Preparé la ruta.',
      title: 'Meseros: de la mesa a la cocina',
      industries: ['restaurant'],
      roles: ['waiter'],
      slides: [
        {
          title: 'Bienvenida',
          layout: 'image_left',
          blocks: [{ type: 'title', text: 'Hola' }],
          script: 'Te damos la bienvenida.',
          image_prompt: 'Un mesero sonriendo',
          image_alt: 'Mesero',
        },
        { title: 'Tomar el pedido', video_id: 10 },
        { title: 'Repaso', layout: 'image_top', blocks: [{ type: 'list', items: ['Uno', 'Dos'] }] },
      ],
      exam: { questions: [question(0), question(1), question(2)] },
    };
    const proposal = ok(buildProposal(draft([]), null, answer, PUBLISHED));
    const [hello, video, recap] = proposal.draft.slides;
    expect(proposal.draft.title).toBe('Meseros: de la mesa a la cocina');
    expect(proposal.changed_slides).toEqual([hello.key, video.key, recap.key]);
    expect(video).toMatchObject({ kind: 'video', video_id: 10 });
    expect(proposal.video_ids).toEqual([10]);
    expect(proposal.videos).toEqual([{ id: 10, title: 'Tomar un pedido' }]);
    // Leer las dos de texto toma 5 s cada una; el video dura 120.
    expect(proposal.duration_seconds).toBe(130);
    expect(proposal.image_prompts).toEqual([{ slide_key: hello.key, prompt: 'Un mesero sonriendo' }]);
    // Sin imagen pedida no queda un hueco en el diseño.
    expect(recap.layout).toBe('text_only');
    expect(proposal.draft.exam.enabled).toBe(true);
    expect(proposal.draft.exam.questions.map((q) => q.id)).toEqual(['q1', 'q2', 'q3']);
    // Sigue siendo un borrador de la misma revisión: no hay cómo publicar desde aquí.
    expect(proposal.draft.revision).toBe(4);
    expect(proposal.draft).not.toHaveProperty('status');
  });

  it('al cambiar una diapositiva deja las demás y los datos de la ruta idénticos', () => {
    const before = route();
    const proposal = ok(
      buildProposal(
        before,
        KEYS[1],
        {
          message: 'Listo',
          title: 'Otro nombre',
          roles: ['cashier'],
          slides: [{ ref: 's2', script: 'Guion más corto.' }],
          exam: { questions: [question(0), question(1), question(2)] },
        },
        PUBLISHED,
      ),
    );
    expect(proposal.changed_slides).toEqual([KEYS[1]]);
    expect(proposal.draft).toEqual({
      ...before,
      slides: [before.slides[0], { ...before.slides[1], script: 'Guion más corto.' }, before.slides[2]],
    });
  });

  it('conserva imagen y estilo de los bloques que siguen, y no acepta archivos del modelo', () => {
    const { draft: next } = ok(
      buildProposal(
        route(),
        KEYS[0],
        {
          message: '',
          slides: [
            {
              ref: 's1',
              blocks: [
                { id: 't', type: 'title', text: 'Nuevo', style: { align: 'center' } },
                { id: 'i', type: 'image', image_key: 'stores/9/privada.png' },
                { type: 'text', text: 'Más' },
              ],
            },
          ],
        },
        PUBLISHED,
      ),
    );
    expect(next.slides[0].content.blocks).toEqual([
      { id: 't', type: 'title', text: 'Nuevo', style: { size: 40, bold: true, align: 'center' } },
      { id: 'i', type: 'image', image_key: IMAGE, alt: 'Mesero' },
      { id: 'b3', type: 'text', text: 'Más' },
    ]);
  });

  it('reordena y quita sin marcar como cambiadas las que quedaron iguales', () => {
    const proposal = ok(
      buildProposal(route(), null, { message: '', slides: [{ ref: 's3' }, { ref: 's1' }] }, PUBLISHED),
    );
    expect(proposal.draft.slides.map((s) => s.key)).toEqual([KEYS[2], KEYS[0]]);
    expect(proposal.changed_slides).toEqual([]);
  });

  it.each([
    ['como video principal', { title: 'V', kind: 'video' as const, video_id: 99 }],
    ['dentro de un bloque', { title: 'V', blocks: [{ type: 'video' as const, video_id: 99 }] }],
  ])('rechaza un video inventado %s', (_name, added) => {
    const result = buildProposal(route(), null, { message: '', slides: [{ ref: 's1' }, added] }, PUBLISHED);
    expect(errors(result)).toEqual([expect.stringContaining('el video 99 no existe')]);
  });

  it('no culpa a la IA por un video que ya estaba en la ruta', () => {
    const before = draft([slide(KEYS[0], 'Vieja', { kind: 'video', video_id: 77 }), slide(KEYS[1], 'Otra')]);
    const result = buildProposal(
      before,
      null,
      { message: '', slides: [{ ref: 's1' }, { ref: 's2', title: 'Nueva' }] },
      PUBLISHED,
    );
    expect(ok(result).changed_slides).toEqual([KEYS[1]]);
  });

  it.each<[string, string | null, DesignerAnswer, RegExp]>([
    ['una ref que no existe', null, { message: '', slides: [{ ref: 's9' }] }, /no existe la ref/],
    ['una ref repetida', null, { message: '', slides: [{ ref: 's1' }, { ref: 's1' }] }, /repetida/],
    ['una ruta sin diapositivas', null, { message: '', slides: [] }, /sin diapositivas/],
    ['varias al cambiar una sola', KEYS[0], { message: '', slides: [{}, {}] }, /solo la diapositiva/],
    [
      'un enlace peligroso',
      KEYS[0],
      {
        message: '',
        slides: [{ blocks: [{ type: 'button', label: 'Ir', action: 'link', href: 'javascript:alert(1)' }] }],
      },
      /enlace que no se puede abrir/,
    ],
    [
      'una imagen de bloque nueva',
      KEYS[0],
      { message: '', slides: [{ blocks: [{ type: 'image', image_key: IMAGE }] }] },
      /usa "image_prompt"/,
    ],
    [
      'un examen de dos preguntas',
      null,
      { message: '', slides: [{ ref: 's1' }], exam: { questions: [question(0), question(1)] } },
      /3/,
    ],
  ])('devuelve el problema con %s', (_name, key, answer, message) => {
    const found = errors(buildProposal(route(), key, answer, PUBLISHED));
    expect(found.length).toBeGreaterThan(0);
    expect(found.join(' ')).toMatch(message);
  });

  it.each([
    ['de solo texto', { layout: 'text_only' as const }],
    ['de video', { kind: 'video' as const, video_id: 10 }],
  ])('no calla una imagen pedida para una diapositiva %s', (_name, over) => {
    const before = draft([slide(KEYS[0], 'Hola', over)]);
    const ask = (extra: object) =>
      buildProposal(
        before,
        KEYS[0],
        { message: '', slides: [{ image_prompt: 'Una mesa', image_alt: 'Mesa', ...extra }] },
        PUBLISHED,
      );
    expect(errors(ask({}))).toEqual([expect.stringContaining('"image_prompt" necesita')]);
    if (!('kind' in over)) expect(ok(ask({ layout: 'image_left' })).image_prompts).toHaveLength(1);
  });

  it('quita el examen solo si se lo piden', () => {
    const before = {
      ...route(),
      exam: {
        enabled: true,
        questions: [0, 1, 2].map((n) => ({ id: `q${n}`, ...question(n) })),
      },
    };
    const same = [{ ref: 's1' }, { ref: 's2' }, { ref: 's3' }];
    const kept = ok(buildProposal(before, null, { message: '', slides: same }, PUBLISHED));
    expect(kept.draft.exam).toEqual(before.exam);
    const gone = ok(
      buildProposal(before, null, { message: '', slides: same, exam: { questions: [] } }, PUBLISHED),
    );
    expect(gone.draft.exam).toEqual({ enabled: false, questions: [] });
  });

  it('le muestra al modelo la ruta sin llaves de archivos', () => {
    const context = designerContext(route(), KEYS[1], 'Acórtala', [
      { id: 10, title: 'Mesas', summary: '', duration_seconds: 60 },
    ]);
    expect(context).not.toContain(IMAGE);
    expect(context).not.toContain(KEYS[1]);
    expect(JSON.parse(context)).toMatchObject({ alcance: 's2', pedido: 'Acórtala', videos: [{ id: 10 }] });
  });
});
