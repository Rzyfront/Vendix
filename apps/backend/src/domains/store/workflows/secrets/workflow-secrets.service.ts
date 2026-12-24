import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  WORKFLOW_ALLOWED_HOST_PATTERN,
  WORKFLOW_API_KEY_MIN_LENGTH,
  isSharedHostSuffix,
  WORKFLOW_API_KEY_PARAM_PATTERN,
  WORKFLOW_API_KEY_PLACEMENTS,
  WORKFLOW_SECRET_KINDS,
  WorkflowApiKeyMeta,
  WorkflowApiKeyPlacement,
  WorkflowSecretKind,
} from '@common/workflows/contract';
import { Prisma } from '@prisma/client';
import { EncryptionService } from '../../../../common/services/encryption.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  CreateWorkflowSecretDto,
  UpdateWorkflowSecretDto,
} from './workflow-secrets.dto';

/** The value is never selected by the management API: only `resolveMany` reads it. */
const PUBLIC_SELECT = {
  id: true,
  name: true,
  description: true,
  kind: true,
  meta: true,
  last_used_at: true,
  created_at: true,
  updated_at: true,
} as const;

/** `{{secrets.NAME}}` (the validator accepts inner spaces). */
export const SECRET_TOKEN = /\{\{\s*secrets\.([A-Z][A-Z0-9_]{0,59})\s*\}\}/g;

/** Names of the secrets a piece of JSON text refers to. */
export function secretNamesIn(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(SECRET_TOKEN)) names.add(m[1]);
  return names;
}

/**
 * Review r1 H6: names a piece of JSON text refers to by plain name, through
 * the inputs that hold a stored credential (`credential` of the HTTP node,
 * `signing_secret` of «Enviar webhook»), not through a `{{secrets.X}}` token.
 */
const NAMED_CREDENTIAL_REF = /"(?:credential|signing_secret)":"\s*([A-Z][A-Z0-9_]{0,59})\s*"/g;

/** Every stored credential a definition uses: tokens and named inputs. */
export function credentialNamesIn(text: string): Set<string> {
  const names = secretNamesIn(text);
  for (const m of text.matchAll(NAMED_CREDENTIAL_REF)) names.add(m[1]);
  return names;
}

/** A credential ready for the engine: decrypted value plus its kind and meta. */
export interface ResolvedCredential {
  name: string;
  kind: WorkflowSecretKind;
  meta: WorkflowApiKeyMeta | null;
  value: string;
}

const invalid = (message: string) => new BadRequestException(message);

/** The new kind/meta sends the stored value somewhere else than before. */
function redirectsKey(
  current: { kind: string; meta: unknown },
  next: { kind: WorkflowSecretKind; meta: WorkflowApiKeyMeta | null },
): boolean {
  if (current.kind !== next.kind) return true;
  if (next.kind !== 'api_key' || !next.meta) return false;
  const was = (current.meta ?? {}) as Partial<WorkflowApiKeyMeta>;
  return (
    was.placement !== next.meta.placement ||
    (was.param_name ?? '') !== (next.meta.param_name ?? '') ||
    was.allowed_host !== next.meta.allowed_host
  );
}

/**
 * Validates `kind` + `meta`: `api_key` needs placement, a param name for
 * header/query and a lowercase public host; `secret` takes no meta.
 */
export function normalizeKindMeta(
  kind: string,
  meta: unknown,
): { kind: WorkflowSecretKind; meta: WorkflowApiKeyMeta | null } {
  if (!(WORKFLOW_SECRET_KINDS as readonly string[]).includes(kind)) {
    throw invalid('El tipo de credencial no es válido.');
  }
  if (kind === 'secret') {
    if (meta !== undefined && meta !== null) {
      throw invalid('Un secreto no lleva configuración de API key.');
    }
    return { kind: 'secret', meta: null };
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw invalid('La API key necesita dónde se envía y a qué dominio.');
  }
  const m = meta as Record<string, unknown>;
  const placement = m.placement;
  if (
    typeof placement !== 'string' ||
    !(WORKFLOW_API_KEY_PLACEMENTS as readonly string[]).includes(placement)
  ) {
    throw invalid('Elige dónde se envía la API key: encabezado, Bearer o parámetro.');
  }
  const out: WorkflowApiKeyMeta = {
    placement: placement as WorkflowApiKeyPlacement,
    allowed_host: '',
  };
  if (placement === 'bearer') {
    if (m.param_name !== undefined && m.param_name !== null && m.param_name !== '') {
      throw invalid('Con Bearer no se indica nombre de encabezado.');
    }
  } else {
    const param = typeof m.param_name === 'string' ? m.param_name.trim() : '';
    if (!WORKFLOW_API_KEY_PARAM_PATTERN.test(param)) {
      throw invalid(
        'El nombre del encabezado o parámetro solo usa letras, números, "-" y "_" (máximo 64).',
      );
    }
    out.param_name = param;
  }
  const host = typeof m.allowed_host === 'string' ? m.allowed_host.trim().toLowerCase() : '';
  if (!WORKFLOW_ALLOWED_HOST_PATTERN.test(host)) {
    throw invalid('El dominio permitido debe ser un nombre público como api.ejemplo.com (sin https:// ni ruta).');
  }
  if (isSharedHostSuffix(host)) {
    throw invalid(
      'Ese dominio es compartido por muchos sitios (p. ej. github.io o com.co): escribe el dominio exacto del servicio, como api.ejemplo.com.',
    );
  }
  out.allowed_host = host;
  return { kind: 'api_key', meta: out };
}

