import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { PaymentEncryptionService } from '../services/payment-encryption.service';
import { ADDI_LINK_PREFIX } from '../utils/addi-attempt.util';
import { OPEN_GATEWAY_REFUND_STATES } from '../utils/gateway-refund-claim.util';
import {
  DISCONNECTED_AT_KEY,
  type GatewayConfig,
  type GatewayEnvironment,
  type GatewayField,
  type GatewayStatus,
  LAST_CHECK_KEY,
  PAYMENT_GATEWAYS,
  PREVIOUS_KEYS_KEY,
  type PaymentGateway,
  type PreviousKeys,
  environmentOf,
  findPaymentGateway,
  gatewayStatus,
  lastStartWith,
  missingFields,
  previousKeysOf,
} from './payment-gateways';

export interface PaymentConnectorView {
  gateway: string;
  label: string;
  description: string;
  status: GatewayStatus;
  problem: string | null;
  /** Null while there is no connection. */
  environment: GatewayEnvironment | null;
  checked_at: string | null;
  /** Its method is on in Métodos de pago. */
  method_enabled: boolean;
  /** Disconnected with payments or refunds on their way: until when the keys stay, at least. */
  keys_deleted_at: string | null;
  /** What is saved: open values as they are, secrets masked. */
  values: Record<string, string>;
  fields: readonly GatewayField[];
  /** Another value in this field is another account: no saved secret works for it. */
  account_key: string;
  environments: readonly GatewayEnvironment[];
  webhook_path: string | null;
  webhook_help: string | null;
}

export interface DisconnectImpact {
  method_enabled: boolean;
  pending_payments: { count: number; amount: number };
  /** Asked to the gateway, which has not confirmed them yet. */
  open_refunds: number;
  active_payment_links: number;
}

export interface GatewayTestResult {
  ok: boolean;
  message: string;
  connector: PaymentConnectorView;
}

type MethodRow = Prisma.store_payment_methodsGetPayload<{
  include: { system_payment_method: true };
}>;

/**
 * A payment started before disconnecting can still be approved by the bank. Same
 * limit after which an unanswered online credit payment is given up (QUI-1287).
 */
const IN_FLIGHT_MS = 72 * 60 * 60 * 1000;

/**
 * QUI-1405 · Conectores › Pagos. There is one configuration per gateway, the
 * `store_payment_methods` row the charges already read: nothing is copied.
 * Connecting leaves the method off; turning it on belongs to Métodos de pago.
 */
@Injectable()
export class PaymentConnectorsService {
  private readonly logger = new Logger(PaymentConnectorsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly encryption: PaymentEncryptionService,
  ) {}

  async list(): Promise<PaymentConnectorView[]> {
    const types = PAYMENT_GATEWAYS.map(({ type }) => type);
    const [rows, offered] = await Promise.all([
      this.prisma.store_payment_methods.findMany({
        where: { system_payment_method: { type: { in: types as never[] } } },
        include: { system_payment_method: true },
      }) as Promise<MethodRow[]>,
      this.prisma.system_payment_methods.findMany({
        where: { type: { in: types as never[] }, is_active: true },
        select: { type: true },
      }),
    ]);
    return PAYMENT_GATEWAYS.map((gateway) => ({
      gateway,
      row: this.pickRow(rows.filter((row) => row.system_payment_method.type === gateway.type)),
    }))
      .filter(({ gateway, row }) => row || offered.some(({ type }) => type === gateway.type))
      .map(({ gateway, row }) => this.view(gateway, row));
  }

