import { Controller, Get, Param, ParseUUIDPipe, Post, Query, UploadedFile } from '@nestjs/common';
import { DocsService } from './docs.service';

@Controller('docs')
export class DocsController {
  constructor(private readonly docs: DocsService) {}

  @Post()
  async create(@UploadedFile() file: Express.Multer.File) {
    return this.docs.create(file);
  }

  @Get('search')
  async search(@Query('term') term: string) {
    return this.docs.search(term);
  }

  @Get(':id')
  async one(@Param('id', ParseUUIDPipe) id: string) {
    return this.docs.one(id);
  }
}
