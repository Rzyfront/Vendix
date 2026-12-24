import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { BullModule } from '@nestjs/bullmq';
import { OrderAutoFinishJob } from './order-auto-finish.job';
import { OrderFlowModule } from '../domains/store/orders/order-flow/order-flow.module';
import { LayawayOverdueJob } from './layaway-overdue.job';
import { LayawayRemindersJob } from './layaway-reminders.job';
import { DepreciationMonthlyJob } from './depreciation-monthly.job';
import { DataRetentionJob } from './data-retention.job';
import { FiscalAlertsJob } from './fiscal-alerts.job';
import { PlatformNotificationsModule } from '../domains/superadmin/platform-notifications/platform-notifications.module';
import { AccountingEntryFailuresAlertJob } from './accounting-entry-failures-alert.job';
import { PosLineGrossInvariantAuditJob } from './pos-line-gross-invariant-audit.job';
import { DomainProvisioningJob } from './domain-provisioning.job';
import { InvoiceRetryJob } from './invoice-retry.job';
import { DianTestSetRepollJob } from './dian-test-set-repoll.job';
import { InvoicingModule } from '../domains/store/invoicing/invoicing.module';
import { BookingRemindersJob } from './booking-reminders.job';
import { BookingConfirmationJob } from './booking-confirmation.job';
import { BookingProximityJob } from './booking-proximity.job';
import { EmbeddingSyncJob } from './embedding-sync.job';
import { ArAgingUpdateJob } from './ar-aging-update.job';
import { ApAgingUpdateJob } from './ap-aging-update.job';
import { PaymentTimeoutCleanupJob } from './payment-timeout-cleanup.job';
import { QueueExpiryCleanupJob } from './queue-expiry-cleanup.job';
import { SubscriptionStateEngineJob } from './subscription-state-engine.job';
import { SubscriptionRenewalBillingJob } from './subscription-renewal-billing.job';
import { SubscriptionReminderDispatchJob } from './subscription-reminder-dispatch.job';
import { SubscriptionPaymentRetryJob } from './subscription-payment-retry.job';
import { SubscriptionWebhookReconcilerJob } from './subscription-webhook-reconciler.job';
import { SubscriptionWebhookReconcilerController } from './subscription-webhook-reconciler.controller';
import { SubscriptionTrialNotifierJob } from './subscription-trial-notifier.job';
import { ApiPlanExpiryNotifierJob } from './api-plan-expiry-notifier.job';
import { PlanIntentReminderJob } from './plan-intent-reminder.job';
import { SubscriptionArchivedPlanNotifierJob } from './subscription-archived-plan-notifier.job';
import { PaymentMethodExpiryNotifierJob } from './payment-method-expiry-notifier.job';
import { MembershipExpiryNotifierJob } from './membership-expiry-notifier.job';
import { BatchExpiryNotifierJob } from './batch-expiry-notifier.job';
import { AttendanceRolloverJob } from './attendance-rollover.job';
import { AttendanceModule } from '../domains/store/attendance/attendance.module';
import { CreditInstallmentOverdueJob } from './credit-installment-overdue.job';
import { SubscriptionRenewalUpcomingJob } from './subscription-renewal-upcoming.job';
import { MembershipAforoJob } from './membership-aforo.job';
import { MembershipAccessModule } from '../domains/store/membership-access/membership-access.module';
import { SettingsModule } from '../domains/store/settings/settings.module';
import { PromotionalActivationJob } from './promotional-activation.job';
import { PartnerPayoutBatchJob } from './partner-payout-batch.job';
import { CommissionAccrualJob } from './commission-accrual.job';
import { SubscriptionDraftCleanupJob } from './subscription-draft-cleanup.job';
import { SaasMetricsSnapshotJob } from './saas-metrics-snapshot.job';
import { FiscalObligationDetectorJob } from './fiscal-obligation-detector.job';
import { FiscalStatusListener } from './fiscal-status.listener';
import { WeeklyReportGenerateJob } from './weekly-report-generate.job';
import { ServiceSessionEmailReconciliationJob } from './service-session-email-reconciliation.job';
import { WeeklyReportModule } from '../domains/store/weekly-report/weekly-report.module';
import { NotificationsModule } from '../domains/store/notifications/notifications.module';
import { FiscalStatusService } from '../common/services/fiscal-status.service';
// PaymentConfirmedEmailJob is intentionally NOT imported here. Its handler
// logic (job name `payment.confirmed.email`) was consolidated into
// `EmailNotificationsProcessor` (G10). Registering both as
// `@Processor('email-notifications')` would create two competing WorkerHosts
// on the same queue and roughly half of every job kind would be picked up by
// the wrong worker (and logged as "Unknown email job"). The file is kept on
// disk for git history and may be removed in a follow-up cleanup.
// import { PaymentConfirmedEmailJob } from './payment-confirmed-email.job';
import { EmailNotificationsProcessor } from './email-notifications.processor';
import { BillingWarningProcessor } from './billing-warning.processor';
import { PrismaModule } from '../prisma/prisma.module';
import { ConversationPurgeS3RetryJob } from './conversation-purge-s3-retry.job';
import { ConversationPurgeS3Cleaner } from '../domains/store/ai-chat/conversation-purge-s3.cleaner';
import { SubscriptionsModule } from '../domains/store/subscriptions/subscriptions.module';
import { EmailModule } from '../email/email.module';
import { WompiModule } from '../domains/store/payments/processors/wompi/wompi.module';
import { PlatformGatewayModule } from '../domains/superadmin/subscriptions/gateway/gateway.module';
import { ResponseModule } from '../common/responses/response.module';
import { OrderHistoryModule } from '../domains/store/orders/order-history/order-history.module';
import { ServiceAllocationModule } from '../domains/store/reservations/service-allocation.module';

