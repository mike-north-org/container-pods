/* eslint-disable @typescript-eslint/require-await -- Fixture methods model asynchronous drivers. */
/** Shell probe output must preserve values while excluding the probe's working directory.
 * @see https://containers.dev/implementors/spec/
 * @see https://containers.dev/implementors/json_reference/
 * @see https://github.com/devcontainers/cli/blob/main/src/spec-common/injectHeadless.ts
 * @see https://github.com/moby/moby/blob/master/daemon/container/container.go#L746-L776
 * @see https://github.com/moby/sys/blob/main/user/user.go#L341-L381
 * @see https://man7.org/linux/man-pages/man3/exec.3.html
 */
import { expect, it, vi } from 'vitest';
import {
  guestCommand,
  mergeGuestEnvironment,
  probeGuestEnvironment,
  prepareGuest,
  verifyGuestCredentials,
  parseGuestPasswd,
  parseProbeOutput,
  resolveGuestAccount,
  readGuestEnvironment,
  parseRemoteOptions,
  resolveGuestFiles,
} from '../../src/template-probe.js';

it('uses the selected passwd row and only groups naming that account', () => {
  const passwd =
    'first:x:1234:1111::/home/first:/bin/sh\nsecond:x:1234:2222::/home/second:/bin/sh\n';
  const group = 'first:x:1111:first\nsecond:x:2222:second\nextra:x:3333:second\n';
  expect(resolveGuestFiles(passwd, group, 'second')).toMatchObject({
    uid: 1234,
    gid: 2222,
    home: '/home/second',
    groups: [2222, 3333],
  });
});

it('assigns an unlisted numeric user home slash and group zero', () => {
  expect(resolveGuestFiles('', '', '2002')).toMatchObject({
    uid: 2002,
    gid: 0,
    home: '/',
    groups: [0],
  });
});

it('rejects a NUL frame with an unterminated final record', () => {
  expect(() => parseProbeOutput('MARKA=one\0B=twoMARK', 'MARK')).toThrow('probe');
});

it('accepts a bash exported function name', () => {
  expect(parseProbeOutput('MARKBASH_FUNC_f%%=() { :; }\0MARK', 'MARK')).toEqual({
    'BASH_FUNC_f%%': '() { :; }',
  });
});

it('matches the reference newline fallback by splitting at the first equals', () => {
  expect(parseProbeOutput('MARKA=one\nnoise\nB=x=y\nMARK', 'MARK', '\n')).toEqual({
    A: 'one',
    B: 'x=y',
  });
});

it('tolerates absent account files for an unlisted numeric user', async () => {
  const exec = async (_name: string, argv: readonly string[]) => ({
    exitCode: 1,
    signal: null,
    stdout: '',
    stderr: `cat: ${argv.at(-1) ?? ''}: No such file or directory`,
  });
  expect(await resolveGuestAccount(exec, 'pod', '2002')).toMatchObject({
    uid: 2002,
    gid: 0,
    home: '/',
  });
});

it('includes the selected primary group in supplementary groups', () => {
  const account = resolveGuestFiles(
    'dev:x:1234:1235::/home/dev:/bin/sh\n',
    'primary:x:1235:\nextra:x:1236:dev\n',
    'dev',
  );
  expect(account.groups).toEqual([1235, 1236]);
});

it('follows account-file parsing for whitespace, omitted fields, and invalid group IDs', () => {
  const account = resolveGuestFiles(
    '# comment\n dev:x:1234:1235:::\n',
    'valid:x:1236:  dev\nout-of-range:x:2147483648:dev\n',
    'dev',
  );
  expect(account).toMatchObject({ uid: 1234, gid: 1235, home: '/', groups: [1235, 1236] });
});

it('refuses decimal account or group names that would change setpriv credentials', () => {
  expect(() =>
    resolveGuestFiles('dev:x:1234:10::/home/dev:/bin/sh\n1234:x:999:10::/:/bin/sh\n', '', 'dev'),
  ).toThrow('Ambiguous numeric user entry');
  expect(() =>
    resolveGuestFiles('dev:x:1234:10::/home/dev:/bin/sh\n', '10:x:50:\n', 'dev'),
  ).toThrow('Ambiguous numeric group entry');
});

it('rejects colliding numeric names even on malformed account rows', () => {
  expect(() =>
    resolveGuestFiles('dev:x:1234:10::/home/dev:/bin/sh\n1234:x: 999:10::/:/bin/sh\n', '', 'dev'),
  ).toThrow('Ambiguous numeric user entry');
  expect(() =>
    resolveGuestFiles('dev:x:1234:10::/home/dev:/bin/sh\n', '10:x: 50:\n', 'dev'),
  ).toThrow('Ambiguous numeric group entry');
});

