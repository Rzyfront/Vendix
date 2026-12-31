import { Injectable, Logger } from '@nestjs/common';
import { EmailService } from '../../../../email/email.service';
import { escapeHtml } from '../../../../email/services/email-template-variables';
import { wrapHtml } from '../../../../email/templates/subscription-emails';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { VendixWhatsappLinksService } from '../../../../vendix-whatsapp/links/vendix-whatsapp-links.service';
import { VendixWhatsappSenderService } from '../../../../vendix-whatsapp/sender/vendix-whatsapp-sender.service';
import { VendixWhatsappStoresService } from '../../../../vendix-whatsapp/stores/vendix-whatsapp-stores.service';
import { VendixWhatsappTemplatesService } from '../../../../vendix-whatsapp/templates/vendix-whatsapp-templates.service';
import { RewardNoticeResult, RewardNoticeStatus } from './rewards.types';

const ADMIN_EMAIL = 'admin@vendix.online';

export interface RewardNotice {
  id: number;
  store_id: number;
  store_name: string;
  summary: string;
  reason: string;
}

interface Person {
  id: number;
  email: string | null;
}

/** QUI-1531 — tells Vendix and the store about a reward already given. */
@Injectable()
export class RewardNoticesService {
  private readonly logger = new Logger(RewardNoticesService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly email: EmailService,
    private readonly whatsappStores: VendixWhatsappStoresService,
    private readonly whatsappTemplates: VendixWhatsappTemplatesService,
    private readonly whatsappLinks: VendixWhatsappLinksService,
    private readonly whatsappSender: VendixWhatsappSenderService,
  ) {}

  /** Never throws: each notice answers with how it went. */
  async send(reward: RewardNotice): Promise<RewardNoticeResult> {
    const people = this.people(reward.store_id);
    const [admin, store, whatsapp] = await Promise.all([
      this.safely(reward, 'admin email', () => this.emailAdmin(reward)),
      this.safely(reward, 'store email', async () =>
        this.emailStore(reward, await people),
      ),
      this.safely(reward, 'whatsapp', async () =>
        this.sendWhatsapp(reward, (await people).users),
      ),
    ]);
    return {
      admin_email_status: admin,
      store_email_status: store,
      whatsapp_status: whatsapp,
    };
  }

  private async safely(
    reward: RewardNotice,
    channel: string,
    send: () => Promise<RewardNoticeStatus>,
  ): Promise<RewardNoticeStatus> {
    try {
      return await send();
    } catch (error) {
      this.logger.error(
        `Reward ${reward.id}: ${channel} failed: ${(error as Error).message}`,
      );
      return 'failed';
    }
  }

  private async emailAdmin(reward: RewardNotice): Promise<RewardNoticeStatus> {
    const body = `
      <p>Se dio una recompensa a <strong>${escapeHtml(reward.store_name)}</strong>.</p>
      <p><strong>Recompensa:</strong> ${escapeHtml(reward.summary)}</p>
      <p><strong>Motivo:</strong> ${escapeHtml(reward.reason)}</p>`;
    const result = await this.email.sendEmail(
      ADMIN_EMAIL,
      `Recompensa para ${reward.store_name}: ${reward.summary}`,
      wrapHtml('Recompensa entregada', body),
      `Se dio una recompensa a ${reward.store_name}.\nRecompensa: ${reward.summary}\nMotivo: ${reward.reason}`,
    );
    return result.success ? 'sent' : 'failed';
  }

  private async emailStore(
    reward: RewardNotice,
    people: { email: string | null; users: Person[] },
  ): Promise<RewardNoticeStatus> {
    const to = people.email || people.users.find((user) => user.email)?.email;
    if (!to) return 'no_address';
    const body = `
      <p>Le dimos una recompensa a <strong>${escapeHtml(reward.store_name)}</strong>:</p>
      <p style="font-size:18px;font-weight:600;">${escapeHtml(reward.summary)}</p>
      <p><strong>Motivo:</strong> ${escapeHtml(reward.reason)}</p>
      <p>No tiene ningún costo y ya está activa.</p>
      <p>Gracias por ser un buen cliente de Vendix.</p>`;
    const result = await this.email.sendEmail(
      to,
      'Tienes una recompensa de Vendix',
      wrapHtml('Tienes una recompensa', body),
      `Le dimos una recompensa a ${reward.store_name}: ${reward.summary}.\nMotivo: ${reward.reason}\nNo tiene ningún costo y ya está activa.\nGracias por ser un buen cliente de Vendix.`,
    );
    return result.success ? 'sent' : 'failed';
  }

  /** One message, to the first owner (then administrator) with a phone. */
  private async sendWhatsapp(
    reward: RewardNotice,
    users: Person[],
  ): Promise<RewardNoticeStatus> {
    if (!(await this.whatsappStores.isOn(reward.store_id))) return 'off';
    if (!(await this.whatsappTemplates.isSendable('reward'))) {
      return 'template_pending';
    }
    for (const user of users) {
      const link = await this.whatsappLinks.receivingLink(user.id);
      if (!link) continue;
      const outcome = await this.whatsappSender.sendNotice({
        reference: `reward:${reward.id}`,
        kind: 'reward',
        store_id: reward.store_id,
        user_id: user.id,
        link_id: link.id,
        to: link.phone,
        template: 'reward',
        variables: [reward.store_name, reward.summary, reward.reason],
        path: '/admin/subscription',
        outside_store_limit: true,
      });
      return outcome.status === 'duplicate'
        ? 'sent'
        : (outcome.status as RewardNoticeStatus);
    }
    return 'not_linked';
  }

  /** Address of the business and its owners, then administrators. */
  private async people(
    storeId: number,
  ): Promise<{ email: string | null; users: Person[] }> {
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: {
        organization_id: true,
        organizations: { select: { email: true } },
      },
    });
    if (!store) return { email: null, users: [] };
    const users = await this.prisma.users.findMany({
      where: {
        organization_id: store.organization_id,
        state: 'active',
        user_roles: {
          some: {
            roles: { name: { in: ['owner', 'admin'] } },
            OR: [{ store_id: null }, { store_id: storeId }],
          },
        },
      },
      select: {
        id: true,
        email: true,
        user_roles: { select: { roles: { select: { name: true } } } },
      },
      orderBy: { id: 'asc' },
    });
    const isOwner = (user: (typeof users)[number]) =>
      user.user_roles.some((role) => role.roles?.name === 'owner');
    return {
      email: store.organizations?.email ?? null,
      users: [...users.filter(isOwner), ...users.filter((u) => !isOwner(u))].map(
        ({ id, email }) => ({ id, email }),
      ),
    };
  }
}
