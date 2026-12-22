import { urlForLog } from './fetch';

import { describe, expect, it } from 'bun:test';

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
  const secrets = ['probe-goog', 'probe-api', 'probe-xapi', 'probe-bearer', 'probe-query', 'probe-cookie'];

  async function run(url: string, env: Record<string, string>) {
    const script = `
      const { configureLogging } = await import('./nest/src/logging/configure');
      await configureLogging('debug');
      const { ApiFetcher } = await import('./utils/src/fetch');
      const response = await ApiFetcher.fetch(${JSON.stringify(url)} + '?key=probe-query', {
        method: 'POST',
        headers: { 'x-goog-api-key': 'probe-goog', 'api-key': 'probe-api', 'x-api-key': 'probe-xapi', authorization: 'Bearer probe-bearer' },
        body: '{}',
        verbose: true,
      }).catch((error) => ({ status: 'threw ' + error.name }));
      console.log('RESULT', response.status);`;
    const child = Bun.spawn([process.execPath, '-e', script], {
      cwd: `${import.meta.dir}/../..`,
      env: { ...process.env, APP_PROXY_ENABLED: 'false', LOG_LEVEL: 'debug', ...env },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    await child.exited;
    return stdout + stderr;
  }

  const switches = { LLM_FETCH_VERBOSE: 'true', BUN_CONFIG_VERBOSE_FETCH: 'true' };

  it('on success, whatever the caller or the environment asks for; the request still carries them', async () => {
    let received: Headers | undefined;
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        received = request.headers;
        return new Response('{}', { headers: { 'set-cookie': 'session=probe-cookie' } });
      },
    });
    try {
      const output = await run(`http://127.0.0.1:${server.port}/v1/items`, switches);
      expect(received?.get('x-goog-api-key')).toBe('probe-goog');
      expect(output).toContain('RESULT 200');
      expect(output).toMatch(/#fetch done url=.*\/v1\/items.*status=.*200/);
      for (const secret of secrets) expect(output).not.toContain(secret);
    } finally {
      await server.stop(true);
    }
  }, 20_000);

  it('on a connection failure, which it logs and rethrows', async () => {
    const output = await run('http://127.0.0.1:1/v1/items', switches);
    expect(output).toContain('RESULT threw');
    expect(output).toMatch(/#fetch failed url=.*\/v1\/items/);
    for (const secret of secrets) expect(output).not.toContain(secret);
  }, 20_000);
});
