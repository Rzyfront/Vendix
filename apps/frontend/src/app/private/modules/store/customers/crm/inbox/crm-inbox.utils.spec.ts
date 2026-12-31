import {
  countAdvancedFilters,
  countSentEmailFilters,
  emailRecipientLabel,
  filenameFromDisposition,
  parseCustomerParam,
  sentEmailsQuery,
  toSentEmailFilters,
  conversationTitle,
  dayLabel,
  emailEventLabel,
  emailOriginLabel,
  emailTemplateLabel,
  emailStatusMeta,
  formatBytes,
  isFailedEmail,
  groupByDay,
  inboxQuery,
  INBOX_SEARCH_MAX_LENGTH,
  SENT_EMAILS_SEARCH_MAX_LENGTH,
  initials,
  listTimeLabel,
  mergeMessages,
  newClientRequestId,
  personName,
  toAdvancedFilters,
  customerSentEmailsLink,
  emailSubjectLabel,
  withBlockedRemoteImages,
  withLinksInNewTab,
  dateFilterValues,
  insertAfterDoctype,
  withStoreDateFilter,
  EMAIL_STATUS_TONE_CLASS,
  agentChip,
  clockLabel,
  contactLabel,
  contactNoun,
  contactPrefill,
  splitProfileName,
} from './crm-inbox.utils';
import { CrmAgentStateView, CrmConversation, CrmMessage } from './crm-inbox.interface';

/** ISO string of a local wall-clock time, so day logic is TZ-independent. */
const local = (y: number, m: number, d: number, h = 12, min = 0): string =>
  new Date(y, m - 1, d, h, min).toISOString();

const NOW = new Date(2026, 9, 31, 12, 0);

const message = (id: number, created_at = local(2026, 10, 31)): CrmMessage => ({
  id,
  conversation_id: 1,
  direction: 'inbound',
  channel: 'whatsapp',
  status: 'received',
  body: `m${id}`,
  template_name: null,
  template_language: null,
  media: [],
  sent_by: null,
  error_code: null,
  error_message: null,
  created_at,
  sent_at: null,
  delivered_at: null,
  read_at: null,
  failed_at: null,
});

const conversation = (patch: Partial<CrmConversation> = {}): CrmConversation => ({
  id: 1,
  channel: 'whatsapp',
  contact_address: '+573001112233',
  status: 'open',
  customer: null,
  assigned_user: null,
  social_channel_id: null,
  unread_count: 0,
  last_message_at: null,
  last_inbound_at: null,
  snoozed_until: null,
  closed_at: null,
  created_at: local(2026, 10, 1),
  window_open: true,
  window_expires_at: null,
  ...patch,
});

