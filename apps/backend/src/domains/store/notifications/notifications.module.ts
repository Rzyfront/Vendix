import { Module, OnModuleInit, forwardRef } from '@nestjs/common';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createNotificationTools } from '../../../ai-engine/tools/domains/notifications.tools';
import { NotificationsController } from './notifications.controller';
import { NotificationSoundsCatalogController } from './notification-sounds-catalog.controller';
import { NotificationsService } from './notifications.service';
import { NotificationSoundsCatalogService } from './notification-sounds-catalog.service';
import { NotificationsSseService } from './notifications-sse.service';
import { NotificationsPushService } from './notifications-push.service';
import { NotificationsEventsListener } from './notifications-events.listener';
import { OperationalNoticesListener } from './operational-notices.listener';
import { NotificationDispatcher } from './notification-dispatcher.service';
import { NotificationPreferencesService } from './notification-preferences.service';
import { NotificationRecipientsService } from './notification-recipients.service';
import { NotificationEmailService } from './notification-email.service';
import { NotificationDeliveriesJob } from './notification-deliveries.job';
import { MyNotificationsService } from './my-notifications.service';
import { ReminderScheduler } from './reminders/reminder-scheduler.service';
import { ReminderSourceRegistry } from './reminders/reminder-source.registry';
import { ScheduledRemindersJob } from './reminders/scheduled-reminders.job';
import { ResponseModule } from '../../../common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { EmailModule } from '../../../email/email.module';
import { S3Module } from '../../../common/services/s3.module';
import { AppointmentQueueModule } from '../reservations/appointment-queue/appointment-queue.module';
import { SseBusModule } from '../../../common/sse-bus/sse-bus.module';
import { NotificationFlowsModule } from './flows/notification-flows.module';
import { NotificationFlowAttentionListener } from './flows/notification-flow-attention.listener';
import { NotificationFlowsController } from './flows/notification-flows.controller';
import { NotificationFlowsService } from './flows/notification-flows.service';
import { NoticeSilenceModule } from './silence/notice-silence.module';
import { TemplateFlowsModule } from '../template-flows/template-flows.module';
// La entrega PRIMARIA de facturas (`@OnEvent('invoice.pdf.generated')` en
// `notifications-events.listener.ts`) delega en `InvoiceDeliveryService` para
// armar el `.zip` con `AttachedDocument` que exige el Anexo Técnico 1.9 §9.1,
// en vez de reimplementarlo con adjuntos sueltos.
//
// Sin ciclo: `InvoiceDeliveryModule` importa Prisma/S3/Email/PrintFormats y
// ninguno de ellos conoce este módulo. Deliberadamente NO se usa
// `forwardRef`, porque no hay dependencia mutua que resolver — si algún día
// `InvoiceDeliveryModule` necesitara notificaciones, eso sería el ciclo real y
// debe resolverse ahí, no ocultarse aquí.
import { VendixWhatsappModule } from '../../../vendix-whatsapp/vendix-whatsapp.module';
import { VendixWhatsappController } from './vendix-whatsapp/vendix-whatsapp.controller';
import { VendixWhatsappOutboxService } from './vendix-whatsapp/vendix-whatsapp-outbox.service';
import { VendixWhatsappEligibilityService } from './vendix-whatsapp/vendix-whatsapp-eligibility.service';
import { VendixWhatsappContentService } from './vendix-whatsapp/vendix-whatsapp-content.service';
import { VendixWhatsappDeliveriesJob } from './vendix-whatsapp/vendix-whatsapp-deliveries.job';
import { VendixWhatsappPreferencesService } from './vendix-whatsapp/vendix-whatsapp-preferences.service';
import { InvoiceDeliveryModule } from '../invoicing/delivery/invoice-delivery.module';

@Module({
  imports: [
    ResponseModule,
    PrismaModule,
    EmailModule,
    S3Module,
    InvoiceDeliveryModule,
    // QUI-949: lleva push/pushToUser a las pestañas SSE de otros procesos.
    SseBusModule,
    // QUI-1196: configuración por flujo que consulta cada emisión.
    NotificationFlowsModule,
    // QUI-1196: plantilla de correo que la tienda asigna a un flujo (S6.4).
    TemplateFlowsModule,
    // QUI-1380: canal de WhatsApp propio de Vendix.
    VendixWhatsappModule,
    // QUI-1395: horario sin molestar y pausa de cada persona.
    NoticeSilenceModule,
    forwardRef(() => AppointmentQueueModule),
  ],
  controllers: [
    NotificationsController,
    NotificationSoundsCatalogController,
    // QUI-1196: Configuración → Notificaciones por flujo (S7.1).
    NotificationFlowsController,
    VendixWhatsappController,
  ],
  providers: [
    NotificationsService,
    NotificationsSseService,
    NotificationsPushService,
    NotificationsEventsListener,
    // QUI-1196 (S8.1): staff notices of the operational flows, behind the flow gate.
    OperationalNoticesListener,
    NotificationSoundsCatalogService,
    // Avisos personales con preferencias por canal (plan recordatorios §3.1).
    NotificationDispatcher,
    NotificationPreferencesService,
    NotificationRecipientsService,
    NotificationEmailService,
    MyNotificationsService,
    // Cron: solo corre en el worker (la API desmonta los @Cron en main.ts).
    NotificationDeliveriesJob,
    // Recordatorios con fecha (plan §3.1b): cada módulo registra su fuente en
    // `ReminderSourceRegistry` y programa con `ReminderScheduler`.
    ReminderScheduler,
    ReminderSourceRegistry,
    ScheduledRemindersJob,
    // QUI-1196: «Requiere atención» cuando el WhatsApp de un flujo deja de servir.
    NotificationFlowAttentionListener,
    NotificationFlowsService,
    // QUI-1380: avisos por el WhatsApp de Vendix (cron solo en el worker).
    VendixWhatsappOutboxService,
    VendixWhatsappEligibilityService,
    VendixWhatsappContentService,
    VendixWhatsappPreferencesService,
    VendixWhatsappDeliveriesJob,
  ],
  exports: [
    NotificationsService,
    NotificationsSseService,
    NotificationsPushService,
    NotificationDispatcher,
    NotificationPreferencesService,
    NotificationRecipientsService,
    ReminderScheduler,
    ReminderSourceRegistry,
    NotificationFlowsModule,
  ],
})
export class NotificationsModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly notificationsService: NotificationsService,
    private readonly pushService: NotificationsPushService,
  ) {}

  /**
   * D-12/D-13: registro descentralizado en el módulo dueño, no en
   * `AIEngineModule` (ciclo DI). `AIToolRegistry` viene del módulo global.
   */
  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createNotificationTools({
        notificationsService: this.notificationsService,
        pushService: this.pushService,
      }),
    );
  }
}
