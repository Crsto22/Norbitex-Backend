import { Module } from '@nestjs/common';
import { ExpenseBudgetsController } from './expense-budgets.controller';
import { ExpenseBudgetsService } from './expense-budgets.service';

@Module({
  controllers: [ExpenseBudgetsController],
  providers: [ExpenseBudgetsService],
})
export class ExpenseBudgetsModule {}