/**
 * An API key shorter than {@link WORKFLOW_API_KEY_MIN_LENGTH} could not be
 * masked reliably in what the HTTP node echoes (masking skips very short
 * values so it does not garble ordinary text). Plain secrets keep any length.
 */
function assertApiKeyLength(kind: string, value: string | undefined): void {
  if (kind === 'api_key' && value !== undefined && value.length < WORKFLOW_API_KEY_MIN_LENGTH) {
    throw invalid(`La API key debe tener al menos ${WORKFLOW_API_KEY_MIN_LENGTH} caracteres.`);
  }
}

/**
 * Store secrets for the HTTP node (P3.2). Values are stored encrypted, the
 * API never returns them, and they are decrypted only when a call runs.
 */
@Injectable()
export class WorkflowSecretsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly encryption: EncryptionService,
  ) {}

  private ctx() {
    const c = RequestContextService.getContext();
    if (!c?.store_id || !c.organization_id || !c.user_id) {
      throw new ForbiddenException('Acceso denegado: falta el contexto de tienda');
    }
    return {
      store_id: c.store_id,
      organization_id: c.organization_id,
      user_id: c.user_id,
    };
  }

  list() {
    const { store_id } = this.ctx();
    return this.prisma.workflow_secrets.findMany({
      where: { store_id },
      select: PUBLIC_SELECT,
      orderBy: { name: 'asc' },
    });
  }

  /** Names only (validation context of the editor and of publishing). */
  async names(storeId: number): Promise<string[]> {
    const rows = await this.prisma.workflow_secrets.findMany({
      where: { store_id: storeId },
      select: { name: true },
    });
    return rows.map((r: { name: string }) => r.name);
  }

  /**
   * QUI-1225 (F6): names of the store's API keys whose allowed host is `host`
   * (exact, case-insensitive), sorted. A connector with a fixed service host
   * uses the only one when the flow names none; never reads values.
   */
  async apiKeyNamesForHost(storeId: number, host: string): Promise<string[]> {
    const rows = (await this.prisma.workflow_secrets.findMany({
      where: { store_id: storeId, kind: 'api_key' },
      select: { name: true, meta: true },
      orderBy: { name: 'asc' },
    })) as { name: string; meta: unknown }[];
    const wanted = host.toLowerCase();
    return rows
      .filter((r) => {
        const allowed = (r.meta as Partial<WorkflowApiKeyMeta> | null)?.allowed_host;
        return typeof allowed === 'string' && allowed.toLowerCase() === wanted;
      })
      .map((r) => r.name);
  }

  async create(dto: CreateWorkflowSecretDto) {
    const { store_id, organization_id, user_id } = this.ctx();
    const km = normalizeKindMeta(dto.kind ?? 'secret', dto.meta);
    assertApiKeyLength(km.kind, dto.value);
    try {
      return await this.prisma.workflow_secrets.create({
        data: {
          store_id,
          organization_id,
          name: dto.name,
          value_enc: this.encryption.encrypt(dto.value),
          description: dto.description?.trim() || null,
          kind: km.kind,
          meta: (km.meta ?? undefined) as never,
          created_by_user_id: user_id,
        },
        select: PUBLIC_SELECT,
      });
    } catch (e) {
      if ((e as { code?: string })?.code === 'P2002') {
        throw new VendixHttpException(ErrorCodes.WORKFLOW_SECRET_DUPLICATE);
      }
      throw e;
    }
  }

  async replace(id: number, dto: UpdateWorkflowSecretDto) {
    const { store_id } = this.ctx();
    const current = await this.require(id, store_id);
    const data: Record<string, unknown> = {};
    if (dto.kind !== undefined || dto.meta !== undefined) {
      const kind = dto.kind ?? current.kind;
      const km = normalizeKindMeta(
        kind,
        dto.meta !== undefined ? dto.meta : kind === current.kind ? current.meta : undefined,
      );
      // Changing where a stored key may go (its kind, placement or allowed
      // domain) needs the value again: otherwise anyone who manages flows
      // could redirect a key they never knew to another destination.
      if (redirectsKey(current, km) && dto.value === undefined) {
        throw invalid(
          'Para cambiar el tipo, dónde va la clave o el dominio permitido, vuelve a escribir el valor.',
        );
      }
      data.kind = km.kind;
      data.meta = km.meta ?? Prisma.DbNull;
    }
    assertApiKeyLength((data.kind as string | undefined) ?? current.kind, dto.value);
    if (dto.value !== undefined) data.value_enc = this.encryption.encrypt(dto.value);
    if (dto.description !== undefined) data.description = dto.description.trim() || null;
    const res = await this.prisma.workflow_secrets.updateMany({
      where: { id, store_id },
      data,
    });
    if (res.count === 0) throw new VendixHttpException(ErrorCodes.WORKFLOW_SECRET_NOT_FOUND);
    return this.prisma.workflow_secrets.findFirst({
      where: { id, store_id },
      select: PUBLIC_SELECT,
    });
  }

  /**
   * A real delete (it is the store's own configuration). Refused while a
   * published, active flow still refers to it, listing those flows.
   */
  async remove(id: number) {
    const { store_id } = this.ctx();
    const secret = await this.require(id, store_id);
    const flows = await this.flowsUsing(store_id, secret.name);
    if (flows.length > 0) {
      throw new VendixHttpException(ErrorCodes.WORKFLOW_SECRET_IN_USE, undefined, {
        flows,
      });
    }
    await this.prisma.workflow_secrets.deleteMany({ where: { id, store_id } });
    return { id };
  }

  /** Decrypts the named secrets of one store and stamps `last_used_at`. */
  async resolveMany(
    storeId: number,
    names: readonly string[],
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (names.length === 0) return out;
    const rows = await this.prisma.workflow_secrets.findMany({
      // QUI-1225 (F4): an API key is never a `{{secrets.NAME}}` value: it only
      // travels through the `credential` input, toward its allowed host.
      where: { store_id: storeId, name: { in: [...names] }, kind: 'secret' },
      select: { id: true, name: true, value_enc: true },
    });
    for (const r of rows as { id: number; name: string; value_enc: string }[]) {
      out.set(r.name, this.encryption.decrypt(r.value_enc));
    }
    if (rows.length > 0) {
      await this.prisma.workflow_secrets.updateMany({
        where: { store_id: storeId, id: { in: rows.map((r: { id: number }) => r.id) } },
        data: { last_used_at: new Date() },
      });
    }
    return out;
  }

  /**
   * One credential by name for the engine: decrypted value plus kind and meta.
   * Stamps `last_used_at` like {@link resolveMany}; null when it does not exist.
   */
  async resolveCredential(
    storeId: number,
    name: string,
  ): Promise<ResolvedCredential | null> {
    const row = (await this.prisma.workflow_secrets.findFirst({
      where: { store_id: storeId, name },
      select: { id: true, name: true, kind: true, meta: true, value_enc: true },
    })) as {
      id: number;
      name: string;
      kind: string;
      meta: unknown;
      value_enc: string;
    } | null;
    if (!row) return null;
    await this.prisma.workflow_secrets.updateMany({
      where: { store_id: storeId, id: row.id },
      data: { last_used_at: new Date() },
    });
    return {
      name: row.name,
      kind: row.kind === 'api_key' ? 'api_key' : 'secret',
      meta: row.kind === 'api_key' ? (row.meta as WorkflowApiKeyMeta | null) : null,
      value: this.encryption.decrypt(row.value_enc),
    };
  }

  private async require(id: number, storeId: number) {
    const row = await this.prisma.workflow_secrets.findFirst({
      where: { id, store_id: storeId },
      select: { id: true, name: true, kind: true, meta: true },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.WORKFLOW_SECRET_NOT_FOUND);
    return row as { id: number; name: string; kind: string; meta: unknown };
  }

  private async flowsUsing(storeId: number, name: string) {
    const defs = await this.prisma.workflow_definitions.findMany({
      where: { store_id: storeId, status: 'active', published_version_id: { not: null } },
      select: { key: true, name: true, published_version_id: true },
    });
    if (defs.length === 0) return [];
    const versions = await this.prisma.workflow_versions.findMany({
      where: {
        store_id: storeId,
        id: {
          in: defs.map((d: { published_version_id: number | null }) => d.published_version_id as number),
        },
      },
      select: { id: true, definition: true },
    });
    const used = new Set<number>();
    for (const v of versions as { id: number; definition: unknown }[]) {
      if (credentialNamesIn(JSON.stringify(v.definition ?? {})).has(name)) used.add(v.id);
    }
    return (
      defs as { key: string; name: string; published_version_id: number }[]
    )
      .filter((d) => used.has(d.published_version_id))
      .map((d) => ({ key: d.key, name: d.name }));
  }
}
