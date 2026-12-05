## Mục tiêu

Ta xây một REST API quản lý công việc: mỗi project có nhiều task, mỗi task có trạng thái, hạn chót và người được giao. Gần như backend nào cũng có một API kiểu này, nên làm kỹ một lần là dùng lại được rất lâu.

Tính năng:

- CRUD cho project và task. Xoá project thì task của nó cũng bị xoá theo.
- Lọc task theo project, trạng thái, người được giao, hạn chót và từ khoá trong tiêu đề.
- Phân trang bằng cursor (keyset), không bị lệch trang khi dữ liệu thay đổi liên tục.
- Validate input bằng DTO và `ValidationPipe`. Mọi lỗi trả về cùng một format JSON.
- Tài liệu Swagger tự sinh tại `/docs`.
- Postgres chạy bằng Docker Compose, schema quản lý bằng Prisma migration, có seed dữ liệu mẫu.
- Unit test cho logic phân trang, e2e test gọi HTTP thật vào một database riêng cho test.

Bạn sẽ ghép lại kiến thức từ các bài **PostgreSQL, ORM và migration**, **Index, transaction và vấn đề N+1**, **NestJS: module, controller, provider, DI**, **Validation, DTO và chuẩn hoá lỗi API**, **Database trong NestJS: Prisma, TypeORM và transaction** và **Tài liệu API với OpenAPI (Swagger)**. Bài này không giảng lại lý thuyết, mà tập trung vào việc làm cho các mảnh đó chạy cùng nhau.

## Kiến trúc

```text
Client ──HTTP──► NestJS (Express)
                   ├─ ValidationPipe + DTO ─────► 400 nếu input sai
                   ├─ ProjectsController, TasksController
                   ├─ ProjectsService, TasksService
                   ├─ PrismaService ──SQL──────► PostgreSQL 17 (Docker)
                   └─ AllExceptionsFilter ─────► mọi lỗi cùng một format
```

Cấu trúc thư mục khi hoàn thành:

```text
task-api/
  docker-compose.yml
  prisma.config.ts
  prisma/
    schema.prisma
    seed.ts
    migrations/            # SQL do Prisma sinh, commit vào git
  src/
    main.ts
    app.module.ts
    app.setup.ts           # pipe + filter dùng chung cho main.ts và e2e test
    generated/prisma/      # Prisma Client sinh ra, KHÔNG commit
    common/all-exceptions.filter.ts
    prisma/prisma.module.ts
    prisma/prisma.service.ts
    projects/              # module, controller, service, dto: CRUD đơn giản
    tasks/
      tasks.module.ts
      tasks.controller.ts
      tasks.service.ts
      tasks.service.spec.ts
      dto/task.dto.ts
      dto/list-tasks.dto.ts
  test/tasks.e2e-spec.ts
```

Data model. `User` ở đây chỉ là người được giao việc, phần đăng nhập sẽ làm ở bài **Auth service hoàn chỉnh: đăng ký, refresh token, phân quyền**.

```text
// prisma/schema.prisma
generator client {
  provider     = "prisma-client"
  output       = "../src/generated/prisma"
  moduleFormat = "cjs" // project Nest mặc định build ra CommonJS
}

datasource db {
  provider = "postgresql" // Prisma 7: URL nằm trong prisma.config.ts
}

enum TaskStatus {
  TODO
  IN_PROGRESS
  DONE
}

model User {
  id    Int    @id @default(autoincrement())
  email String @unique
  name  String
  tasks Task[]

  @@map("users")
}

model Project {
  id          Int      @id @default(autoincrement())
  name        String
  description String?
  tasks       Task[]
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt

  @@map("projects")
}

model Task {
  id          Int        @id @default(autoincrement())
  title       String
  description String?
  status      TaskStatus @default(TODO)
  dueDate     DateTime?
  projectId   Int
  project     Project    @relation(fields: [projectId], references: [id], onDelete: Cascade)
  assigneeId  Int?
  assignee    User?      @relation(fields: [assigneeId], references: [id], onDelete: SetNull)
  createdAt   DateTime   @default(now())
  updatedAt   DateTime   @updatedAt

  @@index([projectId, status])
  @@index([assigneeId])
  @@index([dueDate])
  @@map("tasks")
}
```

