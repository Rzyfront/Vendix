import {
  Equals,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

class PageDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

class ByRouteDto extends PageDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  route_id?: number;
}

export class LearningQuestionQueryDto extends ByRouteDto {
  @IsOptional()
  @IsIn(['pending', 'answered', 'hidden'])
  status?: 'pending' | 'answered' | 'hidden';

  /** La del aviso, esté como esté. */
  @IsOptional()
  @IsUUID()
  id?: string;
}

export class LearningCommentQueryDto extends ByRouteDto {
  @IsOptional()
  @IsIn(['visible', 'hidden'])
  status?: 'visible' | 'hidden';
}

/** `GET /:id/comments`: la ruta va en la dirección. */
export class LearningRouteCommentsQueryDto extends PageDto {}

export class LearningAnswerDto {
  @IsString()
  @MaxLength(10_000)
  answer: string;

  /** Corregir una respuesta publicada. Sin esto, responder dos veces es un conflicto. */
  @IsOptional()
  @Equals(true)
  edit?: true;
}
