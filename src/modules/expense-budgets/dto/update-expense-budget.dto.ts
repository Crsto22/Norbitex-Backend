import { Type } from 'class-transformer';
import { IsNumber, Min } from 'class-validator';

export class UpdateExpenseBudgetDto {
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  monto: number;
}
