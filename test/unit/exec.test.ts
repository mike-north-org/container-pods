import { describe, expect, it } from 'vitest';
import { createLocalExec } from '../../src/index.js';

const exec = createLocalExec();
const node = process.execPath;

/** Run a snippet of JavaScript in a fresh Node process. */
function script(source: string): { command: string; args: string[] } {
  return { command: node, args: ['-e', source] };
}

describe('createLocalExec', () => {
  it('captures stdout, stderr and a zero exit code', async () => {
    const result = await exec(script('process.stdout.write("out"); process.stderr.write("err");'));
    expect(result).toEqual({ exitCode: 0, signal: null, stdout: 'out', stderr: 'err' });
  });

  it('resolves, not rejects, on a non-zero exit code', async () => {
    const result = await exec(script('process.stderr.write("nope"); process.exit(3);'));
    expect(result.exitCode).toBe(3);
    expect(result.signal).toBeNull();
    expect(result.stderr).toBe('nope');
  });

  it('passes arguments through without a shell', async () => {
    const tricky = ['$HOME', 'a b', '"quoted"', '; echo injected'];
    const result = await exec({
      command: node,
      args: ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...tricky],
    });
    expect(JSON.parse(result.stdout)).toEqual(tricky);
  });

  it('writes stdin and closes it', async () => {
    const result = await exec({
      ...script(
        'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => process.stdout.write(s.toUpperCase()));',
      ),
      stdin: 'hello',
    });
    expect(result.stdout).toBe('HELLO');
  });

  it('accepts binary stdin', async () => {
    const result = await exec({
      ...script(
        'const c = []; process.stdin.on("data", (d) => c.push(d)).on("end", () => process.stdout.write(Buffer.concat(c).toString("hex")));',
      ),
      stdin: new Uint8Array([0, 255, 16]),
    });
    expect(result.stdout).toBe('00ff10');
  });

  it('closes stdin at once when none is given', async () => {
    const result = await exec(
      script('process.stdin.on("data", () => {}).on("end", () => process.stdout.write("eof"));'),
    );
    expect(result.stdout).toBe('eof');
  });

  it('does not fail when the child exits without reading a large stdin', async () => {
    const result = await exec({ ...script('process.exit(0)'), stdin: 'x'.repeat(8 * 1024 * 1024) });
    expect(result.exitCode).toBe(0);
  });

  it('replaces the environment when env is given', async () => {
    const result = await exec({
      ...script(
        'process.stdout.write(JSON.stringify(Object.keys(process.env).filter((k) => k.startsWith("CP_"))))',
      ),
      env: { CP_ONLY: '1' },
    });
    expect(JSON.parse(result.stdout)).toEqual(['CP_ONLY']);
  });

  it('inherits the environment when env is left out', async () => {
    process.env.CP_INHERITED = 'yes';
    try {
      const result = await exec(script('process.stdout.write(process.env.CP_INHERITED ?? "")'));
      expect(result.stdout).toBe('yes');
    } finally {
      delete process.env.CP_INHERITED;
    }
  });

  it('runs in the given working directory', async () => {
    const result = await exec({ ...script('process.stdout.write(process.cwd())'), cwd: '/' });
    expect(result.stdout).toBe('/');
  });

  it('decodes multi-byte UTF-8 split across chunks', async () => {
    // Write a 3-byte character one byte at a time.
    const result = await exec(
      script(
        'const b = Buffer.from("€"); for (const x of b) process.stdout.write(Buffer.from([x]));',
      ),
    );
    expect(result.stdout).toBe('€');
  });

  it('reports the signal when the child is killed by one', async () => {
    const result = await exec(script('process.kill(process.pid, "SIGKILL")'));
    expect(result.exitCode).toBeNull();
    expect(result.signal).toBe('SIGKILL');
  });

  it('rejects when the program does not exist', async () => {
    await expect(exec({ command: 'container-pods-no-such-program' })).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('rejects at once with the reason when already aborted', async () => {
    const controller = new AbortController();
    const reason = new Error('stop');
    controller.abort(reason);
    await expect(exec({ ...script(''), signal: controller.signal })).rejects.toBe(reason);
  });

  it('sends SIGTERM on abort and rejects with the reason after exit', async () => {
    const controller = new AbortController();
    const reason = new Error('stop');
    const pending = exec({
      ...script('process.stdout.write("ready"); setInterval(() => {}, 1000);'),
      signal: controller.signal,
    });
    setTimeout(() => {
      controller.abort(reason);
    }, 200);
    await expect(pending).rejects.toBe(reason);
  });

  it('sends the given killSignal on abort', async () => {
    const controller = new AbortController();
    // Ignores SIGTERM, so only SIGKILL ends it.
    const pending = exec({
      ...script(
        'process.on("SIGTERM", () => {}); process.stdout.write("ready"); setInterval(() => {}, 1000);',
      ),
      signal: controller.signal,
      killSignal: 'SIGKILL',
    });
    setTimeout(() => {
      controller.abort();
    }, 200);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});