  /** Connects the gateway or changes its keys; only keys the gateway accepts are saved. */
  async connect(type: string, input: Record<string, unknown>): Promise<PaymentConnectorView> {
    const gateway = this.gateway(type);
    const row = await this.findRow(gateway);
    const config = this.merge(gateway, input, row);
    this.assertUsable(gateway, config);

    const check = await gateway.check(config);
    if (check.result === 'rejected') {
      throw new VendixHttpException(ErrorCodes.PAY_GATEWAY_KEYS_001, check.message);
    }
    if (check.result === 'unreachable') {
      throw new VendixHttpException(ErrorCodes.PAY_GATEWAY_UNREACHABLE_001, check.message);
    }

    // Read again: the gateway may have taken seconds to answer.
    const current = await this.findRow(gateway);
    const previous = this.previousKeys(gateway, current, config);
    const custom_config = {
      ...this.encryption.encryptConfig(
        { ...config, [LAST_CHECK_KEY]: { ok: true, at: new Date().toISOString() } },
        gateway.type,
      ),
      ...(previous.length ? { [PREVIOUS_KEYS_KEY]: previous } : {}),
    } as unknown as Prisma.InputJsonObject;

    if (current) {
      await this.prisma.store_payment_methods.update({
        where: { id: current.id },
        data: {
          custom_config,
          updated_at: new Date(),
          // On or off, it stays as Métodos de pago left it.
          ...(current.state === 'enabled' || current.state === 'disabled'
            ? {}
            : { state: 'disabled' as const }),
        },
      });
      // Counted once the new keys are saved, so a payment started meanwhile is not missed.
      if (previous.length && !(await this.hasMoneyOnItsWay(gateway, current.id))) {
        await this.deletePreviousKeys(current.id, custom_config, []);
      }
    } else {
      try {
        await this.createMethod(gateway, custom_config);
      } catch (error) {
        // Somebody connected it from another window meanwhile: change those keys.
        if ((error as { code?: string })?.code !== 'P2002') throw error;
        return this.connect(type, input);
      }
    }
    return this.view(gateway, await this.findRow(gateway));
  }

  /** Tests what is being typed, or the saved keys; the result of these stays on the card. */
  async test(type: string, input?: Record<string, unknown>): Promise<GatewayTestResult> {
    const gateway = this.gateway(type);
    const row = await this.findRow(gateway);
    const saved = this.decrypt(gateway, row);
    if (!input && gatewayStatus(gateway, saved).status === 'disconnected') {
      throw new VendixHttpException(
        ErrorCodes.PAY_GATEWAY_NOT_CONNECTED_001,
        `${gateway.label} no está conectado.`,
      );
    }
    const config = this.merge(gateway, input ?? {}, row);
    this.assertUsable(gateway, config);

    const check = await gateway.check(config);
    const ok = check.result === 'accepted';
    const message =
      check.result === 'accepted'
        ? [`${gateway.label} aceptó las llaves.`, gateway.unchecked_help].filter(Boolean).join(' ')
        : check.message;
    // Not reaching the gateway says nothing about the keys: the card does not change.
    if (!input && row && check.result !== 'unreachable') {
      await this.prisma.store_payment_methods.updateMany({
        // Only if nobody changed the keys in the meantime.
        where: { id: row.id, custom_config: { equals: row.custom_config as Prisma.InputJsonObject } },
        data: {
          custom_config: {
            ...(row.custom_config as Prisma.InputJsonObject),
            [LAST_CHECK_KEY]: {
              ok,
              at: new Date().toISOString(),
              ...(ok ? {} : { message }),
            },
          },
        },
      });
    }
    return { ok, message, connector: this.view(gateway, await this.findRow(gateway)) };
  }

  /** What stops working and what is still pending, to say it before disconnecting. */
  async disconnectImpact(type: string): Promise<DisconnectImpact> {
    const gateway = this.gateway(type);
    const row = await this.findRow(gateway);
    if (!row) {
      return {
        method_enabled: false,
        pending_payments: { count: 0, amount: 0 },
        open_refunds: 0,
        active_payment_links: 0,
      };
    }
    const [pending, open_refunds, active_payment_links] = await Promise.all([
      this.prisma.payments.aggregate({
        where: { ...this.recentAttemptsOf(row.id), state: 'pending' },
        _count: { id: true },
        _sum: { amount: true },
      }),
      this.prisma.refunds.count({ where: this.openRefundsOf(row.id) }),
      this.activeLinks(gateway),
    ]);
    return {
      method_enabled: row.state === 'enabled',
      pending_payments: { count: pending._count.id, amount: Number(pending._sum.amount ?? 0) },
      open_refunds,
      active_payment_links,
    };
  }

