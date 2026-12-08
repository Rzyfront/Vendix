import * as nodemailer from 'nodemailer';
import {
  SES_CONFIGURATION_SET_HEADER,
  SesProvider,
  extractSesMessageId,
  sesConfigurationSetName,
} from './ses.provider';

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({
    sendMail: jest.fn().mockResolvedValue({ messageId: 'm1' }),
  })),
}), { virtual: true });

describe('SesProvider.sendEmailWithAttachments — remitente del emisor', () => {
  const config: any = {
    provider: 'ses',
    fromEmail: 'noreply@vendix.online',
    fromName: 'Vendix',
    smtp: { host: 'h', port: 587, secure: false, auth: { user: 'u', pass: 'p' } },
  };
  const att = [
    { filename: 'z.zip', content: Buffer.from('x'), contentType: 'application/zip' },
  ];

  it('con from: From = emisor sobre la dirección de plataforma, Reply-To = emisor', async () => {
    const provider = new SesProvider(config);
    const sendMail = (provider as any).transporter.sendMail as jest.Mock;
    await provider.sendEmailWithAttachments('to@x.co', 's', '<p/>', att, 't', {
      name: 'PRINT "SOLUTIONS" SAS',
      email: 'facturas@print.co',
    });
    const arg = sendMail.mock.calls[0][0];
    expect(arg.from).toBe('"PRINT SOLUTIONS SAS" <noreply@vendix.online>');
    expect(arg.replyTo).toBe('facturas@print.co');
  });

  it('sin from: remitente por defecto y sin Reply-To', async () => {
    const provider = new SesProvider(config);
    const sendMail = (provider as any).transporter.sendMail as jest.Mock;
    await provider.sendEmailWithAttachments('to@x.co', 's', '<p/>', att, 't');
    const arg = sendMail.mock.calls[0][0];
    expect(arg.from).toBe('"Vendix" <noreply@vendix.online>');
    expect(arg.replyTo).toBeUndefined();
  });
});

describe('SesProvider — id de SES para eventos de entrega (QUI-1198)', () => {
  const config: any = {
    provider: 'ses',
    fromEmail: 'noreply@vendix.online',
    fromName: 'Vendix',
    smtp: { host: 'h', port: 587, secure: false, auth: { user: 'u', pass: 'p' } },
  };

  it('extrae el id de la respuesta SMTP de SES', () => {
    expect(extractSesMessageId('250 Ok 0100018c-abc-000000')).toBe('0100018c-abc-000000');
    expect(extractSesMessageId('250 2.0.0 OK queued')).toBeUndefined();
    expect(extractSesMessageId(undefined)).toBeUndefined();
  });

  it('devuelve providerMessageId sin cambiar messageId ni los argumentos de envío', async () => {
    const provider = new SesProvider(config);
    const sendMail = (provider as any).transporter.sendMail as jest.Mock;
    sendMail.mockResolvedValue({ messageId: '<m1@x>', response: '250 Ok ses-123' });
    const result = await provider.sendEmail('to@x.co', 's', '<p/>', 't');
    expect(result).toEqual({ success: true, messageId: '<m1@x>', providerMessageId: 'ses-123' });
    expect(sendMail.mock.calls[0][0]).toEqual({
      from: '"Vendix" <noreply@vendix.online>',
      to: 'to@x.co',
      subject: 's',
      html: '<p/>',
      text: 't',
    });
  });

  it('sin respuesta reconocible el resultado queda como antes', async () => {
    const provider = new SesProvider(config);
    const sendMail = (provider as any).transporter.sendMail as jest.Mock;
    sendMail.mockResolvedValue({ messageId: '<m1@x>' });
    const result = await provider.sendEmailWithAttachments('to@x.co', 's', '<p/>', [], 't');
    expect(result).toEqual({ success: true, messageId: '<m1@x>' });
  });
});

describe('SesProvider — configuration set opcional (QUI-1198 r10 H6)', () => {
  const base: any = {
    provider: 'ses',
    fromEmail: 'noreply@vendix.online',
    fromName: 'Vendix',
    smtp: { host: 'h', port: 587, secure: false, auth: { user: 'u', pass: 'p' } },
  };
  const createTransport = nodemailer.createTransport as unknown as jest.Mock;

  beforeEach(() => createTransport.mockClear());

  it('sin la variable el transporte no lleva valores por defecto: el envío no cambia', () => {
    new SesProvider(base);
    expect(createTransport.mock.calls[0]).toHaveLength(1);
  });

  it('con la variable cada correo nombra el configuration set', () => {
    new SesProvider({ ...base, sesConfigurationSet: 'vendix-email-events' });
    expect(createTransport.mock.calls[0][1]).toEqual({
      headers: { [SES_CONFIGURATION_SET_HEADER]: 'vendix-email-events' },
    });
  });

  it('un nombre inválido se ignora y nunca inyecta cabeceras', () => {
    new SesProvider({ ...base, sesConfigurationSet: 'set\r\nBcc: x@y.co' });
    expect(createTransport.mock.calls[0]).toHaveLength(1);
    expect(sesConfigurationSetName(' ok_set-1 ')).toBe('ok_set-1');
    expect(sesConfigurationSetName('a'.repeat(65))).toBeUndefined();
    expect(sesConfigurationSetName(undefined)).toBeUndefined();
  });
});
