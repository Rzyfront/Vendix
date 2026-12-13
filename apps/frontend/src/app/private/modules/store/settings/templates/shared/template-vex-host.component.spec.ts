import { Component, input, output, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { VexDesignChatPanelComponent } from '../../../apps/page-builder/vex-design-chat-panel.component';
import type {
  VexDesignChatTransport,
  VexDesignDocument,
} from '../../../apps/services/vex-design-chat.service';
import { TemplateVexHostComponent } from './template-vex-host.component';
import { TemplateVexSession } from './template-vex-session';

@Component({ selector: 'app-vex-design-chat-panel', standalone: true, template: '' })
class FakeVexPanelComponent {
  readonly kind = input('');
  readonly draft = input<unknown>(null);
  readonly open = input(false);
  readonly transport = input<unknown>(null);
  readonly copy = input<unknown>(null);
  readonly allowPhotos = input(true);
  readonly close = output<void>();
  readonly previewDraft = output<unknown>();
  readonly applyDraft = output<unknown>();
  readonly discardDraft = output<unknown>();
}

@Component({
  standalone: true,
  imports: [TemplateVexHostComponent],
  template: `
    <app-template-vex-host
      [session]="session"
      [kind]="kind()"
      [threadKey]="threadKey()"
      [open]="open()"
      [transport]="transport"
      [copy]="copy"
      (close)="closed = closed + 1"
    />
  `,
})
class HostComponent {
  // Any document will do: the host only passes it to the panel.
  readonly doc = signal({ version: 1 } as unknown as VexDesignDocument);
  readonly session = new TemplateVexSession<VexDesignDocument>({
    read: () => this.doc(),
    load: () => undefined,
  });
  readonly kind = signal<string | null>('pos_sale_ticket');
  readonly threadKey = signal<string | null>(null);
  readonly open = signal(false);
  readonly transport = {} as VexDesignChatTransport;
  readonly copy = { title: 'Vex' } as never;
  closed = 0;
}

// QUI-1199 r2 H14 · Como dueño, quiero que «Diseñar con Vex» se comporte igual
// en los editores de impresión, correo y WhatsApp: el chat aparece al abrirlo,
// conserva la conversación mientras miro otro panel y empieza una nueva al
// cambiar de plantilla.
describe('TemplateVexHostComponent (QUI-1199 r2 H14)', () => {
  async function setup() {
    await TestBed.configureTestingModule({ imports: [HostComponent] })
      .overrideComponent(TemplateVexHostComponent, {
        remove: { imports: [VexDesignChatPanelComponent] },
        add: { imports: [FakeVexPanelComponent] },
      })
      .compileComponents();
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    const root = fixture.nativeElement as HTMLElement;
    return { fixture, host: fixture.componentInstance, root };
  }

  it('no chat until the session is mounted, nor without a template kind', async () => {
    const { fixture, host, root } = await setup();
    expect(root.querySelector('app-vex-design-chat-panel')).toBeNull();

    host.kind.set(null);
    host.session.mount();
    fixture.detectChanges();
    expect(root.querySelector('app-vex-design-chat-panel')).toBeNull();

    host.kind.set('pos_sale_ticket');
    fixture.detectChanges();
    expect(root.querySelector('app-vex-design-chat-panel')).not.toBeNull();
  });

  it('keeps the same panel while hidden and mounts a new one for another template', async () => {
    const { fixture, host, root } = await setup();
    host.session.mount();
    host.open.set(true);
    fixture.detectChanges();
    const panel = root.querySelector('app-vex-design-chat-panel');
    const wrapper = root.querySelector('[data-testid="template-vex-host"]');
    expect(wrapper?.classList.contains('hidden')).toBeFalse();

    host.open.set(false);
    fixture.detectChanges();
    expect(wrapper?.classList.contains('hidden')).toBeTrue();
    expect(root.querySelector('app-vex-design-chat-panel')).toBe(panel);

    host.kind.set('invoice');
    fixture.detectChanges();
    expect(root.querySelector('app-vex-design-chat-panel')).not.toBe(panel);
    expect(root.querySelector('app-vex-design-chat-panel')).not.toBeNull();
  });

  it('r6 H12 · two templates of the same format get their own conversation; the API kind stays the format', async () => {
    const { fixture, host, root } = await setup();
    host.session.mount();
    host.threadKey.set('template:5');
    fixture.detectChanges();
    const panel = root.querySelector('app-vex-design-chat-panel');
    const fake = fixture.debugElement.query(By.directive(FakeVexPanelComponent)).componentInstance as FakeVexPanelComponent;
    expect(fake.kind()).toBe('pos_sale_ticket');

    host.threadKey.set('template:7');
    fixture.detectChanges();
    expect(root.querySelector('app-vex-design-chat-panel')).not.toBe(panel);
    const next = fixture.debugElement.query(By.directive(FakeVexPanelComponent)).componentInstance as FakeVexPanelComponent;
    expect(next.kind()).toBe('pos_sale_ticket');
  });

  it('relays the panel close', async () => {
    const { fixture, host } = await setup();
    host.session.mount();
    fixture.detectChanges();
    const panel = fixture.debugElement.query(By.directive(FakeVexPanelComponent)).componentInstance as FakeVexPanelComponent;
    panel.close.emit();
    expect(host.closed).toBe(1);
  });
});
