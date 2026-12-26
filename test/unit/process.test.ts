import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { parseSettings } from '../../src/settings.js';
import { isMutationError } from '../../src/mutation-error.js';
import {
  launchSystemdProcess,
  observeSystemdProcess,
  ProcessLaunchRefusedError,
} from '../../src/process.js';

// A fresh unit has no fragment or inherited configuration.
const fresh = {
  exitCode: 0,
  signal: null,
  stdout: 'LoadState=not-found\nFragmentPath=\nDropInPaths=\n',
  stderr: '',
} as const;
const withFreshUnit =
  (exec: Exec): Exec =>
  (request) =>
    request.command === 'systemctl' ? Promise.resolve(fresh) : exec(request);

describe('systemd process launch', () => {
  it.each([1, null])(
    'classifies an unsuccessful dispatched launch with exit %s',
    async (exitCode) => {
      const error: unknown = await launchSystemdProcess({
        exec: () => Promise.resolve({ exitCode, signal: null, stdout: '', stderr: '' }),
        unit: 'test',
        user: 'root',
        argv: ['/bin/true'],
      }).catch((caught: unknown) => caught);
      assert.ok(isMutationError(error));
      assert.equal(error.outcome, 'indeterminate');
      assert.ok(!(error instanceof ProcessLaunchRefusedError));
    },
  );

  it('classifies executor rejection after dispatch and validation before dispatch', async () => {
    const exec: Exec = () => Promise.reject(new Error('secret transport value'));
    const dispatched: unknown = await launchSystemdProcess({
      exec,
      unit: 'test',
      user: 'root',
      argv: ['/bin/true'],
    }).catch((error: unknown) => error);
    assert.ok(isMutationError(dispatched));
    assert.equal(dispatched.outcome, 'indeterminate');
    assert.ok(!String(dispatched.cause).includes('secret transport value'));
    const refused: unknown = await launchSystemdProcess({
      exec,
      unit: '',
      user: 'root',
      argv: ['/bin/true'],
    }).catch((error: unknown) => error);
    assert.ok(refused instanceof ProcessLaunchRefusedError);
    assert.ok(isMutationError(refused));
    assert.equal(refused.outcome, 'not-applied');
  });
  it('keeps provider output outside a launch refusal message', async () => {
    const sentinel = 'provider-sentinel-42';
    const exec = withFreshUnit(() =>
      Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: sentinel }),
    );
    const error: unknown = await launchSystemdProcess({
      exec,
      unit: 'test',
      user: 'root',
      argv: ['/bin/true'],
    }).catch((caught: unknown) => caught);
    assert.ok(isMutationError(error));
    assert.ok(!JSON.stringify(error).includes(sentinel));
    assert.ok(!error.message.includes(sentinel));
  });
  it('checks cgroup membership regardless of later PIDs and refuses missing files', async () => {
    let script = '';
    const exec: Exec = (request) => {
      if (request.command === 'systemd-run')
        script = request.args?.find((arg) => arg.includes('member=no')) ?? '';
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    await launchSystemdProcess({ exec, unit: 'membership', user: 'root', argv: ['/bin/true'] });
    assert.ok(script.includes('--ready --status="container-pods verified $INVOCATION_ID" --exec'));
    const section = script.slice(script.indexOf('  member=no'), script.indexOf('  if [ "$memory"'));
    assert.ok(section.includes('membership mismatch'));
    const dir = mkdtempSync(join(tmpdir(), 'membership-'));
    try {
      const file = join(dir, 'procs');
      const check = section.replace('"/sys/fs/cgroup$cg/cgroup.procs"', '"$1"');
      const run = (content: string) =>
        spawnSync('/bin/sh', ['-c', `printf '%s\\n' ${content} > "$1"\n${check}`, 'test', file])
          .status;
      assert.equal(run('"$$" 999999'), 0);
      assert.equal(run('999999'), 122);
      rmSync(file);
      assert.equal(spawnSync('/bin/sh', ['-c', check, 'test', file]).status, 122);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('reports enforcement only for the matching verifier acknowledgement', async () => {
    const parsed = parseSettings({ nice: 7 });
    if (!parsed.ok) throw new Error(parsed.error);
    const id = 'a'.repeat(32);
    for (const [show, expected] of [
      [
        `InvocationID=${id}\nType=notify\nNotifyAccess=main\nStatusText=container-pods verified ${id}\n`,
        'enforced',
      ],
      [
        `InvocationID=${id}\nType=simple\nNotifyAccess=main\nStatusText=container-pods verified ${id}\n`,
        'configured-only',
      ],
      [
        `InvocationID=${id}\nType=notify\nNotifyAccess=all\nStatusText=container-pods verified ${id}\n`,
        'configured-only',
      ],
      [
        `InvocationID=${id}\nType=notify\nNotifyAccess=main\nStatusText=container-pods verified ${id} \n`,
        'configured-only',
      ],
      [`InvocationID=${id}\nType=notify\nNotifyAccess=main\nStatusText=\n`, 'configured-only'],
      [
        `InvocationID=${id}\nType=notify\nNotifyAccess=main\nStatusText=changed\n`,
        'configured-only',
      ],
      [
        `InvocationID=${'b'.repeat(32)}\nType=notify\nNotifyAccess=main\nStatusText=container-pods verified ${id}\n`,
        'configured-only',
      ],
      [
        `InvocationID=${id}\nType=notify\nNotifyAccess=main\nStatusText=container-pods verified ${id} extra\n`,
        'configured-only',
      ],
      ['', 'configured-only'],
    ] as const) {
      const exec: Exec = (request) =>
        Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: request.command === 'systemctl' ? show : '',
          stderr:
            request.command === 'systemd-run'
              ? `Running as unit: boundary.service; invocation ID: ${id}\n`
              : '',
        });
      const handle = await launchSystemdProcess({
        exec,
        unit: 'boundary',
        user: 'root',
        argv: ['/bin/true'],
        settings: parsed.value,
      });
      assert.equal(handle.settings.nice?.status, expected);
    }
  });
  it('reads settings once and snapshots argv before a later getter mutates it', async () => {
    const parsed = parseSettings({ nice: 7 });
    if (!parsed.ok) throw new Error(parsed.error);
    const argv = ['/bin/echo', 'original'];
    let reads = 0;
    let request: ExecRequest | undefined;
    const exec: Exec = (value) => {
      if (value.command === 'systemd-run') request = value;
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    await launchSystemdProcess({
      exec,
      unit: 'snapshot',
      user: 'root',
      argv,
      get env() {
        argv[1] = 'changed';
        return {};
      },
      get settings() {
        reads++;
        return parsed.value;
      },
    });
    assert.equal(reads, 1);
    assert.equal(request?.args?.at(-1), 'original');
  });
  it('refuses malformed Unicode and oversized escaped command lines before transport', async () => {
    let calls = 0;
    const exec: Exec = () => {
      calls++;
      throw new Error('unexpected');
    };
    const base = { exec, unit: 'unicode', user: 'root', argv: ['/bin/true'] };
    for (const change of [
      { user: 'x\ud800' },
      { argv: ['/bin/true', '\udfff'] },
      { env: { X: '\ud800' } },
      { workingDirectory: '/tmp/\ud800' },
      { argv: ['/bin/true', '"'.repeat(600000)] },
    ]) {
      await assert.rejects(launchSystemdProcess({ ...base, ...change }), ProcessLaunchRefusedError);
      assert.equal(calls, 0);
    }
  });
  it('snapshots mutable input before handing the request to the transport', async () => {
    const argv = ['/bin/echo', 'original'];
    const env = { KEY: 'original' };
    let request: ExecRequest | undefined;
    const exec: Exec = (value) => {
      if (value.command === 'systemd-run') request = value;
      argv[1] = 'changed';
      env.KEY = 'changed';
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    await launchSystemdProcess({ exec, unit: 'snapshot', user: 'root', argv, env });
    assert.deepEqual(request?.args?.slice(-4), ['--', 'KEY=original', '/bin/echo', 'original']);
  });
  it('accepts readiness even if the payload is missing and permits collected identity', async () => {
    const exec: Exec = () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    const handle = await launchSystemdProcess({
      exec,
      unit: 'missing',
      user: 'root',
      argv: ['/missing'],
    });
    assert.equal(handle.invocationId, null);
    assert.equal((await observeSystemdProcess(exec, handle)).status, 'unknown');
  });
  it('keeps payload arguments and environment behind the readiness helper', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    await launchSystemdProcess({
      exec,
      unit: 'args',
      user: 'root',
      argv: ['/bin/sh', '-c', '--help', '', ';'],
      env: { PATH: '/custom' },
    });
    const args = calls[0]?.args ?? [];
    assert.equal(calls[0]?.command, 'systemd-run');
    assert.ok(!args.some((arg) => arg.startsWith('--setenv=')));
    assert.deepEqual(args.slice(-8), [
      '/usr/bin/env',
      '--',
      'PATH=/custom',
      '/bin/sh',
      '-c',
      '--help',
      '',
      ';',
    ]);
    assert.ok(args.some((arg) => arg.includes("--exec -- ';'")));
  });
  it('refuses values that cannot safely represent the payload', async () => {
    let calls = 0;
    const exec: Exec = () => {
      calls++;
      throw new Error('unexpected execution');
    };
    const base = { exec, unit: 'args', user: 'root', argv: ['/bin/true'] };
    for (const change of [
      { argv: ['A=B'] },
      { argv: ['/bin/true', 'bad\\'] },
      { env: { A: 'bad\\' } },
      { workingDirectory: '/tmp/ ' },
      { workingDirectory: '/tmp/\\' },
    ]) {
      await assert.rejects(launchSystemdProcess({ ...base, ...change }), ProcessLaunchRefusedError);
      assert.equal(calls, 0);
    }
  });
  it('uses only read-only show and launch commands without signals', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve(
        request.command === 'systemctl'
          ? fresh
          : { exitCode: 0, signal: null, stdout: '', stderr: '' },
      );
    };
    await launchSystemdProcess({ exec, unit: 'guard', user: 'root', argv: ['/bin/true'] });
    assert.deepEqual(
      calls.map((call) => call.command),
      ['systemd-run', 'systemctl'],
    );
    for (const call of calls) {
      assert.equal('signal' in call, false);
      assert.equal('killSignal' in call, false);
    }
  });
  it('rejects control characters in launch data before executing commands', async () => {
    let calls = 0;
    const exec: Exec = () => {
      calls++;
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const base = { exec, unit: 'example', user: 'root', argv: ['/bin/true'] };
    for (const bad of ['\n', '\r', '\t', '\x7f', '\x01']) {
      for (const change of [
        { unit: `example${bad}` },
        { user: `root${bad}` },
        { argv: ['/bin/true', bad] },
        { workingDirectory: `/tmp/${bad}` },
        { env: { KEY: bad } },
        { env: { [`KEY${bad}`]: 'value' } },
      ]) {
        await assert.rejects(
          launchSystemdProcess({ ...base, ...change }),
          ProcessLaunchRefusedError,
        );
        assert.equal(calls, 0);
      }
    }
    assert.equal(calls, 0);
  });
  it('reports unknown for missing, malformed, transitional and failed observations', async () => {
    const id = 'a'.repeat(32);
    const handle = { unit: 'example.service', invocationId: id, settings: {} };
    const valid = `InvocationID=${id}\nActiveState=active\nSubState=running\nResult=success\nExecMainCode=0\nExecMainStatus=0\n`;
    for (const output of [
      '',
      valid.replace(id, ''),
      valid.replace('Result=success\n', ''),
      valid.replace('SubState=running', 'SubState=start'),
      valid
        .replace('ActiveState=active', 'ActiveState=inactive')
        .replace('ExecMainCode=0', 'ExecMainCode=no'),
      `${valid}InvocationID=${id}\n`,
    ]) {
      const exec: Exec = () =>
        Promise.resolve({ exitCode: 0, signal: null, stdout: output, stderr: '' });
      assert.equal((await observeSystemdProcess(exec, handle)).status, 'unknown');
    }
    const missing: Exec = () =>
      Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: 'not found' });
    assert.equal((await observeSystemdProcess(missing, handle)).status, 'unknown');
    const rejected: Exec = () => Promise.reject(new Error('offline'));
    assert.equal((await observeSystemdProcess(rejected, handle)).status, 'unknown');
  });
  it('returns unknown identity if systemd-run does not print a valid invocation ID', async () => {
    const exec: Exec = () =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: '',
        stderr: 'Running as unit: example.service\n',
      });
    const handle = await launchSystemdProcess({
      exec: withFreshUnit(exec),
      unit: 'example.service',
      user: 'root',
      argv: ['/bin/true'],
    });
    assert.equal(handle.invocationId, null);
  });
  it('does not attribute unrelated or ambiguous invocation IDs to a launch', async () => {
    const id = 'a'.repeat(32);
    for (const stderr of [
      `Running as unit: other.service; invocation ID: ${id}\n`,
      `Running as unit: example.service; invocation ID: ${id}f\n`,
      `Running as unit: example.service; invocation ID: ${id}\nRunning as unit: example.service; invocation ID: ${id}\n`,
    ]) {
      const exec: Exec = () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr });
      const handle = await launchSystemdProcess({
        exec: withFreshUnit(exec),
        unit: 'example',
        user: 'root',
        argv: ['/bin/true'],
      });
      assert.equal(handle.invocationId, null);
    }
  });
  it('propagates a failed launch and includes explicit launch options', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: 'refused' });
    };
    await assert.rejects(
      launchSystemdProcess({
        exec: withFreshUnit(exec),
        unit: 'example',
        user: 'root',
        argv: ['/bin/true'],
        workingDirectory: '/tmp',
        env: { FOO: 'bar' },
      }),
    );
    const args = calls[0]?.args ?? [];
    for (const argument of [
      '--system',
      '--no-ask-password',
      '--uid=root',
      '--unit=example.service',
      'Type=notify',
      'NotifyAccess=main',
      '--collect',
      '--working-directory=/tmp',
      'FOO=bar',
    ])
      assert.ok(args.includes(argument));
    for (const argument of ['--wait', '--pty', '--scope']) assert.ok(!args.includes(argument));
  });
  it('accepts inclusive numeric boundaries and passes exact properties', async () => {
    for (const values of [
      { cpuWeight: 1, nice: -20, memoryMax: 1 },
      { cpuWeight: 10000, nice: 19 },
    ]) {
      const parsed = parseSettings(values);
      if (!parsed.ok) throw new Error(parsed.error);
      const calls: ExecRequest[] = [];
      const exec: Exec = (request) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      };
      const handle = await launchSystemdProcess({
        exec: withFreshUnit(exec),
        unit: 'boundary',
        user: 'root',
        argv: ['sleep', '1'],
        settings: parsed.value,
      });
      assert.equal(handle.settings.cpuWeight?.status, 'configured-only');
      assert.ok(calls[0]?.args?.includes(`CPUWeight=${String(values.cpuWeight)}`));
      assert.ok(calls[0]?.args?.includes(`Nice=${String(values.nice)}`));
    }
  });
  it('rejects invalid names, users, arguments and unparsed settings before execution', async () => {
    let calls = 0;
    const exec: Exec = () => {
      calls++;
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const base = { exec, unit: 'valid', user: 'root', argv: ['/bin/true'] };
    for (const unit of ['-bad', 'a/b', 'a*b', 'a@b', '', 'a?b']) {
      await assert.rejects(launchSystemdProcess({ ...base, unit }), ProcessLaunchRefusedError);
      assert.equal(calls, 0);
    }
    await assert.rejects(launchSystemdProcess({ ...base, user: '' }), ProcessLaunchRefusedError);
    await assert.rejects(launchSystemdProcess({ ...base, argv: [] }), ProcessLaunchRefusedError);
    await assert.rejects(
      launchSystemdProcess({ ...base, argv: ['relative/program'] }),
      ProcessLaunchRefusedError,
    );
    await assert.rejects(
      launchSystemdProcess({ ...base, settings: { nice: 1 } }),
      ProcessLaunchRefusedError,
    );
    assert.equal(calls, 0);
  });
  it('captures the invocation printed by systemd-run without passing signals', async () => {
    const id = 'c'.repeat(32);
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: '',
        stderr: `Running as unit: example.service; invocation ID: ${id}\n`,
      });
    };
    const result = await launchSystemdProcess({
      exec: withFreshUnit(exec),
      unit: 'example',
      user: 'root',
      argv: ['/bin/sleep', '1'],
    });
    assert.equal(result.invocationId, id);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.command, 'systemd-run');
    assert.equal('signal' in calls[0], false);
    assert.equal('killSignal' in calls[0], false);
  });
  it('only reports state for the same invocation', async () => {
    const id = 'a'.repeat(32);
    const handle = { unit: 'example.service', invocationId: id, settings: {} };
    const calls: ExecRequest[] = [];
    let output = `InvocationID=${id}\nActiveState=active\nSubState=running\nResult=success\nExecMainCode=0\nExecMainStatus=0\n`;
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: output, stderr: '' });
    };
    assert.deepEqual(await observeSystemdProcess(exec, handle), { status: 'running' });
    output = output
      .replace('SubState=running', 'SubState=exited')
      .replace('ExecMainCode=0', 'ExecMainCode=exited');
    assert.deepEqual(await observeSystemdProcess(exec, handle), {
      status: 'exited',
      code: 1,
      exitStatus: 0,
    });
    output = output.replace(id, 'b'.repeat(32));
    assert.equal((await observeSystemdProcess(exec, handle)).status, 'unknown');
    for (const call of calls) {
      assert.equal(call.command, 'systemctl');
      assert.equal(call.args?.[0], 'show');
      assert.equal('signal' in call, false);
      assert.equal('killSignal' in call, false);
    }
  });
  it('validates status fields before classifying running or terminal states', async () => {
    const id = 'a'.repeat(32);
    const handle = { unit: 'example.service', invocationId: id, settings: {} };
    let output = `InvocationID=${id}\nActiveState=active\nSubState=running\nResult=success\nExecMainCode=0\nExecMainStatus=0\n`;
    const exec: Exec = () =>
      Promise.resolve({ exitCode: 0, signal: null, stdout: output, stderr: '' });
    output = output.replace('ExecMainCode=0', 'ExecMainCode=garbage');
    assert.equal((await observeSystemdProcess(exec, handle)).status, 'unknown');
    output = output
      .replace('ActiveState=active', 'ActiveState=failed')
      .replace('SubState=running', 'SubState=failed')
      .replace('ExecMainCode=garbage', 'ExecMainCode=1')
      .replace('ExecMainStatus=0', 'ExecMainStatus=999');
    assert.equal((await observeSystemdProcess(exec, handle)).status, 'unknown');
    output = output
      .replace('ExecMainCode=1', 'ExecMainCode=2')
      .replace('ExecMainStatus=999', 'ExecMainStatus=15');
    assert.deepEqual(await observeSystemdProcess(exec, handle), {
      status: 'exited',
      code: 2,
      exitStatus: 15,
    });
    output = output
      .replace('ExecMainCode=2', 'ExecMainCode=0')
      .replace('ExecMainStatus=15', 'ExecMainStatus=0');
    assert.equal((await observeSystemdProcess(exec, handle)).status, 'unknown');
  });
  it('refuses unsupported and out-of-range settings before executing anything', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    for (const input of [
      { cpuWeight: 0 },
      { cpuWeight: 10001 },
      { memoryMax: 0 },
      { nice: -21 },
      { nice: 20 },
      { custom: 1 },
    ]) {
      const settings = parseSettings(input);
      if (!settings.ok) throw new Error(settings.error);
      await assert.rejects(
        launchSystemdProcess({
          exec,
          unit: 'example',
          user: 'root',
          argv: ['/bin/true'],
          settings: settings.value,
        }),
        ProcessLaunchRefusedError,
      );
      assert.equal(calls.length, 0);
    }
    assert.equal(calls.length, 0);
  });
});
