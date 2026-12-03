import { Controller, DefaultValuePipe, Delete, Get, HttpCode, Param, ParseEnumPipe, Put, Query } from '@nestjs/common';
import { Lang } from './enums/lang.enum.js';
import { LessonsService } from './lessons.service.js';

const LangQuery = () => Query('lang', new DefaultValuePipe(Lang.Vi), new ParseEnumPipe(Lang));

@Controller('lessons')
export class LessonsController {
  constructor(private readonly lessonsService: LessonsService) {}

  @Get()
  findAll(@LangQuery() lang: Lang) {
    return this.lessonsService.findAll(lang);
  }

  @Get(':id')
  findOne(@Param('id') id: string, @LangQuery() lang: Lang) {
    return this.lessonsService.findOne(id, lang);
  }

  @Put(':id/done')
  @HttpCode(204)
  markDone(@Param('id') id: string) {
    return this.lessonsService.setDone(id, true);
  }

  @Delete(':id/done')
  @HttpCode(204)
  unmarkDone(@Param('id') id: string) {
    return this.lessonsService.setDone(id, false);
  }
}