  /**
   * Turns the method off and forgets the keys. A customer may still be paying in
   * the bank, or waiting for a refund: then the keys stay, unusable for new
   * charges, until that is settled (`deleteOldKeys`).
   */
  async disconnect(type: string): Promise<PaymentConnectorView> {
    const gateway = this.gateway(type);
    const row = await this.findRow(gateway);
    if (!row?.custom_config || (row.custom_config as GatewayConfig)[DISCONNECTED_AT_KEY]) {
      return this.view(gateway, row);
    }
    const custom_config = {
      ...(row.custom_config as Prisma.InputJsonObject),
      [DISCONNECTED_AT_KEY]: new Date().toISOString(),
    };
    await this.prisma.store_payment_methods.update({
      where: { id: row.id },
      data: { state: 'requires_configuration', custom_config, updated_at: new Date() },
    });
    // Counted once it is off, so a payment started meanwhile is not missed.
    if (!(await this.hasMoneyOnItsWay(gateway, row.id))) await this.deleteKeys(row.id, custom_config);
    return this.view(gateway, await this.findRow(gateway));
  }

  /** Every hour: deletes the keys kept only to confirm payments and refunds on their way. */
  @Cron('17 * * * *')
  async deleteOldKeys(): Promise<void> {
    try {
      // By its marks and not by the state, which Métodos de pago can change.
      const rows = await this.prisma.withoutScope().store_payment_methods.findMany({
        where: {
          OR: [[DISCONNECTED_AT_KEY], [PREVIOUS_KEYS_KEY, '0', 'replaced_at']].map((path) => ({
            custom_config: { path, string_starts_with: '20' },
          })),
        },
        select: { id: true, custom_config: true },
      });
      for (const { id, custom_config } of rows) {
        try {
          await this.deleteSettledKeys(id, custom_config as Prisma.InputJsonObject);
        } catch (error) {
          // One store never stops the others.
          this.logger.error(`Deleting old keys of method ${id} failed: ${(error as Error).message}`);
        }
      }
    } catch (error) {
      this.logger.error(`Deleting keys of disconnected gateways failed: ${(error as Error).message}`);
    }
  }

  private async deleteSettledKeys(id: number, saved: Prisma.InputJsonObject): Promise<void> {
    const config = saved as GatewayConfig;
    const disconnectedAt = config[DISCONNECTED_AT_KEY];
    if (disconnectedAt) {
      if (await this.isSettled(id, String(disconnectedAt))) await this.deleteKeys(id, saved);
      return;
    }
    const previous = previousKeysOf(config);
    const kept: PreviousKeys[] = [];
    for (const keys of previous) {
      if (!(await this.isSettled(id, keys.replaced_at))) kept.push(keys);
    }
    if (kept.length < previous.length) await this.deletePreviousKeys(id, saved, kept);
  }

  /** Only if it is still as it was read: it may have been connected again. */
  private async deleteKeys(id: number, expected: Prisma.InputJsonObject): Promise<void> {
    await this.prisma.withoutScope().store_payment_methods.updateMany({
      where: { id, custom_config: { equals: expected } },
      data: {
        state: 'requires_configuration',
        custom_config: Prisma.DbNull,
        updated_at: new Date(),
      },
    });
  }

  private async deletePreviousKeys(
    id: number,
    expected: Prisma.InputJsonObject,
    kept: PreviousKeys[],
  ): Promise<void> {
    const { [PREVIOUS_KEYS_KEY]: _deleted, ...current } = expected;
    await this.prisma.withoutScope().store_payment_methods.updateMany({
      where: { id, custom_config: { equals: expected } },
      data: {
        custom_config: {
          ...current,
          ...(kept.length ? { [PREVIOUS_KEYS_KEY]: kept as unknown as Prisma.InputJsonArray } : {}),
        },
      },
    });
  }

