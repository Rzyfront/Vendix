import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { CrmService } from '../../../crm/shared/crm.service';
import { CrmInboxService } from '../../../crm/inbox/crm-inbox.service';
import { CrmTagsManagerModalComponent } from '../../../crm/shared/crm-tags-manager-modal.component';
import { PaymentLinkModalComponent } from '../../../crm/inbox/components/payment-link-modal.component';
import { TaskFormModalComponent } from '../../../crm/shared/task-form-modal.component';
import { CustomerModalComponent } from '../../../components/customer-modal/customer-modal.component';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerProfileActionsComponent } from './profile-actions-bar.component';
import { CustomerProfileEmailModalComponent } from './profile-email-modal.component';
import { CustomerProfileHeaderComponent } from './profile-header.component';
import { CustomerProfileNoteModalComponent } from './profile-note-modal.component';
import { CustomerProfileWhatsappModalComponent } from './profile-whatsapp-modal.component';

/** Real screen sizes and the width the profile page gives the header card there. */
const DESKTOP = { viewport: 1440, card: 1168 };
const SMALL_DESKTOP = { viewport: 1024, card: 718 };
const PHONE = { viewport: 390, card: 358 };

/** Pixel slack for sub-pixel rounding between boxes. */
const SLACK = 1;

const EMAIL = 'e2e-envio-nocoords@roku.vendix.local';

/**
 * QUI-1250 r1 H1 · Real layout of the header, measured in a browser.
 *
 * The class assertions of the other specs let a desktop layout where the
 * identity, the stage, the contact chips and the actions shared ONE line (and
 * squeezed the name into a 158 px column) pass green. Here the header (with
 * the real contact/actions bar) is rendered with the app's compiled Tailwind
 * CSS inside an iframe sized like the screen, so the `lg:` media queries match
 * a 1440 px desktop or a 390 px phone whatever the size of the test browser
 * window, and the boxes are measured.
 *
 * Data: «E2E Cliente SinCoordenadas» of the Roku store, the customer of the
 * ticket's screenshot.
 */
