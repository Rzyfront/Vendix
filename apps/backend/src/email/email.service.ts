import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DomainConfigService } from '../common/config/domain.config';
import {
  EmailProvider,
  EmailResult,
  EmailConfig,
  EmailConfigSummary,
  EmailAttachment,
  EmailSendOptions,
  OutboundEmailLogContext,
} from './interfaces/email.interface';
import {
  PasswordResetEmailOptions,
  WelcomeEmailOptions,
} from './interfaces/branding.interface';
import { EmailTemplates } from './templates/email-templates';
import {
  OutboundEmailRecorderService,
  OutboundEmailSnapshot,
  outboundProviderColumn,
  snapshotAttachments,
} from './outbound-log/outbound-email-recorder.service';
import { OutboundEmailReplyToService } from './outbound-log/outbound-email-reply-to.service';
import { ResendProvider } from './providers/resend.provider';
import { SesProvider } from './providers/ses.provider';
import { SendGridProvider } from './providers/sendgrid.provider';
import { ConsoleProvider } from './providers/console.provider';

@Injectable()
export class EmailService implements OnModuleInit {
  private readonly logger = new Logger(EmailService.name);
  private provider: EmailProvider;
  private config: EmailConfig;
  private initialized = false;

  constructor(
    private configService: ConfigService,
    @Optional()
    private readonly outboundRecorder?: OutboundEmailRecorderService,
    @Optional()
    private readonly outboundReplyTo?: OutboundEmailReplyToService,
  ) {
    // Initial configuration - may be overridden after secrets are loaded
    this.initializeConfig();
    this.initializeProvider();
  }

  /**
   * Called after all modules are initialized.
   * This allows us to reinitialize the email provider after SecretsManagerService
   * has loaded secrets from AWS into process.env.
   */
  async onModuleInit() {
    // Small delay to ensure SecretsManagerService has finished loading
    // This is a workaround for the initialization order issue
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Re-read config from environment (now with secrets loaded)
    const newProvider =
      process.env.EMAIL_PROVIDER ||
      this.configService.get<string>('EMAIL_PROVIDER');

    if (newProvider && newProvider !== this.config.provider) {
      this.logger.log(
        `Reinitializing email service: ${this.config.provider} -> ${newProvider}`,
      );
      this.initializeConfig();
      this.initializeProvider();
    }

    this.initialized = true;
    this.logger.log(
      `Email service ready with provider: ${this.config.provider}`,
    );
  }

  private initializeConfig() {
    // Read from process.env directly first (for secrets loaded dynamically),
    // then fall back to ConfigService (for static .env files)
    this.config = {
      provider: (process.env.EMAIL_PROVIDER ||
        this.configService.get<string>('EMAIL_PROVIDER') ||
        'console') as any,
      apiKey:
        process.env.EMAIL_API_KEY ||
        this.configService.get<string>('EMAIL_API_KEY'),
      domain:
        process.env.EMAIL_DOMAIN ||
        this.configService.get<string>('EMAIL_DOMAIN'),
      fromEmail:
        process.env.EMAIL_FROM ||
        this.configService.get<string>('EMAIL_FROM') ||
        `noreply@${DomainConfigService.getBaseDomain()}`,
      fromName:
        process.env.EMAIL_FROM_NAME ||
        this.configService.get<string>('EMAIL_FROM_NAME') ||
        'Vendix',
      smtp: {
        host:
          process.env.SMTP_HOST ||
          this.configService.get<string>('SMTP_HOST') ||
          '',
        port: parseInt(
          process.env.SMTP_PORT ||
            this.configService.get<string>('SMTP_PORT') ||
            '587',
        ),
        secure:
          (process.env.SMTP_SECURE ||
            this.configService.get<string>('SMTP_SECURE')) === 'true',
        auth: {
          user:
            process.env.SMTP_USER ||
            this.configService.get<string>('SMTP_USER') ||
            '',
          pass:
            process.env.SMTP_PASS ||
            this.configService.get<string>('SMTP_PASS') ||
            '',
        },
      },
      // QUI-1198 r10 H6: optional; unset keeps every send exactly as today.
      sesConfigurationSet:
        (
          process.env.SES_CONFIGURATION_SET ||
          this.configService.get<string>('SES_CONFIGURATION_SET') ||
          ''
        ).trim() || undefined,
    };

    this.logger.log(
      `Email service configured with provider: ${this.config.provider}`,
    );
  }

