import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalExec } from '../../src/index.js';

const exec = createLocalExec();

it('retains no stderr chunks after a zero-byte cap', async () => {
  const concat = vi.spyOn(Buffer, 'concat');
  try {
    await exec({
      command: process.execPath,
      args: ['-e', "for (let i = 0; i < 2000; i++) process.stderr.write('z'.repeat(1024))"],
      maxStderrBytes: 0,
    });
    const finalCalls = concat.mock.calls.slice(-2);
    expect(finalCalls).toHaveLength(2);
    expect(finalCalls[1]?.[0]).toHaveLength(0);
  } finally {
    concat.mockRestore();
  }
});

it('rejects when captured stdout exceeds its requested bound', async () => {
  await expect(
    exec({
      command: process.execPath,
      args: ['-e', "process.stdout.write('abcdef')"],
      maxCaptureBytes: 3,
    }),
  ).rejects.toThrow('output capture limit');
});

it('counts both captured channels and accepts the exact limit', async () => {
  const request = {
    command: process.execPath,
    args: ['-e', "process.stdout.write('ab'); process.stderr.write('cd')"],
  };
  await expect(exec({ ...request, maxCaptureBytes: 4 })).resolves.toMatchObject({
    stdout: 'ab',
    stderr: 'cd',
    exitCode: 0,
  });
  await expect(exec({ ...request, maxCaptureBytes: 3 })).rejects.toThrow('output capture limit');
});

it('caps captured stderr independently while preserving stdout and exit status', async () => {
  const result = await exec({
    command: process.execPath,
    args: ['-e', "process.stdout.write('hello'); process.stderr.write('abcdef')"],
    maxStderrBytes: 3,
  });
  expect(result).toMatchObject({ stdout: 'hello', stderr: 'abc', exitCode: 0 });
});

it('discards sustained stderr after retaining the exact prefix', async () => {
  const result = await exec({
    command: process.execPath,
    args: [
      '-e',
      "process.stderr.write('prefix'); for (let i = 0; i < 2000; i++) process.stderr.write('z'.repeat(1024));",
    ],
    maxStderrBytes: 6,
  });
  expect(result.stderr).toBe('prefix');
  expect(result.exitCode).toBe(0);
});

it('discards sustained stderr with a zero-byte cap', async () => {
  const result = await exec({
    command: process.execPath,
    args: ['-e', "for (let i = 0; i < 2000; i++) process.stderr.write('z'.repeat(1024));"],
    maxStderrBytes: 0,
    captureOutputBytes: true,
  });
  expect(result.stderr).toBe('');
  expect(result.stderrBytes).toEqual(Buffer.alloc(0));
  expect(result.exitCode).toBe(0);
});

it('counts retained bytes rather than discarded stderr against the capture limit', async () => {
  const result = await exec({
    command: process.execPath,
    args: ['-e', "process.stderr.write('z'.repeat(100000)); process.stdout.write('abc')"],
    maxStderrBytes: 0,
    maxCaptureBytes: 3,
  });
  expect(result).toMatchObject({ stdout: 'abc', stderr: '', exitCode: 0 });
});

it('kills the process group on capture overflow', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'exec-group-'));
  const marker = join(directory, 'survived');
  try {
    const request = exec({
      command: '/bin/sh',
      args: ['-c', '(sleep 1; touch "$1") & printf abcdef; exit', 'sh', marker],
      maxCaptureBytes: 3,
      killProcessGroup: true,
    });
    await expect(request).rejects.toThrow('output capture limit');
    await sleep(1500);
    expect(existsSync(marker)).toBe(false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('settles a capture-limit failure even when a descendant holds output open', async () => {
  const request = exec({
    command: '/bin/sh',
    args: ['-c', 'sleep 3 & printf abcdef'],
    maxCaptureBytes: 3,
  });
  const settled = await Promise.race([
    request.then(
      () => false,
      () => true,
    ),
    new Promise<boolean>((resolve) =>
      setTimeout(() => {
        resolve(false);
      }, 500),
    ),
  ]);
  expect(settled).toBe(true);
});
const node = process.execPath;

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'container-pods-test-'));
  dirs.push(dir);
  return dir;
}

/** Source that writes a `ready` file once the script's handlers are set up. */
function ready(dir: string): string {
  return `require("fs").writeFileSync(${JSON.stringify(join(dir, 'ready'))}, "");`;
}

