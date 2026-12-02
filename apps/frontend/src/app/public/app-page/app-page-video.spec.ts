import { parseVideoEmbed } from './app-page-video';

describe('parseVideoEmbed', () => {
  const yt = (id: string) => ({ provider: 'youtube', embedUrl: `https://www.youtube-nocookie.com/embed/${id}` });

  it('reads YouTube watch, youtu.be, shorts and embed links', () => {
    expect(parseVideoEmbed('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3')).toEqual(yt('dQw4w9WgXcQ') as never);
    expect(parseVideoEmbed('https://youtu.be/dQw4w9WgXcQ?si=x')).toEqual(yt('dQw4w9WgXcQ') as never);
    expect(parseVideoEmbed('https://youtube.com/shorts/abcDEF_1234')).toEqual(yt('abcDEF_1234') as never);
    expect(parseVideoEmbed('https://www.youtube.com/embed/dQw4w9WgXcQ')).toEqual(yt('dQw4w9WgXcQ') as never);
  });

  it('reads Vimeo page and player links', () => {
    const vimeo = { provider: 'vimeo', embedUrl: 'https://player.vimeo.com/video/76979871' };
    expect(parseVideoEmbed('https://vimeo.com/76979871')).toEqual(vimeo as never);
    expect(parseVideoEmbed('https://player.vimeo.com/video/76979871?h=abc')).toEqual(vimeo as never);
  });

  it('turns any other https link into a link card', () => {
    expect(parseVideoEmbed('https://example.com/video.mp4')).toEqual({ provider: 'link', url: 'https://example.com/video.mp4' });
    expect(parseVideoEmbed('https://vimeo.com/channels/staffpicks')).toEqual({ provider: 'link', url: 'https://vimeo.com/channels/staffpicks' });
  });

  it('rejects an invalid YouTube id (falls back to a link) and a lookalike host', () => {
    expect(parseVideoEmbed('https://www.youtube.com/watch?v=<script>')?.provider).toBe('link');
    expect(parseVideoEmbed('https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ')?.provider).toBe('link');
  });

  it('returns null for empty, non-https or invalid input', () => {
    expect(parseVideoEmbed('')).toBeNull();
    expect(parseVideoEmbed('   ')).toBeNull();
    expect(parseVideoEmbed(undefined)).toBeNull();
    expect(parseVideoEmbed('http://youtu.be/dQw4w9WgXcQ')).toBeNull();
    expect(parseVideoEmbed('javascript:alert(1)')).toBeNull();
    expect(parseVideoEmbed('not a url')).toBeNull();
  });
});
