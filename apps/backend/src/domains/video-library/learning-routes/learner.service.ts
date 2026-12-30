import { Injectable } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { loadStoreIndustries } from '../../../common/access/session-store-industries';
import {
  LEARNING_INDUSTRIES,
  LEARNING_ROLES,
  type LearningIndustry,
  type LearningRole,
} from '../../../common/learning-routes/learning-routes.contract';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { randomAlias } from './learner-alias';

/** Lo que `JwtStrategy` deja en `req.user` y aquí se usa. */
export interface LearningSessionUser {
  id: number;
  store_id?: number | null;
  user_roles?: Array<{
    roles: { name: string; is_system_role: boolean; organization_id: number | null } | null;
  }>;
}

/** Quién mira y desde qué tienda. Se arma SOLO con la sesión. */
export interface LearningSession {
  user_id: number;
  store_id: number;
  industries: LearningIndustry[];
  /** Roles base de Vendix; los propios de la tienda no cuentan («sin rol conocido»). */
  roles: LearningRole[];
}

/** Una persona en una tienda. `id` es interno: a una respuesta solo sale `alias`. */
export interface Learner {
  id: number;
  alias: string;
}

const LEARNER_SELECT = { id: true, alias: true } as const;
const KNOWN_ROLES: ReadonlySet<string> = new Set(LEARNING_ROLES.map((role) => role.key));
const KNOWN_INDUSTRIES: ReadonlySet<string> = new Set(LEARNING_INDUSTRIES);
const ATTEMPTS = 10;

@Injectable()
export class LearnerService {
  constructor(private readonly prisma: GlobalPrismaService) {}

  async session(user: LearningSessionUser): Promise<LearningSession> {
    const storeId = user.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const store = await loadStoreIndustries(this.prisma, user, storeId);
    const roles = (user.user_roles ?? [])
      .filter((row) => row.roles?.is_system_role && row.roles.organization_id === null)
      .map((row) => row.roles?.name ?? '');
    return {
      user_id: user.id,
      store_id: storeId,
      industries: (store?.industries ?? []).filter((item): item is LearningIndustry =>
        KNOWN_INDUSTRIES.has(item),
      ),
      roles: [...new Set(roles)].filter((item): item is LearningRole => KNOWN_ROLES.has(item)),
    };
  }

  /** `null` si esta persona todavía no ha hecho nada en esta tienda. */
  find(session: Pick<LearningSession, 'user_id' | 'store_id'>): Promise<Learner | null> {
    return this.prisma.learning_learners.findFirst({
      where: { user_id: session.user_id, store_id: session.store_id },
      select: LEARNER_SELECT,
    });
  }

  /** La misma persona en otra tienda es otro aprendiz: otro avance y otro alias. */
  async ensure(session: Pick<LearningSession, 'user_id' | 'store_id'>): Promise<Learner> {
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const existing = await this.find(session);
      if (existing) return existing;
      // Sin error si choca: ganó otra petición de la misma persona o el alias ya existe.
      await this.prisma.learning_learners.createMany({
        data: [
          {
            user_id: session.user_id,
            store_id: session.store_id,
            alias: randomAlias(attempt < 3 ? 3 : 5),
          },
        ],
        skipDuplicates: true,
      });
    }
    const existing = await this.find(session);
    if (existing) return existing;
    throw new VendixHttpException(ErrorCodes.SYS_BUSY_001);
  }
}