  /**
   * The keys still needed after connecting `next`. Another public key is another
   * account: what was on its way there is only confirmed with its own keys.
   * Changing the secrets of the same account keeps nothing. Nor do test keys once
   * the store charges for real: a test payment would mark a sale as paid.
   */
  private previousKeys(
    gateway: PaymentGateway,
    row: MethodRow | undefined,
    next: GatewayConfig,
  ): PreviousKeys[] {
    const saved = (row?.custom_config ?? null) as GatewayConfig | null;
    const real = environmentOf(gateway, next).kind === 'production';
    const stillCounts = (keys: GatewayConfig): boolean =>
      !real || environmentOf(gateway, keys).kind === 'production';
    const previous = previousKeysOf(saved).filter(stillCounts);
    const account = gateway.account_key;
    if (!saved?.[account] || saved[account] === next[account] || !stillCounts(saved)) {
      return previous;
    }
    const keys = [...gateway.fields.map(({ key }) => key), 'environment'].filter((key) => saved[key]);
    return [
      ...previous,
      {
        ...Object.fromEntries(keys.map((key) => [key, saved[key]])),
        replaced_at: String(saved[DISCONNECTED_AT_KEY] ?? new Date().toISOString()),
      },
    ];
  }

  /**
   * The only rule of which payments may still be on their way: those whose last
   * attempt is recent. A retry reuses the row and only moves `updated_at`.
   */
  private recentAttemptsOf(methodId: number): Prisma.paymentsWhereInput {
    const recent = { gt: new Date(Date.now() - IN_FLIGHT_MS) };
    return {
      store_payment_method_id: methodId,
      OR: [{ created_at: recent }, { updated_at: recent }],
    };
  }

  /** Refunds asked to the gateway that it has not confirmed yet. */
  private openRefundsOf(methodId: number, before?: Date): Prisma.refundsWhereInput {
    return {
      state: { in: OPEN_GATEWAY_REFUND_STATES },
      gateway_response: { path: ['awaiting_gateway'], equals: true },
      orders: {
        payments: {
          some: {
            store_payment_method_id: methodId,
            ...(before ? { created_at: { lte: before } } : {}),
          },
        },
      },
    };
  }

