import { Injectable, Logger } from '@nestjs/common';
import {
  EmailProvider,
  EmailResult,
  EmailConfig,
  EmailAttachment,
} from '../interfaces/email.interface';
import {
  EmailTemplates,
  EmailTemplateData,
} from '../templates/email-templates';
import {
  WelcomeEmailOptions,
  PasswordResetEmailOptions,
} from '../interfaces/branding.interface';
import * as nodemailer from 'nodemailer';
import { buildFromHeader, sanitizeReplyTo } from '../utils/sender.util';

/** SES SMTP header that picks the configuration set of a message. */
export const SES_CONFIGURATION_SET_HEADER = 'X-SES-CONFIGURATION-SET';

/**
 * Valid SES configuration set name (letters, digits, `-`, `_`, up to 64), or
 * `undefined`. Anything else is ignored, so the value can never inject
 * another header.
 */
export function sesConfigurationSetName(value: string | undefined): string | undefined {
  const name = value?.trim();
  return name && /^[A-Za-z0-9_-]{1,64}$/.test(name) ? name : undefined;
}

@Injectable()
export class SesProvider implements EmailProvider {
  private readonly logger = new Logger(SesProvider.name);
  private transporter: nodemailer.Transporter;

  constructor(private config: EmailConfig) {
    this.initializeTransporter();
  }

  private initializeTransporter() {
    try {
      if (!this.config.smtp) {
        throw new Error('SMTP configuration is missing for SES provider');
      }

      const configurationSet = sesConfigurationSetName(
        this.config.sesConfigurationSet,
      );
      if (this.config.sesConfigurationSet && !configurationSet) {
        this.logger.warn(
          'SES_CONFIGURATION_SET ignored: only letters, digits, "-" and "_" (max 64).',
        );
      }
      this.transporter = nodemailer.createTransport(
        {
          host: this.config.smtp.host,
          port: this.config.smtp.port,
          secure: this.config.smtp.secure, // true for 465, false for other ports
          auth: {
            user: this.config.smtp.auth.user,
            pass: this.config.smtp.auth.pass,
          },
        },
        // QUI-1198 r10 H6: message defaults, only when the set is configured.
        ...(configurationSet
          ? [{ headers: { [SES_CONFIGURATION_SET_HEADER]: configurationSet } }]
          : []),
      );

      this.logger.log('SES provider initialized successfully via SMTP');
    } catch (error) {
      this.logger.error('Failed to initialize SES provider:', error);
      throw new Error('SES provider initialization failed');
    }
  }

  async sendEmail(
    to: string,
    subject: string,
    html: string,
    text?: string,
    from?: { name: string; email: string },
  ): Promise<EmailResult> {
    // Appointment redesign phase 2 — SES sender-identity is a per-region
    // allowlist (e.g. `noreply@vendix.online` verified, but personal
    // Gmail like `david0920md@gmail.com` is NOT). SES in sandbox mode
    // rejects `from` addresses outside the allowlist, which would block
    // the email entirely.
    //
    // Resolution: keep `from` = platform-verified address. When the caller
    // passes an override, route it as `Reply-To` (the customer's reply
    // goes to the human who decided) and embed the human's name into
    // the From label so it still surfaces in the inbox preview.
    //   From:    "Andres Meza via Nike" <noreply@vendix.online>
    //   Reply-To: "Andres Meza" <david0920md@gmail.com>
    //
    // Declared outside the `try` so the `catch` can name the sender in its
    // diagnostic — SES rejections are almost always sender-identity issues.
    const fromAddress = buildFromHeader(
      from,
      this.config.fromName,
      this.config.fromEmail,
    );
    const replyToAddress = from
      ? { name: from.name, address: sanitizeReplyTo(from.email) }
      : undefined;
    try {
      const info = await this.transporter.sendMail({
        from: fromAddress,
        to,
        subject,
        html,
        text,
        ...(replyToAddress?.address && { replyTo: replyToAddress.address }),
      });

      this.logger.log(
        `Email sent successfully to ${to}, MessageId: ${info.messageId}, from=${fromAddress} replyTo=${replyToAddress?.address ?? 'n/a'}`,
      );
      return {
        success: true,
        messageId: info.messageId,
        ...sesMessageIdField(info.response),
      };
    } catch (error) {
      this.logger.error(
        `SES FAILED: to=${to} from=${fromAddress} error=${error.message}`,
      );
      return {
        success: false,
        error: error.message || 'Failed to send email',
      };
    }
  }

