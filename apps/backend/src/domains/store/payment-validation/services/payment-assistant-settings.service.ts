import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { normalizeGmailForwardingLink } from '../../../received-documents/services/gmail-forwarding-code.util';
import { EncryptionService } from '../../../../common/services/encryption.service';
import { AuditService } from '../../../../common/audit/audit.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { emailReceptionLink } from '../../../../common/utils/email-reception-link.util';
import {
  ASSISTANT_LIMITS,
  DEFAULT_ASSISTANT_SETTINGS,
  ResolvedAssistantSettings,
  SUPPORTED_BANKS,
  signerPending,
} from '../payment-validation.types';
import { UpdateAssistantSettingsDto } from '../dto/assistant-settings.dto';
import { PaymentDisclaimerService } from '../disclaimer/payment-disclaimer.service';
import { PlanFeatureGateService } from '../../subscriptions/services/plan-feature-gate.service';
import { lastDigits } from './payment-matching.service';
import { assertCanEditSource, syncStoreAccounts, visibleAccountIds } from '../sources/notice-source.access';
import {
  asSettingsFields,
  assertEmailFreeIn,
  createPrimarySource,
  defaultSource,
  isListed,
  lockAssistant,
  mergedDestinationIds,
  newMailboxLocalPart,
  pickSource,
  saveDestinationIds,
  saveSourceAccounts,
  splitMailFields,
  storeSources,
  StoreSource,
} from '../sources/notice-source.store';

const STALE_AFTER_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export type AssistantConnectionStatus =
  | { state: 'disabled' }
  | { state: 'waiting_first_notice' }
  | { state: 'receiving'; last_notice_at: string; last_bank: string | null }
  | { state: 'stale'; last_notice_at: string; days_without_notices: number };

const toIso = (v: unknown): string | null =>
  v ? (v instanceof Date ? v : new Date(v as string)).toISOString() : null;

/**
 * Configuración del asistente de validación (S5, S9, S10, S11). Todo apagado
 * por defecto (D12). El modo automático está en pruebas: activarlo exige aceptar
 * el riesgo y guarda quién y cuándo (QUI-1449). La IA es opcional con «Solo
 * indicador» (F4) y obligatoria en automático, que además depende del plan (QUI-1522).
 *
 * QUI-1467: la configuración es una sola por tienda; la dirección, el correo,
 * el código de Gmail y sus cuentas son de cada correo (`payment_notice_sources`).
 * Con `sourceId` se lee o cambia ese correo; sin él, el primero de la tienda,
 * que se copia también en las columnas de antes.
 */
