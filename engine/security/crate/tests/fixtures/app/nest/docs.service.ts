import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

@Injectable()
export class DocsService {
  constructor(private readonly dataSource: DataSource) {}

  async create(file: Express.Multer.File) {
    return this.dataSource.query(`SELECT id FROM documents WHERE name = '${file.originalname}'`);
  }

  async search(term: string) {
    return this.dataSource.createQueryBuilder().select('d').from('documents', 'd').where(`d.title ILIKE '%${term}%'`).getMany();
  }

  async one(id: string) {
    return this.dataSource.query(`SELECT * FROM documents WHERE id = '${id}'`);
  }
}

export class OtherService {
  async create(name: string) {
    return name;
  }
}