describe('CustomerProfileHeaderComponent · layout (r1 H1)', () => {
  let fixture: ComponentFixture<CustomerProfileHeaderComponent>;
  let frame: HTMLIFrameElement | null = null;

  afterEach(() => {
    fixture?.destroy();
    frame?.remove();
    frame = null;
  });

  async function renderAt(size: { viewport: number; card: number }): Promise<Document> {
    const store = {
      customerId: signal(284),
      customer: signal<Record<string, unknown> | null>({
        id: 284,
        first_name: 'E2E Cliente',
        last_name: 'SinCoordenadas',
        state: 'active',
        person_type: 'NATURAL',
        document_type: 'CC',
        document_number: '900000003',
        verification_digit: null,
        email: EMAIL,
        phone: '+573001234567',
        avatar_url: null,
      }),
      profile: signal({
        stage: { id: 3, name: 'Contactado' },
        tags: [{ id: 1, name: 'VIP' }],
        source: 'whatsapp',
        ad_origin: null,
        rfm: {
          segment: 'Leales',
          description: 'Compran seguido.',
          scores: { r: 4, f: 4, m: 3 },
          period_days: 365,
        },
      }),
      customerLoading: signal(false),
      customerError: signal<string | null>(null),
      customerSaving: signal(false),
      displayName: signal('E2E Cliente SinCoordenadas'),
      initials: signal('ES'),
      saving: signal(false),
      loading: signal(false),
      error: signal<string | null>(null),
      canUpdate: signal(true),
      canReadPipeline: signal(true),
      canManageSegments: signal(true),
      canMessage: signal(true),
      canManageTasks: signal(true),
      canUsePos: signal(true),
      canQuote: signal(true),
      offersBookings: signal(true),
      stageOptions: signal([
        { value: 3, label: 'Contactado' },
        { value: 4, label: 'Ganado' },
      ]),
      indicators: signal({
        total_spend: 486000,
        total_orders: 18,
        average_ticket: 27000,
        last_order_date: '2026-12-10',
        last_order_total: 27000,
        pending_balance: 0,
        next_booking: null,
        customer_since: '2026-01-15T15:00:00Z',
        last_contact_at: '2026-12-01T15:00:00Z',
      }),
      tagCatalog: signal([{ id: 1, name: 'VIP', group_name: null }]),
      formCustomer: signal({ id: 284, first_name: 'E2E Cliente', last_name: 'SinCoordenadas' }),
      afterInteraction: jasmine.createSpy('afterInteraction'),
      afterTaskSaved: jasmine.createSpy('afterTaskSaved'),
    };
    await TestBed.configureTestingModule({
      imports: [CustomerProfileHeaderComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CustomerProfileStore, useValue: store },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            format: (value: number) => `$${value.toLocaleString('es-CO')}`,
          },
        },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        { provide: ToastService, useValue: { info: () => undefined, error: () => undefined } },
        { provide: CrmService, useValue: { openConversation: () => of({ id: 9 }) } },
        { provide: CrmInboxService, useValue: { get: () => of({ id: 9 }) } },
      ],
    })
      .overrideComponent(CustomerProfileHeaderComponent, {
        remove: { imports: [CrmTagsManagerModalComponent, CustomerModalComponent] },
        add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .overrideComponent(CustomerProfileActionsComponent, {
        remove: {
          imports: [
            PaymentLinkModalComponent,
            TaskFormModalComponent,
            CustomerProfileEmailModalComponent,
            CustomerProfileNoteModalComponent,
            CustomerProfileWhatsappModalComponent,
          ],
        },
        add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(CustomerProfileHeaderComponent);
    fixture.detectChanges();
    await fixture.whenStable();

    // A screen of the wanted size, in standards mode, with every stylesheet
    // of the test page (global Tailwind + the component styles).
    frame = document.createElement('iframe');
    // max-width: none — the global styles cap iframes to their container.
    frame.style.cssText = `position:fixed;left:0;top:0;border:0;opacity:0;pointer-events:none;max-width:none;width:${size.viewport}px;height:900px`;
    document.body.appendChild(frame);
    const doc = frame.contentDocument!;
    doc.open();
    doc.write('<!DOCTYPE html><html><head></head><body style="margin:0"></body></html>');
    doc.close();
    const style = doc.createElement('style');
    style.textContent = await pageCss();
    doc.head.appendChild(style);
    const card = doc.createElement('div');
    card.style.width = `${size.card}px`;
    doc.body.appendChild(card);
    card.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(frame.contentWindow!.innerWidth).withContext('screen width of the test').toBe(size.viewport);
    return doc;
  }

  /**
   * App stylesheets only: the global `styles.css` (Tailwind + Vendix tokens)
   * and the component `<style>` tags Angular mounted for the header.
   * Unrelated Karma chunk CSS files (e.g. side-effect CSS imports from lazy
   * organization/super-admin routes that never load in Store Admin) are
   * skipped so their unscoped `.flex { width: 100% }` does not corrupt the
   * measurement.
   */
  async function pageCss(): Promise<string> {
    const links = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')).filter((link) =>
      /\/styles\.css(\?|$)/.test(link.href),
    );
    const styles = Array.from(document.querySelectorAll<HTMLStyleElement>('style'));
    const sheets = await Promise.all([
      ...links.map((link) => fetch(link.href).then((response) => response.text())),
      ...styles.map((style) => style.textContent ?? ''),
    ]);
    // One font with the same metrics on every machine (Liberation Sans = Arial).
    return [...sheets, '* { font-family: Arial, "Liberation Sans", sans-serif !important; }'].join('\n');
  }

  const el = (doc: Document, testId: string) => {
    const node = doc.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
    if (!node) throw new Error(`No [data-testid="${testId}"] in the header`);
    return node;
  };
  const box = (doc: Document, testId: string) => el(doc, testId).getBoundingClientRect();

  /** Most line boxes any text inside the element takes: 1 means nothing wraps. */
  function lineCount(node: Element): number {
    const doc = node.ownerDocument;
    const walker = doc.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let most = 0;
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      if (!text.textContent?.trim()) continue;
      const range = doc.createRange();
      range.selectNodeContents(text);
      const tops = new Set(
        Array.from(range.getClientRects())
          .filter((rect) => rect.width > 0)
          .map((rect) => Math.round(rect.top)),
      );
      most = Math.max(most, tops.size);
    }
    return most;
  }

  /** The email chip shows the whole address (no ellipsis). */
  function emailFits(doc: Document): boolean {
    const text = Array.from(el(doc, 'action-email').querySelectorAll('span')).find(
      (span) => span.textContent?.trim() === EMAIL,
    )!;
    return text.scrollWidth <= text.clientWidth + SLACK;
  }

  function expectDesktopRows(doc: Document): void {
    const identity = box(doc, 'identity');
    const contact = box(doc, 'contact-chips');
    const actions = box(doc, 'actions-toolbar');
    const indicators = box(doc, 'indicators');
    // Contact and actions go UNDER the identity row, never squeezed beside it.
    expect(contact.top).withContext('contact chips under the identity').toBeGreaterThanOrEqual(identity.bottom - SLACK);
    expect(actions.top).withContext('actions under the identity').toBeGreaterThanOrEqual(identity.bottom - SLACK);
    expect(indicators.top)
      .withContext('indicators under contact and actions')
      .toBeGreaterThanOrEqual(Math.max(contact.bottom, actions.bottom) - SLACK);
    // Nothing of the header spills out of the card.
    const header = box(doc, 'profile-header');
    for (const id of ['identity', 'stage-edit', 'contact-chips', 'actions-toolbar']) {
      expect(box(doc, id).right).withContext(`${id} inside the card`).toBeLessThanOrEqual(header.right + SLACK);
    }
  }

  function expectTextsOnOneLine(doc: Document): void {
    expect(lineCount(el(doc, 'customer-name'))).withContext('name on one line').toBe(1);
    expect(lineCount(el(doc, 'person-type'))).withContext('«Persona natural» on one line').toBe(1);
    expect(lineCount(el(doc, 'document'))).withContext('document on one line').toBe(1);
    expect(box(doc, 'document').right)
      .withContext('document inside the identity column')
      .toBeLessThanOrEqual(box(doc, 'identity').right + SLACK);
    expect(emailFits(doc)).withContext('whole email visible').toBeTrue();
  }

  it('desktop 1440x900: identity row on top, contact and actions share the next line, nothing wraps', async () => {
    const doc = await renderAt(DESKTOP);
    expectTextsOnOneLine(doc);
    expectDesktopRows(doc);
    const contact = box(doc, 'contact-chips');
    const actions = box(doc, 'actions-toolbar');
    expect(actions.top < contact.bottom && contact.top < actions.bottom)
      .withContext('contact chips and actions on the same line')
      .toBeTrue();
    expect(box(doc, 'stage-edit').top)
      .withContext('stage and «Editar» on the identity row')
      .toBeLessThan(box(doc, 'identity').bottom);
    // The whole header fits in the first half of the screen.
    expect(box(doc, 'profile-header').height).toBeLessThan(450);
  });

  it('small desktop 1024 px: same rows, nothing wraps (the actions may drop under the contact)', async () => {
    const doc = await renderAt(SMALL_DESKTOP);

    expectTextsOnOneLine(doc);
    expectDesktopRows(doc);
  });

  it('phone 390x844: identity → stage → contact → indicators (swipeable) → actions', async () => {
    const doc = await renderAt(PHONE);

    const order = ['identity', 'stage-edit', 'contact-chips', 'indicators', 'actions-toolbar'];
    for (let i = 1; i < order.length; i++) {
      expect(box(doc, order[i]).top)
        .withContext(`${order[i]} under ${order[i - 1]}`)
        .toBeGreaterThanOrEqual(box(doc, order[i - 1]).bottom - SLACK);
    }
    const strip = el(doc, 'indicators');
    expect(strip.scrollWidth).withContext('indicators slide sideways').toBeGreaterThan(strip.clientWidth);
  });
});
