import { Test, TestingModule } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { OpenAPIObject } from '@nestjs/swagger';
import express from 'express';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { AppModule } from './../src/app.module.js';
import { setupSwagger } from './../src/night-watch/swagger.js';

describe('Night Watch API (e2e)', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication({ bodyParser: false });
    app.use(express.raw({ type: () => true, limit: '4mb' }));
    setupSwagger(app);
    await app.init();
  });

  it('GET /health returns the service status', () => {
    return request(app.getHttpServer())
      .get('/health')
      .expect(200)
      .expect({ status: 'ok' });
  });

  it('serves Swagger UI and its local assets', async () => {
    await request(app.getHttpServer())
      .get('/docs')
      .expect(200)
      .expect('Content-Type', /html/)
      .expect(/Night Watch API/)
      .expect(/swagger-ui-bundle\.js/);

    await request(app.getHttpServer())
      .get('/docs/swagger-ui-bundle.js')
      .expect(200)
      .expect('Content-Type', /javascript/);
  });

  it('documents all 15 event schemas and runs the published examples', async () => {
    const server = request(app.getHttpServer());
    const result = await server
      .get('/docs/openapi.json')
      .expect(200)
      .expect('Content-Type', /json/);
    const spec = result.body as OpenAPIObject;
    expect(Object.keys(spec.paths).sort()).toEqual(['/decide', '/health']);
    const decide = spec.paths['/decide'].post;
    expect(Object.keys(decide?.responses ?? {}).sort()).toEqual([
      '200',
      '400',
      '409',
      '422',
      '500',
      '504',
    ]);
    const requestBody = decide?.requestBody;
    if (!requestBody || '$ref' in requestBody)
      throw new Error('Missing decide request body');
    const media = requestBody.content['application/json'];
    expect(media.schema).toMatchObject({
      discriminator: { propertyName: 'type' },
      oneOf: expect.arrayContaining([
        { $ref: '#/components/schemas/TRANSFER' },
      ]),
    });
    expect(
      media.schema && 'oneOf' in media.schema && media.schema.oneOf,
    ).toHaveLength(15);
    expect(spec.components?.schemas?.TRANSFER).toMatchObject({
      properties: {
        amount: { type: 'integer', minimum: 1 },
        counterparty: {
          required: expect.arrayContaining(['first_seen']),
          properties: {
            first_seen: { type: 'string', format: 'date', nullable: true },
          },
        },
      },
    });

    const expected = {
      sessionStart: { decision: 'ACK' },
      transfer: { decision: 'APPROVE', balance_after: 8500 },
      sessionEnd: { decision: 'ACK' },
    };
    for (const [name, body] of Object.entries(expected)) {
      const example = media.examples?.[name];
      if (!example || '$ref' in example)
        throw new Error('Missing example ' + name);
      const event = await server
        .post('/decide')
        .send(example.value as object)
        .expect(200);
      expect(event.body).toMatchObject(body);
    }

    await server
      .post('/decide')
      .set('Content-Type', 'application/json')
      .send('{"invalid":')
      .expect(400)
      .expect({ error: 'MALFORMED_JSON' });
  });

  afterEach(async () => {
    await app.close();
  });
});
