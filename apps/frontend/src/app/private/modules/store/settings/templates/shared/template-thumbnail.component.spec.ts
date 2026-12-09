import { TestBed } from '@angular/core/testing';
import { THUMBNAIL_CACHE_LIMIT, TemplateThumbnailsService } from './template-thumbnail.component';

describe('TemplateThumbnailsService (QUI-1199 r1 H27)', () => {
  let service: TemplateThumbnailsService;
  let renders: jasmine.Spy<(key: string) => Promise<{ html: string; widthPx: number }>>;

  const render = (key: string) => () => renders(key);

  beforeEach(() => {
    TestBed.configureTestingModule({});
    service = TestBed.inject(TemplateThumbnailsService);
    renders = jasmine.createSpy('render').and.callFake((key: string) => Promise.resolve({ html: key, widthPx: 600 }));
  });

  it('renders once per key', async () => {
    await service.get('a', render('a'));
    await service.get('a', render('a'));
    expect(renders).toHaveBeenCalledTimes(1);
  });

  it('keeps at most THUMBNAIL_CACHE_LIMIT entries and drops the least recently used first', async () => {
    for (let i = 0; i < THUMBNAIL_CACHE_LIMIT; i++) await service.get(`k${i}`, render(`k${i}`));
    // k0 is touched, so k1 becomes the oldest.
    await service.get('k0', render('k0'));
    await service.get('extra', render('extra'));
    renders.calls.reset();

    await service.get('k0', render('k0'));
    expect(renders).not.toHaveBeenCalled();
    await service.get('k1', render('k1'));
    expect(renders).toHaveBeenCalledTimes(1);
  });
});
