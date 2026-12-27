import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { By } from '@angular/platform-browser';

import { CreateTicketModalComponent } from './create-ticket-modal.component';
import { ModalComponent } from '../../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { photoFile } from '../../../../../../../shared/utils/testing-photo';
import {
  CreateTicketRequest,
  TicketCategory,
  TicketPriority,
} from '../../models/ticket.model';

describe('CreateTicketModalComponent (QUI-1205)', () => {
  let fixture: ComponentFixture<CreateTicketModalComponent>;
  let component: CreateTicketModalComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [CreateTicketModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            format: (v: unknown) => String(v),
            currencySymbol: () => '$',
            decimalPlaces: () => 2,
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(CreateTicketModalComponent);
    component = fixture.componentInstance;
    component.isOpen.set(true);
    await fixture.whenStable();
  });

  /** La foto se aligera antes de leerla: espera a que eso termine. */
  async function until(ready: () => boolean) {
    for (let i = 0; !ready() && i < 300; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(ready()).toBeTrue();
    await fixture.whenStable();
  }

  async function fillValidForm() {
    component.form.patchValue({
      title: 'Unable to export sales report',
      description: 'Clicking export on the sales report returns no file.',
      category: TicketCategory.PROBLEM,
      priority: TicketPriority.P2,
    });
    await fixture.whenStable();
  }

  function findButtonByText(label: string): HTMLButtonElement {
    const buttons = fixture.debugElement.queryAll(By.css('button'));
    const btn = buttons.find((el) =>
      (el.nativeElement as HTMLButtonElement).textContent?.includes(label),
    );
    expect(btn).toBeDefined();
    return btn!.nativeElement as HTMLButtonElement;
  }

  function imageAlertText(): string | null {
    const alert = fixture.debugElement.query(By.css('p[role="alert"]'));
    return alert
      ? (alert.nativeElement as HTMLElement).textContent!.trim()
      : null;
  }

  it('disables submit when form is invalid and enables it once valid in zoneless mode', async () => {
    const submitButton = findButtonByText('Crear Ticket');
    expect(component.isSubmitDisabled()).toBeTrue();
    expect(submitButton.disabled).toBeTrue();

    await fillValidForm();

    expect(component.isSubmitDisabled()).toBeFalse();
    expect(submitButton.disabled).toBeFalse();
  });

  it('enforces maxLength(5000) on description to match backend DTO', async () => {
    const emitted: CreateTicketRequest[] = [];
    component.save.subscribe((payload) => emitted.push(payload));

    component.form.patchValue({
      title: 'Long log paste',
      description: 'a'.repeat(5001),
    });
    component.onFieldBlur('description');
    await fixture.whenStable();

    expect(component.form.get('description')?.hasError('maxlength')).toBeTrue();
    expect(component.getFieldError('description')).toBe(
      'Máximo 5000 caracteres',
    );
    expect(component.isSubmitDisabled()).toBeTrue();
    expect(findButtonByText('Crear Ticket').disabled).toBeTrue();

    component.onSubmit();
    expect(emitted.length).toBe(0);

    component.form.patchValue({
      description: 'a'.repeat(5000),
    });
    await fixture.whenStable();

    expect(component.form.get('description')?.valid).toBeTrue();
    expect(component.isSubmitDisabled()).toBeFalse();
  });

  it('emits save with form values when submitted with valid data', async () => {
    const emitted: CreateTicketRequest[] = [];
    component.save.subscribe((payload) => emitted.push(payload));

    await fillValidForm();
    findButtonByText('Crear Ticket').click();
    await fixture.whenStable();

    expect(emitted.length).toBe(1);
    expect(emitted[0]).toEqual({
      title: 'Unable to export sales report',
      description: 'Clicking export on the sales report returns no file.',
      category: TicketCategory.PROBLEM,
      priority: TicketPriority.P2,
    });
  });

  it('prevents duplicate submissions and blocks cancel/close while loading is true', async () => {
    const emitted: CreateTicketRequest[] = [];
    let closedCalls = 0;
    component.save.subscribe((payload) => emitted.push(payload));
    component.closed.subscribe(() => closedCalls++);

    await fillValidForm();
    component.loading.set(true);
    await fixture.whenStable();

    const submitButton = findButtonByText('Crear Ticket');
    const cancelButton = findButtonByText('Cancelar');
    expect(component.isSubmitDisabled()).toBeTrue();
    expect(submitButton.disabled).toBeTrue();
    expect(cancelButton.disabled).toBeTrue();

    submitButton.click();
    component.onSubmit();
    expect(emitted.length).toBe(0);

    // Cancel button, onCancel(), and app-modal close (X / Escape) must all stay blocked
    cancelButton.click();
    component.onCancel();
    const innerModal = fixture.debugElement.query(By.directive(ModalComponent))
      .componentInstance as ModalComponent;
    innerModal.close();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await fixture.whenStable();

    expect(component.isOpen()).toBeTrue();
    expect(closedCalls).toBe(0);
    expect(component.form.value.title).toBe('Unable to export sales report');
  });

  it('auto-renders image preview in zoneless mode after FileReader loads without detectChanges and attaches image to emitted request', async () => {
    const emitted: CreateTicketRequest[] = [];
    component.save.subscribe((payload) => emitted.push(payload));

    const fakeDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
    const originalFileReader = window.FileReader;

    class MockFileReader {
      result: string | ArrayBuffer | null = null;
      onload: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onerror: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onabort: ((event: ProgressEvent<FileReader>) => void) | null = null;
      readAsDataURL(_file: Blob) {
        this.result = fakeDataUrl;
        queueMicrotask(() => {
          this.onload?.({
            target: this,
          } as unknown as ProgressEvent<FileReader>);
        });
      }
    }

    (window as unknown as { FileReader: typeof FileReader }).FileReader =
      MockFileReader as unknown as typeof FileReader;

    try {
      const file = new File(['png-bytes'], 'screenshot.png', {
        type: 'image/png',
      });
      const input = { files: [file], value: 'C:\\fakepath\\screenshot.png' };

      component.onFileSelected({
        target: input,
      } as unknown as Event);

      await until(() => component.selectedImages().length === 1);

      expect(input.value).toBe('');
      expect(component.selectedImages().length).toBe(1);

      const previewImg = fixture.debugElement.query(By.css('img'));
      expect(previewImg).not.toBeNull();
      expect((previewImg.nativeElement as HTMLImageElement).src).toBe(
        fakeDataUrl,
      );

      await fillValidForm();
      component.onSubmit();

      expect(emitted.length).toBe(1);
      expect(emitted[0].attachments).toEqual([
        {
          base64_data: 'iVBORw0KGgoAAAANSUhEUg==',
          file_name: 'screenshot.png',
          mime_type: 'image/png',
        },
      ]);
    } finally {
      window.FileReader = originalFileReader;
    }
  });

  it('blocks submit while reading an image and discards stale reads on close or file replacement', async () => {
    const emitted: CreateTicketRequest[] = [];
    component.save.subscribe((payload) => emitted.push(payload));

    const originalFileReader = window.FileReader;
    const readers: Array<{
      result: string | null;
      onload: ((event: ProgressEvent<FileReader>) => void) | null;
      onerror: ((event: ProgressEvent<FileReader>) => void) | null;
      triggerLoad: (dataUrl: string) => void;
      triggerError: () => void;
    }> = [];

    class DeferredFileReader {
      result: string | null = null;
      onload: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onerror: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onabort: ((event: ProgressEvent<FileReader>) => void) | null = null;

      constructor() {
        readers.push(this);
      }

      readAsDataURL(_file: Blob) {
        // Completes only when triggerLoad/triggerError is invoked by the test
      }

      triggerLoad(dataUrl: string) {
        this.result = dataUrl;
        this.onload?.({
          target: this,
        } as unknown as ProgressEvent<FileReader>);
      }

      triggerError() {
        this.onerror?.({
          target: this,
        } as unknown as ProgressEvent<FileReader>);
      }
    }

    (window as unknown as { FileReader: typeof FileReader }).FileReader =
      DeferredFileReader as unknown as typeof FileReader;

    try {
      await fillValidForm();

      // 1. Selecting a file blocks submit until onload finishes
      const firstFile = new File(['one'], 'first.png', { type: 'image/png' });
      component.onFileSelected({
        target: { files: [firstFile], value: 'first.png' },
      } as unknown as Event);
      expect(component.isReadingImage()).toBeTrue();
      await until(() => readers.length === 1);

      expect(component.isReadingImage()).toBeTrue();
      expect(component.isSubmitDisabled()).toBeTrue();
      expect(findButtonByText('Crear Ticket').disabled).toBeTrue();
      component.onSubmit();
      expect(emitted.length).toBe(0);

      // 2. Selecting a second file invalidates the first pending read
      const secondFile = new File(['two'], 'second.png', { type: 'image/png' });
      component.onFileSelected({
        target: { files: [secondFile], value: 'second.png' },
      } as unknown as Event);
      await until(() => readers.length === 2);

      readers[0].triggerLoad('data:image/png;base64,FIRST');
      await fixture.whenStable();
      expect(component.selectedImages().length).toBe(0);
      expect(component.isReadingImage()).toBeTrue();

      readers[1].triggerLoad('data:image/png;base64,SECOND');
      await fixture.whenStable();
      expect(component.isReadingImage()).toBeFalse();
      expect(component.selectedImages().length).toBe(1);
      expect(component.selectedImages()[0].file.name).toBe('second.png');
      expect(component.isSubmitDisabled()).toBeFalse();

      // 3. Closing and reopening before onload discards the stale read
      const thirdFile = new File(['three'], 'third.png', { type: 'image/png' });
      component.removeImage(0);
      component.onFileSelected({
        target: { files: [thirdFile], value: 'third.png' },
      } as unknown as Event);
      await until(() => readers.length === 3);
      expect(component.isReadingImage()).toBeTrue();

      component.onCancel();
      await fixture.whenStable();
      component.isOpen.set(true);
      await fixture.whenStable();

      readers[2].triggerLoad('data:image/png;base64,STALE');
      await fixture.whenStable();
      expect(component.selectedImages().length).toBe(0);
      expect(fixture.debugElement.query(By.css('img'))).toBeNull();
      expect(component.isReadingImage()).toBeFalse();

      // 4. FileReader error clears isReadingImage so submit is not stuck
      await fillValidForm();
      const fourthFile = new File(['four'], 'fourth.png', {
        type: 'image/png',
      });
      component.onFileSelected({
        target: { files: [fourthFile], value: 'fourth.png' },
      } as unknown as Event);
      await until(() => readers.length === 4);
      expect(component.isReadingImage()).toBeTrue();

      readers[3].triggerError();
      await fixture.whenStable();
      expect(component.isReadingImage()).toBeFalse();
      expect(component.isSubmitDisabled()).toBeFalse();
      expect(imageAlertText()).toContain('No se pudo leer la imagen');

      // 5. Choosing another image clears the notice
      component.onFileSelected({
        target: { files: [fourthFile], value: 'fourth.png' },
      } as unknown as Event);
      await fixture.whenStable();
      expect(imageAlertText()).toBeNull();
    } finally {
      window.FileReader = originalFileReader;
    }
  });

  it('una foto de celular viaja aligerada', async () => {
    const emitted: CreateTicketRequest[] = [];
    component.save.subscribe((payload) => emitted.push(payload));
    const photo = await photoFile(2400, 1800);
    component.onFileSelected({ target: { files: [photo], value: 'foto.jpg' } } as unknown as Event);
    await until(() => component.selectedImages().length === 1);
    await fillValidForm();
    component.onSubmit();

    const sent = emitted[0].attachments![0];
    expect(sent.mime_type).toBe('image/webp');
    expect(sent.file_name).toBe('foto.webp');
    expect(atob(sent.base64_data).length).toBeLessThan(photo.size);
  });

  it('shows a notice when the dropped file is not an image and clears it on close', async () => {
    const pdf = new File(['pdf'], 'evidence.pdf', { type: 'application/pdf' });
    component.onDrop({
      preventDefault: () => undefined,
      stopPropagation: () => undefined,
      dataTransfer: { files: [pdf] },
    } as unknown as DragEvent);
    await fixture.whenStable();

    expect(component.selectedImages().length).toBe(0);
    expect(imageAlertText()).toContain('Solo puedes adjuntar imágenes');

    component.isOpen.set(false);
    await fixture.whenStable();
    component.isOpen.set(true);
    await fixture.whenStable();
    expect(imageAlertText()).toBeNull();
  });

  it('removes attached image and updates preview reactively without detectChanges', async () => {
    const file = new File(['png'], 'capture.png', { type: 'image/png' });
    component.selectedImages.set([
      {
        file,
        preview: 'data:image/png;base64,AAAA',
        base64: 'AAAA',
      },
    ]);
    await fixture.whenStable();
    expect(fixture.debugElement.query(By.css('img'))).not.toBeNull();

    component.removeImage(0);
    await fixture.whenStable();

    expect(component.selectedImages().length).toBe(0);
    expect(fixture.debugElement.query(By.css('img'))).toBeNull();
  });

  it('resets form and selected images when modal closes after being open', async () => {
    const file = new File(['png'], 'capture.png', { type: 'image/png' });
    await fillValidForm();
    component.selectedImages.set([
      {
        file,
        preview: 'data:image/png;base64,AAAA',
        base64: 'AAAA',
      },
    ]);
    await fixture.whenStable();

    component.isOpen.set(false);
    await fixture.whenStable();

    expect(component.form.value).toEqual({
      title: '',
      description: '',
      category: 'QUESTION',
      priority: 'P3',
    });
    expect(component.selectedImages().length).toBe(0);
  });

  it('updates isOpen model and emits closed on cancel', async () => {
    let closedCalls = 0;
    const isOpenChanges: boolean[] = [];
    component.closed.subscribe(() => closedCalls++);
    component.isOpen.subscribe((val) => isOpenChanges.push(val));

    await fillValidForm();
    component.onCancel();
    await fixture.whenStable();

    expect(component.isOpen()).toBeFalse();
    expect(closedCalls).toBe(1);
    expect(isOpenChanges).toContain(false);
    expect(component.form.value.title).toBe('');
  });
});