  private initializeProvider() {
    // En desarrollo, forzar consola si no hay API key válida
    // Para SES/SMTP usamos config.smtp, no necesariamente apiKey
    if (
      process.env.NODE_ENV === 'development' &&
      !this.config.apiKey &&
      this.config.provider !== 'ses' &&
      this.config.provider !== 'smtp'
    ) {
      this.logger.warn(
        'Development environment: forcing console email provider (no API key)',
      );
      this.provider = new ConsoleProvider(this.config);
      return;
    }

    switch (this.config.provider) {
      case 'resend':
        if (!this.config.apiKey) {
          this.logger.warn(
            'Resend API key not found, falling back to console provider',
          );
          this.provider = new ConsoleProvider(this.config);
        } else {
          try {
            this.provider = new ResendProvider(this.config);
          } catch (error) {
            this.logger.error(
              'Failed to initialize Resend provider, falling back to console:',
              error,
            );
            this.provider = new ConsoleProvider(this.config);
          }
        }
        break;

      case 'sendgrid':
        if (!this.config.apiKey) {
          this.logger.warn(
            'SendGrid API key not found, falling back to console provider',
          );
          this.provider = new ConsoleProvider(this.config);
        } else {
          try {
            this.provider = new SendGridProvider(this.config);
          } catch (error) {
            this.logger.error(
              'Failed to initialize SendGrid provider, falling back to console:',
              error,
            );
            this.provider = new ConsoleProvider(this.config);
          }
        }
        break;

      case 'ses':
      case 'smtp':
        if (!this.config.smtp?.host) {
          this.logger.warn(
            'SMTP host not found, falling back to console provider',
          );
          this.provider = new ConsoleProvider(this.config);
        } else {
          try {
            this.provider = new SesProvider(this.config);
          } catch (error) {
            this.logger.error(
              'Failed to initialize SES/SMTP provider, falling back to console:',
              error,
            );
            this.logger.error(error);
            this.provider = new ConsoleProvider(this.config);
          }
        }
        break;

      default:
        this.logger.log('Using console email provider for development');
        this.provider = new ConsoleProvider(this.config);
        break;
    }
  }

  // Método para cambiar proveedor en tiempo de ejecución (útil para testing)
  switchProvider(
    newProvider: 'resend' | 'sendgrid' | 'console',
    apiKey?: string,
  ) {
    this.logger.log(`Switching email provider to: ${newProvider}`);

    if (apiKey) {
      this.config.apiKey = apiKey;
    }

    this.config.provider = newProvider;
    this.initializeProvider();
  }

  // Métodos principales del servicio
  /**
   * `options.outbound_log` records the email in the store inbox (QUI-1198);
   * an active `OutboundEmailContext` alone does not (r4 H2). The provider
   * receives exactly the same arguments either way, and the record never
   * delays nor changes the returned result.
   */
  async sendEmail(
    to: string,
    subject: string,
    html: string,
    text?: string,
    from?: { name: string; email: string },
    options?: EmailSendOptions,
  ): Promise<EmailResult> {
    const context = this.resolveOutboundLog(options?.outbound_log);
    const snapshot = this.takeSnapshot(context, { to, subject, html, text });
    let result: EmailResult;
    try {
      const sender = context ? this.inboxReplySender(context, to, from) : from;
      result = await this.provider.sendEmail(to, subject, html, text, sender);

      if (result.success) {
        this.logger.log(
          `Email sent successfully to ${to} using ${this.config.provider}`,
        );
      } else {
        this.logger.error(`Failed to send email to ${to}: ${result.error}`);
      }
    } catch (error) {
      this.logger.error('Email service error:', error);
      result = {
        success: false,
        error: error.message || 'Unknown email service error',
      };
    }
    this.recordOutbound(snapshot, result);
    return result;
  }

  async sendEmailWithAttachments(
    to: string,
    subject: string,
    html: string,
    attachments: EmailAttachment[],
    text?: string,
    from?: { name: string; email: string },
    options?: EmailSendOptions,
  ): Promise<EmailResult> {
    const context = this.resolveOutboundLog(options?.outbound_log);
    const snapshot = this.takeSnapshot(context, {
      to,
      subject,
      html,
      text,
      attachments,
    });
    let result: EmailResult;
    try {
      const sender = context ? this.inboxReplySender(context, to, from) : from;
      result = await this.provider.sendEmailWithAttachments(
        to,
        subject,
        html,
        attachments,
        text,
        sender,
      );

      if (result.success) {
        this.logger.log(
          `Email with ${attachments.length} attachment(s) sent successfully to ${to} using ${this.config.provider}`,
        );
      } else {
        this.logger.error(
          `Failed to send email with attachments to ${to}: ${result.error}`,
        );
      }
    } catch (error) {
      this.logger.error('Email service error (with attachments):', error);
      result = {
        success: false,
        error: error.message || 'Unknown email service error',
      };
    }
    this.recordOutbound(snapshot, result);
    return result;
  }