| Method | Path | Mô tả |
|---|---|---|
| `POST` | `/projects` | Tạo project |
| `GET` | `/projects` | Danh sách project |
| `GET` | `/projects/:id` | Chi tiết project kèm số task |
| `PATCH` | `/projects/:id` | Sửa tên, mô tả |
| `DELETE` | `/projects/:id` | Xoá project và toàn bộ task (204) |
| `POST` | `/projects/:projectId/tasks` | Tạo task trong project |
| `GET` | `/tasks` | Lọc và phân trang: `projectId`, `status`, `assigneeId`, `dueBefore`, `q`, `cursor`, `limit` |
| `GET` | `/tasks/:id` | Chi tiết task |
| `PATCH` | `/tasks/:id` | Cập nhật một phần: đổi trạng thái, giao việc, dời hạn |
| `DELETE` | `/tasks/:id` | Xoá task (204) |

Các quyết định thiết kế:

- **Cursor thay vì offset.** `OFFSET 10000` bắt Postgres đọc rồi bỏ đi 10.000 dòng, và trang sẽ bị lệch khi có task mới chen vào. Keyset `WHERE id < :cursor ORDER BY id DESC LIMIT n` đi thẳng vào primary key index, trang nào cũng tốn như nhau. Đổi lại, client không nhảy thẳng tới "trang 50" được.
- **Lấy dư một dòng** (`take: limit + 1`) để biết còn trang sau hay không, không cần `COUNT(*)` vốn đắt trên bảng lớn.
- **ID kiểu `Int` tự tăng** cho dễ thử bằng curl. ID tuần tự làm lộ số lượng bản ghi, API public nên dùng UUID v7 hoặc mã ngẫu nhiên.
- **`PATCH` cập nhật một phần** nhờ `PartialType`. Gửi `"assigneeId": null` để bỏ giao việc.
- **Lỗi Prisma được dịch sang HTTP ở một chỗ** (exception filter), service không phải `try/catch` từng query.
- **Index theo đúng cách lọc**: `(projectId, status)` cho màn hình board của project, `assigneeId` cho "việc của tôi", `dueDate` cho "sắp đến hạn".

## Triển khai

### Bước 1: Khởi tạo project và Postgres

```bash
npx @nestjs/cli@latest new task-api --package-manager npm
cd task-api
npm i @nestjs/config @nestjs/swagger class-validator class-transformer @prisma/client @prisma/adapter-pg pg dotenv
npm i -D prisma tsx
```

Xoá `app.controller.ts`, `app.service.ts`, `app.controller.spec.ts` và `test/app.e2e-spec.ts` mà CLI tạo sẵn. Thêm `src/generated` vào `.gitignore`.

```yaml
# docker-compose.yml
services:
  postgres:
    image: postgres:17
    environment:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: app
      POSTGRES_DB: taskdb
    ports:
      - "5432:5432"
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U app -d taskdb"]
      interval: 5s
      retries: 10

volumes:
  pgdata:
```

```dotenv
# .env
DATABASE_URL="postgresql://app:app@localhost:5432/taskdb?schema=public"
PORT=3000
```

### Bước 2: Prisma config, migration và seed

Từ Prisma 7, URL database nằm trong `prisma.config.ts`, và file này phải tự nạp `.env`. Thêm `"prisma"` và `"prisma.config.ts"` vào `exclude` của `tsconfig.build.json`, nếu không `nest build` sẽ biên dịch cả chúng và đẩy `main.js` sang `dist/src/`.

```ts
// prisma.config.ts
import 'dotenv/config';
import { defineConfig, env } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations', seed: 'tsx prisma/seed.ts' },
  datasource: { url: env('DATABASE_URL') },
});
```

```ts
// prisma/seed.ts
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) });

const user = (name: string) =>
  prisma.user.upsert({ where: { email: `${name}@example.com` }, update: {}, create: { email: `${name}@example.com`, name } });

async function main() {
  const alice = await user('alice'); // tuần tự để alice luôn có id 1
  const bob = await user('bob');
  await prisma.project.deleteMany(); // cascade xoá luôn task cũ, chạy seed nhiều lần vẫn được
  await prisma.project.create({
    data: {
      name: 'Website công ty',
      tasks: {
        create: [
          { title: 'Thiết kế trang chủ', status: 'DONE', assigneeId: alice.id },
          { title: 'Viết API liên hệ', status: 'IN_PROGRESS', assigneeId: bob.id, dueDate: new Date('2026-12-20') },
          { title: 'Cấu hình CI', assigneeId: bob.id },
          { title: 'Viết tài liệu deploy' },
        ],
      },
    },
  });
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
```

