import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { InboxAdvancedFilters } from '../crm-inbox.interface';
import { ConversationListComponent } from './conversation-list.component';

/**
 * QUI-1198 r7 H14: the advanced filter dropdown reports the chosen filters
 * (email-only filters force the email channel) and the «solo correos» chip
 * appears only while an email filter is active.
 */
describe('ConversationListComponent advanced filters', () => {
  let fixture: ComponentFixture<ConversationListComponent>;
  let host: HTMLElement;
  let emitted: InboxAdvancedFilters[];

  async function render(advanced: InboxAdvancedFilters = {}): Promise<void> {
    TestBed.configureTestingModule({
      imports: [ConversationListComponent],
      providers: [provideZonelessChangeDetection()],
    });
    // Shared building blocks are stubs: inputs land as DOM properties and the
    // dropdown's outputs are triggered through its Angular listeners.
    TestBed.overrideComponent(ConversationListComponent, {
      set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    fixture = TestBed.createComponent(ConversationListComponent);
    fixture.componentRef.setInput('conversations', []);
    fixture.componentRef.setInput('advanced', advanced);
    emitted = [];
    fixture.componentInstance.advancedChange.subscribe((value) => emitted.push(value));
    host = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const dropdown = () => fixture.debugElement.query(By.css('app-options-dropdown'));
  const clearButton = () =>
    Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Limpiar'));

  it('a campaign origin is an email-only filter: it is emitted with the email channel', async () => {
    await render();
    dropdown().triggerEventHandler('filterChange', { origin: 'campaign' });
    expect(emitted).toEqual([{ origin: 'campaign', channel: 'email' }]);
  });

  it('a channel alone is emitted as chosen, without forcing email', async () => {
    await render();
    dropdown().triggerEventHandler('filterChange', { channel: 'whatsapp' });
    expect(emitted).toEqual([{ channel: 'whatsapp' }]);
  });

  it('unknown values and a reversed date range are normalised before they are emitted', async () => {
    await render();
    dropdown().triggerEventHandler('filterChange', {
      origin: 'nope',
      date_from: '2026-12-10',
      date_to: '2026-12-01',
    });
    expect(emitted).toEqual([
      { date_from: '2026-12-01', date_to: '2026-12-10', channel: 'email' },
    ]);
  });

  it('«Limpiar todo» of the dropdown emits no filters', async () => {
    await render({ origin: 'campaign', channel: 'email' });
    dropdown().triggerEventHandler('clearAllFilters', undefined);
    expect(emitted).toEqual([{}]);
  });

  it('feeds the dropdown with the current values', async () => {
    await render({ origin: 'campaign', channel: 'email' });
    const values = (dropdown().nativeElement as HTMLElement & { filterValues: Record<string, unknown> })
      .filterValues;
    expect(values['origin']).toBe('campaign');
    expect(values['channel']).toBe('email');
    expect(values['message_status']).toBeNull();
  });

  it('shows «solo correos» while an email filter is active', async () => {
    await render({ origin: 'campaign', channel: 'email' });
    expect(host.textContent).toContain('2 filtros activos');
    expect(host.textContent).toContain('solo correos');
  });

  it('a channel filter alone is not «solo correos»', async () => {
    await render({ channel: 'whatsapp' });
    expect(host.textContent).toContain('1 filtro activo');
    expect(host.textContent).not.toContain('solo correos');
  });

  it('without advanced filters there is no chip nor «Limpiar»', async () => {
    await render();
    expect(host.textContent).not.toContain('filtro');
    expect(host.textContent).not.toContain('solo correos');
    expect(clearButton()).toBeUndefined();
  });

  it('«Limpiar» of the chip emits no filters', async () => {
    await render({ origin: 'campaign', channel: 'email' });
    clearButton()!.click();
    expect(emitted).toEqual([{}]);
  });

  it('r8 H7: with WhatsApp chosen, email-only filters are disabled and explain why, never flipping to email', async () => {
    await render({ channel: 'whatsapp' });
    const filters = (
      dropdown().nativeElement as HTMLElement & {
        filters: Array<{ key: string; disabled?: boolean; helpText?: string }>;
      }
    ).filters;
    const channel = filters.find((item) => item.key === 'channel');
    const emailOnly = filters.filter((item) => item.key !== 'channel');
    expect(channel?.disabled).toBeFalsy();
    expect(emailOnly.map((item) => item.key)).toEqual(['origin', 'message_status', 'date']);
    expect(emailOnly.every((item) => item.disabled === true)).toBeTrue();
    expect(emailOnly.every((item) => item.helpText?.includes('Correo'))).toBeTrue();

    dropdown().triggerEventHandler('filterChange', {
      channel: 'whatsapp',
      origin: 'campaign',
      date_from: '2026-12-01',
    });
    expect(emitted).toEqual([{ channel: 'whatsapp' }]);
  });

  it('r8 H7: with email or no channel chosen, all email filters stay enabled', async () => {
    await render({ channel: 'email' });
    const filters = (
      dropdown().nativeElement as HTMLElement & {
        filters: Array<{ key: string; disabled?: boolean }>;
      }
    ).filters;
    expect(filters.every((item) => !item.disabled)).toBeTrue();
  });
});
