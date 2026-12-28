import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuditService } from '../../../../common/audit/audit.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { emailReceptionLink } from '../../../../common/utils/email-reception-link.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { findAccountBank } from '../../accounting/bank-reconciliation/parsers/statement-bank.util';
import type { NoticeSource } from '../contracts/notice-source.contract';
import type { CreateNoticeSourceDto, UpdateNoticeSourceDto } from '../dto/notice-sources.dto';
import { normalizeForwarder } from '../inbound/email-headers.util';
import { lastDigits } from '../services/payment-matching.service';
import type { HeldNotice } from './held-copies';
import { assertCanEditSource, manageableStores, syncStoreAccounts, visibleAccountIds } from './notice-source.access';
import {
  asSettingsFields,
  assertEmailFreeIn,
  createPrimarySource,
  defaultSource,
  isListed,
  lockAssistant,
  newMailboxLocalPart,
  pickSource,
  saveSourceAccounts,
  storeSources,
  StoreSource,
} from './notice-source.store';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Sin avisos por estos días: se dice que revise el reenvío. */
const STALE_AFTER_DAYS = 7;
const UNLISTED_DAYS = 30;

/** Lo que ve la persona: conectado, falta terminar o confirmar, sin avisos hace días, en pausa. */
export type NoticeSourceState = 'connected' | 'unfinished' | 'unconfirmed' | 'stale' | 'paused';

export interface NoticeSourceView extends NoticeSource {
  state: NoticeSourceState;
  days_without_notices: number;
  can_edit: boolean;
  accounts: Array<{ id: number; name: string; bank_name: string; last4: string | null }>;
  /** Solo si sirve a varias. `assistant_on: false` = esa tienda no lo está usando; `active: false` = desactivada. */
  stores: Array<{ id: number; name: string; active: boolean; assistant_on: boolean }>;
}

interface AccountRow {
  id: number;
  name: string;
  bank_name: string;
  bank_code: string | null;
  account_number: string;
}

/**
 * QUI-1467 — «Correos que avisan». Cada correo tiene su dirección, sus cuentas
 * y su estado; la configuración del cruce sigue siendo una sola por tienda.
 */