@Injectable()
export class PaymentAssistantSettingsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly encryption: EncryptionService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    private readonly disclaimer: PaymentDisclaimerService,
    private readonly plan: PlanFeatureGateService,
  ) {}

  private getStoreId(): number {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }

  // ==================== READ ====================

  private async loadRow(storeId: number, db: any = this.prisma): Promise<any | null> {
    return db.payment_assistant_settings.findFirst({
      where: { store_id: storeId },
      include: {
        destination_accounts: {
          include: {
            bank_account: { select: { id: true, name: true, bank_name: true, bank_code: true, account_number: true } },
          },
          orderBy: { id: 'asc' },
        },
      },
    });
  }

  /**
   * La configuración como si `source` fuera el único correo. `onlyItsAccounts`
   * deja solo sus cuentas; sin eso van todas las que cruza la tienda.
   */
  private withSource(row: any | null, source: StoreSource | null, onlyItsAccounts: boolean): any | null {
    if (!source) return row;
    const accounts = row?.destination_accounts ?? [];
    return {
      ...(row ?? DEFAULT_ASSISTANT_SETTINGS),
      ...asSettingsFields(source),
      last_notice_at: onlyItsAccounts ? source.last_notice_at : (row?.last_notice_at ?? source.last_notice_at),
      destination_accounts: onlyItsAccounts
        ? accounts.filter((account: any) => source.account_ids.includes(account.bank_account_id))
        : accounts,
    };
  }

  private resolve(row: any | null): ResolvedAssistantSettings {
    if (!row) return { ...DEFAULT_ASSISTANT_SETTINGS, destination_bank_account_ids: [] };
    return {
      exists: true,
      enabled: !!row.enabled,
      notices_email_enabled: !!row.notices_email_enabled,
      ai_enabled: !!row.ai_enabled,
      mode: row.mode,
      window_before_minutes: row.window_before_minutes,
      window_after_minutes: row.window_after_minutes,
      pos_window_minutes: row.pos_window_minutes,
      amount_tolerance_abs: Number(row.amount_tolerance_abs),
      amount_tolerance_pct: Number(row.amount_tolerance_pct),
      auto_threshold: row.auto_threshold,
      auto_max_amount: Number(row.auto_max_amount),
      auto_enabled_at: row.auto_enabled_at ?? null,
      auto_finish_orders: !!row.auto_finish_orders,
      mailbox_local_part: row.mailbox_local_part ?? null,
      mailbox_domain: row.mailbox_domain ?? null,
      authorized_forwarder_email: row.authorized_forwarder_email ?? null,
      last_notice_at: row.last_notice_at ?? null,
      destination_bank_account_ids: (row.destination_accounts ?? []).map((d: any) => d.bank_account_id),
    };
  }

  async get(sourceId?: number) {
    const storeId = this.getStoreId();
    const sources = await storeSources(this.prisma, storeId);
    const source = pickSource(sources, sourceId);
    const row = this.withSource(await this.loadRow(storeId), source, sourceId != null);
    const s = this.resolve(row);
    const usable = await this.usableAccountIds(storeId, s.destination_bank_account_ids);
    const autoIncluded = await this.plan.isGranted('auto_payment_validation', storeId);
    return {
      exists: s.exists,
      enabled: s.enabled,
      notices_email_enabled: s.notices_email_enabled,
      mode: s.mode,
      window_before_minutes: s.window_before_minutes,
      window_after_minutes: s.window_after_minutes,
      pos_window_minutes: s.pos_window_minutes,
      amount_tolerance_abs: s.amount_tolerance_abs,
      amount_tolerance_pct: s.amount_tolerance_pct,
      auto_threshold: s.auto_threshold,
      auto_max_amount: s.auto_max_amount,
      auto_finish_orders: !!s.auto_finish_orders,
      authorized_forwarder_email: s.authorized_forwarder_email,
      last_notice_at: toIso(s.last_notice_at),
      destination_bank_account_ids: s.destination_bank_account_ids,
      destination_accounts: (row?.destination_accounts ?? []).map((d: any) => ({
        id: d.bank_account.id,
        name: d.bank_account.name,
        bank_name: d.bank_account.bank_name,
        bank_code: d.bank_account.bank_code ?? null,
        last4: lastDigits(d.bank_account.account_number),
        // Se cerró o la tienda ya no la usa: sigue elegida hasta que la quiten.
        available: usable.has(d.bank_account_id),
      })),
      mailbox: {
        // Sin recepción en el entorno la dirección guardada no recibe nada: no se entrega.
        address:
          s.mailbox_local_part && s.mailbox_domain && emailReceptionLink(this.config)
            ? `${s.mailbox_local_part}@${s.mailbox_domain}`
            : null,
        rotated_at: toIso(row?.mailbox_rotated_at),
      },
      source: source ? { id: source.id, name: source.name, status: source.status } : null,
      sources: {
        total: sources.filter(isListed).length,
        connected: sources.filter((s) => s.status === 'active').length,
      },
      supported_banks: SUPPORTED_BANKS.map((b) => ({
        key: b.key,
        name: b.name,
        status: b.status,
        ...(signerPending(b) ? { review_only: true } : {}),
      })),
      // QUI-1197 F4 (H13): la IA es opcional y viene apagada; el saldo se consulta aparte (`assistant/ai-usage`).
      ai: { available: true, enabled: s.ai_enabled },
      mode_options: [
        { value: 'indicator', label: 'Solo indicador', available: true },
        {
          value: 'auto',
          label: 'Automático',
          available: autoIncluded,
          testing: true,
        },
      ],
      // QUI-1522: ¿el plan incluye la automática? Si no, en qué planes a la venta está.
      auto_plan: {
        included: autoIncluded,
        plans: autoIncluded ? [] : await this.plan.planNamesWith('auto_payment_validation'),
      },
      auto: s.mode === 'auto'
        ? { enabled_at: toIso(s.auto_enabled_at), enabled_by: await this.userName(row?.auto_enabled_by_user_id) }
        : null,
      limits: ASSISTANT_LIMITS,
    };
  }

  private async userName(id: number | null | undefined): Promise<string | null> {
    if (!id) return null;
    const [user] = await this.prisma.users.findMany({
      where: { id: { in: [id] } },
      select: { first_name: true, last_name: true },
    });
    return [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() || null;
  }

  // ==================== UPDATE ====================

  /**
   * QUI-1449 — cambio de modo. Activar exige el asistente encendido, aceptar
   * el riesgo y el aviso de responsabilidad vigente (QUI-1464); la fecha marca desde qué pagos aplica. Apagar el asistente
   * también apaga el modo automático: volver a encenderlo pide confirmar otra vez.
   * Con el modo activo, subir el tope o bajar el umbral también pide aceptar el
   * riesgo; la fecha y quién la activó no cambian.
   * QUI-1522: la automática siempre va con IA. Al pedirla queda encendida, y no se
   * puede apagar sin volver antes (o en el mismo cambio) a «Solo indicador».
   */
  private modeChange(dto: UpdateAssistantSettingsDto, before: ResolvedAssistantSettings): Record<string, unknown> {
    const enabled = dto.enabled ?? before.enabled;
    if (dto.mode === 'auto' && !enabled) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_AUTO_REQUIRES_ASSISTANT);
    }
    const staysAuto = enabled && before.mode === 'auto' && dto.mode !== 'indicator';
    if ((dto.mode === 'auto' || staysAuto) && dto.ai_enabled === false) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_AUTO_REQUIRES_AI);
    }
    if (dto.mode === 'auto' && before.mode !== 'auto') {
      if (dto.acknowledge_auto_risk !== true) {
        throw new VendixHttpException(ErrorCodes.PAYVAL_AUTO_ACK_REQUIRED);
      }
      this.disclaimer.assertCurrent(dto.disclaimer_version);
      return {
        mode: 'auto',
        ai_enabled: true,
        auto_enabled_at: new Date(),
        auto_enabled_by_user_id: RequestContextService.getUserId() ?? null,
      };
    }
    if (!enabled && before.mode === 'auto') return { mode: 'indicator' };
    const widens =
      (dto.auto_max_amount ?? before.auto_max_amount) > before.auto_max_amount ||
      (dto.auto_threshold ?? before.auto_threshold) < before.auto_threshold;
    if (staysAuto && widens && dto.acknowledge_auto_risk !== true) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_AUTO_ACK_REQUIRED);
    }
    if (dto.mode === undefined) return {};
    return dto.mode === 'auto' ? { mode: 'auto', ai_enabled: true } : { mode: dto.mode };
  }

  private assertRange(value: number | undefined, min: number, max: number): void {
    if (value === undefined) return;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_SETTINGS_INVALID);
    }
  }

  private validate(dto: UpdateAssistantSettingsDto): void {
    const L = ASSISTANT_LIMITS;
    this.assertRange(dto.window_before_minutes, L.min_window_minutes, L.max_window_before_minutes);
    this.assertRange(dto.window_after_minutes, L.min_window_minutes, L.max_window_after_minutes);
    this.assertRange(dto.pos_window_minutes, L.min_window_minutes, L.max_pos_window_minutes);
    this.assertRange(dto.amount_tolerance_abs, 0, L.max_amount_tolerance_abs);
    this.assertRange(dto.amount_tolerance_pct, 0, L.max_amount_tolerance_pct);
    this.assertRange(dto.auto_threshold, L.min_auto_threshold, L.max_auto_threshold);
    this.assertRange(dto.auto_max_amount, 0, Number.MAX_SAFE_INTEGER);
    // QUI-1197 F4 (H13): `ai_enabled` ya se acepta; PAYVAL_AI_UNAVAILABLE queda definido pero sin uso.
  }

  /** De esas cuentas, las activas y visibles para la tienda: propias, de la organización o asignadas. */
  private usableAccountIds(storeId: number, ids: number[]): Promise<Set<number>> {
    return visibleAccountIds(this.prisma, storeId, RequestContextService.getOrganizationId(), ids);
  }

  private async assertBankAccounts(storeId: number, ids: number[]): Promise<void> {
    if ((await this.usableAccountIds(storeId, ids)).size !== ids.length) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_BANK_ACCOUNT_INVALID);
    }
  }

  /** Dominio de recepción: solo si el entorno recibe correo (mismo criterio que el buzón de facturas). */
  private mailboxDomain(): string {
    const link = emailReceptionLink(this.config);
    if (!link) throw new VendixHttpException(ErrorCodes.PAYVAL_MAILBOX_UNAVAILABLE);
    return link.domain;
  }

  /** Se corrigió la conexión (QUI-1447): lo que llegó antes ya no la prueba y el reenvío queda por confirmar. */
  private correctedGuide(guide: unknown, at: Date) {
    return {
      ...(guide && typeof guide === 'object' && !Array.isArray(guide) ? guide : {}),
      forwarding_for: null,
      changed_at: at.toISOString(),
    };
  }

  /** Valores auditables: nunca el código de Gmail ni la llave cifrada. */
  private auditSnapshot(s: ResolvedAssistantSettings) {
    return {
      enabled: s.enabled,
      notices_email_enabled: s.notices_email_enabled,
      ai_enabled: s.ai_enabled,
      mode: s.mode,
      window_before_minutes: s.window_before_minutes,
      window_after_minutes: s.window_after_minutes,
      pos_window_minutes: s.pos_window_minutes,
      amount_tolerance_abs: s.amount_tolerance_abs,
      amount_tolerance_pct: s.amount_tolerance_pct,
      auto_threshold: s.auto_threshold,
      auto_max_amount: s.auto_max_amount,
      auto_enabled_at: toIso(s.auto_enabled_at),
      auto_finish_orders: !!s.auto_finish_orders,
      authorized_forwarder_email: s.authorized_forwarder_email,
      destination_bank_account_ids: s.destination_bank_account_ids,
      has_mailbox: !!s.mailbox_local_part,
    };
  }

  /** Lo que se guarda, según lo pedido y lo que ya había. */
  private changes(
    dto: UpdateAssistantSettingsDto,
    before: ResolvedAssistantSettings,
    current: any | null,
  ): { data: Record<string, unknown>; mailboxGenerated: boolean } {
    const data: Record<string, unknown> = this.modeChange(dto, before);
    for (const key of [
      'enabled', 'notices_email_enabled', 'window_before_minutes', 'window_after_minutes',
      'pos_window_minutes', 'amount_tolerance_abs', 'amount_tolerance_pct', 'auto_threshold',
      'auto_max_amount', 'auto_finish_orders', 'authorized_forwarder_email',
    ] as const) {
      if (dto[key] !== undefined) data[key] = dto[key];
    }
    if (dto.ai_enabled !== undefined) data.ai_enabled = dto.ai_enabled;
    if (data.authorized_forwarder_email) {
      data.authorized_forwarder_email = String(data.authorized_forwarder_email).trim().toLowerCase();
    }
    const previousForwarder = before.authorized_forwarder_email?.toLowerCase();
    if (
      previousForwarder &&
      data.authorized_forwarder_email !== undefined &&
      (data.authorized_forwarder_email || null) !== previousForwarder
    ) {
      // Lo que llegó por el correo anterior no prueba el nuevo (QUI-1447): se
      // vence su código de Gmail y el reenvío queda por confirmar.
      data.gmail_code_encrypted = null;
      data.gmail_code_received_at = null;
      data.gmail_code_expires_at = null;
      data.connection_guide = this.correctedGuide(current?.connection_guide, new Date());
    }

    let mailboxGenerated = false;
    // Encender el correo exige recepción, aunque ya exista una dirección guardada.
    const domain =
      dto.notices_email_enabled === true && (!before.notices_email_enabled || !before.mailbox_local_part)
        ? this.mailboxDomain()
        : null;
    if (domain && !before.mailbox_local_part) {
      data.mailbox_domain = domain;
      data.mailbox_local_part = newMailboxLocalPart();
      data.mailbox_rotated_at = new Date();
      mailboxGenerated = true;
    }
    data.updated_by_user_id = RequestContextService.getUserId() ?? null;
    return { data, mailboxGenerated };
  }

  async update(dto: UpdateAssistantSettingsDto, sourceId?: number) {
    const storeId = this.getStoreId();
    this.validate(dto);
    const ids = dto.destination_bank_account_ids
      ? [...new Set(dto.destination_bank_account_ids)]
      : undefined;
    if (ids) await this.assertBankAccounts(storeId, ids);
    // Cualquier pantalla o Vex que la pida: sin el interruptor en el plan no se activa (QUI-1522).
    if (dto.mode === 'auto') await this.plan.assertGranted('auto_payment_validation', storeId);
    const name = dto.source_name?.trim();

    // Un correo compartido también cambia a sus otras tiendas: se bloquean todas, siempre en el mismo orden.
    const linked = pickSource(await storeSources(this.prisma, storeId), sourceId)?.linked_store_ids ?? [];
    const touched = [...new Set([storeId, ...linked])].sort((a, b) => a - b);

    // Sin el alcance de la tienda actual: cada consulta dice la suya.
    const { current, before, saved, mailboxGenerated } = await this.prisma.withoutScope().$transaction(async (tx: any) => {
      // Dos cambios a la vez van en fila: el modo se decide con lo que ya quedó
      // guardado. Bloqueo por tienda, porque la fila puede no existir todavía.
      for (const each of touched) await lockAssistant(tx, each);
      const sources = await storeSources(tx, storeId);
      const source = pickSource(sources, sourceId);
      const stored = await this.loadRow(storeId, tx);
      const current = this.withSource(stored, source, sourceId != null);
      const before = this.resolve(current);
      const { data, mailboxGenerated } = this.changes(dto, before, current);
      const { mail, general } = splitMailFields(data);
      if (source && (ids || name || Object.keys(mail).length)) await assertCanEditSource(this.prisma, source);
      if (mail.email && mail.email !== before.authorized_forwarder_email) {
        await assertEmailFreeIn(tx, source?.id ?? null, String(mail.email), source?.linked_store_ids ?? [storeId], storeId);
      }
      // Las columnas de antes guardan el primer correo de la tienda, por si hay que volver a la versión anterior.
      const mirrored = !source || (source.scope === 'store' && source.id === defaultSource(sources)?.id);
      const row = await tx.payment_assistant_settings.upsert({
        where: { store_id: storeId },
        create: { store_id: storeId, ...(mirrored ? data : general) },
        update: mirrored ? data : general,
      });
      if (data.auto_enabled_at) await this.disclaimer.record(tx, storeId);
      // QUI-1489: apagada, lo que esperaba ya no se finaliza solo, tampoco si se vuelve a encender.
      if (before.auto_finish_orders && data.auto_finish_orders === false) {
        await tx.payment_order_finishes.updateMany({
          where: { store_id: storeId, status: 'waiting' },
          data: { status: 'cancelled' },
        });
      }
      const storedIds: number[] = (stored?.destination_accounts ?? []).map((d: any) => d.bank_account_id);
      if (source) {
        await this.updateSource(tx, source, mail, name);
        if (ids) await this.updateAccounts(tx, { storeId, settingsId: row.id, source, sources, storedIds, ids, all: sourceId == null });
      } else {
        if (ids) await saveDestinationIds(tx, storeId, row.id, ids);
        const organizationId = RequestContextService.getOrganizationId();
        if (row.mailbox_local_part && organizationId) {
          await createPrimarySource(tx, {
            storeId, organizationId, settings: row, accountIds: ids ?? storedIds, isFirst: !sources.length,
          });
        }
      }
      return { current, before, saved: { ...row, ...data }, mailboxGenerated };
    });

    const after = this.resolve({
      ...(current ?? {}),
      ...saved,
      destination_accounts: ids
        ? ids.map((bank_account_id) => ({ bank_account_id }))
        : (current?.destination_accounts ?? []),
    });
    await this.audit.log({
      userId: RequestContextService.getUserId(),
      storeId,
      organizationId: RequestContextService.getOrganizationId(),
      action: 'payment_assistant.settings_updated',
      resource: 'payment_assistant_settings',
      resourceId: saved.id,
      oldValues: this.auditSnapshot(before),
      newValues: this.auditSnapshot(after),
      metadata: {
        mailbox_generated: mailboxGenerated,
        ...(sourceId != null ? { source_id: sourceId } : {}),
        ...(before.mode !== 'auto' && after.mode === 'auto' ? { disclaimer_version: dto.disclaimer_version } : {}),
      },
    });
    return this.get(sourceId);
  }

  private async updateSource(tx: any, source: StoreSource, mail: Record<string, unknown>, name?: string): Promise<void> {
    const emailChanged = 'email' in mail && (mail.email || null) !== (source.email?.toLowerCase() ?? null);
    if (!Object.keys(mail).length && !name) return;
    await tx.payment_notice_sources.update({
      where: { id: source.id },
      data: {
        ...mail,
        ...(name ? { name } : {}),
        // El correo nuevo se confirma con su primer aviso.
        ...(emailChanged ? { confirmed_at: null, ...(source.status === 'active' ? { status: 'pending' } : {}) } : {}),
        updated_by_user_id: RequestContextService.getUserId() ?? null,
      },
    });
  }

  private async updateAccounts(
    tx: any,
    args: {
      storeId: number; settingsId: number; source: StoreSource; sources: StoreSource[];
      storedIds: number[]; ids: number[]; all: boolean;
    },
  ): Promise<void> {
    const { storeId, settingsId, source, sources, storedIds, ids } = args;
    const others = sources.filter((other) => other.id !== source.id);
    // Sin decir el correo, `ids` son todas las cuentas de la tienda: las de los demás siguen siendo de ellos.
    const own = args.all
      ? ids.filter((id) => source.account_ids.includes(id) || !others.some((o) => isListed(o) && o.account_ids.includes(id)))
      : ids;
    // Un correo de la organización puede tener cuentas de otra tienda, que aquí no se ven: no se tocan.
    const usable = await this.usableAccountIds(storeId, source.account_ids);
    const hidden = source.scope === 'organization'
      ? source.account_ids.filter((id) => !usable.has(id) && !storedIds.includes(id))
      : [];
    const final = [...own, ...hidden];
    await saveSourceAccounts(tx, source.id, final);
    for (const each of source.linked_store_ids) {
      if (each !== storeId) await syncStoreAccounts(tx, each, source, final);
    }
    await saveDestinationIds(tx, storeId, settingsId, mergedDestinationIds(storedIds, source.account_ids, own, others));
  }

  // ==================== MAILBOX ====================

  async rotateMailbox(sourceId?: number) {
    const storeId = this.getStoreId();
    const sources = await storeSources(this.prisma, storeId);
    const source = pickSource(sources, sourceId);
    if (source) await assertCanEditSource(this.prisma, source);
    const current = this.withSource(await this.loadRow(storeId), source, true);
    if (!current?.mailbox_local_part) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_MAILBOX_UNAVAILABLE);
    }
    const domain = this.mailboxDomain();
    const rotatedAt = new Date();
    const localPart = newMailboxLocalPart();
    const data = {
      mailbox_local_part: localPart,
      mailbox_domain: domain,
      mailbox_rotated_at: rotatedAt,
      // La dirección vieja deja de recibir: su código de Gmail ya no aplica.
      gmail_code_encrypted: null,
      gmail_code_received_at: null,
      gmail_code_expires_at: null,
      connection_guide: this.correctedGuide(current.connection_guide, rotatedAt),
      updated_by_user_id: RequestContextService.getUserId() ?? null,
    };
    if (source) {
      await this.prisma.$transaction((tx: any) => this.updateSource(tx, source, splitMailFields(data).mail));
    }
    if (!source || (source.scope === 'store' && source.id === defaultSource(sources)?.id)) {
      await this.prisma.payment_assistant_settings.update({ where: { store_id: storeId }, data });
    }
    await this.audit.log({
      userId: RequestContextService.getUserId(),
      storeId,
      organizationId: RequestContextService.getOrganizationId(),
      action: 'payment_assistant.mailbox_rotated',
      resource: source ? 'payment_notice_sources' : 'payment_assistant_settings',
      resourceId: source?.id ?? current.id,
      oldValues: { mailbox: `${current.mailbox_local_part}@${current.mailbox_domain}` },
      newValues: { mailbox: `${localPart}@${domain}` },
    });
    return { address: `${localPart}@${domain}`, rotated_at: rotatedAt.toISOString() };
  }

  /**
   * Confirmación de reenvío de Gmail, solo mientras no venza: el código o, si el
   * correo no lo traía, el enlace de Google. El enlace se valida otra vez al leerlo.
   */
  async gmailCode(sourceId?: number): Promise<{ available: boolean; code: string | null; link: string | null; expires_at: string | null }> {
    const empty = { available: false, code: null, link: null, expires_at: null };
    const storeId = this.getStoreId();
    const source = pickSource(await storeSources(this.prisma, storeId), sourceId);
    const row = source ?? (await this.prisma.payment_assistant_settings.findFirst({
      where: { store_id: storeId },
      select: { id: true, gmail_code_encrypted: true, gmail_code_expires_at: true },
    }));
    if (!row?.gmail_code_encrypted || !row.gmail_code_expires_at) return empty;
    const expires = new Date(row.gmail_code_expires_at);
    if (expires.getTime() <= Date.now()) return empty;
    try {
      const confirmation = this.encryption.decrypt(row.gmail_code_encrypted);
      const code = /^\d{6,12}$/.test(confirmation) ? confirmation : null;
      const link = code ? null : normalizeGmailForwardingLink(confirmation);
      if (!code && !link) return empty;
      // Revelar un secreto de un solo uso queda auditado (nunca el código ni el enlace).
      await this.audit.log({
        userId: RequestContextService.getUserId(),
        storeId,
        organizationId: RequestContextService.getOrganizationId(),
        action: 'payment_assistant.gmail_code_revealed',
        resource: source ? 'payment_notice_sources' : 'payment_assistant_settings',
        resourceId: row.id,
        metadata: { expires_at: expires.toISOString() },
      });
      return { available: true, code, link, expires_at: expires.toISOString() };
    } catch {
      return empty;
    }
  }

  // ==================== STATUS ====================

  async status(): Promise<AssistantConnectionStatus> {
    const storeId = this.getStoreId();
    const row = await this.prisma.payment_assistant_settings.findFirst({
      where: { store_id: storeId },
      select: { enabled: true, notices_email_enabled: true, last_notice_at: true },
    });
    if (!row?.enabled || !row.notices_email_enabled) return { state: 'disabled' };
    if (!row.last_notice_at) return { state: 'waiting_first_notice' };

    const last = new Date(row.last_notice_at);
    const elapsedDays = Math.floor((Date.now() - last.getTime()) / DAY_MS);
    if (elapsedDays >= STALE_AFTER_DAYS) {
      return { state: 'stale', last_notice_at: last.toISOString(), days_without_notices: elapsedDays };
    }
    const latest = await this.prisma.bank_payment_notices.findFirst({
      where: { store_id: storeId, status: { not: 'discarded' } },
      orderBy: [{ received_at: 'desc' }, { id: 'desc' }],
      select: { bank: true },
    });
    return { state: 'receiving', last_notice_at: last.toISOString(), last_bank: latest?.bank ?? null };
  }
}
