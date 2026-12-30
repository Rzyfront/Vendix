import { GUARDS_METADATA } from '@nestjs/common/constants';
import { DelayedError } from 'bullmq';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { readFileSync } from 'fs';
import { join } from 'path';
import { LEARNING_ROUTES_AI_APPLICATIONS } from '../../../../../prisma/seeds/learning-routes-ai.application';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ROLES_KEY } from '../../../auth/decorators/roles.decorator';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { LearningAiRequestDto } from './dto/learning-ai.dto';
import { LearningRoutesAiController } from './learning-routes-ai.controller';
import { LearningRoutesAiProcessor } from './learning-routes-ai.processor';

describe('IA de rutas: quién entra y quién paga (QUI-1503)', () => {
  it('solo Súper Admin llega a los endpoints', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, LearningRoutesAiController)).toContain(RolesGuard);
    expect(Reflect.getMetadata(ROLES_KEY, LearningRoutesAiController)).toEqual([UserRole.SUPER_ADMIN]);
    // Ningún método afloja la regla de la clase.
    for (const name of ['propose', 'proposal', 'requestMedia', 'releaseImage', 'listMedia'] as const)
      expect(Reflect.getMetadata(ROLES_KEY, LearningRoutesAiController.prototype[name])).toBeUndefined();
  });

  it('el trabajo corre sin tienda aunque quien lo pidió tenga una en su sesión', async () => {
    const seen: unknown[] = [];
    const look = async () => {
      seen.push(RequestContextService.getContext());
      return { ok: false as const, error: '' };
    };
    const processor = new LearningRoutesAiProcessor({ propose: look } as never, { run: async () => void (await look()) } as never);
    const session = { user_id: 3, store_id: 55, organization_id: 9, is_super_admin: true, is_owner: false };
    await RequestContextService.run(session, async () => {
      for (const name of ['propose', 'media'])
        await processor.process({ name, data: { user_id: 3 }, attemptsMade: 0, opts: {} } as never);
    });
    expect(seen).toHaveLength(2);
    for (const context of seen as Record<string, unknown>[]) {
      expect(context.user_id).toBe(3);
      expect(context.store_id).toBeUndefined();
      expect(context.organization_id).toBeUndefined();
    }
  });

  it.each([{}, { draft: null }])('pedir una propuesta sin borrador se rechaza al validar: %j', (extra) => {
    const dto = plainToInstance(LearningAiRequestDto, { instruction: 'Hazla corta', history: [], ...extra });
    expect(validateSync(dto).map((error) => error.property)).toEqual(['draft']);
  });

  it('una pieza que otro proceso dejó a medias se retoma cuando vence su bloqueo', async () => {
    const until = new Date(Date.now() + 60_000);
    const moveToDelayed = jest.fn();
    const processor = new LearningRoutesAiProcessor({} as never, { run: async () => until } as never);
    const job = { name: 'media', data: { user_id: 3 }, attemptsMade: 0, opts: {}, moveToDelayed };
    await expect(processor.process(job as never, 'llave')).rejects.toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledWith(until.getTime() + 1_000, 'llave');
  });
});

describe('Aplicaciones de IA de las rutas: semilla y migración iguales', () => {
  const sql = readFileSync(
    join(__dirname, '../../../../../prisma/migrations/20270628110000_learning_routes_ai/migration.sql'),
    'utf8',
  );

  it.each(LEARNING_ROUTES_AI_APPLICATIONS.map((app) => [app.key, app] as const))('%s', (_key, app) => {
    const from = sql.indexOf(`  '${app.key}',\n`);
    const row = sql.slice(from, sql.indexOf('CURRENT_TIMESTAMP, CURRENT_TIMESTAMP', from));
    expect(from).toBeGreaterThan(0);
    for (const text of [app.name, app.description, app.prompt_template, app.output_format, app.ai_feature_category])
      if (text) expect(row).toContain(`'${text}'`);
    if (app.system_prompt) expect(row).toContain(`$prompt$${app.system_prompt}$prompt$`);
    expect(row).toContain(`'${JSON.stringify(app.metadata)}'::jsonb`);
    expect(row).toContain(`${app.temperature ?? 'NULL'}, ${app.max_tokens ?? 'NULL'}`);
    // Sin modelo ni proveedor fijo: usan el modelo por defecto del motor.
    expect(app).not.toHaveProperty('config_id');
  });

  it('la migración no fija modelo ni pisa lo editado', () => {
    expect(sql).not.toMatch(/config_id/);
    expect(sql).toContain('ON CONFLICT ("key") DO NOTHING');
  });
});
