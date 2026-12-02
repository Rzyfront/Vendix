import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { AuthService } from '../../../../../core/services/auth.service';
import { BUILDER_PREVIEW_CHANNEL } from './builder-preview';
import { BuilderPreviewPaneComponent } from './builder-preview-pane.component';

/**
 * QUI-1091 — the preview pane hosts the anonymous-visitor frame: a restricted
 * sandbox, and the editor (never the frame) renews the shared session.
 */
describe('BuilderPreviewPaneComponent (QUI-1091)', () => {
  let auth: jasmine.SpyObj<AuthService>;

  function create() {
    auth = jasmine.createSpyObj<AuthService>('AuthService', ['getProfile']);
    auth.getProfile.and.returnValue(of({}));
    TestBed.configureTestingModule({
      imports: [BuilderPreviewPaneComponent],
      providers: [{ provide: AuthService, useValue: auth }],
    });
    const fixture = TestBed.createComponent(BuilderPreviewPaneComponent);
    fixture.componentRef.setInput('frameSrc', 'about:blank');
    fixture.componentRef.setInput('payload', {});
    fixture.detectChanges();
    const iframe = (fixture.nativeElement as HTMLElement).querySelector('iframe') as HTMLIFrameElement;
    return { fixture, iframe };
  }

  function fromFrame(iframe: HTMLIFrameElement, data: unknown, origin = window.location.origin): void {
    window.dispatchEvent(new MessageEvent('message', { data, origin, source: iframe.contentWindow }));
  }

  it('el iframe solo permite scripts y mismo origen: sin formularios, ventanas ni navegación superior', () => {
    const { fixture, iframe } = create();
    const tokens = (iframe.getAttribute('sandbox') ?? '').split(/\s+/).filter(Boolean).sort();
    expect(tokens).toEqual(['allow-same-origin', 'allow-scripts']);
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
    fixture.destroy();
  });

  it('un aviso de sesión vencida del marco hace que el editor renueve una sola vez por ráfaga', () => {
    const { fixture, iframe } = create();
    const expired = { channel: BUILDER_PREVIEW_CHANNEL, type: 'session-expired' };

    fromFrame(iframe, expired);
    fromFrame(iframe, expired);

    expect(auth.getProfile).toHaveBeenCalledTimes(1);
    fixture.destroy();
  });

  it('ignora el aviso si no viene del marco o de otro origen', () => {
    const { fixture, iframe } = create();
    const expired = { channel: BUILDER_PREVIEW_CHANNEL, type: 'session-expired' };

    fromFrame(iframe, expired, 'https://evil.example');
    window.dispatchEvent(new MessageEvent('message', { data: expired, origin: window.location.origin, source: window }));

    expect(auth.getProfile).not.toHaveBeenCalled();
    fixture.destroy();
  });
});
