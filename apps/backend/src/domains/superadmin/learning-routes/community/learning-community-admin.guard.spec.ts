import { GUARDS_METADATA, MODULE_METADATA } from '@nestjs/common/constants';
import { readFileSync } from 'fs';
import { join } from 'path';
import { LEARNING_ANSWER_DRAFT_APPLICATION as APP } from '../../../../../prisma/seeds/learning-answer-draft.application';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ROLES_KEY } from '../../../auth/decorators/roles.decorator';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { LearningRoutesAdminController } from '../learning-routes-admin.controller';
import { LearningRoutesAdminModule } from '../learning-routes-admin.module';
import { LearningCommunityAdminController } from './learning-community-admin.controller';
import { LearningCommunityAdminService } from './learning-community-admin.service';

const migration = (name: string) =>
  readFileSync(join(__dirname, `../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');

describe('Comunidad de las rutas en Súper Admin (QUI-1503)', () => {
  it('solo Súper Admin llega a los endpoints que muestran nombre y tienda', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, LearningCommunityAdminController)).toContain(RolesGuard);
    expect(Reflect.getMetadata(ROLES_KEY, LearningCommunityAdminController)).toEqual([
      UserRole.SUPER_ADMIN,
    ]);
    const { prototype } = LearningCommunityAdminController;
    // `constructor` es la clase misma, que sí lleva el rol.
    const handlers = Object.getOwnPropertyNames(prototype).filter((name) => name !== 'constructor');
    expect(handlers.length).toBeGreaterThan(0);
    for (const name of handlers) {
      const handler = prototype[name as keyof typeof prototype];
      expect(Reflect.getMetadata(ROLES_KEY, handler)).toBeUndefined();
    }
  });

  it('va antes que las rutas con `:id`, o Nest leería «questions» como un número', () => {
    const controllers = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, LearningRoutesAdminModule);
    expect(controllers.indexOf(LearningCommunityAdminController)).toBe(0);
    expect(controllers).toContain(LearningRoutesAdminController);
  });

  it('la sugerencia de IA corre sin tienda aunque la sesión tenga una', async () => {
    let seen: unknown;
    const question = {
      public_id: 'p', route_id: 1, slide_key: null, slide_title: null, body: '¿Hola?',
      industries: [], roles: [], route: { title: 'Ruta', published_version: null }, learner: {},
    };
    const service = new LearningCommunityAdminService(
      { learning_route_questions: { findFirst: async () => question } } as never,
      {} as never,
      {} as never,
      {
        run: async () => {
          seen = RequestContextService.getContext();
          return { success: true, content: 'Hola' };
        },
      } as never,
    );
    await RequestContextService.run(
      { user_id: 3, store_id: 55, organization_id: 9, is_super_admin: true, is_owner: false },
      () => service.draftAnswer(3, 'p'),
    );
    expect(seen).toMatchObject({ user_id: 3 });
    expect(seen).not.toHaveProperty('store_id');
    expect(seen).not.toHaveProperty('organization_id');
  });

  it('la aplicación de IA es la misma en la semilla y en la migración, sin modelo fijo', () => {
    const sql = migration('20270628120100_learning_answer_draft_app');
    for (const text of [APP.key, APP.name, APP.description, APP.output_format, APP.ai_feature_category])
      expect(sql).toContain(`'${text}'`);
    expect(sql).toContain(`$prompt$${APP.system_prompt}$prompt$`);
    expect(sql).toContain(`'${JSON.stringify(APP.metadata)}'::jsonb`);
    expect(sql).toContain(`${APP.temperature}, ${APP.max_tokens}`);
    expect(sql).toContain('ON CONFLICT ("key") DO NOTHING');
    expect(sql).not.toMatch(/config_id/);
    expect(APP).not.toHaveProperty('config_id');
  });

  it('los tipos de aviso se agregan sin tocar filas', () => {
    const sql = migration('20270628120000_learning_community_notices').replace(/--.*$/gm, '');
    expect(sql.trim().split(';').filter((line) => line.trim())).toHaveLength(2);
    expect(sql.match(/ADD VALUE IF NOT EXISTS/g)).toHaveLength(2);
  });
});