```bash
docker compose up -d
npx prisma migrate dev --name init   # tạo prisma/migrations/..._init/migration.sql và chạy nó
npx prisma generate                  # sinh client vào src/generated/prisma
npx prisma db seed
```

### Bước 3: PrismaService

```ts
// src/prisma/prisma.service.ts
import { Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnApplicationShutdown {
  constructor(config: ConfigService) {
    super({ adapter: new PrismaPg({ connectionString: config.getOrThrow<string>('DATABASE_URL') }) });
  }

  async onModuleInit() {
    await this.$connect(); // DB sai cấu hình thì app chết ngay lúc khởi động, không đợi request đầu
  }

  async onApplicationShutdown() {
    await this.$disconnect(); // đóng sau cùng, sau khi các hook shutdown khác đã chạy xong
  }
}
```

`PrismaModule` đánh dấu `@Global()`, khai báo và `exports: [PrismaService]`. `AppModule` import `ConfigModule.forRoot({ isGlobal: true })`, `PrismaModule`, `ProjectsModule` và `TasksModule`.

### Bước 4: DTO và validation

```ts
// src/tasks/dto/task.dto.ts
import { PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDate, IsEnum, IsInt, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { TaskStatus } from '../../generated/prisma/client';

export class CreateTaskDto {
  @IsString() @IsNotEmpty() @MaxLength(200)
  title: string;

  @IsOptional() @IsString() @MaxLength(5000)
  description?: string;

  @IsOptional() @IsEnum(TaskStatus)
  status?: TaskStatus;

  @IsOptional() @Type(() => Date) @IsDate() // "2026-12-20" → Date, chuỗi sai → 400
  dueDate?: Date;

  @IsOptional() @IsInt()
  assigneeId?: number | null; // null = bỏ giao việc
}

// PartialType lấy từ @nestjs/swagger để Swagger vẫn thấy đủ field
export class UpdateTaskDto extends PartialType(CreateTaskDto) {}
```

```ts
// src/tasks/dto/list-tasks.dto.ts
import { Type } from 'class-transformer';
import { IsDate, IsEnum, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { TaskStatus } from '../../generated/prisma/client';

// Query string luôn là chuỗi: @Type(() => Number) đổi sang số trước khi validate
export class ListTasksQuery {
  @IsOptional() @Type(() => Number) @IsInt() projectId?: number;
  @IsOptional() @IsEnum(TaskStatus) status?: TaskStatus;
  @IsOptional() @Type(() => Number) @IsInt() assigneeId?: number;
  @IsOptional() @Type(() => Date) @IsDate() dueBefore?: Date;
  @IsOptional() @IsString() q?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) cursor?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit: number = 20;
}
```

Tên file kết thúc bằng `.dto.ts` để Swagger CLI plugin tự đọc các property. Bật plugin trong `nest-cli.json`: thêm `"plugins": ["@nestjs/swagger"]` vào `compilerOptions`.

### Bước 5: TasksService, lọc và phân trang

