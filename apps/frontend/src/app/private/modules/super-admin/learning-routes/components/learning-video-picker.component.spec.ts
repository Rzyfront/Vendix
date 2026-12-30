import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import type { LearningVideo } from '../../../../../shared/learning-routes/learning-routes.contract';
import { VideoLibraryAdminService } from '../../video-library/services/video-library-admin.service';
import { LearningVideoPickerComponent } from './learning-video-picker.component';

const VIDEO = {
  id: 4,
  title: 'Abrir la caja',
  video_url: 'https://www.youtube.com/watch?v=abcdefghijk',
  video_source: 'YOUTUBE',
  duration_seconds: 75,
  category: { id: 1, name: 'Caja', slug: 'caja' },
};

describe('LearningVideoPickerComponent (QUI-1503)', () => {
  let fixture: ComponentFixture<LearningVideoPickerComponent>;
  let getVideos: jasmine.Spy;
  let picked: LearningVideo[];

  beforeEach(async () => {
    getVideos = jasmine.createSpy('getVideos').and.returnValue(of({ data: [VIDEO], meta: { total: 1 } }));
    TestBed.configureTestingModule({
      imports: [LearningVideoPickerComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: VideoLibraryAdminService, useValue: { getVideos } },
      ],
    });
    fixture = TestBed.createComponent(LearningVideoPickerComponent);
    picked = [];
    fixture.componentInstance.picked.subscribe((video) => picked.push(video));
    fixture.componentRef.setInput('isOpen', true);
    for (let turn = 0; turn < 3; turn++) await fixture.whenStable();
  });

  it('solo pide los publicados', () => {
    expect(getVideos).toHaveBeenCalledTimes(1);
    expect(getVideos.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ status: 'PUBLISHED', page: 1 }));
  });

  it('escoger uno lo entrega completo y cierra', () => {
    (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('[data-testid="video-4"]')!.click();
    expect(picked).toEqual([
      {
        id: 4,
        title: 'Abrir la caja',
        video_url: VIDEO.video_url,
        video_source: 'YOUTUBE',
        external_id: null,
        duration_seconds: 75,
        thumbnail_url: null,
      },
    ]);
    expect(fixture.componentInstance.isOpen()).toBeFalse();
  });
});
