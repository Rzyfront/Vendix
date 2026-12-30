import { Injectable, Logger } from '@nestjs/common';
import { S3Service } from '../../../common/services/s3.service';
import type {
  LearningRatingSummary,
  LearningSlideContent,
  LearningVideo,
} from '../../../common/learning-routes/learning-routes.contract';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';

/** Videos que cita una diapositiva: el suyo y los de sus bloques. */
export function slideVideoIds(slide: {
  video_id: number | null;
  content: LearningSlideContent;
}): number[] {
  const inBlocks = slide.content.blocks.flatMap((block) =>
    block.type === 'video' ? [block.video_id] : [],
  );
  return slide.video_id ? [slide.video_id, ...inBlocks] : inBlocks;
}

/** Enlaces, videos y calificaciones que comparten el editor y el visor. */
@Injectable()
export class LearningRouteMediaService {
  private readonly logger = new Logger(LearningRouteMediaService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly s3: S3Service,
  ) {}

  /** Una imagen o una voz que no se puede firmar no tumba la ruta. */
  async sign(key: string | null | undefined): Promise<string | null> {
    if (!key) return null;
    try {
      return (await this.s3.signUrl(key)) ?? null;
    } catch (error) {
      this.logger.warn(`No se firmó ${key}: ${(error as Error)?.message}`);
      return null;
    }
  }

  /** Solo videos publicados: los demás no aparecen en el resultado. */
  async publishedVideos(ids: number[]): Promise<Map<number, LearningVideo>> {
    if (!ids.length) return new Map();
    const rows = await this.prisma.videos.findMany({
      where: { id: { in: [...new Set(ids)] }, status: 'PUBLISHED' },
      select: {
        id: true,
        title: true,
        video_url: true,
        video_source: true,
        external_id: true,
        duration_seconds: true,
        thumbnail_url: true,
      },
    });
    const videos = await Promise.all(
      rows.map(async (row): Promise<LearningVideo> => ({
        ...row,
        video_url: (await this.sign(row.video_url)) ?? row.video_url,
        thumbnail_url: await this.sign(row.thumbnail_url),
      })),
    );
    return new Map(videos.map((video) => [video.id, video]));
  }

  async contentWithMedia(
    content: LearningSlideContent,
    videos: ReadonlyMap<number, LearningVideo>,
  ): Promise<LearningSlideContent> {
    const blocks = await Promise.all(
      content.blocks.map(async (block) => {
        if (block.type === 'image')
          return { ...block, image_url: await this.sign(block.image_key) };
        if (block.type === 'video')
          return { ...block, video: videos.get(block.video_id) ?? null };
        return block;
      }),
    );
    return { ...content, blocks };
  }

  /** Promedio de todas las tiendas: no dice quién calificó. */
  async ratings(routeIds: number[]): Promise<Map<number, LearningRatingSummary>> {
    if (!routeIds.length) return new Map();
    const rows = await this.prisma.learning_route_ratings.groupBy({
      by: ['route_id'],
      where: { route_id: { in: routeIds } },
      _avg: { stars: true },
      _count: { _all: true },
    });
    return new Map(
      rows.map((row) => [
        row.route_id,
        {
          average: row._avg.stars === null ? null : Math.round(row._avg.stars * 10) / 10,
          count: row._count._all,
        },
      ]),
    );
  }
}

export const NO_RATINGS: LearningRatingSummary = { average: null, count: 0 };
