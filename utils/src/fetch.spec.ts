import { isolatedPwd } from '../../env/src/testing/isolated-pwd';
import { urlForLog } from './fetch';

import { describe, expect, it } from 'bun:test';

const childPwd = isolatedPwd();

describe('urlForLog', () => {
  it('keeps origin and path and drops query, fragment and user info', () => {
    expect(urlForLog('https://user:pw@api.example.com:8443/v1/models/m:embed?key=probe-secret&x=1#frag')).toBe(
      'https://api.example.com:8443/v1/models/m:embed',
    );
  });

  it('returns a URL without a query unchanged', () => {
    expect(urlForLog('https://api.example.com/v1/items')).toBe('https://api.example.com/v1/items');
  });

  it('cuts a relative or malformed URL at the first query or fragment delimiter', () => {
    expect(urlForLog('/v1/items?token=probe-secret')).toBe('/v1/items');
    expect(urlForLog('not a url#probe-secret')).toBe('not a url');
    expect(urlForLog('?token=probe-secret')).toBe('');
  });
});

// Bun's verbose fetch writes straight to stderr, past every logger, so the check has to read a real process's output.
describe('ApiFetcher.fetch never prints credentials', () => {
  const headers = {
    'x-goog-api-key': 'probe-goog',
    'api-key': 'probe-api',
    'x-api-key': 'probe-xapi',
    authorization: 'Bearer probe-bearer',
    'content-type': 'application/json; token=probe-ctype',
  };
  const secrets = [
    ...['probe-goog', 'probe-api', 'probe-xapi', 'probe-bearer', 'probe-ctype'],
    ...['probe-path', 'probe-query', 'probe-cookie'],
  ];

  async function run(origin: string, how: { env?: Record<string, string>; verbose?: boolean }) {
    const init = JSON.stringify({ method: 'POST', headers, body: '{}', verbose: how.verbose });
    const script = `
      const { configureLogging } = await import('./nest/src/logging/configure');
      await configureLogging('debug');
      const { ApiFetcher } = await import('./utils/src/fetch');
      const response = await ApiFetcher.fetch('${origin}/bot:probe-path/getMe?key=probe-query', ${init})
        .catch((error) => ({ status: 'threw ' + error.name }));
      console.log('RESULT', response.status);`;
    const child = Bun.spawn([process.execPath, '-e', script], {
      cwd: `${import.meta.dir}/../..`,
      env: { ...process.env, PWD: childPwd, APP_PROXY_ENABLED: 'false', LOG_LEVEL: 'debug', NO_COLOR: '1', ...how.env },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    await child.exited;
    return stdout + stderr;
  }

  const askedBy = {
    'the caller': { verbose: true },
    BUN_CONFIG_VERBOSE_FETCH: { env: { BUN_CONFIG_VERBOSE_FETCH: 'true' } },
    'the removed LLM_FETCH_VERBOSE': { env: { LLM_FETCH_VERBOSE: 'true' } },
  };
  for (const [name, how] of Object.entries(askedBy)) {
    it(`when verbose output is asked for by ${name}; the request still carries every header`, async () => {
      let received: Headers | undefined;
      const server = Bun.serve({
        port: 0,
        fetch(request) {
          received = request.headers;
          return new Response('{}', { headers: { 'set-cookie': 'session=probe-cookie' } });
        },
      });
      try {
        const output = await run(`http://127.0.0.1:${server.port}`, how);
        for (const [key, value] of Object.entries(headers)) expect(received?.get(key)).toBe(value);
        expect(output).toContain('RESULT 200');
        expect(output).toMatch(
          new RegExp(`#fetch done host=127.0.0.1:${server.port} method=POST status=200 took=\\d+ms`),
        );
        for (const secret of secrets) expect(output).not.toContain(secret);
      } finally {
        await server.stop(true);
      }
    }, 20_000);
  }

  it('on a connection failure, which it logs with its class and code and rethrows', async () => {
    const output = await run('http://127.0.0.1:1', { verbose: true });
    expect(output).toContain('RESULT threw');
    expect(output).toMatch(/#fetch failed host=127.0.0.1:1 method=POST took=\d+ms error=\w+ code=ECONNREFUSED/);
    for (const secret of secrets) expect(output).not.toContain(secret);
  }, 20_000);
});
