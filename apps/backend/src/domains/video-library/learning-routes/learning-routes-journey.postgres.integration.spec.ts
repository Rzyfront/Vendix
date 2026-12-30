import { ValidationPipe, type Type } from '@nestjs/common';
import type {
  LearningAiProposal,
  LearningCommunity,
  LearningRouteDraftInput,
} from '../../../common/learning-routes/learning-routes.contract';
import { ResponseService } from '../../../common/responses/response.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../testing/destructive-e2e.guard';
import { LearningRouteDesignerService } from '../../superadmin/learning-routes/ai/learning-route-designer.service';
import { LearningRouteMediaJobsService } from '../../superadmin/learning-routes/ai/learning-route-media-jobs.service';
import type { DesignerAnswer } from '../../superadmin/learning-routes/ai/learning-route-proposal';
import type { MediaJob } from '../../superadmin/learning-routes/ai/learning-routes-ai.queue';
import { LearningAiRequestDto } from '../../superadmin/learning-routes/ai/dto/learning-ai.dto';
import { LearningCommunityAdminController } from '../../superadmin/learning-routes/community/learning-community-admin.controller';
import { LearningCommunityAdminService } from '../../superadmin/learning-routes/community/learning-community-admin.service';
import { SaveLearningRouteDto } from '../../superadmin/learning-routes/dto/learning-route.dto';
import { LearningRoutesAdminService } from '../../superadmin/learning-routes/learning-routes-admin.service';
import {
  LearningCommentDto,
  LearningQuestionDto,
  LearningRatingDto,
} from './community/dto/learning-community.dto';
import { LearningCommunityController } from './community/learning-community.controller';
import { LearningCommunityService } from './community/learning-community.service';
import { LearningRouteExamDto } from './dto/learning-route-exam.dto';
import { LearningRouteProgressDto } from './dto/learning-route-progress.dto';
import { LearnerService, type LearningSessionUser } from './learner.service';
import { LearningRouteMediaService } from './learning-route-media.service';
import { LearningRoutesController } from './learning-routes.controller';
import { LearningRoutesService } from './learning-routes.service';

/**
 * El recorrido completo, con las piezas ya unidas: el equipo de Vendix crea «Meseros»
 * con Vex, la ajusta y la publica; un mesero la ve, la deja en la 2, vuelve, la termina,
 * hace el examen, califica, comenta y pregunta; otra tienda la ve sin saber quién es.
 *
 * Postgres real; la IA, la cola y los archivos son de mentira: nada se gasta. Los pasos
 * van en orden y cada uno parte de donde quedó el anterior.
 */
