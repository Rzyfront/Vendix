import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ValidationPipe } from '@nestjs/common';
import { Client } from 'pg';
import { ResponseService } from '../../../common/responses/response.service';
import type { LearningSlideInput } from '../../../common/learning-routes/learning-routes.contract';
import { learningScriptHash } from '../../../common/learning-routes/script-hash';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../testing/destructive-e2e.guard';
import { SaveLearningRouteDto } from '../../superadmin/learning-routes/dto/learning-route.dto';
import { LearningRoutesAdminService } from '../../superadmin/learning-routes/learning-routes-admin.service';
import { VideoLibraryAdminService } from '../../superadmin/video-library/video-library-admin.service';
import { VideoSeriesService } from '../../superadmin/video-library/series/video-series.service';
import { LearningPathsService } from '../series/learning-paths.service';
import { LearningRouteExamDto } from './dto/learning-route-exam.dto';
import { LearningRouteProgressDto } from './dto/learning-route-progress.dto';
import { LearnerService, type LearningSessionUser } from './learner.service';
import { LearningRouteMediaService } from './learning-route-media.service';
import { LearningRoutesController } from './learning-routes.controller';
import { LearningRoutesService } from './learning-routes.service';

/**
 * Como mesero de un restaurante, quiero aprender con rutas de mi industria y mi rol
 * y seguir donde iba, sin que nadie de otra tienda sepa quién soy.
 *
 * Dos tiendas de dos organizaciones y dos personas, contra Postgres real.
 */
