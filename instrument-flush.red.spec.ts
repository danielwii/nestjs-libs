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
    const [code] = (await once(child, 'exit')) as [number | null];
    expect(code).toBe(0);
    const line = stdout.split('\n').find((item) => item.startsWith('FLUSH_RESULT '));
    expect(line).toBeDefined();
    const result = JSON.parse(line!.slice('FLUSH_RESULT '.length)) as { ok: boolean; reason?: string };
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('ECONNREFUSED');
    expect(stderr + stdout).toContain('shutdown failed');
  }, 20000);
});