  async sendVerificationEmail(
    to: string,
    token: string,
    username: string,
    organizationSlug?: string,
  ): Promise<EmailResult> {
    this.logger.log(`Sending verification email to ${to}`);
    return this.provider.sendVerificationEmail(
      to,
      token,
      username,
      organizationSlug,
    );
  }

  /**
   * Password reset and welcome (below) never get the inbox Reply-To (r4 H10,
   * plan D93): the providers render and send them with their own sender, a
   * reply to an access link or a welcome is not a conversation, and adding
   * it would change the contract of the five providers. They are still
   * recorded for store customers.
   */
  async sendPasswordResetEmail(
    to: string,
    token: string,
    username: string,
    options?: PasswordResetEmailOptions,
  ): Promise<EmailResult> {
    this.logger.log(`Sending password reset email to ${to}`);
    const outboundLog = this.resolveOutboundLog(options?.outbound_log);
    const record = (result: EmailResult) => {
      if (!outboundLog) return;
      // The reset link is an access token: only the send is recorded.
      this.recordRendered({ ...outboundLog, protected_content: true }, to, result, () =>
        EmailTemplates.getPasswordResetTemplate({
          username,
          email: to,
          token,
          resetUrl: options?.resetUrl,
          branding: options?.branding,
          storeName: options?.storeName,
          vlink: options?.organizationSlug,
          companyName: 'Vendix',
          supportEmail: this.config.fromEmail,
          year: new Date().getFullYear(),
        }),
      );
    };
    return this.sendRecordingThrows(
      () =>
        this.provider.sendPasswordResetEmail(
          to,
          token,
          username,
          withoutOutboundLog(options),
        ),
      record,
    );
  }

  async sendWelcomeEmail(
    to: string,
    username: string,
    options?: WelcomeEmailOptions,
  ): Promise<EmailResult> {
    this.logger.log(`Sending welcome email to ${to}`);
    const outboundLog = this.resolveOutboundLog(options?.outbound_log);
    const record = (result: EmailResult) => {
      if (!outboundLog) return;
      // Same template data the providers render, so the stored HTML is the
      // one the customer received.
      this.recordRendered(outboundLog, to, result, () =>
        EmailTemplates.getWelcomeTemplate({
          username,
          email: to,
          companyName: options?.organizationName || 'Vendix',
          storeName: options?.storeName,
          organizationName: options?.organizationName,
          branding: options?.branding,
          userType: options?.userType || 'owner',
          vlink: options?.organizationSlug,
          supportEmail: this.config.fromEmail,
          year: new Date().getFullYear(),
        }),
      );
    };
    return this.sendRecordingThrows(
      () =>
        this.provider.sendWelcomeEmail(to, username, withoutOutboundLog(options)),
      record,
    );
  }

  async sendOnboardingEmail(
    to: string,
    username: string,
    step: string,
  ): Promise<EmailResult> {
    this.logger.log(`Sending onboarding email to ${to} for step: ${step}`);
    return this.provider.sendOnboardingEmail(to, username, step);
  }

  async sendInvitationEmail(
    to: string,
    token: string,
    username: string,
    organizationSlug?: string,
    app?: string,
  ): Promise<EmailResult> {
    this.logger.log(`Sending invitation email to ${to}`);
    return this.provider.sendInvitationEmail(
      to,
      token,
      username,
      organizationSlug,
      app,
    );
  }

  // ---- Registro en la Bandeja (QUI-1198) ----------------------------------

  /**
   * Only an explicit `outbound_log` records the email (r4 H2). The implicit
   * `OutboundEmailContext` is never read here: an internal send (staff
   * notice, password reset, invitation) that happens to run inside a
   * wrapping `run` must not land in a customer's conversation. Senders that
   * opt in read the implicit context themselves (`buildTemplateOutboundLog`).
   */
  private resolveOutboundLog(
    explicit: OutboundEmailLogContext | null | undefined,
  ): OutboundEmailLogContext | undefined {
    if (!this.outboundRecorder || !explicit) return undefined;
    return explicit;
  }

  /**
   * QUI-1198 P6: a store that turned on `crm.email_replies_to_inbox` (and only
   * with email reception on in the environment) gets its customers' replies
   * in the inbox: the registered email keeps its visible name and its Reply-To
   * becomes the store's inbox mailbox. Otherwise, if any recipient is
   * internal (the store's team, r7 H1), or if the lookup fails or has not
   * finished yet, the provider receives the very same `from`.
   *
   * Synchronous on purpose (golden rule): the send never waits for the Reply-To.
   */
  private inboxReplySender(
    context: OutboundEmailLogContext,
    to: string,
    from: { name: string; email: string } | undefined,
  ): { name: string; email: string } | undefined {
    if (!this.outboundReplyTo) return from;
    try {
      const mailbox = this.outboundReplyTo.resolve(context.store_id, to);
      if (!mailbox) return from;
      return { name: from?.name ?? this.config.fromName, email: mailbox };
    } catch (error) {
      this.logger.error(`Inbox Reply-To unavailable: ${describeError(error)}`);
      return from;
    }
  }