describe('crm-inbox.utils', () => {
  describe('inboxQuery', () => {
    it('maps each tab to its API filter', () => {
      expect(inboxQuery('all', '')).toEqual({ q: undefined });
      expect(inboxQuery('unread', '')).toEqual({ unread: true, q: undefined });
      expect(inboxQuery('unassigned', '')).toEqual({ assigned: 'unassigned', q: undefined });
      expect(inboxQuery('mine', '')).toEqual({ assigned: 'me', q: undefined });
      expect(inboxQuery('open', '')).toEqual({ status: 'open', q: undefined });
      expect(inboxQuery('closed', '')).toEqual({ status: 'closed', q: undefined });
    });

    it('sends the trimmed search and drops a blank one', () => {
      expect(inboxQuery('mine', '  ana  ')).toEqual({ assigned: 'me', q: 'ana' });
      expect(inboxQuery('all', '   ')).toEqual({ q: undefined });
    });

    it('adds the channel and leaves unset advanced filters out', () => {
      expect(inboxQuery('open', '', { channel: 'whatsapp' })).toEqual({
        status: 'open',
        channel: 'whatsapp',
        q: undefined,
      });
      expect(inboxQuery('all', '', {})).toEqual({ q: undefined });
    });

    it('r8 H7: another channel wins over the email filters', () => {
      expect(
        inboxQuery('mine', 'factura', {
          channel: 'whatsapp',
          origin: 'notification',
          message_status: 'failed_or_bounced',
          date_from: '2026-12-01',
        }),
      ).toEqual({ assigned: 'me', q: 'factura', channel: 'whatsapp' });
    });

    it('r8 H5: cuts the search to the 100 characters the conversations API accepts', () => {
      const subject = `  ${'a'.repeat(99)} ${'b'.repeat(80)}`;
      const query = inboxQuery('all', subject);
      expect(query.q).toBe('a'.repeat(99));
      expect(inboxQuery('all', 'x'.repeat(250)).q).toBe('x'.repeat(INBOX_SEARCH_MAX_LENGTH));
    });

    it('pins the email channel when an email filter is set', () => {
      expect(
        inboxQuery('mine', 'factura', {
          channel: 'email',
          origin: 'notification',
          message_status: 'failed_or_bounced',
          date_from: '2026-12-01',
          date_to: '2026-12-08',
        }),
      ).toEqual({
        assigned: 'me',
        q: 'factura',
        channel: 'email',
        origin: 'notification',
        message_status: 'failed_or_bounced',
        date_from: '2026-12-01',
        date_to: '2026-12-08',
      });
      expect(inboxQuery('all', '', { date_to: '2026-12-08' })).toEqual({
        q: undefined,
        channel: 'email',
        date_to: '2026-12-08',
      });
    });
  });

  describe('email helpers', () => {
    it('labels the origin with its campaign or flow name', () => {
      expect(emailOriginLabel('campaign', 'Black Friday')).toBe('Campaña · Black Friday');
      expect(emailOriginLabel('notification', null)).toBe('Notificación');
      expect(emailOriginLabel('flow', '  ')).toBe('Flujo');
      expect(emailOriginLabel(null, 'x')).toBe('');
    });

    it('names the template, or the fixed notice when there is no template (r1 H4)', () => {
      expect(emailTemplateLabel('factura', 'Factura electrónica')).toBe('Plantilla: factura');
      expect(emailTemplateLabel(null, 'Factura electrónica')).toBe('Aviso: Factura electrónica');
      expect(emailTemplateLabel('  ', 'Confirmación de reserva')).toBe('Aviso: Confirmación de reserva');
      expect(emailTemplateLabel(null, null)).toBe('');
      expect(emailTemplateLabel(undefined, '  ')).toBe('');
    });

    it('r4 H5: a technical key shows the notice name instead; the store\'s template name stays', () => {
      expect(emailTemplateLabel('order_confirmation', 'Confirmación de pedido')).toBe(
        'Aviso: Confirmación de pedido',
      );
      expect(emailTemplateLabel('Bienvenida VIP', 'Confirmación de pedido')).toBe(
        'Plantilla: Bienvenida VIP',
      );
      expect(emailTemplateLabel('order_confirmation', null)).toBe('Plantilla: order_confirmation');
    });

    it('reads delivery states in plain language, failures in the error tone', () => {
      expect(emailStatusMeta('read').label).toBe('Abierto');
      expect(emailStatusMeta('sending').label).toBe('En cola');
      expect(emailStatusMeta('bounced')).toEqual({
        label: 'Rebotado',
        icon: 'alert-triangle',
        tone: 'error',
      });
      expect(emailStatusMeta('failed').tone).toBe('error');
      expect(isFailedEmail('bounced')).toBe(true);
      expect(isFailedEmail('failed')).toBe(true);
      expect(isFailedEmail('delivered')).toBe(false);
    });

    it('labels history events and keeps unknown ones as they come', () => {
      expect(emailEventLabel('complained')).toBe('Marcado como correo no deseado');
      expect(emailEventLabel('resent')).toBe('Reenviado');
      expect(emailEventLabel('custom')).toBe('custom');
    });

    it('formats attachment sizes', () => {
      expect(formatBytes(12)).toBe('12 B');
      expect(formatBytes(340 * 1024)).toBe('340 KB');
      expect(formatBytes(1024 * 1024)).toBe('1 MB');
      expect(formatBytes(1.25 * 1024 * 1024)).toBe('1.3 MB');
      expect(formatBytes(null)).toBe('');
      expect(formatBytes(-1)).toBe('');
    });

    it('maps the filter dropdown to typed filters and drops unknown values', () => {
      expect(
        toAdvancedFilters({
          channel: 'email',
          origin: 'campaign',
          message_status: 'failed_or_bounced',
          date_from: '2026-12-01',
          date_to: '2026-12-08',
          date_preset: 'custom',
        }),
      ).toEqual({
        channel: 'email',
        origin: 'campaign',
        message_status: 'failed_or_bounced',
        date_from: '2026-12-01',
        date_to: '2026-12-08',
        // r9 H10: the preset is kept as screen state (never sent to the API).
        date_preset: 'custom',
      });
      expect(
        toAdvancedFilters({
          channel: 'constructor',
          origin: 'spam',
          message_status: ['failed'],
          date_from: '01/12/2026',
          date_to: null,
        }),
      ).toEqual({});
    });

    it('puts a reversed date range in order', () => {
      expect(
        toAdvancedFilters({ date_from: '2026-12-08', date_to: '2026-12-01' }),
      ).toEqual({ channel: 'email', date_from: '2026-12-01', date_to: '2026-12-08' });
    });

    it('shows the email channel when an email filter is set, any other channel alone', () => {
      // r8 H7: WhatsApp chosen is not switched to email: the email filters go.
      expect(
        toAdvancedFilters({ channel: 'whatsapp', origin: 'flow', date_from: '2026-12-01' }),
      ).toEqual({ channel: 'whatsapp' });
      expect(toAdvancedFilters({ channel: 'email', origin: 'flow' })).toEqual({
        channel: 'email',
        origin: 'flow',
      });
      expect(toAdvancedFilters({ message_status: 'bounced' })).toEqual({
        channel: 'email',
        message_status: 'bounced',
      });
      expect(toAdvancedFilters({ channel: 'whatsapp' })).toEqual({ channel: 'whatsapp' });
      expect(toAdvancedFilters({})).toEqual({});
    });

    it('r4 H11: «Atención de la IA» is dropped with the email channel (the AI never attends emails)', () => {
      expect(toAdvancedFilters({ channel: 'email', ai: 'attended' })).toEqual({ channel: 'email' });
      expect(toAdvancedFilters({ message_status: 'bounced', ai: 'paused' })).toEqual({
        channel: 'email',
        message_status: 'bounced',
      });
      expect(toAdvancedFilters({ channel: 'whatsapp', ai: 'attended' })).toEqual({
        channel: 'whatsapp',
        ai: 'attended',
      });
      expect(toAdvancedFilters({ ai: 'attended' })).toEqual({ ai: 'attended' });
      expect(inboxQuery('all', '', { channel: 'email', ai: 'attended' })).toEqual({
        q: undefined,
        channel: 'email',
      });
      expect(inboxQuery('all', '', { channel: 'whatsapp', ai: 'attended' })).toEqual({
        q: undefined,
        ai: 'attended',
        channel: 'whatsapp',
      });
    });

    it('counts the active advanced filters (a date range counts once)', () => {
      expect(countAdvancedFilters({})).toBe(0);
      expect(
        countAdvancedFilters({
          channel: 'email',
          origin: 'flow',
          date_from: '2026-12-01',
          date_to: '2026-12-02',
        }),
      ).toBe(3);
    });
  });

  describe('personName and conversationTitle', () => {
    it('joins the present name parts', () => {
      expect(personName({ id: 1, first_name: 'Ana', last_name: 'Gómez' })).toBe('Ana Gómez');
      expect(personName({ id: 1, first_name: 'Ana', last_name: null })).toBe('Ana');
      expect(personName(null)).toBe('');
    });

    it('falls back to the contact address for an unlinked sender', () => {
      expect(conversationTitle(conversation())).toBe('+573001112233');
      expect(
        conversationTitle(
          conversation({ customer: { id: 9, first_name: 'Luis', last_name: 'Paz' } }),
        ),
      ).toBe('Luis Paz');
    });

    it('shows the legal name of a company (QUI-1256)', () => {
      expect(
        conversationTitle(
          conversation({
            customer: { id: 9, first_name: null, last_name: null, legal_name: 'Óptica Panorama SAS' },
          }),
        ),
      ).toBe('Óptica Panorama SAS');
    });
  });

  describe('contact that hides the number (QUI-1257)', () => {
    const hidden = (over: Partial<CrmConversation> = {}) =>
      conversation({
        contact_address: 'CO.13491208655302741918',
        contact_hidden_phone: true,
        contact_username: 'laura.g',
        contact_name: 'Laura Gómez',
        customer: null,
        ...over,
      });

    it('is shown by the user name, never by the internal id', () => {
      expect(conversationTitle(hidden())).toBe('@laura.g');
      expect(contactLabel(hidden({ contact_username: null }))).toBe('Laura Gómez');
      expect(contactLabel(hidden({ contact_username: null, contact_name: null }))).toBe('Contacto de WhatsApp');
      expect(contactNoun(hidden())).toBe('usuario de WhatsApp');
    });

    it('«Crear cliente» carries the user and leaves the phone empty', () => {
      expect(contactPrefill(hidden())).toEqual({
        whatsapp_username: 'laura.g',
        first_name: 'Laura',
        last_name: 'Gómez',
      });
    });

    it('with number and user it carries both', () => {
      const both = conversation({ contact_address: '+573005551234', contact_username: 'laura.g' });
      expect(contactPrefill(both)).toEqual(
        jasmine.objectContaining({ phone: '+573005551234', whatsapp_username: 'laura.g' }),
      );
      expect(contactNoun(both)).toBe('número');
    });
  });

  describe('contactPrefill (QUI-1256)', () => {
    it('carries the number and the name of the WhatsApp profile', () => {
      expect(
        contactPrefill(
          conversation({ contact_address: '+573005551234', contact_name: 'Laura Gómez' }),
        ),
      ).toEqual({ phone: '+573005551234', first_name: 'Laura', last_name: 'Gómez' });
    });

    it('carries the email in an email conversation', () => {
      expect(
        contactPrefill(conversation({ channel: 'email', contact_address: 'ana@correo.co' })),
      ).toEqual({ email: 'ana@correo.co' });
    });

    it('splits the profile name the way people are called here', () => {
      expect(splitProfileName('Laura')).toEqual({ first_name: 'Laura' });
      expect(splitProfileName('Laura Gómez Ruiz')).toEqual({
        first_name: 'Laura',
        last_name: 'Gómez Ruiz',
      });
      expect(splitProfileName('Ana María Ruiz Díaz')).toEqual({
        first_name: 'Ana María',
        last_name: 'Ruiz Díaz',
      });
    });

    it('drops emojis and ignores a profile without letters', () => {
      expect(splitProfileName('\u{1F338} Laura \u{2764}\u{FE0F} Gómez \u{1F469}\u{1F3FD}\u{200D}\u{1F373}')).toEqual({
        first_name: 'Laura',
        last_name: 'Gómez',
      });
      expect(splitProfileName('\u{1F1E8}\u{1F1F4}')).toEqual({});
      expect(splitProfileName('. . 123')).toEqual({});
      expect(splitProfileName(null)).toEqual({});
    });
  });

  describe('initials', () => {
    it('takes the first letter of the first two words', () => {
      expect(initials('ana gómez ruiz')).toBe('AG');
      expect(initials('Ana')).toBe('A');
    });

    it('returns # when there is no letter or digit', () => {
      expect(initials('+--')).toBe('#');
    });
  });

  describe('dayLabel and listTimeLabel', () => {
    it('labels today and yesterday', () => {
      expect(dayLabel(local(2026, 10, 31, 0, 5), NOW)).toBe('Hoy');
      expect(dayLabel(local(2026, 10, 30, 23, 59), NOW)).toBe('Ayer');
    });

    it('shows the year only for another year', () => {
      expect(dayLabel(local(2026, 10, 15), NOW)).toContain('octubre');
      expect(dayLabel(local(2026, 10, 15), NOW)).not.toContain('2026');
      expect(dayLabel(local(2025, 10, 15), NOW)).toContain('2025');
    });

    it('list rows show nothing without a date and no time for older days', () => {
      expect(listTimeLabel(null, NOW)).toBe('');
      expect(listTimeLabel(local(2026, 10, 15), NOW)).toContain('15');
    });
  });

  describe('groupByDay', () => {
    it('groups consecutive messages of the same local day', () => {
      const groups = groupByDay(
        [
          message(1, local(2026, 10, 30, 9)),
          message(2, local(2026, 10, 30, 22)),
          message(3, local(2026, 10, 31, 8)),
        ],
        NOW,
      );
      expect(groups.map((g) => g.label)).toEqual(['Ayer', 'Hoy']);
      expect(groups.map((g) => g.messages.map((m) => m.id))).toEqual([[1, 2], [3]]);
    });

    it('returns no groups for no messages', () => {
      expect(groupByDay([], NOW)).toEqual([]);
    });
  });

  describe('mergeMessages', () => {
    it('dedupes by id, keeps the incoming copy and sorts oldest first', () => {
      const delivered = { ...message(2), status: 'delivered' as const };
      const merged = mergeMessages([message(3), message(2)], [delivered, message(1)]);
      expect(merged.map((m) => m.id)).toEqual([1, 2, 3]);
      expect(merged[1].status).toBe('delivered');
    });
  });

  describe('newClientRequestId', () => {
    it('matches the API format and is unique per call', () => {
      const a = newClientRequestId();
      const b = newClientRequestId();
      expect(a).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
      expect(a).not.toBe(b);
    });
  });
  describe('sent emails view', () => {
    it('maps dropdown values to typed filters and drops unknown ones', () => {
      expect(
        toSentEmailFilters({
          origin: 'campaign',
          status: 'failed_or_bounced',
          date_from: '2026-11-01',
          date_to: '2026-11-30',
        }),
      ).toEqual({
        origin: 'campaign',
        status: 'failed_or_bounced',
        date_from: '2026-11-01',
        date_to: '2026-11-30',
      });
      expect(
        toSentEmailFilters({ origin: 'spam', status: 'received', date_from: '1/11/2026' }),
      ).toEqual({});
    });

    it('orders a reversed date range and keeps a single day', () => {
      expect(toSentEmailFilters({ date_from: '2026-11-30', date_to: '2026-11-01' })).toEqual({
        date_from: '2026-11-01',
        date_to: '2026-11-30',
      });
      expect(toSentEmailFilters({ date_to: '2026-11-30' })).toEqual({ date_to: '2026-11-30' });
    });

    it('counts the date range as one filter', () => {
      expect(countSentEmailFilters({})).toBe(0);
      expect(
        countSentEmailFilters({ origin: 'flow', date_from: '2026-11-01', date_to: '2026-11-02' }),
      ).toBe(2);
    });

    it('builds the query without empty values', () => {
      expect(sentEmailsQuery({}, '   ')).toEqual({});
      // r8 H5: a pasted long subject is cut to the 120 characters the API accepts.
      expect(sentEmailsQuery({}, 'y'.repeat(300)).q).toBe('y'.repeat(SENT_EMAILS_SEARCH_MAX_LENGTH));
      expect(sentEmailsQuery({ status: 'read' }, ' Factura ', 7)).toEqual({
        status: 'read',
        q: 'Factura',
        customer_id: 7,
      });
    });

    it('accepts only a positive integer customer param', () => {
      expect(parseCustomerParam('12')).toBe(12);
      expect(parseCustomerParam(null)).toBeNull();
      expect(parseCustomerParam('0')).toBeNull();
      expect(parseCustomerParam('-3')).toBeNull();
      expect(parseCustomerParam('4abc')).toBeNull();
    });

    it('labels the recipient with the customer name when there is one', () => {
      expect(
        emailRecipientLabel({
          to_address: 'ana@correo.com',
          customer: { id: 1, first_name: 'Ana', last_name: 'Pérez' },
        }),
      ).toBe('Ana Pérez · ana@correo.com');
      expect(emailRecipientLabel({ to_address: 'x@correo.com', customer: null })).toBe(
        'x@correo.com',
      );
    });

    it('labels an email without subject as «Sin asunto»', () => {
      expect(emailSubjectLabel(' Pedido creado ')).toBe('Pedido creado');
      expect(emailSubjectLabel('   ')).toBe('Sin asunto');
      expect(emailSubjectLabel(null)).toBe('Sin asunto');
    });

    it('links «Ver todos» of the profile to the sent-emails view of that customer', () => {
      expect(customerSentEmailsLink(7)).toEqual({
        path: '/admin/customers/inbox/emails',
        queryParams: { customer: 7 },
      });
    });

    it('reads the file name of a Content-Disposition header', () => {
      expect(
        filenameFromDisposition('attachment; filename="correos-enviados_2026-12-08.xlsx"'),
      ).toBe('correos-enviados_2026-12-08.xlsx');
      expect(
        filenameFromDisposition("attachment; filename*=UTF-8''correos%20enviados.xlsx"),
      ).toBe('correos enviados.xlsx');
      expect(filenameFromDisposition('attachment')).toBeNull();
      expect(filenameFromDisposition(null)).toBeNull();
    });
  });

  describe('withLinksInNewTab (r6 H7)', () => {
    it('adds a _blank base and no-referrer after a leading doctype', () => {
      const head = '<base target="_blank"><meta name="referrer" content="no-referrer">';
      expect(withLinksInNewTab('<!doctype html><p>x</p>')).toBe(`<!doctype html>${head}<p>x</p>`);
      expect(withLinksInNewTab('<p>x</p>')).toBe(`${head}<p>x</p>`);
    });
  });

  describe('withBlockedRemoteImages (r2 H11)', () => {
    it('r6 H2: accepts an exact https path source (Vendix public email images)', () => {
      expect(withBlockedRemoteImages('<p>x</p>', ['https://vendix.com/api/public/email-assets'])).toContain(
        'img-src data: https://vendix.com/api/public/email-assets;',
      );
    });

    const policy = (origins: string) =>
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:${origins}; style-src 'unsafe-inline'; font-src data:">`;

    it('puts the policy at the very start, after a leading doctype, allowing only the inline image origins', () => {
      expect(
        withBlockedRemoteImages('<!DOCTYPE html><html><head lang="es"><title>x</title></head><body></body></html>', ['https://s3.test']),
      ).toBe(`<!DOCTYPE html>${policy(' https://s3.test')}<html><head lang="es"><title>x</title></head><body></body></html>`);
      expect(withBlockedRemoteImages('<html><body>x</body></html>', [])).toBe(`${policy('')}<html><body>x</body></html>`);
      expect(withBlockedRemoteImages('<!doctype html><p>x</p>', [])).toBe(`<!doctype html>${policy('')}<p>x</p>`);
      expect(withBlockedRemoteImages('<p>x</p>', [])).toBe(`${policy('')}<p>x</p>`);
    });

    it('r4 H6: a commented-out <head> before the real one cannot swallow the policy', () => {
      const trap = '<!doctype html><!-- <head> --><html><head><title>x</title></head><body><img src="https://spy.test/p.png"></body></html>';
      const out = withBlockedRemoteImages(trap, []);
      expect(out.startsWith(`<!doctype html>${policy('')}<!-- <head> -->`)).toBeTrue();
      // Parsed as the iframe would: the policy is a real <meta> of the document head.
      const doc = new DOMParser().parseFromString(out, 'text/html');
      expect(doc.head.querySelector('meta[http-equiv="Content-Security-Policy"]')).not.toBeNull();
      expect(doc.compatMode).toBe('CSS1Compat');
    });

    it('drops origins that could break out of the policy', () => {
      const html = withBlockedRemoteImages('<p>x</p>', [
        'https://s3.test',
        'https://a.co; script-src *',
        'http://plain.co',
        '"><script>',
        'https://a.co/path script-src *',
      ]);
      expect(html).toContain("img-src data: https://s3.test;");
      expect(html).not.toContain('script-src');
      expect(html).not.toContain('plain.co');
    });
  });

  describe('r9 H10 H11 · date filter of the Bandeja', () => {
    it('keeps the preset as screen state and never sends it to the API', () => {
      const filters = toSentEmailFilters({ date_from: '2026-11-01', date_to: '2026-11-30', date_preset: 'lastMonth' });
      expect(filters).toEqual({ date_from: '2026-11-01', date_to: '2026-11-30', date_preset: 'lastMonth' });
      expect(Object.keys(sentEmailsQuery(filters, ''))).not.toContain('date_preset');
      expect(sentEmailsQuery(filters, '')).toEqual({ date_from: '2026-11-01', date_to: '2026-11-30' });

      const advanced = toAdvancedFilters({ date_from: '2026-11-01', date_preset: 'custom' });
      expect(advanced.date_preset).toBe('custom');
      expect(Object.keys(inboxQuery('all', '', advanced))).not.toContain('date_preset');
    });

    it('drops an unknown preset, a preset without dates and the preset of another channel', () => {
      expect(toSentEmailFilters({ date_preset: 'thisMonth' })).toEqual({});
      expect(toSentEmailFilters({ date_from: '2026-11-01', date_preset: 'siempre' }).date_preset).toBeUndefined();
      expect(toAdvancedFilters({ channel: 'whatsapp', date_from: '2026-11-01', date_preset: 'custom' })).toEqual({
        channel: 'whatsapp',
      });
    });

    it('gives the dropdown back the preset applied; without dates it shows none', () => {
      expect(dateFilterValues({ date_from: '2026-11-01', date_to: '2026-11-30', date_preset: 'lastMonth' })).toEqual({
        date_from: '2026-11-01',
        date_to: '2026-11-30',
        date_preset: 'lastMonth',
      });
      expect(dateFilterValues({ date_from: '2026-11-01' }).date_preset).toBe('custom');
      expect(dateFilterValues({})).toEqual({ date_from: null, date_to: null, date_preset: null });
    });

    it('the date filter uses the store timezone and starts empty; other filters are untouched', () => {
      const configs = withStoreDateFilter(
        [
          { key: 'origin', label: 'Origen', type: 'select', options: [] },
          { key: 'date', label: 'Fecha', type: 'date-range', startKey: 'date_from', endKey: 'date_to' },
        ],
        'America/Bogota',
      );
      expect(configs[0]).toEqual({ key: 'origin', label: 'Origen', type: 'select', options: [] });
      expect(configs[1]).toEqual(
        jasmine.objectContaining({ presetKey: 'date_preset', timezone: 'America/Bogota', emptyWhenUnset: true }),
      );
    });
  });

  describe('r9 N7 · preview head after the doctype', () => {
    it('goes after a doctype preceded by comments or spaces, so the email keeps its standards mode', () => {
      expect(insertAfterDoctype('<!-- x --> <!DOCTYPE html><p>a</p>', '<meta>')).toBe(
        '<!-- x --> <!DOCTYPE html><meta><p>a</p>',
      );
      expect(insertAfterDoctype('\uFEFF<!doctype html><p>a</p>', '<meta>')).toBe('\uFEFF<!doctype html><meta><p>a</p>');
      expect(insertAfterDoctype('<p>a</p>', '<meta>')).toBe('<meta><p>a</p>');
      expect(withBlockedRemoteImages('<!--c--><!DOCTYPE html><p>a</p>', []).startsWith('<!--c--><!DOCTYPE html><meta')).toBeTrue();
    });
  });

  it('r9 N11: the neutral status tone uses the theme utilities', () => {
    expect(EMAIL_STATUS_TONE_CLASS.neutral).toBe('border-border text-text-secondary');
  });

  describe('QUI-1215 r2 H6 · silence chip says until when', () => {
    const silenced = (until: string): CrmAgentStateView => ({
      conversation_id: 1,
      status: 'active',
      pause_reason: null,
      paused_by_user_id: null,
      paused_at: null,
      silenced_until: until,
      human_replied_at: null,
      resumed_at: null,
      replies_count: 0,
      replies_cap: null,
      definition_id: 1,
      last_instance_id: null,
      handoff_summary: null,
      handoff_to_user_id: null,
      handed_off_at: null,
    });

    it('reads «IA en silencio hasta HH:MM» in local time, 24 h', () => {
      const now = new Date(2026, 11, 14, 13, 0).getTime();
      const until = local(2026, 12, 14, 14, 5);
      expect(agentChip(silenced(until), now)?.label).toBe('IA en silencio hasta 14:05');
    });

    it('clockLabel pads the hour and never uses a.m./p.m.', () => {
      expect(clockLabel(new Date(2026, 11, 14, 9, 7).getTime())).toBe('09:07');
      expect(clockLabel(new Date(2026, 11, 14, 0, 30).getTime())).toBe('00:30');
    });
  });
});