async function waitForFile(path: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (existsSync(path)) return;
    await sleep(20);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

/** Run a snippet of JavaScript in a fresh Node process. */
function script(source: string): { command: string; args: string[] } {
  return { command: node, args: ['-e', source] };
}

describe('createLocalExec', () => {
  it('captures stdout, stderr and a zero exit code', async () => {
    const result = await exec(script('process.stdout.write("out"); process.stderr.write("err");'));
    expect(result).toEqual({ exitCode: 0, signal: null, stdout: 'out', stderr: 'err' });
  });

  it('returns the original stream bytes on request alongside the UTF-8 strings', async () => {
    const stdoutBytes = Buffer.from([0, 255, 127]);
    const stderrBytes = Buffer.from([13, 10, 128]);
    const result = await exec({
      ...script(
        'process.stdout.write(Buffer.from([0, 255, 127])); process.stderr.write(Buffer.from([13, 10, 128]));',
      ),
      captureOutputBytes: true,
    });
    expect(result).toEqual({
      exitCode: 0,
      signal: null,
      stdout: stdoutBytes.toString('utf8'),
      stderr: stderrBytes.toString('utf8'),
      stdoutBytes,
      stderrBytes,
    });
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
    const dir = await tempDir();
    const controller = new AbortController();
    const reason = new Error('stop');
    const pending = exec({
      ...script(
        `process.on("SIGTERM", (s) => { require("fs").writeFileSync(${JSON.stringify(join(dir, 'got'))}, s); process.exit(0); });` +
          ready(dir) +
          'setInterval(() => {}, 1000);',
      ),
      signal: controller.signal,
    });
    await waitForFile(join(dir, 'ready'));
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(await readFile(join(dir, 'got'), 'utf8')).toBe('SIGTERM');
  });

  it('sends the given killSignal on abort', async () => {
    const dir = await tempDir();
    const controller = new AbortController();
    // Records SIGTERM but keeps running, so only SIGKILL ends it.
    const pending = exec({
      ...script(
        `process.on("SIGTERM", (s) => require("fs").writeFileSync(${JSON.stringify(join(dir, 'got'))}, s));` +
          ready(dir) +
          'setInterval(() => {}, 1000);',
      ),
      signal: controller.signal,
      killSignal: 'SIGKILL',
    });
    await waitForFile(join(dir, 'ready'));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(existsSync(join(dir, 'got'))).toBe(false);
  });

  it('signals the whole process group when killProcessGroup is set', async () => {
    const dir = await tempDir();
    const controller = new AbortController();
    // The grandchild inherits the output pipes and outlives its parent, so
    // the promise can only settle once the grandchild is gone too.
    const grandchild = `setInterval(() => {}, 1000);`;
    const pending = exec({
      ...script(
        `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "inherit" });` +
          ready(dir) +
          'setInterval(() => {}, 1000);',
      ),
      signal: controller.signal,
      killProcessGroup: true,
    });
    await waitForFile(join(dir, 'ready'));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects an unknown killSignal before running anything', async () => {
    const dir = await tempDir();
    const marker = join(dir, 'ran');
    await expect(
      exec({
        ...script(`require("fs").writeFileSync(${JSON.stringify(marker)}, "")`),
        killSignal: 'SIGNOPE' as NodeJS.Signals,
      }),
    ).rejects.toThrow(TypeError);
    expect(existsSync(marker)).toBe(false);
  });

  it('rejects when the working directory does not exist', async () => {
    await expect(
      exec({ ...script(''), cwd: '/container-pods-no-such-directory' }),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('looks the program up on env.PATH, not the host PATH, when env is given', async () => {
    const dir = await tempDir();
    const program = join(dir, 'container-pods-test-program');
    await writeFile(program, '#!/bin/sh\necho found\n');
    await chmod(program, 0o755);
    const hostPath = process.env.PATH;
    process.env.PATH = `${dir}:${hostPath ?? ''}`;
    try {
      const name = 'container-pods-test-program';
      expect((await exec({ command: name })).stdout).toBe('found\n');
      await expect(exec({ command: name, env: { HOME: dir } })).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect((await exec({ command: name, env: { PATH: dir } })).stdout).toBe('found\n');
    } finally {
      process.env.PATH = hostPath;
    }
  });
});