  /**
   * In-memory copy of the send, taken before the provider call so a caller
   * that mutates its arguments afterwards cannot change what is recorded.
   * Buffers are referenced, not copied.
   */
  private takeSnapshot(
    context: OutboundEmailLogContext | undefined,
    email: {
      to: string;
      subject: string;
      html: string;
      text?: string;
      attachments?: EmailAttachment[];
    },
  ): OutboundEmailSnapshot | null {
    if (!context) return null;
    try {
      return {
        context: { ...context },
        provider: outboundProviderColumn(this.config.provider),
        to: email.to,
        subject: email.subject,
        html: email.html,
        text: email.text,
        // r2 H8: bytes only when they will be stored (never while queued otherwise).
        attachments: snapshotAttachments(
          email.attachments ?? [],
          context.protected_content === true,
        ),
      };
    } catch (error) {
      this.logger.error(`Outbound email snapshot failed: ${describeError(error)}`);
      return null;
    }
  }

  /** Fire and forget: the sender never waits for nor sees the record. */
  private recordOutbound(
    snapshot: OutboundEmailSnapshot | null,
    result: EmailResult,
  ): void {
    if (!snapshot || !this.outboundRecorder) return;
    try {
      void Promise.resolve(this.outboundRecorder.capture(snapshot, { ...result })).catch(
        (error) =>
          this.logger.error(`Outbound email record failed: ${describeError(error)}`),
      );
    } catch (error) {
      this.logger.error(`Outbound email record failed: ${describeError(error)}`);
    }
  }

  /**
   * r8 H6: send through a provider helper that may throw instead of
   * returning `{ success: false }`. The thrown error still reaches the
   * caller unchanged (as before QUI-1198); the failed attempt is recorded
   * first, like `sendEmail` records it.
   */
  private async sendRecordingThrows(
    send: () => Promise<EmailResult>,
    record: (result: EmailResult) => void,
  ): Promise<EmailResult> {
    let result: EmailResult;
    try {
      result = await send();
    } catch (error) {
      record({ success: false, error: describeError(error) });
      throw error;
    }
    record(result);
    return result;
  }

  /** Helpers that render their template inside the provider: render again after the send. */
  private recordRendered(
    context: OutboundEmailLogContext,
    to: string,
    result: EmailResult,
    render: () => { subject: string; html: string; text?: string },
  ): void {
    try {
      const template = render();
      this.recordOutbound(
        this.takeSnapshot(context, {
          to,
          subject: template.subject,
          html: context.protected_content ? '' : template.html,
          text: context.protected_content ? undefined : template.text,
        }),
        result,
      );
    } catch (error) {
      this.logger.error(`Outbound email record failed: ${describeError(error)}`);
    }
  }

  // Métodos de utilidad
  /** Resumen para mostrar, campo por campo: uno nuevo no sale hasta sumarlo aquí. */
  getConfig(): EmailConfigSummary {
    const { provider, apiKey, domain, fromEmail, fromName, smtp } = this.config;
    return {
      provider,
      apiKey: apiKey ? '***HIDDEN***' : undefined,
      domain,
      fromEmail,
      fromName,
      smtp: smtp && { host: smtp.host, port: smtp.port, secure: smtp.secure },
      sesConfigurationSet: this.config.sesConfigurationSet,
    };
  }

  getProviderName(): string {
    return this.config.provider;
  }

  isConfigured(): boolean {
    if (this.config.provider === 'console') {
      return true;
    }

    return !!(this.config.apiKey && this.config.fromEmail);
  }

  // Método para testing
  async testConnection(): Promise<{ success: boolean; message: string }> {
    try {
      const testResult = await this.sendEmail(
        this.config.fromEmail,
        'Test Email - Connection Check',
        '<h1>Test Email</h1><p>This is a test email to verify the email service configuration.</p>',
        'Test Email - This is a test email to verify the email service configuration.',
      );

      return {
        success: testResult.success,
        message: testResult.success
          ? `Email service is working correctly with ${this.config.provider}`
          : `Email service test failed: ${testResult.error}`,
      };
    } catch (error) {
      return {
        success: false,
        message: `Email service test error: ${error.message}`,
      };
    }
  }
}

/** Providers never see the inbox context: same options as before QUI-1198. */
function withoutOutboundLog<T extends { outbound_log?: OutboundEmailLogContext }>(
  options: T | undefined,
): T | undefined {
  if (!options || !('outbound_log' in options)) return options;
  const { outbound_log: _omitted, ...rest } = options;
  return rest as T;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
