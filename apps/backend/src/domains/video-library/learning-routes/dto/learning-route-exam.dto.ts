import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsInt,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  LEARNING_LIMITS,
  type LearningExamAnswer,
  type LearningExamInput,
} from '../../../../common/learning-routes/learning-routes.contract';

export class LearningExamAnswerDto implements LearningExamAnswer {
  @IsString()
  @MaxLength(64)
  question_id: string;

  @IsInt()
  @Min(0)
  @Max(LEARNING_LIMITS.exam_max_options - 1)
  option: number;
}

/** La persona y la tienda salen de la sesión: mandarlas aquí se rechaza. */
export class LearningRouteExamDto implements LearningExamInput {
  @IsInt()
  @Min(1)
  @Max(2147483647)
  version: number;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(LEARNING_LIMITS.exam_max_questions)
  @ArrayUnique((answer: LearningExamAnswerDto) => answer?.question_id)
  @ValidateNested({ each: true })
  @Type(() => LearningExamAnswerDto)
  answers: LearningExamAnswerDto[];
}