describeDestructiveE2E('«Meseros» de punta a punta contra Postgres real (QUI-1503)', () => {
  jest.setTimeout(90_000);
  const run = Date.now();
  // Sin cifras: un número largo lo frenaría otro filtro.
  const SECRET = `SECRETO${String(run).replace(/\d/g, (digit) => 'abcdefghij'[Number(digit)])}`;
  const prisma = new GlobalPrismaService();
  const s3 = {
    signUrl: async (key: string) => `https://firmado.example/${key}`,
    uploadFile: jest.fn(async () => undefined),
    uploadImage: jest.fn(async (_file: Buffer, key: string) => ({ key })),
  };
  const media = new LearningRouteMediaService(prisma, s3 as never);
  const learners = new LearnerService(prisma);
  const responses = new ResponseService();

  // Súper Admin
  const admin = new LearningRoutesAdminService(prisma, media, s3 as never);
  const extract = jest.fn();
  const waiting = new Map<string, MediaJob>();
  const queue = {
    add: async (_name: string, data: MediaJob, { jobId }: { jobId: string }) => {
      if (!waiting.has(jobId)) waiting.set(jobId, data);
    },
  };
  const designer = new LearningRouteDesignerService(queue as never, prisma, { extract } as never);
  const ai = {
    runSpeech: jest.fn(async (..._args: unknown[]) => ({
      success: true,
      audioBase64: Buffer.from('audio').toString('base64'),
      contentType: 'audio/mpeg',
    })),
    runImage: jest.fn(async (..._args: unknown[]) => ({
      success: true,
      imageBase64: Buffer.from('imagen').toString('base64'),
    })),
  };
  const jobs = new LearningRouteMediaJobsService(
    queue as never,
    prisma,
    ai as never,
    s3 as never,
    media,
    admin,
  );
  const work = async () => {
    const batch = [...waiting.values()];
    waiting.clear();
    for (const job of batch) await jobs.run(job, true);
  };
  const dispatched = jest.fn(async (..._args: unknown[]) => undefined);
  const inbox = new LearningCommunityAdminController(
    new LearningCommunityAdminService(
      prisma,
      { resolveEmission: async () => null } as never,
      new Proxy({}, { get: () => dispatched }) as never,
      { run: jest.fn() } as never,
    ),
    responses,
  );

  // Tiendas
  const store = new LearningRoutesController(
    new LearningRoutesService(prisma, learners, media),
    learners,
    responses,
  );
  const community = new LearningCommunityController(
    new LearningCommunityService(
      prisma,
      learners,
      media,
      new Proxy({}, { get: () => async () => undefined }) as never,
    ),
    learners,
    responses,
  );

  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: true },
  });
  /** Por el mismo filtro que recibe la petición real. */
  const body = <T>(metatype: Type<T>, value: unknown): Promise<T> =>
    pipe.transform(JSON.parse(JSON.stringify(value)), { type: 'body', metatype });

  const as = (user: number, store_id: number, ...roles: string[]) => ({
    user: {
      id: user,
      store_id,
      user_roles: roles.map((name) => ({
        roles: { name, is_system_role: true, organization_id: null },
      })),
    } as LearningSessionUser,
  });
  type Req = ReturnType<typeof as>;

  let author: number;
  let ana: number;
  let beto: number;
  let restaurant: number;
  let shop: number;
  let video: number;
  let routeId: number;
  let keys: string[];
  let questionId: string;
  const anaHere = () => as(ana, restaurant, 'waiter');
  const anaThere = () => as(ana, shop, 'waiter');
  const betoThere = () => as(beto, shop, 'cashier');

  /** Todo lo que recibe una tienda, para buscar al final lo que no debe salir. */
  const sent: string[] = [];
  const seen = <T>(value: T): T => {
    sent.push(JSON.stringify(value));
    return value;
  };
  const open = async (req: Req) => seen((await store.getOne(req, routeId)).data);
  const list = async (req: Req) => seen((await store.list(req)).data);
  const talk = async (req: Req) =>
    seen((await community.view(req, routeId, {})).data as LearningCommunity);
  const progress = async (req: Req, slide_key: string, seconds: number, finished?: true) =>
    seen(
      (
        await store.saveProgress(
          req,
          routeId,
          await body(LearningRouteProgressDto, { slide_key, seconds, finished }),
        )
      ).data,
    );
  const exam = async (req: Req, options: number[]) => {
    const { exam: questions, version } = await open(req);
    return seen(
      (
        await store.answerExam(
          req,
          routeId,
          await body(LearningRouteExamDto, {
            version,
            answers: options.map((option, i) => ({
              question_id: questions!.questions[i].id,
              option,
            })),
          }),
        )
      ).data,
    );
  };

  const answer = (): DesignerAnswer => ({
    message: 'Preparé una ruta para meseros.',
    title: `Meseros ${run}`,
    summary: 'Atender una mesa de principio a fin.',
    industries: ['restaurant'],
    roles: ['waiter'],
    slides: [
      {
        kind: 'text',
        title: 'Bienvenida',
        layout: 'image_right',
        blocks: [{ type: 'title', text: 'Tu primer turno' }],
        script: 'Hola. Hoy aprendes a atender una mesa.',
        image_prompt: 'Una mesa servida en un restaurante',
        image_alt: 'Mesa servida',
      },
      {
        kind: 'text',
        title: 'Abrir la mesa',
        blocks: [{ type: 'text', text: 'Toca la mesa y escoge cuántas personas son.' }],
        script: 'Toca la mesa para abrirla.',
      },
      {
        kind: 'video',
        title: 'Míralo en video',
        blocks: [{ type: 'title', text: 'Paso a paso' }],
        video_id: video,
      },
    ],
    exam: {
      questions: [1, 2, 3].map((n) => ({
        question: `Pregunta ${n}`,
        options: ['Una', 'Otra'],
        correct: 1,
        explanation: `Porque ${n}`,
      })),
    },
  });

  beforeAll(async () => {
    assertDisposableDatabase();
    await prisma.$connect();
    const place = async (key: string, industry: 'restaurant' | 'retail') => {
      const slug = `${key}-recorrido-${run}`;
      const organization = await prisma.organizations.create({
        data: { name: `Org ${SECRET}`, slug: `org-${slug}`, email: `org-${slug}@example.com` },
      });
      const created = await prisma.stores.create({
        data: {
          name: `Tienda ${SECRET}`,
          slug: `tienda-${slug}`,
          organization_id: organization.id,
          industries: [industry],
        },
      });
      return { organization: organization.id, store: created.id };
    };
    const person = async (key: string, organization_id: number) =>
      (
        await prisma.users.create({
          data: {
            username: `${SECRET}-${key}`,
            email: `${SECRET}-${key}@example.com`.toLowerCase(),
            password: 'x',
            first_name: `Persona${key}`,
            last_name: SECRET,
            state: 'active',
            organization_id,
          },
        })
      ).id;
    const one = await place('a', 'restaurant');
    const two = await place('b', 'retail');
    restaurant = one.store;
    shop = two.store;
    author = await person('equipo', one.organization);
    ana = await person('ana', one.organization);
    beto = await person('beto', two.organization);
    const category = await prisma.video_categories.create({
      data: { name: `Cat ${run}`, slug: `cat-recorrido-${run}` },
    });
    video = (
      await prisma.videos.create({
        data: {
          title: 'Abrir una mesa',
          slug: `abrir-mesa-${run}`,
          summary: 'Abrir una mesa',
          video_url: 'https://videos.example/mesa',
          duration_seconds: 60,
          status: 'PUBLISHED',
          category_id: category.id,
        },
      })
    ).id;
    for (const model_type of ['speech', 'image'] as const)
      await prisma.ai_engine_configs.create({
        data: {
          provider: 'proveedor-de-prueba',
          sdk_type: 'openai_compatible',
          label: `Recorrido ${model_type} ${run}`,
          model_id: `recorrido-${model_type}-${run}`,
          model_type,
          is_active: true,
        },
      });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('1. con una instrucción Vex propone «Meseros» completa y no guarda nada', async () => {
    const created = await admin.create(author, { title: `Nueva ${run}` });
    routeId = created.id;
    extract.mockResolvedValueOnce(answer());
    const input = ({ title, summary, description, thumbnail_key, industries, roles, exam }: typeof created) => ({
      revision: created.revision,
      title,
      summary,
      description,
      thumbnail_key,
      industries,
      roles,
      slides: [],
      exam,
    });
    const request = await body(LearningAiRequestDto, {
      instruction: 'Crea una ruta para meseros con examen',
      slide_key: null,
      draft: input(created),
      history: [],
    });
    const result = await designer.propose({ request, route_id: routeId, user_id: author } as never);
    if (!result.ok) throw new Error((result as { error: string }).error);
    const proposal: LearningAiProposal = result.proposal;
    expect(proposal.draft.slides.map((s) => s.title)).toEqual([
      'Bienvenida',
      'Abrir la mesa',
      'Míralo en video',
    ]);
    expect(proposal.video_ids).toEqual([video]);
    expect(proposal.image_prompts).toHaveLength(1);
    expect(proposal.draft.exam).toMatchObject({ enabled: true });
    expect((await admin.findOne(routeId)).slides).toEqual(created.slides);

    // «Aplicar» guarda por el camino del editor y pide lo que falta.
    const draft: LearningRouteDraftInput = proposal.draft;
    const saved = await admin.saveDraft(
      routeId,
      await body(SaveLearningRouteDto, { ...draft, revision: created.revision }),
    );
    keys = saved.slides.map((s) => s.key);
    expect(saved).toMatchObject({ status: 'draft', industries: ['restaurant'], roles: ['waiter'] });
    await jobs.request(routeId, author, [
      ...keys.slice(0, 2).map((slide_key) => ({ kind: 'audio' as const, slide_key })),
      { kind: 'image', ...proposal.image_prompts[0] },
    ]);
    await work();
    const ready = await admin.findOne(routeId);
    expect(ready.slides.slice(0, 2).map((s) => s.audio_state)).toEqual(['current', 'current']);
    expect(ready.slides[0].image_key).toBeTruthy();
    expect(ai.runSpeech).toHaveBeenCalledTimes(2);
    expect(ai.runImage).toHaveBeenCalledTimes(1);
  });

  it('2. cambiar un guion desactualiza solo esa voz, y una diapositiva de texto no guarda video', async () => {
    const before = await admin.findOne(routeId);
    const slides = before.slides.map((s, i) => ({
      key: s.key,
      kind: s.kind,
      title: s.title,
      content: s.content,
      layout: s.layout,
      effect: s.effect,
      advance: s.advance,
      image_key: s.image_key,
      image_alt: s.image_alt,
      video_id: i === 1 ? video : s.video_id,
      script: i === 1 ? `${s.script} Y listo.` : s.script,
    }));
    const saved = await admin.saveDraft(
      routeId,
      await body(SaveLearningRouteDto, {
        revision: before.revision,
        title: before.title,
        summary: before.summary,
        description: before.description,
        thumbnail_key: before.thumbnail_key,
        industries: before.industries,
        roles: before.roles,
        slides,
        exam: before.exam,
      }),
    );
    expect(saved.slides.slice(0, 2).map((s) => s.audio_state)).toEqual(['current', 'outdated']);
    expect(saved.slides.map((s) => s.video_id)).toEqual([null, null, video]);
    ai.runSpeech.mockClear();
    await jobs.request(
      routeId,
      author,
      keys.slice(0, 2).map((slide_key) => ({ kind: 'audio' as const, slide_key })),
    );
    await work();
    expect(ai.runSpeech).toHaveBeenCalledTimes(1);
  });

  it('3. en borrador ninguna tienda la ve; publicada, el mesero la ve primero', async () => {
    const all = async (req: Req) => Object.values(await list(req)).flat().map((r) => r.id);
    expect(await all(anaHere())).not.toContain(routeId);
    await expect(store.getOne(anaHere(), routeId)).rejects.toMatchObject({
      errorCode: 'SYS_NOT_FOUND_001',
    });
    const { revision } = await admin.findOne(routeId);
    await admin.publish(author, routeId, { revision });
    expect((await list(anaHere())).for_you.map((r) => r.id)).toContain(routeId);
    expect((await list(betoThere())).others.map((r) => r.id)).toContain(routeId);
  });

  it('4. abrirla y oírla no genera voces ni imágenes', async () => {
    ai.runSpeech.mockClear();
    ai.runImage.mockClear();
    const route = await open(anaHere());
    expect(route.slides[0].audio_url).toContain('https://firmado.example/');
    expect(route.slides[2].video).toMatchObject({ id: video });
    expect([ai.runSpeech, ai.runImage].flatMap((fn) => fn.mock.calls)).toEqual([]);
    expect(waiting.size).toBe(0);
  });

  it('5. la deja en la 2 y al volver sigue ahí; en la otra tienda no ha empezado', async () => {
    await progress(anaHere(), keys[1], 2);
    expect((await open(anaHere())).progress).toMatchObject({
      status: 'in_progress',
      resume: { slide_key: keys[1], position: 2, seconds: 2 },
    });
    for (const other of [anaThere(), betoThere()])
      expect((await open(other)).progress).toMatchObject({ status: 'not_started', resume: null });
  });

  it('6. termina sin hacer el examen: saltarlo no cambia nada', async () => {
    await progress(anaHere(), keys[2], 60, true);
    const route = await open(anaHere());
    expect(route.progress.status).toBe('finished');
    expect(route.exam_result).toBeNull();
  });

  it('7. lo falla, lo repite y lo pasa; sigue terminada y cada tienda tiene lo suyo', async () => {
    const failed = await exam(anaHere(), [0, 0, 0]);
    expect(failed.result).toMatchObject({ correct: 0, total: 3 });
    expect(failed.answers[0]).toMatchObject({ is_correct: false, correct_option: 1 });
    expect((await open(anaHere())).progress.status).toBe('finished');
    expect((await exam(anaHere(), [1, 1, 1])).result).toMatchObject({ correct: 3, total: 3 });
    expect((await open(anaHere())).exam_result).toMatchObject({ correct: 3, total: 3 });
    for (const other of [anaThere(), betoThere()]) {
      const route = await open(other);
      expect(route.exam_result).toBeNull();
      expect(route.progress.status).toBe('not_started');
    }
  });

  it('8. califica, comenta y pregunta; la pregunta no se ve hasta que la responden', async () => {
    const here = anaHere();
    seen((await community.rate(here, routeId, await body(LearningRatingDto, { stars: 3 }))).data);
    seen((await community.rate(here, routeId, await body(LearningRatingDto, { stars: 5 }))).data);
    seen(
      (await community.comment(here, routeId, await body(LearningCommentDto, { body: 'Muy clara.' })))
        .data,
    );
    const asked = seen(
      (
        await community.ask(
          here,
          routeId,
          await body(LearningQuestionDto, { body: '¿Cómo junto dos mesas?', slide_key: keys[1] }),
        )
      ).data,
    );
    questionId = asked!.id;
    expect((await talk(here)).questions).toEqual([
      expect.objectContaining({ id: questionId, answer: null, mine: true }),
    ]);
    const other = await talk(betoThere());
    expect(other.questions).toEqual([]);
    expect(other).toMatchObject({ my_stars: null, rating: { average: 5, count: 1 } });
    expect(other.comments).toEqual([
      expect.objectContaining({ body: 'Muy clara.', stars: 5, mine: false }),
    ]);
  });

  it('9. Súper Admin ve quién pregunta y responde; la otra tienda lo lee solo con el alias', async () => {
    const pending = (await inbox.questions({ status: 'pending', route_id: routeId } as never)).data;
    expect(pending).toEqual([
      expect.objectContaining({
        id: questionId,
        person_name: expect.stringContaining(SECRET),
        store_name: expect.stringContaining(SECRET),
      }),
    ]);
    await inbox.answer({ user: { id: author } } as never, questionId, {
      answer: 'Ábrelas y toca «Unir».',
    });
    const { me } = await talk(anaHere());
    const [question] = (await talk(betoThere())).questions;
    expect(question).toMatchObject({
      author: { alias: me.alias },
      body: '¿Cómo junto dos mesas?',
      answer: 'Ábrelas y toca «Unir».',
      slide_title: 'Abrir la mesa',
      mine: false,
    });
    expect(Object.keys(question.author)).toEqual(['alias']);
    // La misma persona en otra tienda es otra: ni su alias ni su «mío».
    const there = await talk(anaThere());
    expect(there.me.alias).not.toBe(me.alias);
    expect(there.questions[0].mine).toBe(false);
  });

  it('10. nada de lo que recibieron las tiendas dice quién es alguien ni de dónde', async () => {
    expect(sent.length).toBeGreaterThan(20);
    const everything = sent.join('\n');
    for (const secret of [SECRET, SECRET.toLowerCase(), 'Persona', '@example.com'])
      expect(everything).not.toContain(secret);
    for (const field of ['user_id', 'store_id', 'learner_id', 'organization_id', 'person_name', 'store_name'])
      expect(everything).not.toContain(`"${field}"`);
  });
});