```ts
// src/tasks/tasks.service.ts
import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ListTasksQuery } from './dto/list-tasks.dto';
import { CreateTaskDto, UpdateTaskDto } from './dto/task.dto';

@Injectable()
export class TasksService {
  constructor(private readonly prisma: PrismaService) {}

  create(projectId: number, dto: CreateTaskDto) {
    return this.prisma.task.create({ data: { ...dto, projectId } }); // project không tồn tại → P2003
  }

  async list(q: ListTasksQuery) {
    // Field nào là undefined thì Prisma bỏ qua điều kiện đó
    const where: Prisma.TaskWhereInput = {
      projectId: q.projectId,
      status: q.status,
      assigneeId: q.assigneeId,
      dueDate: q.dueBefore ? { lte: q.dueBefore } : undefined,
      title: q.q ? { contains: q.q, mode: 'insensitive' } : undefined,
      id: q.cursor ? { lt: q.cursor } : undefined, // keyset: chỉ lấy task cũ hơn cursor
    };
    const rows = await this.prisma.task.findMany({
      where,
      orderBy: { id: 'desc' },
      take: q.limit + 1, // lấy dư 1 dòng để biết còn trang sau không
      include: { assignee: { select: { id: true, name: true } } },
    });
    const hasMore = rows.length > q.limit;
    const items = hasMore ? rows.slice(0, q.limit) : rows;
    return { items, nextCursor: hasMore ? items[items.length - 1].id : null };
  }

  async findOne(id: number) {
    const task = await this.prisma.task.findUnique({ where: { id }, include: { assignee: true, project: true } });
    if (!task) throw new NotFoundException(`Task ${id} không tồn tại`);
    return task;
  }

  update(id: number, dto: UpdateTaskDto) {
    return this.prisma.task.update({ where: { id }, data: dto }); // không có → P2025 → 404
  }

  async remove(id: number) {
    await this.prisma.task.delete({ where: { id } });
  }
}
```

### Bước 6: Controller và Swagger

```ts
// src/tasks/tasks.controller.ts
import { Body, Controller, Delete, Get, HttpCode, Param, ParseIntPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ListTasksQuery } from './dto/list-tasks.dto';
import { CreateTaskDto, UpdateTaskDto } from './dto/task.dto';
import { TasksService } from './tasks.service';

@ApiTags('tasks')
@Controller()
export class TasksController {
  constructor(private readonly tasks: TasksService) {}

  @Post('projects/:projectId/tasks')
  create(@Param('projectId', ParseIntPipe) projectId: number, @Body() dto: CreateTaskDto) {
    return this.tasks.create(projectId, dto);
  }

  @Get('tasks')
  list(@Query() query: ListTasksQuery) {
    return this.tasks.list(query);
  }

  @Get('tasks/:id')
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.tasks.findOne(id);
  }

  @Patch('tasks/:id')
  update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateTaskDto) {
    return this.tasks.update(id, dto);
  }

  @Delete('tasks/:id')
  @HttpCode(204)
  remove(@Param('id', ParseIntPipe) id: number) {
    return this.tasks.remove(id);
  }
}
```

`ProjectsModule` làm theo đúng khuôn này. Riêng `GET /projects/:id` dùng `include: { _count: { select: { tasks: true } } }` để trả về số task mà không phải tải hết task lên.

### Bước 7: Chuẩn hoá lỗi và bootstrap

```ts
// src/common/all-exceptions.filter.ts
import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Prisma } from '../generated/prisma/client';

const PRISMA_TO_HTTP: Record<string, HttpStatus> = {
  P2002: HttpStatus.CONFLICT,             // vi phạm unique
  P2003: HttpStatus.UNPROCESSABLE_ENTITY, // foreign key trỏ tới bản ghi không tồn tại
  P2025: HttpStatus.NOT_FOUND,            // update/delete bản ghi không tồn tại
};

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exceptions');

  catch(exception: unknown, host: ArgumentsHost) {
    const req = host.switchToHttp().getRequest<Request>();
    const res = host.switchToHttp().getResponse<Response>();
    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: string | string[] = 'Internal server error';

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      message = typeof body === 'string' ? body : ((body as { message?: string | string[] }).message ?? exception.message);
    } else if (exception instanceof Prisma.PrismaClientKnownRequestError && PRISMA_TO_HTTP[exception.code]) {
      status = PRISMA_TO_HTTP[exception.code];
      message = status === HttpStatus.NOT_FOUND ? 'Resource not found' : `Constraint failed (${exception.code})`;
    } else {
      this.logger.error(exception); // lỗi lạ: log đầy đủ, nhưng không trả chi tiết cho client
    }

    res.status(status).json({ statusCode: status, error: HttpStatus[status], message, path: req.url, timestamp: new Date().toISOString() });
  }
}
```

```ts
// src/app.setup.ts
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { AllExceptionsFilter } from './common/all-exceptions.filter';

// Dùng chung cho main.ts và e2e test, để test chạy đúng cấu hình như production
export function configureApp(app: INestApplication) {
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableShutdownHooks();
}
```

