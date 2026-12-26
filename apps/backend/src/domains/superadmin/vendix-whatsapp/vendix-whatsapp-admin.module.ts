import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { VendixWhatsappModule } from '../../../vendix-whatsapp/vendix-whatsapp.module';
import { VendixWhatsappAdminController } from './vendix-whatsapp-admin.controller';

@Module({
  imports: [ResponseModule, VendixWhatsappModule],
  controllers: [VendixWhatsappAdminController],
})
export class VendixWhatsappAdminModule {}
