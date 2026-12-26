import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { describe, expect, it } from 'bun:test';

const probe = `
const api = await import("./node_modules/@opentelemetry/api/build/src/index.js");
process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = "http://127.0.0.1:9/v1/traces";
process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = "http/protobuf";
process.env.OTEL_SERVICE_NAME = "libs-spec-002-red";
delete process.env.SENTRY_DSN;
delete process.env.LANGFUSE_ENABLED;
await import("./instrument.ts");
const { flushOtel } = await import("./instrument-helpers.ts");
const span = api.trace.getTracer("libs-spec-002-red").startSpan("red-baseline");
span.end();
const result = await flushOtel();
console.log("FLUSH_RESULT " + JSON.stringify(result));
`;

function formatSubprocessOutput(code: number | null, stdout: string, stderr: string): string {
  return `exit=${String(code)}\nstdout:\n${stdout}\nstderr:\n${stderr}`;
}

describe('flushOtel closed port', () => {
  it('returns failure when a real span cannot be exported', async () => {
    const child = spawn('bun', ['-e', probe], {
      cwd: import.meta.dir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const [code] = (await once(child, 'close')) as [number | null];
    const output = formatSubprocessOutput(code, stdout, stderr);
    expect(code, output).toBe(0);
    const line = stdout.split('\n').find((item) => item.startsWith('FLUSH_RESULT '));
    expect(line, output).toBeDefined();
    const result = JSON.parse(line!.slice('FLUSH_RESULT '.length)) as { ok: boolean; reason?: string };
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('ECONNREFUSED');
    expect(stderr + stdout).toContain('shutdown failed');
  }, 20000);
});

// NodeSDK's own default sends metrics and logs to an OTLP endpoint nobody configured. The endpoint here is a real
// server, so "nothing was sent" and "the opt-in still sends" are both observed at the receiving end.
describe('metrics and logs are exported only when asked for', () => {
  const recordAll = `
    const { metrics, trace } = await import('./node_modules/@opentelemetry/api/build/src/index.js');
    await import('./instrument.ts');
    const { logs } = await import(Bun.resolveSync('@opentelemetry/api-logs', Bun.resolveSync('@opentelemetry/sdk-node', '.')));
    const { flushOtel } = await import('./instrument-helpers.ts');
    metrics.getMeter('probe').createCounter('probe').add(1);
    logs.getLogger('probe').emit({ body: 'probe' });
    trace.getTracer('probe').startSpan('probe').end();
    console.log('FLUSH_RESULT ' + JSON.stringify(await flushOtel()));`;

  async function run(env: Record<string, string>) {
    const paths: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        paths.push(new URL(request.url).pathname);
        return new Response(null, { status: 200 });
      },
    });
    try {
      const child = Bun.spawn([process.execPath, '-e', recordAll], {
        cwd: import.meta.dir,
        env: {
          ...process.env,
          SENTRY_DSN: '',
          LANGFUSE_ENABLED: '',
          OTEL_METRICS_EXPORTER: '',
          OTEL_LOGS_EXPORTER: '',
          OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${server.port}`,
          ...env,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const output = formatSubprocessOutput(exitCode, stdout, stderr);
      expect(exitCode, output).toBe(0);
      expect(stdout, output).toContain('FLUSH_RESULT {"ok":true}');
      return [...new Set(paths)].sort();
    } finally {
      await server.stop(true);
    }
  }

  it('by default only the trace is sent', async () => {
    expect(await run({})).toEqual(['/v1/traces']);
  }, 40_000);

  it('each is sent when its exporter variable is set', async () => {
    expect(await run({ OTEL_METRICS_EXPORTER: 'otlp' })).toEqual(['/v1/metrics', '/v1/traces']);
    expect(await run({ OTEL_LOGS_EXPORTER: 'otlp' })).toEqual(['/v1/logs', '/v1/traces']);
  }, 40_000);
});
