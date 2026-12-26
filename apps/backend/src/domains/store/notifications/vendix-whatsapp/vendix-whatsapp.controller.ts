import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { VendixWhatsappAccessService } from '../../../../vendix-whatsapp/assistant/vendix-whatsapp-access.service';
import { VendixWhatsappLinksService } from '../../../../vendix-whatsapp/links/vendix-whatsapp-links.service';
import { VendixWhatsappStoresService } from '../../../../vendix-whatsapp/stores/vendix-whatsapp-stores.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { SkipSubscriptionGate } from '../../subscriptions/decorators/skip-subscription-gate.decorator';
import { NoticeSilenceService } from '../silence/notice-silence.service';
import { VendixWhatsappPreferencesService } from './vendix-whatsapp-preferences.service';
import {
  StartVendixWhatsappLinkDto,
  UpdateQuietHoursDto,
  UpdateVendixWhatsappNoticeDto,
  UpdateVendixWhatsappSwitchDto,
} from './vendix-whatsapp.dto';

/**
 * QUI-1380 — «Mi WhatsApp» en Mis notificaciones. Cada persona del personal
 * maneja solo lo suyo, sin permiso de configuración; el interruptor de la
 * tienda y las personas conectadas sí lo piden. Desconectar y dejar de recibir
 * funcionan aunque la suscripción de la tienda esté suspendida.
 */
@Controller('store/vendix-whatsapp')
@UseGuards(PermissionsGuard)
export class VendixWhatsappController {
  constructor(
    private readonly links: VendixWhatsappLinksService,
    private readonly stores: VendixWhatsappStoresService,
    private readonly preferences: VendixWhatsappPreferencesService,
    private readonly response: ResponseService,
    private readonly access: VendixWhatsappAccessService,
    private readonly silence: NoticeSilenceService,
  ) {}

  @Get()
  async mine() {
    const { store_id, user_id } = await this.person();
    await this.links.touch(user_id);
    return this.response.success(await this.view(store_id, user_id));
  }

  @Post('link')
  async start(@Body() dto: StartVendixWhatsappLinkDto) {
    const { store_id, user_id } = await this.person();
    return this.response.success(await this.links.start(store_id, user_id, dto), 'Código generado');
  }

  @Post('link/:id/confirm')
  async confirm(@Param('id', ParseIntPipe) id: number) {
    const { store_id, user_id } = await this.person();
    await this.links.confirm(user_id, id);
    return this.response.success(await this.view(store_id, user_id), 'Celular conectado');
  }

  @Delete('link/pending')
  @SkipSubscriptionGate()
  async cancel() {
    const { store_id, user_id } = await this.person();
    await this.links.cancelPending(user_id);
    return this.response.success(await this.view(store_id, user_id), 'Conexión cancelada');
  }

  @Delete('link')
  @SkipSubscriptionGate()
  async unlink() {
    const { store_id, user_id } = await this.person();
    await this.links.unlinkSelf(user_id);
    return this.response.success(await this.view(store_id, user_id), 'Celular desconectado');
  }

  @Patch('receiving')
  @SkipSubscriptionGate()
  async receiving(@Body() dto: UpdateVendixWhatsappSwitchDto) {
    const { store_id, user_id } = await this.person();
    await this.links.setReceiving(user_id, dto.enabled);
    return this.response.success(await this.view(store_id, user_id), 'Guardado');
  }

  /**
   * El panel ya guarda este horario en `auth/settings/notices` (QUI-1395).
   * Queda para los paneles abiertos desde antes.
   */
  @Patch('quiet-hours')
  async quietHours(@Body() dto: UpdateQuietHoursDto) {
    const { store_id, user_id } = await this.person();
    await this.links.setQuietHours(user_id, dto);
    await this.silence.followWhatsappHours(user_id, dto);
    return this.response.success(await this.view(store_id, user_id), 'Horario guardado');
  }

  @Patch('notices/:key')
  async notice(@Param('key') key: string, @Body() dto: UpdateVendixWhatsappNoticeDto) {
    const { store_id, user_id } = await this.person();
    return this.response.success(
      await this.preferences.update(store_id, user_id, key, dto),
      'Aviso guardado',
    );
  }

  // ── Administración de la tienda ───────────────────────────────────────────

  @Get('store')
  @Permissions('store:settings:read')
  async store() {
    return this.response.success(await this.stores.view(this.context().store_id));
  }

  @Patch('store')
  @Permissions('store:settings:update')
  async setStore(@Body() dto: UpdateVendixWhatsappSwitchDto) {
    const { store_id, user_id } = this.context();
    return this.response.success(
      await this.stores.setEnabled(store_id, dto.enabled, user_id),
      'Tienda actualizada',
    );
  }

  /** «Vex por WhatsApp» de la tienda (dueños y administradores). */
  @Patch('store/assistant')
  @Permissions('store:settings:update')
  async setAssistant(@Body() dto: UpdateVendixWhatsappSwitchDto) {
    const { store_id, user_id } = this.context();
    return this.response.success(
      await this.stores.setAssistant(store_id, dto.enabled, user_id),
      'Tienda actualizada',
    );
  }

  /** Aprobar cambios de la tienda desde el chat (dueños y administradores). */
  @Patch('store/approvals')
  @Permissions('store:settings:update')
  async setApprovals(@Body() dto: UpdateVendixWhatsappSwitchDto) {
    const { store_id, user_id } = this.context();
    return this.response.success(
      await this.stores.setApprovals(store_id, dto.enabled, user_id),
      'Tienda actualizada',
    );
  }

  @Get('people')
  @Permissions('store:users:update')
  async people() {
    return this.response.success(await this.links.listStaff(this.context().store_id));
  }

  @Delete('people/:user_id')
  @SkipSubscriptionGate()
  @Permissions('store:users:update')
  async unlinkPerson(@Param('user_id', ParseIntPipe) target: number) {
    const { store_id, user_id } = this.context();
    await this.links.unlinkByAdmin(store_id, target, user_id);
    return this.response.success(await this.links.listStaff(store_id), 'Celular desconectado');
  }

  private async view(store_id: number, user_id: number) {
    const [store, chat, mine, notices] = await Promise.all([
      this.stores.state(store_id),
      this.access.canAsk(user_id, store_id),
      this.links.view(user_id),
      this.preferences.list(store_id, user_id),
    ]);
    return { store: { available: store.available, enabled: store.enabled, chat }, ...mine, notices };
  }

  private context(): { store_id: number; user_id: number } {
    const context = RequestContextService.getContext();
    if (!context?.user_id || !context.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return { store_id: context.store_id, user_id: context.user_id };
  }

  /** Personal activo de la tienda en contexto: un cliente no entra aquí. */
  private async person() {
    const context = this.context();
    await this.preferences.assertStaff(context.store_id, context.user_id);
    return context;
  }
}
