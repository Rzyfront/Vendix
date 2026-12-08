import {
  HEADERS_METADATA,
  HTTP_CODE_METADATA,
} from '@nestjs/common/constants';
import { PERMISSIONS_KEY } from '../../../../auth/decorators/permissions.decorator';
import { CrmEmailsController } from './crm-emails.controller';

// The shared node_modules lacks nodemailer (plan D31): only the token is needed.
jest.mock('../../../../../email/email.service', () => ({
  EmailService: class EmailService {},
}));

/** Plan D6: no new permissions; read = inbox read, resend = inbox manage. */
describe('CrmEmailsController · permisos y cabeceras', () => {
  const metadata = (key: string, handler: keyof CrmEmailsController) =>
    Reflect.getMetadata(key, CrmEmailsController.prototype[handler]);

  it.each([
    ['findOne', 'store:crm_inbox:read'],
    ['preview', 'store:crm_inbox:read'],
    ['attachmentUrl', 'store:crm_inbox:read'],
    ['resend', 'store:crm_inbox:manage'],
  ] as const)('%s exige %s', (handler, permission) => {
    expect(metadata(PERMISSIONS_KEY, handler)).toEqual([permission]);
  });

  it('reenviar responde 200: el correo ya salió', () => {
    expect(metadata(HTTP_CODE_METADATA, 'resend')).toBe(200);
  });

  it('la vista previa sale con CSP sandbox, nosniff y sin caché', () => {
    const headers = metadata(HEADERS_METADATA, 'preview') as Array<{
      name: string;
      value: string;
    }>;
    expect(headers).toEqual(
      expect.arrayContaining([
        { name: 'Content-Security-Policy', value: "sandbox; default-src 'none'" },
        { name: 'X-Content-Type-Options', value: 'nosniff' },
        { name: 'Cache-Control', value: 'no-store' },
      ]),
    );
  });
});