  async sendEmailWithAttachments(
    to: string,
    subject: string,
    html: string,
    attachments: EmailAttachment[],
    text?: string,
    from?: { name: string; email: string },
  ): Promise<EmailResult> {
    // Misma semántica que `sendEmail`: From = nombre del emisor sobre la
    // dirección verificada de la plataforma; Reply-To = correo del emisor.
    const fromAddress = buildFromHeader(
      from,
      this.config.fromName,
      this.config.fromEmail,
    );
    const replyTo = from ? sanitizeReplyTo(from.email) : undefined;
    try {
      const info = await this.transporter.sendMail({
        from: fromAddress,
        ...(replyTo && { replyTo }),
        to,
        subject,
        html,
        text,
        attachments: attachments.map((a) => ({
          filename: a.filename,
          content: a.content,
          contentType: a.contentType,
          ...(a.cid ? { cid: a.cid } : {}),
        })),
      });

      this.logger.log(
        `Email with ${attachments.length} attachment(s) sent to ${to}, MessageId: ${info.messageId}`,
      );
      return {
        success: true,
        messageId: info.messageId,
        ...sesMessageIdField(info.response),
      };
    } catch (error) {
      this.logger.error('SES send error (with attachments):', error);
      return {
        success: false,
        error: error.message || 'Failed to send email with attachments',
      };
    }
  }

  async sendVerificationEmail(
    to: string,
    token: string,
    username: string,
    organizationSlug?: string,
  ): Promise<EmailResult> {
    const templateData: EmailTemplateData = {
      username,
      email: to,
      token,
      vlink: organizationSlug,
      companyName: 'Vendix',
      supportEmail: this.config.fromEmail,
      year: new Date().getFullYear(),
    };

    const template = EmailTemplates.getVerificationTemplate(templateData);
    return this.sendEmail(to, template.subject, template.html, template.text);
  }

  async sendPasswordResetEmail(
    to: string,
    token: string,
    username: string,
    options?: PasswordResetEmailOptions,
  ): Promise<EmailResult> {
    const templateData: EmailTemplateData = {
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
    };

    const template = EmailTemplates.getPasswordResetTemplate(templateData);
    return this.sendEmail(to, template.subject, template.html, template.text);
  }

  async sendWelcomeEmail(
    to: string,
    username: string,
    options?: WelcomeEmailOptions,
  ): Promise<EmailResult> {
    const templateData: EmailTemplateData = {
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
    };

    const template = EmailTemplates.getWelcomeTemplate(templateData);
    return this.sendEmail(to, template.subject, template.html, template.text);
  }

  async sendOnboardingEmail(
    to: string,
    username: string,
    step: string,
  ): Promise<EmailResult> {
    const templateData: EmailTemplateData & { step: string } = {
      username,
      email: to,
      step,
      companyName: 'Vendix',
      supportEmail: this.config.fromEmail,
      year: new Date().getFullYear(),
    };

    const template = EmailTemplates.getOnboardingTemplate(templateData);
    return this.sendEmail(to, template.subject, template.html, template.text);
  }

  async sendInvitationEmail(
    to: string,
    token: string,
    username: string,
    organizationSlug?: string,
    app?: string,
  ): Promise<EmailResult> {
    const templateData: EmailTemplateData = {
      username,
      email: to,
      token,
      vlink: organizationSlug,
      companyName: 'Vendix',
      supportEmail: this.config.fromEmail,
      year: new Date().getFullYear(),
    };

    const template = EmailTemplates.getInvitationTemplate(templateData);
    return this.sendEmail(to, template.subject, template.html, template.text);
  }
}

/**
 * QUI-1198: SES over SMTP answers `250 Ok <ses-message-id>`; delivery events
 * reference that id, not the RFC `Message-ID` nodemailer generates.
 */
export function extractSesMessageId(response: unknown): string | undefined {
  if (typeof response !== 'string') return undefined;
  const match = response.match(/^250\s+Ok\s+(\S+)/i);
  return match ? match[1] : undefined;
}

function sesMessageIdField(response: unknown): { providerMessageId?: string } {
  const id = extractSesMessageId(response);
  return id ? { providerMessageId: id } : {};
}