  /** Links that can still be paid; the Addi requests of the payment pages are kept there too. */
  private async activeLinks(gateway: PaymentGateway): Promise<number> {
    const ofAddi = { wompi_link_id: { startsWith: ADDI_LINK_PREFIX } };
    return this.prisma.payment_links.count({
      where: {
        ...(gateway.type === 'addi' ? ofAddi : { NOT: ofAddi }),
        status: 'active',
        OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }],
      },
    });
  }

  /** Any unpaid payment: one closed here can still be approved by the customer's bank. */
  private async hasMoneyOnItsWay(gateway: PaymentGateway, methodId: number): Promise<boolean> {
    // What is asked to Addi from a payment page has no payment until it is approved.
    // One closed here can still be approved: its notice needs these keys.
    if (gateway.type === 'addi') {
      const recent = { gt: new Date(Date.now() - IN_FLIGHT_MS) };
      const attempts = await this.prisma.payment_links.count({
        where: {
          wompi_link_id: { startsWith: ADDI_LINK_PREFIX },
          OR: [{ created_at: recent }, { updated_at: recent }],
        },
      });
      if (attempts > 0) return true;
    }
    const [payments, refunds] = await Promise.all([
      this.prisma.payments.count({
        where: { ...this.recentAttemptsOf(methodId), paid_at: null },
      }),
      this.prisma.refunds.count({ where: this.openRefundsOf(methodId) }),
    ]);
    return payments + refunds > 0;
  }

  /** Whether keys unused since `at` have nothing left to confirm. */
  private async isSettled(methodId: number, at: string): Promise<boolean> {
    if (Date.now() - Date.parse(at) < IN_FLIGHT_MS) return false;
    const open = await this.prisma
      .withoutScope()
      .refunds.count({ where: this.openRefundsOf(methodId, lastStartWith(new Date(at))) });
    return open === 0;
  }

  private gateway(type: string): PaymentGateway {
    const gateway = findPaymentGateway(type);
    if (!gateway) throw new VendixHttpException(ErrorCodes.PAY_GATEWAY_NOT_FOUND_001);
    return gateway;
  }

  private async findRow(gateway: PaymentGateway): Promise<MethodRow | undefined> {
    const rows = (await this.prisma.store_payment_methods.findMany({
      where: { system_payment_method: { type: gateway.type as never } },
      include: { system_payment_method: true },
    })) as MethodRow[];
    return this.pickRow(rows);
  }

  /** The one that charges, if the catalog ever had two methods of the same type. */
  private pickRow(rows: MethodRow[]): MethodRow | undefined {
    return rows.find(({ state }) => state === 'enabled') ?? rows[0];
  }

  private async createMethod(
    gateway: PaymentGateway,
    custom_config: Prisma.InputJsonObject,
  ): Promise<void> {
    const store_id = RequestContextService.getStoreId();
    const method = await this.prisma.system_payment_methods.findFirst({
      where: { type: gateway.type as never, is_active: true },
      orderBy: { id: 'asc' },
    });
    if (!store_id || !method) {
      throw new VendixHttpException(ErrorCodes.PAY_GATEWAY_NOT_FOUND_001);
    }
    await this.prisma.withoutScope().store_payment_methods.create({
      data: {
        store_id,
        system_payment_method_id: method.id,
        display_name: method.display_name,
        custom_config,
        state: 'disabled',
      },
    });
  }

  /**
   * What was typed over what is saved. A disconnected gateway starts from zero,
   * and so does another account: its charges signed with the secrets of the
   * previous one would be refused.
   */
  private merge(
    gateway: PaymentGateway,
    input: Record<string, unknown>,
    row: MethodRow | undefined,
  ): GatewayConfig {
    const decrypted = this.decrypt(gateway, row);
    const saved = decrypted && !decrypted[DISCONNECTED_AT_KEY] ? decrypted : {};
    const typed = (key: string): string => {
      const value = input[key];
      return typeof value === 'string' ? value.trim() : '';
    };
    const pick = (key: string): string => typed(key) || String(saved[key] ?? '');
    const sameAccount = pick(gateway.account_key) === String(saved[gateway.account_key] ?? '');
    return {
      ...Object.fromEntries(
        gateway.fields.map(({ key }) => [key, sameAccount ? pick(key) : typed(key)]),
      ),
      environment: pick('environment') || gateway.default_environment,
    };
  }

  private assertUsable(gateway: PaymentGateway, config: GatewayConfig): void {
    const missing = missingFields(gateway, config);
    const problem = missing.length
      ? `Falta: ${missing.map(({ label }) => label.toLowerCase()).join(', ')}.`
      : gateway.environments.every(({ value }) => value !== config.environment)
        ? 'Elige si es de pruebas o de producción.'
        : gateway.keysProblem(config);
    if (problem) throw new VendixHttpException(ErrorCodes.PAY_GATEWAY_KEYS_001, problem);
  }

  private decrypt(gateway: PaymentGateway, row: MethodRow | undefined): GatewayConfig | null {
    if (!row?.custom_config) return null;
    const raw = row.custom_config as GatewayConfig;
    try {
      return this.encryption.decryptConfig(raw, gateway.type);
    } catch {
      // Unreadable secrets are missing secrets: the card asks for them again.
      const secrets = gateway.fields.filter(({ secret }) => secret).map(({ key }) => key);
      return Object.fromEntries(Object.entries(raw).filter(([key]) => !secrets.includes(key)));
    }
  }

  private view(gateway: PaymentGateway, row: MethodRow | undefined): PaymentConnectorView {
    const config = this.decrypt(gateway, row);
    const { status, problem } = gatewayStatus(gateway, config);
    const connected = config && status !== 'disconnected' ? config : null;
    const disconnectedAt = config?.[DISCONNECTED_AT_KEY];
    const lastCheck = connected?.[LAST_CHECK_KEY] as { at?: string } | undefined;
    const masked = connected ? this.encryption.maskConfig(connected, gateway.type) : {};
    return {
      gateway: gateway.type,
      label: gateway.label,
      description: gateway.description,
      status,
      problem,
      environment: connected ? environmentOf(gateway, connected) : null,
      checked_at: lastCheck?.at ?? null,
      method_enabled: row?.state === 'enabled',
      keys_deleted_at: disconnectedAt
        ? new Date(Date.parse(String(disconnectedAt)) + IN_FLIGHT_MS).toISOString()
        : null,
      values: Object.fromEntries(
        gateway.fields
          .filter(({ key }) => masked[key])
          .map(({ key }) => [key, String(masked[key])]),
      ),
      fields: gateway.fields,
      account_key: gateway.account_key,
      environments: gateway.environments,
      webhook_path: gateway.webhook_path,
      webhook_help: gateway.webhook_help,
    };
  }
}
