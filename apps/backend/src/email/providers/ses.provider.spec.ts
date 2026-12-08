import { SesProvider, extractSesMessageId } from './ses.provider';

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