@Module({
  imports: [
    AttendanceModule,
    ScheduleModule.forRoot(),
    OrderFlowModule,
    PrismaModule,
    OrderHistoryModule,
    // QUI-1151: OrderLineBookingsService for PaymentTimeoutCleanupJob (only Prisma-backed, no cycle).
    ServiceAllocationModule,
    SubscriptionsModule,
    EmailModule,
    // Direct imports needed by SubscriptionWebhookReconcilerJob:
    // SubscriptionsModule is @Global but does NOT re-export WompiProcessor /
    // PlatformGatewayService — pull them in explicitly here.
    WompiModule,
    PlatformGatewayModule,
    ResponseModule,
    WeeklyReportModule,
    NotificationsModule,
    // QUI-1083 — FiscalAlertsJob writes the internal digest to the super-admin feed.
    PlatformNotificationsModule,
    MembershipAccessModule,
    SettingsModule,
    // Brings DianTestService for the habilitación batch re-poll job.
    InvoicingModule,
    BullModule.registerQueue(
      { name: 'ai-embedding' },
      { name: 'subscription-payment-retry' },
      { name: 'commission-accrual' },
      { name: 'email-notifications' },
      { name: 'billing-warning' },
    ),
  ],
  controllers: [SubscriptionWebhookReconcilerController],
  providers: [
    OrderAutoFinishJob,
    LayawayOverdueJob,
    LayawayRemindersJob,
    DepreciationMonthlyJob,
    DataRetentionJob,
    FiscalAlertsJob,
    AccountingEntryFailuresAlertJob,
    PosLineGrossInvariantAuditJob,
    DomainProvisioningJob,
    InvoiceRetryJob,
    DianTestSetRepollJob,
    BookingRemindersJob,
    BookingConfirmationJob,
    BookingProximityJob,
    EmbeddingSyncJob,
    ConversationPurgeS3Cleaner,
    ConversationPurgeS3RetryJob,
    ArAgingUpdateJob,
    ApAgingUpdateJob,
    PaymentTimeoutCleanupJob,
    QueueExpiryCleanupJob,
    SubscriptionStateEngineJob,
    SubscriptionRenewalBillingJob,
    SubscriptionReminderDispatchJob,
    SubscriptionPaymentRetryJob,
    SubscriptionWebhookReconcilerJob,
    SubscriptionTrialNotifierJob,
    ApiPlanExpiryNotifierJob,
    PlanIntentReminderJob,
    SubscriptionArchivedPlanNotifierJob,
    PaymentMethodExpiryNotifierJob,
    MembershipExpiryNotifierJob,
    BatchExpiryNotifierJob,
    AttendanceRolloverJob,
    CreditInstallmentOverdueJob,
    SubscriptionRenewalUpcomingJob,
    MembershipAforoJob,
    PromotionalActivationJob,
    PartnerPayoutBatchJob,
    CommissionAccrualJob,
    SubscriptionDraftCleanupJob,
    SaasMetricsSnapshotJob,
    FiscalStatusService,
    FiscalObligationDetectorJob,
    FiscalStatusListener,
    WeeklyReportGenerateJob,
    ServiceSessionEmailReconciliationJob,
    EmailNotificationsProcessor,
    BillingWarningProcessor,
  ],
})
export class JobsModule {}