@Injectable()
export class PaymentNoticeSourcesService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
  ) {}

  private storeId(): number {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }

  // ==================== Leer ====================

  async list(): Promise<{
    sources: NoticeSourceView[];
    unlisted: Array<{ email: string; last_notice_at: string; verified: boolean }>;
    /** Tiendas entre las que se puede repartir un correo; vacío si la persona no maneja varias. */
    stores: Array<{ id: number; name: string }>;
  }> {
    const storeId = this.storeId();
    const all = await storeSources(this.prisma, storeId);
    const listed = all.filter(isListed);
    const mine = await manageableStores(this.prisma);
    return {
      sources: await this.views(listed, new Set(mine.map((store) => store.id))),
      unlisted: await this.unlisted(storeId, listed),
      stores: mine.length > 1 ? mine : [],
    };
  }

  private async views(sources: StoreSource[], mine: Set<number>): Promise<NoticeSourceView[]> {
    const accountIds = [...new Set(sources.flatMap((source) => source.account_ids))];
    const accounts: AccountRow[] = accountIds.length
      ? await this.prisma.bank_accounts.findMany({
          where: { id: { in: accountIds } },
          select: { id: true, name: true, bank_name: true, bank_code: true, account_number: true },
        })
      : [];
    const byId = new Map(accounts.map((account) => [account.id, account]));
    const sharedStoreIds = [...new Set(sources.filter((s) => s.scope === 'organization').flatMap((s) => s.linked_store_ids))];
    const stores = sharedStoreIds.length
      ? await this.prisma.stores.findMany({
          where: { id: { in: sharedStoreIds }, organization_id: RequestContextService.getOrganizationId() },
          select: {
            id: true,
            name: true,
            is_active: true,
            payment_assistant_settings: { select: { enabled: true, notices_email_enabled: true } },
          },
          orderBy: { name: 'asc' },
        })
      : [];
    const receives = !!emailReceptionLink(this.config);

    return sources.map((source) => {
      const own = source.account_ids.flatMap((id) => byId.get(id) ?? []);
      const last = source.last_notice_at ? new Date(source.last_notice_at) : null;
      const days = last ? Math.floor((Date.now() - last.getTime()) / DAY_MS) : 0;
      return {
        id: source.id,
        scope: source.scope,
        organization_id: source.organization_id,
        store_id: source.store_id,
        store_ids: source.linked_store_ids,
        name: source.name,
        email: source.email ?? '',
        mailbox_address: receives ? `${source.mailbox_local_part}@${source.mailbox_domain}` : '',
        banks: [...new Set(own.flatMap((account) => findAccountBank(account)?.code ?? []))],
        bank_account_ids: source.account_ids,
        status: source.status,
        last_notice_at: last?.toISOString() ?? null,
        state: this.state(source, days),
        days_without_notices: days,
        can_edit: source.scope === 'store' || source.store_ids.every((id) => mine.has(id)),
        accounts: own.map((account) => ({
          id: account.id,
          name: account.name,
          bank_name: account.bank_name,
          last4: lastDigits(account.account_number),
        })),
        stores:
          source.scope === 'store'
            ? []
            : stores
                .filter((store) => source.linked_store_ids.includes(store.id))
                .map((store) => ({
                  id: store.id,
                  name: store.name,
                  active: store.is_active,
                  assistant_on:
                    !!store.payment_assistant_settings?.enabled && !!store.payment_assistant_settings.notices_email_enabled,
                })),
      };
    });
  }

  private state(source: StoreSource, days: number): NoticeSourceState {
    if (source.status === 'paused') return 'paused';
    if (!source.email || !source.account_ids.length) return 'unfinished';
    if (source.status === 'pending') return 'unconfirmed';
    return days >= STALE_AFTER_DAYS ? 'stale' : 'connected';
  }

  /** Correos que reenviaron un aviso auténtico sin estar en la lista: se ofrece agregarlos. */
  private async unlisted(storeId: number, listed: StoreSource[]) {
    const rows: Array<{ unlisted_forwarder_email: string; received_at: Date; signature_verified: boolean }> =
      await this.prisma.bank_payment_notices.findMany({
        where: {
          store_id: storeId,
          unlisted_forwarder_email: { not: null },
          received_at: { gte: new Date(Date.now() - UNLISTED_DAYS * DAY_MS) },
        },
        distinct: ['unlisted_forwarder_email'],
        orderBy: { received_at: 'desc' },
        select: { unlisted_forwarder_email: true, received_at: true, signature_verified: true },
        take: 10,
      });
    const known = new Set(listed.map((source) => normalizeForwarder(source.email)));
    const latest = new Map<string, (typeof rows)[number]>();
    const newestFirst = [...rows, ...(await this.heldUnlisted(listed))].sort((a, b) => b.received_at.getTime() - a.received_at.getTime());
    for (const row of newestFirst) {
      if (!known.has(row.unlisted_forwarder_email) && !latest.has(row.unlisted_forwarder_email)) latest.set(row.unlisted_forwarder_email, row);
    }
    return [...latest.values()].slice(0, 10).map((row) => ({
      email: row.unlisted_forwarder_email,
      last_notice_at: row.received_at.toISOString(),
      verified: row.signature_verified,
    }));
  }

  /** Lo mismo, en los avisos de un correo compartido que todavía esperan tienda. */
  private async heldUnlisted(listed: StoreSource[]) {
    const shared = listed.filter((source) => source.scope === 'organization').map((source) => source.id);
    if (!shared.length) return [];
    const rows = await this.prisma.withoutScope().payment_notice_holds.findMany({
      where: {
        source_id: { in: shared },
        status: { in: ['pending', 'duplicate'] },
        received_at: { gte: new Date(Date.now() - UNLISTED_DAYS * DAY_MS) },
        notice: { path: ['unlisted_forwarder_email'], string_contains: '@' },
      },
      orderBy: { received_at: 'desc' },
      select: { notice: true, received_at: true },
      take: 100,
    });
    return rows.map(({ notice, received_at }) => {
      const held = notice as unknown as HeldNotice;
      return { unlisted_forwarder_email: held.unlisted_forwarder_email as string, received_at, signature_verified: held.signature_verified };
    });
  }

  private async one(id: number): Promise<NoticeSourceView> {
    const source = pickSource(await storeSources(this.prisma, this.storeId()), id) as StoreSource;
    const mine = await manageableStores(this.prisma);
    return (await this.views([source], new Set(mine.map((store) => store.id))))[0];
  }

  // ==================== Agregar ====================

  /**
   * Un correo nuevo, con su dirección propia. Queda sin confirmar hasta su
   * primer aviso. Si había uno empezado y sin correo, se sigue con ese.
   */
  async create(dto: CreateNoticeSourceDto): Promise<NoticeSourceView> {
    const storeId = this.storeId();
    const organizationId = RequestContextService.getOrganizationId();
    const link = emailReceptionLink(this.config);
    if (!link || !organizationId) throw new VendixHttpException(ErrorCodes.PAYVAL_MAILBOX_UNAVAILABLE);
    const email = dto.email?.trim().toLowerCase() || null;
    const name = dto.name?.trim();
    const userId = RequestContextService.getUserId() ?? null;

    const id: number = await this.prisma.$transaction(async (tx: any) => {
      await lockAssistant(tx, storeId);
      let sources = await storeSources(tx, storeId);
      if (!sources.length) sources = await this.adoptSettings(tx, storeId, organizationId);
      const listed = sources.filter(isListed);
      if (email && listed.some((source) => source.email?.toLowerCase() === email)) {
        throw new VendixHttpException(ErrorCodes.PAYVAL_SOURCE_EMAIL_TAKEN);
      }
      const draft = listed.find((source) => source.scope === 'store' && !source.email && source.status === 'pending');
      if (draft) {
        if (email || name) {
          await tx.payment_notice_sources.update({
            where: { id: draft.id },
            data: { ...(email ? { email } : {}), ...(name ? { name } : {}), updated_by_user_id: userId },
          });
          await this.mirrorDefault(tx, storeId);
        }
        return draft.id;
      }
      const created = await tx.payment_notice_sources.create({
        data: {
          organization_id: organizationId,
          store_id: storeId,
          name: name || (listed.length ? `Correo ${listed.length + 1}` : 'Correo principal'),
          email,
          is_primary: !sources.length,
          mailbox_local_part: newMailboxLocalPart(),
          mailbox_domain: link.domain,
          mailbox_rotated_at: new Date(),
          created_by_user_id: userId,
          updated_by_user_id: userId,
          stores: { create: [{ store_id: storeId }] },
        },
        select: { id: true },
      });
      await this.mirrorDefault(tx, storeId);
      return created.id;
    });
    await this.log('payment_assistant.source_created', id, { email });
    return this.one(id);
  }

  /** La conexión que todavía estuviera solo en la configuración de antes. */
  private async adoptSettings(tx: any, storeId: number, organizationId: number): Promise<StoreSource[]> {
    const settings = await tx.payment_assistant_settings.findFirst({
      where: { store_id: storeId, mailbox_local_part: { not: null } },
      include: { destination_accounts: { select: { bank_account_id: true } } },
    });
    if (!settings) return [];
    const accountIds = settings.destination_accounts.map((account: { bank_account_id: number }) => account.bank_account_id);
    return [await createPrimarySource(tx, { storeId, organizationId, settings, accountIds, isFirst: true })];
  }

  // ==================== Cambiar ====================

  async update(id: number, dto: UpdateNoticeSourceDto): Promise<NoticeSourceView> {
    const storeId = this.storeId();
    const name = dto.name?.trim();
    if (dto.name !== undefined && !name) throw new VendixHttpException(ErrorCodes.PAYVAL_SOURCE_NAME_REQUIRED);
    const target = pickSource(await storeSources(this.prisma, storeId), id) as StoreSource;
    await assertCanEditSource(this.prisma, target);
    const storeIds = dto.store_ids ? await this.allowedStores(target, [...new Set(dto.store_ids)]) : null;

    // Sin el alcance de la tienda actual: un correo compartido también cambia a las otras.
    // `target` y `storeIds` ya se revisaron, y cada consulta dice su tienda.
    await this.prisma.withoutScope().$transaction(async (tx: any) => {
      // Siempre en el mismo orden: dos cambios a la vez no se esperan el uno al otro.
      const touched = [...new Set([storeId, ...target.linked_store_ids, ...(storeIds ?? [])])].sort((a, b) => a - b);
      for (const each of touched) await lockAssistant(tx, each);
      const source = pickSource(await storeSources(tx, storeId), id) as StoreSource;
      for (const each of storeIds ?? []) {
        if (!(await storeSources(tx, each)).length) await this.adoptSettings(tx, each, source.organization_id);
      }
      const nextStores = storeIds ?? source.linked_store_ids;
      const nextAccounts = dto.bank_account_ids ? await this.allowedAccounts(source, nextStores, dto.bank_account_ids) : source.account_ids;

      const data: Record<string, unknown> = { updated_by_user_id: RequestContextService.getUserId() ?? null };
      if (name) data.name = name;
      if (dto.paused === true) data.status = 'paused';
      if (dto.paused === false && source.status === 'paused') data.status = source.confirmed_at ? 'active' : 'pending';
      if (storeIds) {
        const shared = storeIds.length > 1;
        data.scope = shared ? 'organization' : 'store';
        data.store_id = shared ? null : storeIds[0];
        // La tienda que se lo queda ya tiene su primero: dos compartirían la huella de sus avisos.
        const others = shared ? [] : (await storeSources(tx, storeIds[0])).filter((other) => other.id !== id);
        if (others.some((other) => other.is_primary && other.scope === 'store')) data.is_primary = false;
        if (source.email) await assertEmailFreeIn(tx, source.id, source.email, storeIds);
        await tx.payment_notice_source_stores.deleteMany({ where: { source_id: id, store_id: { notIn: storeIds } } });
        await tx.payment_notice_source_stores.createMany({
          data: storeIds.map((store_id) => ({ source_id: id, store_id })),
          skipDuplicates: true,
        });
      }
      await tx.payment_notice_sources.update({ where: { id }, data });
      if (dto.bank_account_ids) await saveSourceAccounts(tx, id, nextAccounts);
      if (dto.bank_account_ids || storeIds) {
        for (const each of touched) {
          await syncStoreAccounts(tx, each, source, nextStores.includes(each) ? nextAccounts : []);
        }
      }
      for (const each of touched) await this.mirrorDefault(tx, each);
    }, { timeout: 20_000 });
    await this.log('payment_assistant.source_updated', id, { ...dto }, {
      name: target.name,
      status: target.status,
      store_ids: target.linked_store_ids,
      bank_account_ids: target.account_ids,
    });
    return this.one(id);
  }

  /**
   * Deja de valer desde este momento. No se borra: los pagos que ya validó
   * siguen diciendo por qué correo entraron.
   */
  async remove(id: number): Promise<void> {
    const storeId = this.storeId();
    const target = pickSource(await storeSources(this.prisma, storeId), id) as StoreSource;
    await assertCanEditSource(this.prisma, target);
    await this.prisma.withoutScope().$transaction(async (tx: any) => {
      const touched = [...target.linked_store_ids].sort((a, b) => a - b);
      for (const each of touched) await lockAssistant(tx, each);
      await tx.payment_notice_sources.update({
        where: { id },
        data: {
          status: 'removed',
          removed_at: new Date(),
          gmail_code_encrypted: null,
          gmail_code_received_at: null,
          gmail_code_expires_at: null,
          updated_by_user_id: RequestContextService.getUserId() ?? null,
        },
      });
      for (const each of touched) await this.mirrorDefault(tx, each);
    });
    await this.log('payment_assistant.source_removed', id, { email: target.email });
  }

  /** Solo tiendas que la persona maneja; las que ya tenía también tienen que serlo. Una desactivada se conserva o se saca. */
  private async allowedStores(source: StoreSource, storeIds: number[]): Promise<number[]> {
    const mine = new Set((await manageableStores(this.prisma)).map((store) => store.id));
    const inactive = source.linked_store_ids.filter((id) => !source.store_ids.includes(id));
    if (![...storeIds.filter((id) => !inactive.includes(id)), ...source.store_ids].every((id) => mine.has(id))) {
      const unchanged = storeIds.length === 1 && source.store_ids.length === 1 && storeIds[0] === source.store_ids[0];
      if (!unchanged) throw new VendixHttpException(ErrorCodes.PAYVAL_SOURCE_STORES_FORBIDDEN);
    }
    // Desde esta tienda se reparte: para sacarla se hace desde otra.
    if (!storeIds.length) throw new VendixHttpException(ErrorCodes.PAYVAL_SOURCE_STORES_INVALID);
    if (!storeIds.includes(this.storeId())) throw new VendixHttpException(ErrorCodes.PAYVAL_SOURCE_STORE_CURRENT);
    return storeIds;
  }

  /** Cada cuenta tiene que verla alguna de sus tiendas. Las cerradas que ya estaban se conservan. */
  private async allowedAccounts(source: StoreSource, storeIds: number[], ids: number[]): Promise<number[]> {
    const wanted = [...new Set(ids)];
    const visible = new Set<number>(source.account_ids);
    for (const storeId of storeIds) {
      for (const id of await visibleAccountIds(this.prisma, storeId, source.organization_id, wanted)) visible.add(id);
    }
    if (!wanted.every((id) => visible.has(id))) throw new VendixHttpException(ErrorCodes.PAYVAL_BANK_ACCOUNT_INVALID);
    return wanted;
  }

  /**
   * La configuración de antes guarda el primer correo de la tienda, para poder
   * volver a la versión anterior. Sin ninguno, queda vacía y el correo de avisos
   * apagado: la dirección quitada no puede volver a valer.
   */
  private async mirrorDefault(tx: any, storeId: number): Promise<void> {
    const listed = defaultSource(await storeSources(tx, storeId));
    const own = listed?.scope === 'store' ? listed : null;
    const fields = own ? asSettingsFields(own) : asSettingsFields({} as StoreSource);
    const { connection_guide, ...rest } = fields;
    await tx.payment_assistant_settings.updateMany({
      where: { store_id: storeId },
      data: {
        ...rest,
        connection_guide: connection_guide ?? {},
        ...(listed ? {} : { notices_email_enabled: false }),
      },
    });
  }

  private log(
    action: string,
    resourceId: number,
    metadata: Record<string, unknown>,
    oldValues?: Record<string, unknown>,
  ): Promise<void> {
    return this.audit.log({
      userId: RequestContextService.getUserId(),
      storeId: this.storeId(),
      organizationId: RequestContextService.getOrganizationId(),
      action,
      resource: 'payment_notice_sources',
      resourceId,
      ...(oldValues ? { oldValues } : {}),
      metadata,
    });
  }
}
