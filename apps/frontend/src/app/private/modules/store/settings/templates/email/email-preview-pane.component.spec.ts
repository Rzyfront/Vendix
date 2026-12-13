import { ComponentFixture, TestBed } from '@angular/core/testing';
import { EmailPreviewPaneComponent } from './email-preview-pane.component';

/**
 * r5 H14 · Como dueño de una tienda que revisa un correo largo en la vista
 * previa, quiero que al seguir editando no vuelva al inicio, para revisar la
 * parte de abajo mientras cambio el texto.
 */
describe('EmailPreviewPaneComponent (r5 H14)', () => {
  let fixture: ComponentFixture<EmailPreviewPaneComponent>;

  const tall = (marker: string) => ({
    subject: 'Hola',
    preheader: '',
    body_html: `<html><body><div id="${marker}" style="height:4000px">${marker}</div></body></html>`,
  });
  const frame = () =>
    (fixture.nativeElement as HTMLElement).querySelector<HTMLIFrameElement>('[data-testid="email-preview-frame"]')!;

  async function loaded(): Promise<void> {
    fixture.detectChanges();
    const el = frame();
    await new Promise<void>((resolve) => el.addEventListener('load', () => resolve(), { once: true }));
    // The pane's own load handler ran before this one (registered first by the template).
    await new Promise((resolve) => setTimeout(resolve, 30));
  }

  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [EmailPreviewPaneComponent] }).compileComponents();
    fixture = TestBed.createComponent(EmailPreviewPaneComponent);
    fixture.componentRef.setInput('hasContent', true);
    fixture.componentRef.setInput('preview', tall('uno'));
  });

  afterEach(() => fixture.destroy());

  it('el marco no ejecuta scripts: solo permite leer su desplazamiento', () => {
    fixture.detectChanges();
    expect(frame().getAttribute('sandbox')).toBe('allow-same-origin');
  });

  it('una nueva actualización de la vista previa conserva el punto del correo que se leía', async () => {
    const first = loaded();
    fixture.detectChanges();
    await first;
    frame().contentWindow!.scrollTo(0, 900);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(frame().contentWindow!.scrollY).toBe(900);

    const second = new Promise<void>((resolve) => frame().addEventListener('load', () => resolve(), { once: true }));
    fixture.componentRef.setInput('preview', tall('dos'));
    fixture.detectChanges();
    await second;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(frame().contentDocument!.getElementById('dos')).not.toBeNull();
    expect(frame().contentWindow!.scrollY).toBe(900);
  });
});