```ts
// src/main.ts
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  configureApp(app);
  const config = new DocumentBuilder().setTitle('Task API').setVersion('1.0').build();
  SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, config)); // UI: /docs, JSON: /docs-json
  await app.listen(process.env.PORT ?? 3000);
}
void bootstrap();
```

### Bước 8: Unit test và e2e test

```ts
// src/tasks/tasks.service.spec.ts
import { Test } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { TasksService } from './tasks.service';

describe('TasksService.list', () => {
  const findMany = jest.fn();
  let service: TasksService;

  beforeEach(async () => {
    findMany.mockReset();
    const moduleRef = await Test.createTestingModule({
      providers: [TasksService, { provide: PrismaService, useValue: { task: { findMany } } }],
    }).compile();
    service = moduleRef.get(TasksService);
  });

  it('trả nextCursor khi còn trang sau', async () => {
    findMany.mockResolvedValue([{ id: 9 }, { id: 8 }, { id: 7 }]);
    const page = await service.list({ limit: 2 });
    expect(page.items.map((t) => t.id)).toEqual([9, 8]);
    expect(page.nextCursor).toBe(8);
    expect(findMany.mock.calls[0][0].take).toBe(3);
  });

  it('dùng cursor làm điều kiện id < cursor', async () => {
    findMany.mockResolvedValue([{ id: 3 }]);
    const page = await service.list({ limit: 2, cursor: 5 });
    expect(findMany.mock.calls[0][0].where.id).toEqual({ lt: 5 });
    expect(page.nextCursor).toBeNull();
  });
});
```

```ts
// test/tasks.e2e-spec.ts
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';

describe('Tasks (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app); // quên dòng này thì test không có ValidationPipe và filter
    await app.init();
    prisma = app.get(PrismaService);
  });

  beforeEach(() => prisma.project.deleteMany()); // cascade xoá task
  afterAll(() => app.close());

  it('tạo task rồi lọc theo status', async () => {
    const project = await request(app.getHttpServer()).post('/projects').send({ name: 'Demo' }).expect(201);
    await request(app.getHttpServer())
      .post(`/projects/${project.body.id}/tasks`)
      .send({ title: 'Viết test', status: 'IN_PROGRESS' })
      .expect(201);
    const res = await request(app.getHttpServer()).get('/tasks?status=IN_PROGRESS').expect(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.nextCursor).toBeNull();
  });

  it('trả 400 khi body sai và 404 khi id không tồn tại', async () => {
    const bad = await request(app.getHttpServer()).post('/projects/1/tasks').send({ title: '', foo: 1 }).expect(400);
    expect(bad.body.message).toContain('property foo should not exist');
    await request(app.getHttpServer()).get('/tasks/999999').expect(404);
  });
});
```

E2e test chạy trên database riêng, để `deleteMany` không xoá dữ liệu dev:

```bash
docker compose exec postgres createdb -U app taskdb_test
TEST_DB="postgresql://app:app@localhost:5432/taskdb_test?schema=public"
DATABASE_URL=$TEST_DB npx prisma migrate deploy
npm test
DATABASE_URL=$TEST_DB npm run test:e2e
```

## Chạy thử

```bash
npm run start:dev
# Swagger UI: http://localhost:3000/docs
```

```bash
curl -s -X POST localhost:3000/projects -H 'content-type: application/json' -d '{"name":"Mobile app"}'
# {"id":2,"name":"Mobile app","description":null,"createdAt":"...","updatedAt":"..."}

curl -s -X POST localhost:3000/projects/2/tasks -H 'content-type: application/json' \
  -d '{"title":"Thiết kế màn đăng nhập","dueDate":"2026-12-20","assigneeId":1}'
# {"id":5,"title":"Thiết kế màn đăng nhập","status":"TODO","dueDate":"2026-12-20T00:00:00.000Z","projectId":2,"assigneeId":1,...}

curl -s 'localhost:3000/tasks?status=TODO&limit=2'
# {"items":[{"id":5,...,"assignee":{"id":1,"name":"alice"}},{"id":4,...,"assignee":null}],"nextCursor":4}

curl -s 'localhost:3000/tasks?status=TODO&limit=2&cursor=4'
# {"items":[{"id":3,"title":"Cấu hình CI",...}],"nextCursor":null}

curl -s -X POST localhost:3000/projects/2/tasks -H 'content-type: application/json' -d '{"title":"","priority":1}'
# {"statusCode":400,"error":"BAD_REQUEST","message":["property priority should not exist","title should not be empty"],"path":"/projects/2/tasks","timestamp":"..."}

curl -s -X PATCH localhost:3000/tasks/999 -H 'content-type: application/json' -d '{"status":"DONE"}'
# {"statusCode":404,"error":"NOT_FOUND","message":"Resource not found","path":"/tasks/999","timestamp":"..."}

curl -s -o /dev/null -w '%{http_code}\n' -X DELETE localhost:3000/projects/2
# 204
```

