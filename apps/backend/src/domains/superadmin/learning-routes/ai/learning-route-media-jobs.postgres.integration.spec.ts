import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import type { LearningSlideInput } from '../../../../common/learning-routes/learning-routes.contract';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { LearningRouteMediaService } from '../../../video-library/learning-routes/learning-route-media.service';
import type { SaveLearningRouteDto } from '../dto/learning-route.dto';
import { LearningRoutesAdminService } from '../learning-routes-admin.service';
import {
  LearningRouteMediaJobsService,
  MEDIA_ATTEMPTS,
  MEDIA_ERRORS,
} from './learning-route-media-jobs.service';
import type { MediaJob } from './learning-routes-ai.queue';

/**
 * Como equipo de Vendix en Súper Admin, quiero las voces y las imágenes de toda la ruta
 * sin pagar dos veces la misma ni perder las listas cuando una falla.
 *
 * Postgres real; la IA, la cola y los archivos son de mentira: nada se gasta.
 */
describeDestructiveE2E('Voces e imágenes de las rutas contra Postgres real (QUI-1503)', () => {
  jest.setTimeout(90_000);
  const run = Date.now();
  const prisma = new GlobalPrismaService();
  const s3 = {
    signUrl: async (key: string) => `https://firmado.example/${key}`,
    uploadFile: jest.fn(async () => undefined),
    uploadImage: jest.fn(async (_file: Buffer, key: string) => ({ key })),
  };
  const ai = { runSpeech: jest.fn(), runImage: jest.fn() };
  const media = new LearningRouteMediaService(prisma, s3 as never);
  const admin = new LearningRoutesAdminService(prisma, media, s3 as never);

  /** Como BullMQ: un trabajo con el mismo id no entra dos veces mientras esté en la cola. */
  const waiting = new Map<string, MediaJob>();
  const queue = {
    add: jest.fn(async (_name: string, data: MediaJob, { jobId }: { jobId: string }) => {
      if (!waiting.has(jobId)) waiting.set(jobId, data);
    }),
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
    for (const job of batch)
      for (let attempt = 1; attempt <= MEDIA_ATTEMPTS; attempt += 1) {
        try {
          await jobs.run(job, attempt === MEDIA_ATTEMPTS);
          break;
        } catch {
          // La cola lo intenta otra vez.
        }
      }
  };

  let author: number;
  let imageModel: number;
  const slide = (title: string, over: Partial<LearningSlideInput> = {}): LearningSlideInput => ({
    key: randomUUID(),
    kind: 'text',
    title,
    content: { version: 1, theme: 'brand_dark', blocks: [{ id: 't', type: 'title', text: title }] },
    layout: 'image_right',
    effect: 'fade',
    advance: 'auto',
    image_key: null,
    image_alt: '',
    video_id: null,
    script: `Guion de ${title} ${run} ${randomUUID()}`,
    ...over,
  });
  const save = (id: number, revision: number, slides: LearningSlideInput[]) =>
    admin.saveDraft(id, {
      revision,
      title: `Meseros ${run}`,
      summary: '',
      description: '',
      thumbnail_key: null,
      industries: [],
      roles: [],
      slides,
      exam: { enabled: false, questions: [] },
    } as unknown as SaveLearningRouteDto);
  const newRoute = async (slides: LearningSlideInput[]) => {
    const { id, revision } = await admin.create(author, { title: `Ruta ${run}` });
    return save(id, revision, slides);
  };
  const audio = (...slides: LearningSlideInput[]) =>
    slides.map(({ key }) => ({ kind: 'audio' as const, slide_key: key }));
  const image = (slide: LearningSlideInput, prompt?: string) => [
    { kind: 'image' as const, slide_key: slide.key, ...(prompt && { prompt }) },
  ];
  const audioStates = async (id: number) =>
    (await admin.findOne(id)).slides.map((s) => s.audio_state);
  const statuses = async (id: number) => (await jobs.list(id)).map((job) => job.status);
  const spoken = () => ai.runSpeech.mock.calls.map(([, variables]) => variables.text);

  beforeAll(async () => {
    assertDisposableDatabase();
    await prisma.$connect();
    const organization = await prisma.organizations.create({
      data: { name: 'Org', slug: `org-ia-${run}`, email: `org-ia-${run}@example.com` },
    });
    author = (
      await prisma.users.create({
        data: {
          username: `autora-ia-${run}`,
          email: `autora-ia-${run}@example.com`,
          password: 'x',
          first_name: 'Autora',
          last_name: 'Prueba',
          organization_id: organization.id,
        },
      })
    ).id;
    await prisma.ai_engine_configs.create({
      data: {
        provider: 'proveedor-de-prueba',
        sdk_type: 'openai_compatible',
        label: `Voz ${run}`,
        model_id: `voz-de-prueba-${run}`,
        model_type: 'speech',
        is_active: true,
      },
    });
    imageModel = (
      await prisma.ai_engine_configs.create({
        data: {
          provider: 'proveedor-de-prueba',
          sdk_type: 'openai_compatible',
          label: `Imagen ${run}`,
          model_id: `imagen-de-prueba-${run}`,
          model_type: 'image',
          is_active: true,
        },
      })
    ).id;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    waiting.clear();
    ai.runSpeech.mockResolvedValue({
      success: true,
      audioBase64: Buffer.from('audio').toString('base64'),
      contentType: 'audio/mpeg',
    });
    ai.runImage.mockResolvedValue({
      success: true,
      imageBase64: Buffer.from('imagen').toString('base64'),
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('dos toques seguidos pagan una sola voz, y pedirla después tampoco cobra', async () => {
    const one = slide('Uno');
    const route = await newRoute([one]);
    const [first, second] = await Promise.all([
      jobs.request(route.id, author, audio(one)),
      jobs.request(route.id, author, audio(one)),
    ]);
    expect([first[0].status, second[0].status]).toEqual(['pending', 'pending']);
    expect(waiting.size).toBe(1);
    // Aunque el trabajo llegue repetido a dos procesos.
    const [job] = [...waiting.values()];
    await Promise.all([jobs.run(job, true), jobs.run(job, true)]);
    expect(ai.runSpeech).toHaveBeenCalledTimes(1);
    expect(await audioStates(route.id)).toEqual(['current']);

    expect((await jobs.request(route.id, author, audio(one)))[0].status).toBe('ready');
    await work();
    expect(ai.runSpeech).toHaveBeenCalledTimes(1);
  });

  it('el mismo guion en otra ruta usa la misma voz', async () => {
    const script = `Texto compartido ${run}`;
    const [one, two] = [slide('Uno', { script }), slide('Dos', { script: `  ${script}\n` })];
    const [a, b] = [await newRoute([one]), await newRoute([two])];
    await jobs.request(a.id, author, audio(one));
    await jobs.request(b.id, author, audio(two));
    await work();
    expect(ai.runSpeech).toHaveBeenCalledTimes(1);
    expect([await audioStates(a.id), await audioStates(b.id)]).toEqual([['current'], ['current']]);
  });

  it('al cambiar un guion solo esa queda desactualizada y solo esa se vuelve a pagar', async () => {
    const [one, two] = [slide('Uno'), slide('Dos')];
    let route = await newRoute([one, two]);
    await jobs.request(route.id, author, audio(one, two));
    await work();
    const edited = { ...two, script: `${two.script} con otro final` };
    route = await save(route.id, route.revision, [one, edited]);
    expect(await audioStates(route.id)).toEqual(['current', 'outdated']);

    ai.runSpeech.mockClear();
    await jobs.request(route.id, author, audio(one, edited));
    await work();
    expect(spoken()).toEqual([edited.script]);
    expect(await audioStates(route.id)).toEqual(['current', 'current']);
  });

  it('si una falla, las demás quedan listas y se reintenta solo esa', async () => {
    const [one, two, three] = [slide('Uno'), slide('Dos'), slide('Tres')];
    const route = await newRoute([one, two, three]);
    const fine = ai.runSpeech.getMockImplementation();
    ai.runSpeech.mockImplementation(async (key, variables, ...rest) =>
      variables.text === two.script
        ? { success: false, error: 'detalle interno del proveedor', statusCode: 400 }
        : fine!(key, variables, ...rest),
    );
    await jobs.request(route.id, author, audio(one, two, three));
    await work();
    expect(await statuses(route.id)).toEqual(['ready', 'failed', 'ready']);
    // La persona lee una frase nuestra, no el error del proveedor.
    expect((await jobs.list(route.id))[1].error).toBe(MEDIA_ERRORS.audio);
    expect(ai.runSpeech).toHaveBeenCalledTimes(3);

    ai.runSpeech.mockClear();
    ai.runSpeech.mockImplementation(fine!);
    await jobs.request(route.id, author, audio(one, two, three));
    await work();
    expect(spoken()).toEqual([two.script]);
    expect(await statuses(route.id)).toEqual(['ready', 'ready', 'ready']);
  });

  it('un tropiezo pasajero del proveedor se reintenta solo', async () => {
    const one = slide('Uno');
    const route = await newRoute([one]);
    ai.runSpeech.mockResolvedValueOnce({ success: false, error: 'ocupado', statusCode: 503 });
    await jobs.request(route.id, author, audio(one));
    await work();
    expect(ai.runSpeech).toHaveBeenCalledTimes(2);
    expect(await statuses(route.id)).toEqual(['ready']);
  });

  it('una voz atrasada de un guion viejo no reemplaza a la nueva', async () => {
    const one = slide('Uno');
    let route = await newRoute([one]);
    await jobs.request(route.id, author, audio(one));
    const [old] = [...waiting.values()];
    waiting.clear();
    const edited = { ...one, script: `${one.script} nuevo` };
    route = await save(route.id, route.revision, [edited]);
    await jobs.request(route.id, author, audio(edited));
    await work();
    await jobs.run(old, true);
    expect(await audioStates(route.id)).toEqual(['current']);
  });

  it('la imagen llega a la diapositiva; pedir otra versión sí crea otra', async () => {
    const one = slide('Uno');
    const route = await newRoute([one]);
    await jobs.request(route.id, author, image(one, 'Un mesero sonriendo'));
    await jobs.request(route.id, author, image(one, 'Un mesero sonriendo'));
    await work();
    expect(ai.runImage).toHaveBeenCalledTimes(1);
    const [job] = await jobs.list(route.id);
    const first = (await admin.findOne(route.id)).slides[0].image_key;
    expect(job).toMatchObject({
      status: 'ready',
      prompt: 'Un mesero sonriendo',
      image: { key: first, url: `https://firmado.example/${first}`, replaces: null },
    });

    // «Otra versión», sin escribir la descripción de nuevo.
    await jobs.request(route.id, author, image(one));
    await work();
    expect(ai.runImage).toHaveBeenCalledTimes(2);
    expect((await admin.findOne(route.id)).slides[0].image_key).not.toBe(first);
  });

  it('no pisa la imagen que una persona puso mientras tanto', async () => {
    const one = slide('Uno');
    const route = await newRoute([one]);
    await jobs.request(route.id, author, image(one, 'Una cocina'));
    const chosen = 'global/learning-routes/images/escogida.webp';
    await save(route.id, route.revision, [{ ...one, image_key: chosen }]);
    await work();
    expect((await admin.findOne(route.id)).slides[0].image_key).toBe(chosen);
  });

  it('si se deshizo la propuesta que la pidió, no se pone sola; pedirla de nuevo no la vuelve a pagar', async () => {
    const one = slide('Uno');
    const route = await newRoute([one]);
    await jobs.request(route.id, author, image(one, 'Una vitrina'));
    await jobs.releaseImage(route.id, one.key);
    await work();
    expect((await admin.findOne(route.id)).slides[0].image_key).toBeNull();
    const [job] = await jobs.list(route.id);
    expect(job).toMatchObject({ status: 'ready', image: { replaces: '' } });

    await jobs.request(route.id, author, image(one, 'Una vitrina'));
    expect(ai.runImage).toHaveBeenCalledTimes(1);
    expect((await admin.findOne(route.id)).slides[0].image_key).toBe(job.image!.key);
  });

  it('un tropiezo al guardar el archivo no vuelve a pagar la voz ni la imagen', async () => {
    const one = slide('Uno');
    const route = await newRoute([one]);
    s3.uploadFile.mockRejectedValueOnce(new Error('S3 no responde'));
    s3.uploadImage.mockRejectedValueOnce(new Error('S3 no responde'));
    await jobs.request(route.id, author, [...audio(one), ...image(one, 'Una bodega')]);
    await work();
    expect(await statuses(route.id)).toEqual(['ready', 'ready']);
    expect([ai.runSpeech.mock.calls.length, ai.runImage.mock.calls.length]).toEqual([1, 1]);
  });

  it('si el proceso murió con la pieza, dice cuándo retomarla y después la termina', async () => {
    const one = slide('Uno');
    const route = await newRoute([one]);
    await jobs.request(route.id, author, audio(one));
    const [job] = [...waiting.values()];
    const until = new Date(Date.now() + 60_000);
    const lock = (locked_until: Date) =>
      prisma.learning_route_media.update({ where: { id: job.media_id }, data: { locked_until } });
    await lock(until);
    expect(await jobs.run(job, false)).toEqual(until);
    expect(ai.runSpeech).not.toHaveBeenCalled();

    // Recién vencido, la cola ya la va a retomar: todavía no se da por perdida.
    await lock(new Date(Date.now() - 1_000));
    expect(await statuses(route.id)).toEqual(['pending']);
    expect(await jobs.run(job, false)).toBeNull();
    expect(await statuses(route.id)).toEqual(['ready']);
  });

  it('sin un modelo de imágenes activo lo dice y no encola nada', async () => {
    const one = slide('Uno');
    const route = await newRoute([one]);
    const active = await prisma.ai_engine_configs.findMany({
      where: { model_type: 'image', is_active: true },
      select: { id: true },
    });
    expect(active.map(({ id }) => id)).toContain(imageModel);
    const turn = (is_active: boolean) =>
      prisma.ai_engine_configs.updateMany({
        where: { id: { in: active.map(({ id }) => id) } },
        data: { is_active },
      });
    await turn(false);
    try {
      const [job] = await jobs.request(route.id, author, image(one, 'Una mesa'));
      expect(job).toMatchObject({ status: 'failed', error: MEDIA_ERRORS.image_config });
      expect(waiting.size).toBe(0);
    } finally {
      await turn(true);
    }
  });

  it('dice qué falta sin gastar, pieza por pieza', async () => {
    const [mute, fine] = [slide('Muda', { script: '  ' }), slide('Buena')];
    const route = await newRoute([mute, fine]);
    const answer = await jobs.request(route.id, author, [
      ...audio(mute, fine, slide('Sin guardar')),
      ...image(fine),
    ]);
    expect(answer.map((job) => job.error)).toEqual([
      MEDIA_ERRORS.no_script,
      null,
      MEDIA_ERRORS.no_slide,
      MEDIA_ERRORS.no_prompt,
    ]);
    expect(waiting.size).toBe(1);
  });

  it('nunca publica: la versión que ven las tiendas no cambia', async () => {
    const one = slide('Uno');
    const route = await newRoute([one]);
    await jobs.request(route.id, author, [...audio(one), ...image(one, 'Una mesa')]);
    await work();
    expect(await admin.findOne(route.id)).toMatchObject({ status: 'draft', published_version: null });

    const { route: live } = await admin.publish(author, route.id, {
      revision: (await admin.findOne(route.id)).revision,
    });
    const before = await prisma.learning_route_versions.findMany({ where: { route_id: route.id } });
    await jobs.request(route.id, author, image(one, 'Otra mesa'));
    await work();
    expect(await admin.findOne(route.id)).toMatchObject({
      published_version: live.published_version,
      has_unpublished_changes: true,
    });
    expect(await prisma.learning_route_versions.findMany({ where: { route_id: route.id } })).toEqual(
      before,
    );
  });

  it('la migración corre dos veces sin tocar filas ni usar CASCADE', async () => {
    const sql = readFileSync(
      join(__dirname, '../../../../../prisma/migrations/20270628110000_learning_routes_ai/migration.sql'),
      'utf8',
    );
    expect(sql.replace(/--.*$/gm, '')).not.toMatch(/CASCADE|DROP |TRUNCATE|DELETE FROM|^\s*UPDATE /im);
    const requests = await prisma.learning_route_media_requests.count();
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query(`BEGIN;\n${sql}\nCOMMIT;`);
      // Lo que alguien edite en Súper Admin se queda.
      await client.query(
        `UPDATE ai_engine_applications SET name = 'Editada' WHERE key = 'learning_route_image'`,
      );
      await client.query(`BEGIN;\n${sql}\nCOMMIT;`);
    } finally {
      await client.end();
    }
    expect(await prisma.learning_route_media_requests.count()).toBe(requests);
    const apps = await prisma.ai_engine_applications.findMany({
      where: { key: { startsWith: 'learning_route_' } },
      orderBy: { key: 'asc' },
      select: { key: true, name: true, config_id: true },
    });
    expect(apps.map((app) => [app.key, app.config_id])).toEqual([
      ['learning_route_designer', null],
      ['learning_route_image', null],
      ['learning_route_voice', null],
    ]);
    expect(apps[1].name).toBe('Editada');
  });
});