it('rejects indented numeric passwd and group names before setpriv', () => {
  expect(() =>
    resolveGuestFiles('dev:x:1234:10::/home/dev:/bin/sh\n  1234:x:2002:10::/:/bin/sh\n', '', 'dev'),
  ).toThrow('Ambiguous numeric user entry');
  expect(() =>
    resolveGuestFiles('dev:x:1234:10::/home/dev:/bin/sh\n', '\t10:x:50:\n', 'dev'),
  ).toThrow('Ambiguous numeric group entry');
});

it('preserves the entire NUL frame emitted by PowerShell', async () => {
  const calls: string[][] = [];
  const exec = async (_name: string, argv: readonly string[]) => {
    calls.push([...argv]);
    return {
      exitCode: 0,
      signal: null,
      stdout: 'MARKBANNER=line one\nCHANNEL=blue\0A=one\0MARK',
      stderr: '',
    };
  };
  const account = {
    name: 'dev',
    uid: 1,
    gid: 2,
    home: '/home/dev',
    shell: '/usr/bin/pwsh',
    groups: [2],
  };
  expect(await probeGuestEnvironment(exec, 'pod', account, 'loginShell', 'MARK')).toEqual({
    BANNER: 'line one\nCHANNEL=blue',
    A: 'one',
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.at(-1)).toContain('[Console]::Out.Write');
});

it('never falls back to newline parsing after a corrupt NUL payload', async () => {
  let calls = 0;
  const exec = async () => {
    calls++;
    return { exitCode: 0, signal: null, stdout: 'MARKA=one\0B=twoMARK', stderr: '' };
  };
  const account = {
    name: 'dev',
    uid: 1,
    gid: 2,
    home: '/home/dev',
    shell: '/usr/bin/pwsh',
    groups: [2],
  };
  await expect(probeGuestEnvironment(exec, 'pod', account, 'loginShell', 'MARK')).rejects.toThrow(
    'probe',
  );
  expect(calls).toBe(1);
});

it('reports a missing probe helper instead of accepting a fallback', async () => {
  const exec = async (_name: string, argv: readonly string[]) => {
    expect(argv.at(-1)).toContain('[ -x /bin/cat ]');
    expect(argv.at(-1)).toContain('[ -x /usr/bin/printenv ]');
    return { exitCode: 127, signal: null, stdout: '', stderr: 'missing /bin/cat' };
  };
  const account = { name: 'dev', uid: 1, gid: 2, home: '/home/dev', shell: '/bin/sh', groups: [2] };
  await expect(
    probeGuestEnvironment(exec, 'pod', account, 'loginShell', 'MARK'),
  ).rejects.toMatchObject({
    message: 'Shell probe failed',
    providerDiagnostic: 'missing /bin/cat',
  });
});

it('names the environment reader when it is unavailable', async () => {
  const exec = async () => ({ exitCode: 127, signal: null, stdout: '', stderr: '' });
  await expect(readGuestEnvironment(exec, 'pod')).rejects.toThrow('/usr/bin/env');
});

it('names the account lookup helper when it fails', async () => {
  const exec = async () => ({ exitCode: 127, signal: null, stdout: '', stderr: '' });
  await expect(resolveGuestAccount(exec, 'pod', 'dev')).rejects.toThrow('/usr/bin/cat');
});

it('uses an unmatched numeric selector as UID with GID zero', async () => {
  const exec = async () => ({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  const account = await resolveGuestAccount(exec, 'pod', '2002');
  expect(account).toMatchObject({ uid: 2002, gid: 0 });
});

it('refuses a name lookup that returns a different account', async () => {
  const exec = async () => ({
    exitCode: 0,
    signal: null,
    stdout: 'other:x:2002:0::/home/other:/bin/sh\n',
    stderr: '',
  });
  await expect(resolveGuestAccount(exec, 'pod', ' 2002')).rejects.toThrow(' 2002');
});

it('uses an absolute environment reader regardless of the configured PATH', async () => {
  const commands: string[][] = [];
  const exec = async (_name: string, argv: readonly string[]) => {
    commands.push([...argv]);
    return {
      exitCode: 0,
      signal: null,
      stdout: 'PATH=/opt/toolchain/bin\0HOSTNAME=guest\0',
      stderr: '',
    };
  };
  await readGuestEnvironment(exec, 'pod');
  expect(commands).toEqual([['/usr/bin/env', '-0']]);
});

it('passes the selected account group list explicitly to credential switching', () => {
  const account = {
    name: 'second',
    uid: 1234,
    gid: 1235,
    home: '/home/second',
    shell: '/bin/sh',
    groups: [1235, 2002],
  };
  const argv = guestCommand(account, ['/bin/id']);
  expect(argv).toContain('--groups');
  expect(argv).toContain('1235,2002');
  expect(argv).not.toContain('--init-groups');
});

it('applies the hook environment only after the credential switch', () => {
  const account = { name: 'root', uid: 0, gid: 0, home: '/root', shell: '/bin/sh', groups: [0] };
  expect(guestCommand(account, ['/opt/report'], { VALUE: 'a=b' })).toEqual([
    '/usr/bin/env',
    '-i',
    '/usr/bin/setpriv',
    '--reuid',
    '0',
    '--regid',
    '0',
    '--groups',
    '0',
    '--',
    '/usr/bin/env',
    '-i',
    '--chdir=/root',
    '--',
    'VALUE=a=b',
    '/opt/report',
  ]);
});

it('keeps loader variables out of the environment used to start setpriv', () => {
  const account = { name: 'dev', uid: 1, gid: 2, home: '/home/dev', shell: '/bin/sh', groups: [] };
  const command = guestCommand(account, ['/bin/true'], { LD_PRELOAD: '/tmp/untrusted.so' });
  const switchIndex = command.indexOf('/usr/bin/setpriv');
  expect(command.slice(0, switchIndex)).toEqual(['/usr/bin/env', '-i']);
  expect(command.indexOf('LD_PRELOAD=/tmp/untrusted.so')).toBeGreaterThan(switchIndex);
});

it('passes a flag-like executable after env options and assignments', () => {
  const account = { name: 'dev', uid: 1, gid: 2, home: '/home/dev', shell: '/bin/sh', groups: [2] };
  expect(guestCommand(account, ['-c', 'argument'], { PATH: '/opt/bin' }).slice(-5)).toEqual([
    '--chdir=/home/dev',
    '--',
    'PATH=/opt/bin',
    '-c',
    'argument',
  ]);
});

it('preserves the configured terminal over the client terminal', async () => {
  const exec = async (_name: string, argv: readonly string[]) => {
    if (argv.at(-1) === '/etc/passwd')
      return { exitCode: 0, signal: null, stdout: 'root:x:0:0:root:/root:/bin/sh\n', stderr: '' };
    if (argv.at(-1) === '/etc/group')
      return { exitCode: 0, signal: null, stdout: 'root:x:0:root\n', stderr: '' };
    return { exitCode: 0, signal: null, stdout: '', stderr: '' };
  };
  const prepared = await prepareGuest(
    exec,
    'pod',
    'root',
    'none',
    { TERM: 'xterm-256color' },
    {},
    'MARK',
    { TERM: 'vt100' },
  );
  expect(prepared.environment.TERM).toBe('vt100');
});

it('fails a shell probe that exceeds ten seconds', async () => {
  vi.useFakeTimers();
  try {
    const exec = () => new Promise<never>(() => {});
    const account = {
      name: 'dev',
      uid: 1,
      gid: 2,
      home: '/home/dev',
      shell: '/bin/sh',
      groups: [2],
    };
    const probe = probeGuestEnvironment(exec, 'pod', account, 'loginShell', 'MARK');
    const assertion = expect(probe).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(10000);
    await assertion;
  } finally {
    vi.useRealTimers();
  }
});

it('aborts the stalled guest execution when the probe times out', async () => {
  vi.useFakeTimers();
  try {
    let observed: AbortSignal | undefined;
    const exec = (_name: string, _argv: readonly string[], options?: { signal?: AbortSignal }) => {
      observed = options?.signal;
      return new Promise<never>(() => {});
    };
    const account = {
      name: 'dev',
      uid: 1,
      gid: 2,
      home: '/home/dev',
      shell: '/bin/sh',
      groups: [2],
    };
    const result = probeGuestEnvironment(exec, 'pod', account, 'loginShell', 'MARK');
    const assertion = expect(result).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(10000);
    await assertion;
    expect(observed?.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('rejects a frame corrupted by startup tracing', () => {
  expect(() => parseProbeOutput('MARK\nMARKA=one\0B=two\0MARK', 'MARK')).toThrow('probe');
});

it('rejects a marked payload that has no environment entries', () => {
  expect(() => parseProbeOutput('MARKnoiseMARK', 'MARK')).toThrow('probe');
});

it('keeps a login shell PATH without reintroducing the container PATH', async () => {
  let calls = 0;
  const exec = async () => {
    calls++;
    if (calls === 1)
      return {
        exitCode: 0,
        signal: null,
        stdout: 'dev:x:1234:1235::/home/dev:/bin/sh\n',
        stderr: '',
      };
    if (calls === 2) return { exitCode: 0, signal: null, stdout: 'dev:x:1235:dev\n', stderr: '' };
    if (calls === 3) return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    return {
      exitCode: 0,
      signal: null,
      stdout: 'MARKPATH=/opt/login/bin:/usr/bin:/bin\0MARK',
      stderr: '',
    };
  };
  const configured = { PATH: '/opt/container/bin' };
  const prepared = await prepareGuest(
    exec,
    'pod',
    'dev',
    'loginShell',
    configured,
    {},
    'MARK',
    configured,
  );
  expect(prepared.environment.PATH).toBe('/opt/login/bin:/usr/bin:/bin');
});

it('keeps seeded HOME implicit when the probe returns it unchanged', async () => {
  const exec = async (_name: string, argv: readonly string[]) => {
    if (argv.at(-1) === '/etc/passwd')
      return {
        exitCode: 0,
        signal: null,
        stdout: 'dev:x:1234:1235::/home/dev:/bin/sh\n',
        stderr: '',
      };
    if (argv.at(-1) === '/etc/group') return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    if (argv.at(-1) === '/bin/true') return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    return { exitCode: 0, signal: null, stdout: 'MARKHOME=/home/dev\0MARK', stderr: '' };
  };
  const prepared = await prepareGuest(exec, 'pod', 'dev', 'loginShell', {}, {}, 'MARK');
  expect(prepared.implicitHome).toBe(true);
});

it('preserves explicitly configured user environment variables', async () => {
  const exec = async (_name: string, argv: readonly string[]) => {
    if (argv.at(-1) === '/etc/passwd')
      return {
        exitCode: 0,
        signal: null,
        stdout: 'dev:x:1234:1235::/home/dev:/bin/sh\n',
        stderr: '',
      };
    return {
      exitCode: 0,
      signal: null,
      stdout: argv.at(-1) === '/etc/group' ? 'dev:x:1235:dev\n' : '',
      stderr: '',
    };
  };
  const configured = { USER: 'custom-user', LOGNAME: 'custom-login', SHELL: '/bin/bash' };
  const result = await prepareGuest(exec, 'pod', 'dev', 'none', configured, {}, 'MARK', configured);
  expect(result.environment).toMatchObject(configured);
  expect(result.account.shell).toBe('/bin/bash');
});

it('adds the guest hostname when execution environment does not provide it', async () => {
  const exec = async (_name: string, argv: readonly string[]) => ({
    exitCode: 0,
    signal: null,
    stdout: argv.includes('/usr/bin/hostname') ? 'guest-node\n' : 'PATH=/bin\0',
    stderr: '',
  });
  expect(await readGuestEnvironment(exec, 'pod')).toEqual({ PATH: '/bin', HOSTNAME: 'guest-node' });
});

it('does not probe with a host terminal value but supplies the terminal default to hooks', async () => {
  let calls = 0;
  let probe: readonly string[] = [];
  const exec = async (_name: string, argv: readonly string[]) => {
    calls++;
    if (calls === 1)
      return {
        exitCode: 0,
        signal: null,
        stdout: 'dev:x:1234:1235::/home/dev:/bin/sh\n',
        stderr: '',
      };
    if (calls === 2) return { exitCode: 0, signal: null, stdout: 'dev:x:1235:dev\n', stderr: '' };
    if (calls === 3) return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    probe = argv;
    return { exitCode: 0, signal: null, stdout: 'MARKHOME=/home/dev\0MARK', stderr: '' };
  };
  const result = await prepareGuest(
    exec,
    'pod',
    'dev',
    'loginShell',
    { TERM: 'host-terminal' },
    {},
    'MARK',
  );
  expect(probe).not.toContain('TERM=host-terminal');
  expect(result.environment.TERM).toBe('xterm');
});

it('does not treat generated LXD locale and extra paths as container configuration', async () => {
  const exec = async (_name: string, argv: readonly string[]) => {
    if (argv.at(-1) === '/etc/passwd')
      return { exitCode: 0, signal: null, stdout: 'root:x:0:0:root:/root:/bin/sh\n', stderr: '' };
    if (argv.at(-1) === '/etc/group')
      return { exitCode: 0, signal: null, stdout: 'root:x:0:root\n', stderr: '' };
    return { exitCode: 0, signal: null, stdout: '', stderr: '' };
  };
  const result = await prepareGuest(
    exec,
    'pod',
    'root',
    'none',
    { HOME: '/root', LANG: 'C.UTF-8', PATH: '/usr/bin:/snap/bin' },
    {},
    'MARK',
  );
  expect(result.environment.LANG).toBeUndefined();
  expect(result.environment.PATH).toBe(
    '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  );
});

it('does not use the root execution home when probing a non-root guest user', async () => {
  let probe: readonly string[] = [];
  let calls = 0;
  const exec = async (_name: string, argv: readonly string[]) => {
    calls++;
    if (calls === 1)
      return {
        exitCode: 0,
        signal: null,
        stdout: 'dev:x:1234:1235::/home/dev:/bin/sh\n',
        stderr: '',
      };
    if (calls === 2) return { exitCode: 0, signal: null, stdout: 'dev:x:1235:dev\n', stderr: '' };
    if (calls === 3) return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    probe = argv;
    return { exitCode: 0, signal: null, stdout: 'MARKHOME=/home/dev\0MARK', stderr: '' };
  };
  await prepareGuest(exec, 'pod', 'dev', 'loginShell', { HOME: '/root' }, {}, 'MARK');
  expect(probe).toContain('HOME=/home/dev');
  expect(probe).not.toContain('HOME=/root');
});

it('does not pass LXD-generated root identity variables into the remote shell', async () => {
  let probe: readonly string[] = [];
  let calls = 0;
  const exec = async (_name: string, argv: readonly string[]) => {
    calls++;
    if (calls === 1)
      return {
        exitCode: 0,
        signal: null,
        stdout: 'dev:x:1234:1235::/home/dev:/bin/sh\n',
        stderr: '',
      };
    if (calls === 2) return { exitCode: 0, signal: null, stdout: 'dev:x:1235:dev\n', stderr: '' };
    if (calls === 3) return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    probe = argv;
    return { exitCode: 0, signal: null, stdout: 'MARKHOME=/home/dev\0MARK', stderr: '' };
  };
  await prepareGuest(exec, 'pod', 'dev', 'loginShell', { HOME: '/root', USER: 'root' }, {}, 'MARK');
  expect(probe).not.toContainEqual(expect.stringContaining('"USER":"root"'));
});

it('selects the passwd shell when SHELL is only an execution default', async () => {
  let probe: readonly string[] = [];
  let calls = 0;
  const exec = async (_name: string, argv: readonly string[]) => {
    calls++;
    if (calls === 1)
      return {
        exitCode: 0,
        signal: null,
        stdout: 'dev:x:1234:1235::/home/dev:/bin/sh\n',
        stderr: '',
      };
    if (calls === 2) return { exitCode: 0, signal: null, stdout: 'dev:x:1235:dev\n', stderr: '' };
    if (calls === 3) return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    probe = argv;
    return { exitCode: 0, signal: null, stdout: 'MARKHOME=/home/dev\0MARK', stderr: '' };
  };
  await prepareGuest(exec, 'pod', 'dev', 'loginShell', { SHELL: '/bin/bash' }, {}, 'MARK');
  expect(probe).toContain('/bin/sh');
  expect(probe).not.toContain('/bin/bash');
});

it('preserves an explicitly configured HOME for a non-root guest user', async () => {
  const exec = async (_name: string, argv: readonly string[]) => {
    if (argv.at(-1) === '/etc/passwd')
      return {
        exitCode: 0,
        signal: null,
        stdout: 'dev:x:1234:1235::/home/dev:/bin/sh\n',
        stderr: '',
      };
    return {
      exitCode: 0,
      signal: null,
      stdout: argv.at(-1) === '/etc/group' ? 'dev:x:1235:dev\n' : '',
      stderr: '',
    };
  };
  const guest = await prepareGuest(exec, 'pod', 'dev', 'none', { HOME: '/custom' }, {}, 'MARK', {
    HOME: '/custom',
  });
  expect(guest.environment.HOME).toBe('/custom');
});

it.each([
  { remoteUser: '' },
  { remoteUser: '-root' },
  { remoteUser: 'user:group' },
  { remoteUser: 'user\n' },
  { remoteUser: 42 },
  { userEnvProbe: 'shell' },
  { userEnvProbe: false },
  { userEnvProbe: null },
  { remoteEnv: [] },
  { remoteEnv: { 'BAD=KEY': 'value' } },
  { remoteEnv: { KEY: '' } },
  { remoteEnv: { KEY: 'x\0y' } },
  { remoteEnv: { KEY: 42 } },
])('refuses malformed remote options %j', (input) => {
  expect(() => parseRemoteOptions(input)).toThrow();
});

it('parses remote options into a detached frozen contract', () => {
  const env = { EDITOR: 'vi' };
  const parsed = parseRemoteOptions({
    remoteUser: 'dev',
    remoteEnv: env,
    userEnvProbe: 'loginShell',
  });
  env.EDITOR = 'changed';
  expect(parsed).toEqual({
    remoteUser: 'dev',
    remoteEnv: { EDITOR: 'vi' },
    userEnvProbe: 'loginShell',
  });
  expect(Object.isFrozen(parsed)).toBe(true);
  expect(Object.isFrozen(parsed.remoteEnv)).toBe(true);
});

it('defaults the probe and refuses null remote environment values', () => {
  expect(parseRemoteOptions({}).userEnvProbe).toBe('loginInteractiveShell');
  expect(() => parseRemoteOptions({ remoteEnv: { REMOVE: null } })).toThrow('unset');
});

it('refuses an unsafe probe marker before executing guest commands', async () => {
  let calls = 0;
  const exec = async () => {
    calls++;
    return { exitCode: 0, signal: null, stdout: '', stderr: '' };
  };
  const account = { name: 'dev', uid: 1, gid: 2, home: '/home/dev', shell: '/bin/sh', groups: [2] };
  await expect(
    probeGuestEnvironment(exec, 'pod', account, 'loginShell', 'x;echo bad'),
  ).rejects.toThrow('marker');
  expect(calls).toBe(0);
});

it('reads the guest baseline environment including empty values', async () => {
  const calls: string[][] = [];
  const exec = async (_name: string, argv: readonly string[]) => {
    calls.push([...argv]);
    return {
      exitCode: 0,
      signal: null,
      stdout: 'A=one\0EMPTY=\0VALUE=x=y\0HOSTNAME=guest\0',
      stderr: '',
    };
  };
  expect(await readGuestEnvironment(exec, 'pod')).toEqual({
    A: 'one',
    EMPTY: '',
    VALUE: 'x=y',
    HOSTNAME: 'guest',
  });
  expect(calls).toEqual([['/usr/bin/env', '-0']]);
});

it('fails when the guest baseline environment cannot be read', async () => {
  const exec = async () => ({ exitCode: 1, signal: null, stdout: '', stderr: 'env failed' });
  await expect(readGuestEnvironment(exec, 'pod')).rejects.toThrow('env failed');
});

it('reports missing group switching before lifecycle execution', async () => {
  const exec = async () => ({
    exitCode: 127,
    signal: null,
    stdout: '',
    stderr: 'setpriv unavailable',
  });
  const account = { name: 'dev', uid: 1, gid: 2, home: '/home/dev', shell: '/bin/sh', groups: [2] };
  await expect(verifyGuestCredentials(exec, 'pod', account)).rejects.toMatchObject({
    message: 'Guest credential setup failed',
    providerDiagnostic: 'setpriv unavailable',
  });
});

it('tests credential switching with a harmless guest command', async () => {
  let command: readonly string[] = [];
  const exec = async (_name: string, argv: readonly string[]) => {
    command = argv;
    return { exitCode: 0, signal: null, stdout: '', stderr: '' };
  };
  await verifyGuestCredentials(exec, 'pod', {
    name: 'dev',
    uid: 1,
    gid: 2,
    home: '/home/dev',
    shell: '/bin/sh',
    groups: [2],
  });
  expect(command).toContain('--groups');
  expect(command.at(-1)).toBe('/bin/true');
});

it('prepares account and environment before any lifecycle command', async () => {
  const calls: string[][] = [];
  const exec = async (_name: string, argv: readonly string[]) => {
    calls.push([...argv]);
    const stdout =
      calls.length === 1
        ? 'dev:x:1001:1002::/home/dev:/bin/sh\n'
        : calls.length === 2
          ? 'dev:x:1002:dev\n'
          : calls.length <= 4
            ? ''
            : 'MARKA=probe\0B=probe\0MARK';
    return { exitCode: 0, signal: null, stdout, stderr: '' };
  };
  const prepared = await prepareGuest(
    exec,
    'pod',
    'dev',
    'loginShell',
    { A: 'container', B: 'base' },
    { A: 'remote' },
    'MARK',
  );
  expect(prepared.account.uid).toBe(1001);
  expect(prepared.environment).toEqual({
    A: 'remote',
    B: 'probe',
    HOME: '/home/dev',
    TERM: 'xterm',
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  });
  expect(calls).toHaveLength(5);
  expect(calls[3]).toContain('--groups');
});

it('stops preparation before probing if credentials cannot be set', async () => {
  let calls = 0;
  const exec = async () => {
    calls++;
    if (calls === 1)
      return {
        exitCode: 0,
        signal: null,
        stdout: 'dev:x:1001:1002::/home/dev:/bin/sh\n',
        stderr: '',
      };
    if (calls === 2) return { exitCode: 0, signal: null, stdout: 'dev:x:1002:dev\n', stderr: '' };
    if (calls === 3) return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    return { exitCode: 127, signal: null, stdout: '', stderr: 'setpriv unavailable' };
  };
  await expect(
    prepareGuest(exec, 'pod', 'dev', 'loginShell', {}, {}, 'MARK'),
  ).rejects.toMatchObject({
    message: 'Guest credential setup failed',
    providerDiagnostic: 'setpriv unavailable',
  });
  expect(calls).toBe(4);
});

it('supplies an exact environment without inheriting root-only variables', () => {
  const account = { name: 'dev', uid: 1, gid: 2, home: '/home/dev', shell: '/bin/sh', groups: [2] };
  const argv = guestCommand(account, ['printenv'], { VALUE: 'a=b' });
  expect(argv).toContain('/usr/bin/env');
  expect(argv).toContain('-i');
  expect(argv).toContain('VALUE=a=b');
  expect(argv.at(-1)).toBe('printenv');
});

it('uses the reference shell fallback for an empty passwd shell', () => {
  expect(parseGuestPasswd('dev:x:1001:1002::/home/dev:\n').shell).toBe('/bin/sh');
});

it('fails when both probe outputs lack a marked environment', async () => {
  let attempts = 0;
  const exec = async () => {
    attempts++;
    return { exitCode: 0, signal: null, stdout: 'MARKMARK', stderr: '' };
  };
  const account = { name: 'dev', uid: 1, gid: 2, home: '/home/dev', shell: '/bin/sh', groups: [2] };
  await expect(probeGuestEnvironment(exec, 'pod', account, 'loginShell', 'MARK')).rejects.toThrow(
    'probe',
  );
  expect(attempts).toBe(2);
});

it.each([
  ['interactiveShell', '-ic'],
  ['loginShell', '-lc'],
  ['loginInteractiveShell', '-lic'],
] as const)('uses the %s shell mode', async (mode, flag) => {
  let command: readonly string[] = [];
  const exec = async (_name: string, argv: readonly string[]) => {
    command = argv;
    return { exitCode: 0, signal: null, stdout: 'MARKA=b\0MARK', stderr: '' };
  };
  await probeGuestEnvironment(
    exec,
    'pod',
    { name: 'dev', uid: 1, gid: 2, home: '/home/dev', shell: '/bin/sh', groups: [2] },
    mode,
    'MARK',
  );
  expect(command).toContain(flag);
});

it('does not start a shell when probing is disabled', async () => {
  let calls = 0;
  const exec = async () => {
    calls++;
    return { exitCode: 0, signal: null, stdout: '', stderr: '' };
  };
  const result = await probeGuestEnvironment(
    exec,
    'pod',
    { name: 'dev', uid: 1, gid: 2, home: '/home/dev', shell: '/bin/sh' },
    'none',
    'MARK',
  );
  expect(result).toEqual({});
  expect(calls).toBe(0);
});

it('overlays probed and remote environment values in that order', () => {
  expect(
    mergeGuestEnvironment(
      { A: 'container', B: 'container' },
      { A: 'probe', C: 'probe' },
      { A: 'remote', D: 'remote' },
    ),
  ).toEqual({ A: 'remote', B: 'container', C: 'probe', D: 'remote' });
});

it('falls back to printenv when proc environment output is unavailable', async () => {
  const calls: string[][] = [];
  const exec = async (_name: string, argv: readonly string[]) => {
    calls.push([...argv]);
    return {
      exitCode: 0,
      signal: null,
      stdout: calls.length === 1 ? 'MARKMARK' : 'MARKA=one\nB=x=y\nMARK',
      stderr: '',
    };
  };
  const account = {
    name: 'dev',
    uid: 1001,
    gid: 1002,
    home: '/home/dev',
    shell: '/bin/sh',
    groups: [1002],
  };
  expect(await probeGuestEnvironment(exec, 'pod', account, 'loginShell', 'MARK')).toEqual({
    A: 'one',
    B: 'x=y',
  });
  expect(calls[1]?.at(-1)).toContain('printenv');
});

it('probes a login interactive shell under the resolved account', async () => {
  const calls: string[][] = [];
  const exec = async (_name: string, argv: readonly string[]) => {
    calls.push([...argv]);
    return { exitCode: 0, signal: null, stdout: 'MARKVALUE=yes\0MARK', stderr: '' };
  };
  const account = {
    name: 'dev',
    uid: 1001,
    gid: 1002,
    home: '/home/dev',
    shell: '/bin/bash',
    groups: [1002],
  };
  expect(
    await probeGuestEnvironment(exec, 'pod', account, 'loginInteractiveShell', 'MARK'),
  ).toEqual({ VALUE: 'yes' });
  expect(calls[0]).toContain('-lic');
  expect(calls[0]).toContain('--groups');
});

it('fails when the guest shell probe fails', async () => {
  const exec = async () => ({ exitCode: 1, signal: null, stdout: '', stderr: 'shell unavailable' });
  const account = {
    name: 'dev',
    uid: 1001,
    gid: 1002,
    home: '/home/dev',
    shell: '/bin/sh',
    groups: [1002],
  };
  await expect(
    probeGuestEnvironment(exec, 'pod', account, 'loginShell', 'MARK'),
  ).rejects.toMatchObject({
    message: 'Shell probe failed',
    providerDiagnostic: 'shell unavailable',
  });
});

it('selects uid, primary gid and supplementary groups before running a command in home', () => {
  expect(
    guestCommand(
      { name: 'dev', uid: 1001, gid: 1002, home: '/home/dev', shell: '/bin/sh', groups: [1002] },
      ['id', '-G'],
    ),
  ).toEqual([
    '/usr/bin/env',
    '-i',
    '/usr/bin/setpriv',
    '--reuid',
    '1001',
    '--regid',
    '1002',
    '--groups',
    '1002',
    '--',
    '/usr/bin/env',
    '-i',
    '--chdir=/home/dev',
    '--',
    'id',
    '-G',
  ]);
});

it('resolves the account through the guest passwd database', async () => {
  const calls: string[][] = [];
  const exec = async (_name: string, argv: readonly string[]) => {
    calls.push([...argv]);
    return {
      exitCode: 0,
      signal: null,
      stdout: 'dev:x:1001:1002::/home/dev:/bin/bash\n',
      stderr: '',
    };
  };
  expect(await resolveGuestAccount(exec, 'pod', 'dev')).toMatchObject({ uid: 1001, gid: 1002 });
  expect(calls).toEqual([
    ['/usr/bin/env', '-i', '--', '/usr/bin/cat', '/etc/passwd'],
    ['/usr/bin/env', '-i', '--', '/usr/bin/cat', '/etc/group'],
  ]);
});

it('fails account resolution when the guest reports an unknown user', async () => {
  const exec = async () => ({ exitCode: 2, signal: null, stdout: '', stderr: 'unknown user' });
  await expect(resolveGuestAccount(exec, 'pod', 'missing')).rejects.toMatchObject({
    message: 'Cannot read /etc/passwd with /usr/bin/cat',
    providerDiagnostic: 'unknown user',
  });
});

it('extracts the guest account identity and home from a passwd entry', () => {
  expect(parseGuestPasswd('dev:x:1001:1002:Developer:/home/dev:/bin/bash\n')).toEqual({
    name: 'dev',
    uid: 1001,
    gid: 1002,
    home: '/home/dev',
    shell: '/bin/bash',
  });
});

it.each(['', 'dev:x:no:1002::/home/dev:/bin/sh', 'dev:x:1001:1002::relative:/bin/sh'])(
  'rejects unusable passwd information %j',
  (entry) => {
    expect(() => parseGuestPasswd(entry)).toThrow('passwd');
  },
);

it('rejects trace text fused into the first probe key', () => {
  expect(() => parseProbeOutput('MARK\n+ echo MARKA=one\0B=two\0MARK', 'MARK')).toThrow('probe');
});

it('uses PowerShell login arguments and PowerShell helper checks', async () => {
  let command: readonly string[] = [];
  const exec = async (_name: string, argv: readonly string[]) => {
    command = argv;
    return { exitCode: 0, signal: null, stdout: 'MARKA=one\0MARK', stderr: '' };
  };
  const account = {
    name: 'dev',
    uid: 1,
    gid: 2,
    home: '/home/dev',
    shell: '/usr/bin/pwsh',
    groups: [2],
  };
  expect(await probeGuestEnvironment(exec, 'pod', account, 'loginShell', 'MARK')).toEqual({
    A: 'one',
  });
  expect(command).toContain('-Login');
  expect(command).toContain('-Command');
  expect(command.at(-1)).toContain('Test-Path');
  expect(command.at(-1)).not.toContain('[ -x');
});

it('extracts null-separated environment entries between probe markers', () => {
  expect(parseProbeOutput('startup\nMARKA=one\0PWD=/tmp\0B=x=y\0MARKtrailing', 'MARK')).toEqual({
    A: 'one',
    B: 'x=y',
  });
});

it('rejects missing or empty marked output', () => {
  expect(() => parseProbeOutput('startup', 'MARK')).toThrow('probe');
  expect(() => parseProbeOutput('MARKMARK', 'MARK')).toThrow('probe');
});
