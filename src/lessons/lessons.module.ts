import { Module } from '@nestjs/common';
import { LessonsController } from './lessons.controller.js';
import { LessonsService } from './lessons.service.js';
import { ProgressService } from './progress.service.js';

@Module({
  controllers: [LessonsController],
  providers: [LessonsService, ProgressService],
})
export class LessonsModule {}