describeDestructiveE2E('Rutas de aprendizaje contra Postgres real (QUI-1503)', () => {
  jest.setTimeout(90_000);
  const run = Date.now();
  const prisma = new GlobalPrismaService();
  const s3 = { signUrl: async (key: string) => `https://firmado.example/${key}` };
  const media = new LearningRouteMediaService(prisma, s3 as never);
  const learners = new LearnerService(prisma);
  const store = new LearningRoutesController(
    new LearningRoutesService(prisma, learners, media),
    learners,
    new ResponseService(),
  );
  const admin = new LearningRoutesAdminService(prisma, media, s3 as never);
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: true },
  });

  let author: number;
  let restaurant: number;
  let shop: number;
  let ana: number;
  let beto: number;
  let publishedVideo: number;
  let draftVideo: number;
  let newVideo: (title: string, status: 'PUBLISHED' | 'DRAFT') => Promise<number>;

  const systemRole = (name: string) => ({
    roles: { name, is_system_role: true, organization_id: null },
  });
  /** Lo que deja la sesión: mesero en el restaurante, cajero en el almacén. */
  const as = (user: number, storeId: number, ...roles: string[]) => ({
    user: { id: user, store_id: storeId, user_roles: roles.map(systemRole) } as LearningSessionUser,
  });

  const slide = (title: string, over: Partial<LearningSlideInput> = {}): LearningSlideInput => ({
    key: randomUUID(),
    kind: 'text',
    title,
    content: {
      version: 1,
      theme: 'brand_dark',
      blocks: [{ id: 't', type: 'title', text: title }],
    },
    layout: 'image_right',
    effect: 'slide_left',
    advance: 'auto',
    image_key: null,
    image_alt: '',
    video_id: null,
    script: `Guion de ${title}`,
    ...over,
  });
  const save = async (
    id: number,
    revision: number,
    slides: LearningSlideInput[],
    over: Partial<SaveLearningRouteDto> = {},
  ) => {
    // Por el mismo filtro que recibe la petición real.
    const dto: SaveLearningRouteDto = await pipe.transform(
      JSON.parse(
        JSON.stringify({
          revision,
          title: `Meseros ${run}`,
          summary: '',
          description: '',
          thumbnail_key: null,
          industries: ['restaurant'],
          roles: ['waiter'],
          slides,
          exam: { enabled: false, questions: [] },
          ...over,
        }),
      ),
      { type: 'body', metatype: SaveLearningRouteDto },
    );
    return admin.saveDraft(id, dto);
  };
  const newRoute = async (slides: LearningSlideInput[], over: Partial<SaveLearningRouteDto> = {}) => {
    const { id, revision } = await admin.create(author, { title: `Ruta ${run}` });
    return save(id, revision, slides, over);
  };
  const published = async (slides: LearningSlideInput[], over: Partial<SaveLearningRouteDto> = {}) => {
    const draft = await newRoute(slides, over);
    return (await admin.publish(author, draft.id, { revision: draft.revision })).route;
  };
  const progress = (req: ReturnType<typeof as>, id: number, slide_key: string, seconds: number, finished?: true) =>
    store.saveProgress(req, id, { slide_key, seconds, ...(finished && { finished }) }).then((r) => r.data);

  beforeAll(async () => {
    assertDisposableDatabase();
    await prisma.$connect();
    const person = async (organization_id: number, name: string) =>
      (
        await prisma.users.create({
          data: {
            username: `${name}-${run}`,
            email: `${name}-${run}@example.com`,
            password: 'x',
            first_name: `Nombre${name}`,
            last_name: `Apellido${name}`,
            organization_id,
          },
        })
      ).id;
    const place = async (name: string, industry: 'restaurant' | 'retail') => {
      const organization = await prisma.organizations.create({
        data: { name: `Org ${name}`, slug: `org-${name}-${run}`, email: `org-${name}-${run}@example.com` },
      });
      const created = await prisma.stores.create({
        data: {
          name: `Tienda${name}`,
          slug: `tienda-${name}-${run}`,
          organization_id: organization.id,
          industries: [industry],
        },
      });
      return { organization: organization.id, store: created.id };
    };
    const one = await place('sabor', 'restaurant');
    const two = await place('moda', 'retail');
    restaurant = one.store;
    shop = two.store;
    author = await person(one.organization, 'autora');
    ana = await person(one.organization, 'ana');
    beto = await person(two.organization, 'beto');
    const category = await prisma.video_categories.create({
      data: { name: `Cat ${run}`, slug: `cat-${run}` },
    });
    newVideo = async (title, status) =>
      (
        await prisma.videos.create({
          data: {
            title,
            slug: `${title}-${run}`,
            summary: title,
            video_url: `https://videos.example/${title}`,
            duration_seconds: 200,
            status,
            category_id: category.id,
          },
        })
      ).id;
    publishedVideo = await newVideo('mesas', 'PUBLISHED');
    draftVideo = await newVideo('borrador', 'DRAFT');
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('el mesero ve primero lo de su industria y rol; una tienda nunca ve borradores', async () => {
    const forWaiters = await published([slide('Uno')]);
    const forCashiers = await published([slide('Uno')], { roles: ['cashier'] });
    const forShops = await published([slide('Uno')], { industries: ['retail'], roles: ['cashier'] });
    const draft = await newRoute([slide('Uno')]);

    const ids = async (req: ReturnType<typeof as>) => {
      const { data } = await store.list(req);
      return [data.for_you, data.your_industry, data.others].map((group) => group.map((r) => r.id));
    };
    const [mine, industry, others] = await ids(as(ana, restaurant, 'waiter'));
    expect(mine).toContain(forWaiters.id);
    expect(industry).toContain(forCashiers.id);
    expect(others).toContain(forShops.id);
    expect([...mine, ...industry, ...others]).not.toContain(draft.id);
    await expect(store.getOne(as(ana, restaurant), draft.id)).rejects.toMatchObject({
      errorCode: 'SYS_NOT_FOUND_001',
    });

    // Un rol propio de la tienda, aunque se llame igual, no tiene rol conocido.
    const custom = as(ana, restaurant);
    custom.user.user_roles = [
      { roles: { name: 'waiter', is_system_role: false, organization_id: 1 } },
    ];
    const [none, all] = await ids(custom);
    expect(none).toEqual([]);
    expect(all).toEqual(expect.arrayContaining([forWaiters.id, forCashiers.id]));
  });

  it('editar después de publicar no cambia lo que ven las tiendas', async () => {
    const slides = [slide('Uno'), slide('Dos', { kind: 'video', video_id: publishedVideo })];
    const route = await published(slides);
    const before = (await store.getOne(as(ana, restaurant), route.id)).data;
    expect(before.slides.map((s) => s.title)).toEqual(['Uno', 'Dos']);
    expect(before.slides[1].video).toMatchObject({ id: publishedVideo, duration_seconds: 200 });

    const edited = await save(route.id, route.revision, [slides[1]], {
      title: 'Otro nombre',
      industries: ['gym'],
      roles: [],
    });
    expect(edited).toMatchObject({ status: 'published', has_unpublished_changes: true });
    expect((await store.getOne(as(ana, restaurant), route.id)).data).toEqual(before);

    const again = await admin.publish(author, route.id, { revision: edited.revision });
    expect(again.route).toMatchObject({ published_version: 2, has_unpublished_changes: false });
    expect((await store.getOne(as(ana, restaurant), route.id)).data.slides).toHaveLength(1);

    // Historial y restaurar: el borrador vuelve a la 1 y las tiendas siguen en la 2.
    expect((await admin.versions(route.id)).map((v) => [v.version, v.is_current])).toEqual([
      [2, true],
      [1, false],
    ]);
    const restored = await admin.restore(route.id, 1, again.route.revision);
    expect(restored.slides.map((s) => s.key)).toEqual(slides.map((s) => s.key));
    expect(restored).toMatchObject({ roles: ['waiter'], has_unpublished_changes: true });
    expect((await store.getOne(as(ana, restaurant), route.id)).data.version).toBe(2);

    await admin.unpublish(route.id);
    await expect(store.getOne(as(ana, restaurant), route.id)).rejects.toMatchObject({
      errorCode: 'SYS_NOT_FOUND_001',
    });
    expect(await admin.versions(route.id)).toHaveLength(2);
  });

  it('quien guarda sobre una versión vieja del borrador no pisa a nadie', async () => {
    const draft = await newRoute([slide('Uno')]);
    const attempts = await Promise.allSettled([
      save(draft.id, draft.revision, [slide('A')]),
      save(draft.id, draft.revision, [slide('B')]),
    ]);
    expect(attempts.map((a) => a.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(attempts.find((a) => a.status === 'rejected')).toMatchObject({
      reason: { errorCode: 'SYS_CONFLICT_001' },
    });
    expect((await admin.findOne(draft.id)).slides).toHaveLength(1);
  });

  it('no publica con un video sin publicar ni guarda uno que no existe', async () => {
    const draft = await newRoute([slide('Uno', { kind: 'video', video_id: draftVideo })]);
    await expect(
      admin.publish(author, draft.id, { revision: draft.revision }),
    ).rejects.toMatchObject({ errorCode: 'SYS_VALIDATION_001' });
    await expect(
      save(draft.id, draft.revision, [slide('Uno', { kind: 'video', video_id: 2147483647 })]),
    ).rejects.toMatchObject({ errorCode: 'VIDEO_NOT_FOUND' });
  });

  it('la voz se paga una vez: solo se desactualiza la que cambió, y volver la recupera', async () => {
    const [one, two] = [slide('Uno'), slide('Dos')];
    let draft = await newRoute([one, two]);
    for (const item of [one, two])
      await admin.attachAudio(draft.id, item.key, {
        audio_key: `global/learning-routes/audio/${item.key}.mp3`,
        script_hash: learningScriptHash(item.script),
        seconds: 9,
        voice: 'voz-de-prueba',
      });
    const states = (route: typeof draft) => route.slides.map((s) => s.audio_state);
    // Poner la voz no choca con quien está editando.
    draft = await save(draft.id, draft.revision, [one, { ...two, script: 'Otro guion' }]);
    expect(states(draft)).toEqual(['current', 'outdated']);

    const result = await admin.publish(author, draft.id, { revision: draft.revision });
    expect(result.silenced_slides).toEqual([two.key]);
    const seen = (await store.getOne(as(ana, restaurant), draft.id)).data.slides;
    expect(seen.map((s) => !!s.audio_url)).toEqual([true, false]);

    // Quitarla y deshacer, o duplicarla, conserva la voz.
    draft = await save(draft.id, draft.revision, [one]);
    const copy = { ...one, key: randomUUID(), copy_audio_from: one.key };
    draft = await save(draft.id, draft.revision, [two, one, copy]);
    expect(states(draft)).toEqual(['current', 'current', 'current']);
    const twin = await admin.duplicate(author, draft.id);
    expect(states(twin)).toEqual(['current', 'current', 'current']);
    expect(twin).toMatchObject({ status: 'draft', published_version: null });
    expect(twin.slides.map((s) => s.key)).not.toContain(one.key);
  });

  it('una voz atrasada no reemplaza a la vigente, y copiar una copia conserva la voz', async () => {
    const one = slide('Uno', { script: 'Guion nuevo' });
    let draft = await newRoute([one]);
    const attach = (name: string, script: string) =>
      admin.attachAudio(draft.id, one.key, {
        audio_key: `global/learning-routes/audio/${name}.mp3`,
        script_hash: learningScriptHash(script),
        seconds: 9,
        voice: 'voz-de-prueba',
      });
    // Sin una vigente se guarda aunque ya no coincida.
    await attach('vieja', 'Guion viejo');
    expect((await admin.findOne(draft.id)).slides[0].audio_state).toBe('outdated');
    await attach('nueva', 'Guion nuevo');
    await attach('atrasada', 'Guion viejo');
    const [seen] = (await admin.findOne(draft.id)).slides;
    expect(seen.audio_state).toBe('current');
    expect(seen.audio_url).toContain('nueva.mp3');

    const copy = { ...one, key: randomUUID(), copy_audio_from: one.key };
    const second = { ...one, key: randomUUID(), copy_audio_from: copy.key };
    draft = await save(draft.id, draft.revision, [one, copy, second]);
    expect(draft.slides.map((s) => s.audio_state)).toEqual(['current', 'current', 'current']);
  });

  it('un video puesto como bloque cuenta en el tiempo y no se borra mientras un borrador lo usa', async () => {
    const library = new VideoLibraryAdminService(prisma, s3 as never);
    const video = await newVideo('bloque', 'PUBLISHED');
    const base = slide('Uno');
    const withVideo = {
      ...base,
      content: {
        ...base.content,
        blocks: [...base.content.blocks, { id: 'v', type: 'video' as const, video_id: video }],
      },
    };
    const route = await published([withVideo]);
    expect(route.duration_seconds).toBe(205);
    expect((await store.getOne(as(ana, restaurant), route.id)).data.duration_seconds).toBe(205);
    await expect(library.deleteVideo(video)).rejects.toMatchObject({ errorCode: 'SYS_IN_USE_001' });

    // Fuera del borrador se puede borrar, y restaurar la versión que lo tenía deja guardar.
    const without = await save(route.id, route.revision, [base]);
    await library.deleteVideo(video);
    const restored = await admin.restore(route.id, 1, without.revision);
    expect(restored.slides[0].content.blocks.map((block) => block.id)).toEqual(['t']);
    await expect(save(route.id, restored.revision, [base])).resolves.toMatchObject({
      id: route.id,
    });
  });

  it('el examen no trae las respuestas, se califica al contestar y guarda el último resultado', async () => {
    const exam = {
      enabled: true,
      questions: ['a', 'b', 'c'].map((id) => ({
        id,
        question: `Pregunta ${id}`,
        options: ['Una', 'Otra'],
        correct: 1,
        explanation: `Explicación ${id}`,
      })),
    };
    const slides = [slide('Uno'), slide('Dos')];
    const over = { industries: [], roles: [], exam } as unknown as Partial<SaveLearningRouteDto>;
    const route = await published(slides, over);
    const anaHere = as(ana, restaurant);
    const seen = async (req = anaHere) => (await store.getOne(req, route.id)).data;
    const answer = async (picks: Record<string, number>, version = 1, req = anaHere) => {
      const dto: LearningRouteExamDto = await pipe.transform(
        {
          version,
          answers: Object.entries(picks).map(([question_id, option]) => ({ question_id, option })),
        },
        { type: 'body', metatype: LearningRouteExamDto },
      );
      return (await store.answerExam(req, route.id, dto)).data;
    };

    const before = await seen();
    expect(before.exam?.questions[0]).toEqual({
      id: 'a',
      question: 'Pregunta a',
      options: ['Una', 'Otra'],
    });
    expect(before.exam_result).toBeNull();
    const sent = JSON.stringify([before, await store.list(anaHere)]);
    for (const secret of ['Explicación', '"correct"', '"explanation"'])
      expect(sent).not.toContain(secret);

    // A medias responde pregunta por pregunta y no guarda.
    expect(await answer({ a: 0 })).toEqual({
      answers: [
        { question_id: 'a', is_correct: false, correct_option: 1, explanation: 'Explicación a' },
      ],
      result: null,
    });
    expect((await seen()).exam_result).toBeNull();

    await progress(anaHere, route.id, slides[0].key, 3);
    const { progress: kept } = await seen();
    expect((await answer({ a: 0, b: 1, c: 1 })).result).toMatchObject({ correct: 2, total: 3 });
    expect(await seen()).toMatchObject({
      exam_result: { version: 1, correct: 2, total: 3 },
      progress: kept,
    });

    // De cada persona en cada tienda, y repetir deja el último.
    expect((await seen(as(ana, shop))).exam_result).toBeNull();
    expect((await seen(as(beto, shop))).exam_result).toBeNull();
    await answer({ a: 0, b: 0, c: 0 }, 1, as(beto, shop));
    await answer({ a: 1, b: 1, c: 1 });
    expect((await seen()).exam_result).toMatchObject({ correct: 3, total: 3 });
    expect((await seen(as(beto, shop))).exam_result).toMatchObject({ correct: 0, total: 3 });

    for (const bad of [{ x: 0 }, { a: 2 }] as Record<string, number>[])
      await expect(answer(bad)).rejects.toMatchObject({ errorCode: 'SYS_VALIDATION_001' });
    await expect(answer({ a: 1 }, 9)).rejects.toMatchObject({ errorCode: 'SYS_NOT_FOUND_001' });
    await expect(
      pipe.transform(
        { version: 1, answers: [{ question_id: 'a', option: 1 }], user_id: beto },
        { type: 'body', metatype: LearningRouteExamDto },
      ),
    ).rejects.toThrow();

    // Quien tenía la versión anterior abierta termina con esa.
    const edited = await save(route.id, route.revision, slides, {
      ...over,
      exam: {
        enabled: true,
        questions: exam.questions.map((item) => ({ ...item, correct: 0 })),
      },
    });
    await admin.publish(author, route.id, { revision: edited.revision });
    expect((await answer({ a: 1, b: 1, c: 1 }, 1)).result).toMatchObject({ version: 1, correct: 3 });
    expect((await answer({ a: 1, b: 1, c: 1 }, 2)).result).toMatchObject({ version: 2, correct: 0 });

    await admin.unpublish(route.id);
    await expect(answer({ a: 1 }, 2)).rejects.toMatchObject({ errorCode: 'SYS_NOT_FOUND_001' });
  });

  it('el avance es de cada persona en cada tienda', async () => {
    const slides = [slide('Uno'), slide('Dos'), slide('Tres')];
    const route = await published(slides, { industries: [], roles: [] });
    const anaHere = as(ana, restaurant, 'waiter');
    const anaThere = as(ana, shop, 'cashier');
    const betoThere = as(beto, shop, 'cashier');
    const seen = async (req: ReturnType<typeof as>) =>
      (await store.getOne(req, route.id)).data.progress;

    // Dos pestañas a la vez, la primera vez: un solo aprendiz y un solo avance.
    await Promise.all([1, 2, 3].map(() => progress(anaHere, route.id, slides[1].key, 4)));
    expect(await seen(anaHere)).toMatchObject({
      status: 'in_progress',
      resume: { slide_key: slides[1].key, position: 2, seconds: 4 },
    });
    expect((await seen(anaThere)).status).toBe('not_started');
    expect((await seen(betoThere)).status).toBe('not_started');

    await progress(anaThere, route.id, slides[2].key, 1, true);
    await progress(betoThere, route.id, slides[0].key, 2);
    expect(await seen(anaHere)).toMatchObject({ status: 'in_progress', resume: { position: 2 } });
    expect((await seen(anaThere)).status).toBe('finished');
    expect(await seen(betoThere)).toMatchObject({ status: 'in_progress', resume: { position: 1 } });
    // Repasarla no la deja sin terminar.
    expect((await progress(anaThere, route.id, slides[0].key, 0)).status).toBe('finished');

    const rows = await prisma.learning_learners.findMany({ where: { user_id: { in: [ana, beto] } } });
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((row) => row.alias)).size).toBe(3);

    // Republicar sin la 2: quien la tenía abierta aún guarda, y al volver cae cerca.
    const edited = await save(route.id, route.revision, [slides[0], slides[2]], {
      industries: [],
      roles: [],
    });
    await admin.publish(author, route.id, { revision: edited.revision });
    await progress(anaHere, route.id, slides[1].key, 8);
    expect((await seen(anaHere)).resume).toMatchObject({
      slide_key: slides[2].key,
      position: 2,
      seconds: 0,
    });
    await expect(progress(anaHere, route.id, randomUUID(), 1)).rejects.toMatchObject({
      errorCode: 'SYS_VALIDATION_001',
    });
  });

  it('la persona y la tienda no se aceptan en el cuerpo, y sin tienda no hay respuesta', async () => {
    await expect(
      pipe.transform(
        { slide_key: randomUUID(), seconds: 1, user_id: beto, store_id: shop },
        { type: 'body', metatype: LearningRouteProgressDto },
      ),
    ).rejects.toThrow();
    const noStore = { user: { id: ana, store_id: null, user_roles: [] } as LearningSessionUser };
    await expect(store.list(noStore)).rejects.toMatchObject({ errorCode: 'STORE_CONTEXT_001' });
  });

  it('ninguna respuesta de tienda trae datos de otra persona ni de otra tienda', async () => {
    const slides = [slide('Uno')];
    const route = await published(slides, { industries: [], roles: [] });
    await progress(as(beto, shop), route.id, slides[0].key, 3);
    const learner = await learners.ensure({ user_id: beto, store_id: shop });
    await prisma.learning_route_ratings.create({
      data: { route_id: route.id, learner_id: learner.id, stars: 4 },
    });

    const anaHere = as(ana, restaurant);
    const list = await store.list(anaHere);
    const detail = await store.getOne(anaHere, route.id);
    const saved = await store.saveProgress(anaHere, route.id, { slide_key: slides[0].key, seconds: 1 });
    expect(detail.data.rating).toEqual({ average: 4, count: 1 });

    const all = JSON.stringify([list, detail, saved]);
    for (const secret of ['Nombre', 'Apellido', '@example.com', 'Tienda', `-${run}@`, learner.alias])
      expect(all).not.toContain(secret);
    const keys = new Set<string>();
    JSON.parse(all, (key, value) => (keys.add(key), value));
    for (const key of ['user_id', 'store_id', 'learner_id', 'created_by', 'created_by_id', 'organization_id', 'alias'])
      expect(keys.has(key)).toBe(false);
  });

  it('las series de solo video siguen igual y no se mezclan con las rutas', async () => {
    const events = { emit: jest.fn() };
    const series = new VideoSeriesService(prisma, events as never);
    const paths = new LearningPathsService(prisma, s3 as never);
    const route = await published([slide('Uno')]);
    const old = await series.create(author, {
      title: `Serie ${run}`,
      items: [{ video_id: publishedVideo }],
    });
    await series.publish(old.id);

    expect((await paths.list(ana)).map((p) => p.id)).toContain(old.id);
    expect((await paths.list(ana)).map((p) => p.id)).not.toContain(route.id);
    const { data } = await series.findAll({ limit: 100 });
    expect(data.map((item) => item.id)).toContain(old.id);
    expect(data.map((item) => item.id)).not.toContain(route.id);
    await expect(series.remove(route.id)).rejects.toMatchObject({ errorCode: 'SYS_NOT_FOUND_001' });
    await expect(admin.findOne(old.id)).rejects.toMatchObject({ errorCode: 'SYS_NOT_FOUND_001' });
  });

  it('borrar a la persona deja solo el alias, sin bloquear el borrado', async () => {
    const { organization_id } = await prisma.users.findUniqueOrThrow({ where: { id: ana } });
    const temp = await prisma.users.create({
      data: {
        username: `temp-${run}`,
        email: `temp-${run}@example.com`,
        password: 'x',
        first_name: 'T',
        last_name: 'T',
        organization_id,
      },
    });
    const learner = await learners.ensure({ user_id: temp.id, store_id: restaurant });
    await prisma.users.delete({ where: { id: temp.id } });
    expect(
      await prisma.learning_learners.findUniqueOrThrow({ where: { id: learner.id } }),
    ).toMatchObject({ alias: learner.alias, user_id: null, store_id: restaurant });
  });

  it('la migración corre dos veces sobre la base ya creada, sin tocar filas ni usar CASCADE', async () => {
    const sql = readFileSync(
      join(__dirname, '../../../../prisma/migrations/20270628090000_learning_routes_slides/migration.sql'),
      'utf8',
    );
    const statements = sql.replace(/--.*$/gm, '');
    expect(statements).not.toMatch(/CASCADE|DROP |TRUNCATE|DELETE FROM|^\s*UPDATE /im);
    const before = await prisma.video_series.count();
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      for (let i = 0; i < 2; i += 1) await client.query(`BEGIN;\n${sql}\nCOMMIT;`);
    } finally {
      await client.end();
    }
    expect(await prisma.video_series.count()).toBe(before);
    // Las reglas que Prisma no modela quedan puestas.
    const learner = await learners.ensure({ user_id: ana, store_id: shop });
    const route = await newRoute([slide('Uno')]);
    await expect(
      prisma.learning_route_ratings.create({
        data: { route_id: route.id, learner_id: learner.id, stars: 6 },
      }),
    ).rejects.toThrow();
  });
});
