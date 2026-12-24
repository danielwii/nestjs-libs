import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { LocalOnly } from './local-only.guard';

import { networkInterfaces } from 'node:os';

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import type { NestExpressApplication } from '@nestjs/platform-express';

@LocalOnly()
@Controller('local')
class LocalController {
  @Get()
  read() {
    return 'ok';
  }
}

@Module({ controllers: [LocalController] })
class FixtureModule {}

describe('LocalOnlyGuard over HTTP, with the proxy setting of bootstrap()', () => {
  let app: NestExpressApplication;
  let port: number;

  beforeAll(async () => {
    app = await NestFactory.create<NestExpressApplication>(FixtureModule, { logger: false });
    app.set('trust proxy', 1);
    await app.listen(0, '0.0.0.0');
    port = Number(new URL(await app.getUrl()).port);
  });
  afterAll(() => app.close());

  const status = async (host: string, headers: Record<string, string> = {}) =>
    (await fetch(`http://${host}:${port}/local`, { headers })).status;

  it('serves the machine itself', async () => {
    expect(await status('127.0.0.1')).toBe(200);
  });

  it.each(['203.0.113.9', '127.0.0.1', '203.0.113.9, 127.0.0.1'])(
    'refuses a request that was forwarded for %s, also by a proxy on the same machine',
    async (forwarded) => {
      expect(await status('127.0.0.1', { 'x-forwarded-for': forwarded })).not.toBe(200);
    },
  );

  // A connection to the machine's own network address has that address as its source, not 127.0.0.1
  const lan = Object.values(networkInterfaces())
    .flat()
    .find((address) => address?.family === 'IPv4' && !address.internal)?.address;
  it.skipIf(!lan)('refuses another source address, whether or not it claims to be local', async () => {
    expect(await status(lan!)).not.toBe(200);
    expect(await status(lan!, { 'x-forwarded-for': '127.0.0.1' })).not.toBe(200);
  });
});
