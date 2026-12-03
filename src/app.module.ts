import { Module } from '@nestjs/common';
import { LessonsModule } from './lessons/lessons.module.js';

@Module({
  imports: [LessonsModule],
})
export class AppModule {}