ID trong output có thể khác nếu bạn đã chạy seed nhiều lần.

## Lỗi thường gặp

- **Quên `transform: true` trong `ValidationPipe`.** Query string vẫn là chuỗi, `take: q.limit + 1` thành `"20" + 1 = "201"` và Prisma báo lỗi kiểu. Kèm theo đó `limit` mặc định cũng không được gán.
- **Phân trang bằng `skip` lớn.** Trang càng sâu càng chậm và bị lặp hoặc sót task khi dữ liệu thay đổi. Nếu dùng option `cursor` có sẵn của Prisma, nhớ rằng bản ghi làm cursor bị xoá sẽ khiến kết quả rỗng, còn điều kiện `id < cursor` tự viết thì không bị.
- **Dùng `postgres:latest`.** Từ Postgres 18, image Docker đổi thư mục dữ liệu, volume gắn vào `/var/lib/postgresql/data` không còn khớp. Luôn ghi rõ major version.
- **Mang thói quen Prisma 6 sang Prisma 7.** `url = env(...)` trong `schema.prisma` không còn được chấp nhận, `.env` không tự nạp nếu thiếu `import 'dotenv/config'`, và `migrate dev` không còn tự chạy `generate` hay seed.
- **E2e test tự dựng app mà không gọi `configureApp`.** Test vẫn xanh nhưng đang kiểm tra một app khác với production: không validate, lỗi không đúng format.
- **Để lỗi Prisma rơi ra thành 500.** Client nhận "Internal server error" cho một lỗi thực ra là 404 hay 409, còn log thì đầy stack trace vô ích.
- **Lọc theo cột không có index.** Với vài trăm dòng thì không thấy gì, với vài triệu dòng thì mỗi request là một lần quét cả bảng. Kiểm tra bằng `EXPLAIN ANALYZE` như trong bài **Index, transaction và vấn đề N+1**.

## Mở rộng

1. Cho phép sắp xếp theo `dueDate`: cursor phải gồm cả `(dueDate, id)`, mã hoá thành chuỗi base64url để client coi nó là opaque.
2. Thêm soft delete (`deletedAt`) cho task và endpoint khôi phục.
3. Thêm optimistic locking: cột `version`, client gửi `If-Match`, trả `412` khi hai người cùng sửa một task.
4. Gắn auth từ bài **Auth service hoàn chỉnh: đăng ký, refresh token, phân quyền**: chỉ thành viên của project mới xem và sửa được task.
5. Viết Dockerfile cho API, thêm service `api` vào `docker-compose.yml` và chạy `prisma migrate deploy` trước khi app khởi động.

## Đọc thêm

- [NestJS: Prisma recipe](https://docs.nestjs.com/recipes/prisma)
- [Prisma: Config reference](https://www.prisma.io/docs/orm/reference/prisma-config-reference)
- [Prisma: Pagination](https://www.prisma.io/docs/orm/prisma-client/queries/pagination)
- [Prisma: Error reference](https://www.prisma.io/docs/orm/reference/error-reference)
- [NestJS: Validation](https://docs.nestjs.com/techniques/validation)
- [NestJS: OpenAPI CLI plugin](https://docs.nestjs.com/openapi/cli-plugin)
- [NestJS: Testing](https://docs.nestjs.com/fundamentals/testing)
- [Docker Hub: postgres](https://hub.docker.com/_/postgres)
