/* eslint-disable @typescript-eslint/require-await -- Fixture methods model asynchronous drivers. */
/** Shell probe output must preserve values while excluding the probe's working directory.
 * @see https://containers.dev/implementors/spec/
 * @see https://containers.dev/implementors/json_reference/
 * @see https://github.com/devcontainers/cli/blob/main/src/spec-common/injectHeadless.ts
 */
import { expect, it } from 'vitest';
import {
  guestCommand,
  mergeGuestEnvironment,
  probeGuestEnvironment,
  prepareGuest,
  verifyGuestCredentials,
  mergeProbePaths,
  parseGuestPasswd,
  parseProbeOutput,
  resolveGuestAccount,
  readGuestEnvironment,
  parseRemoteOptions,
} from '../../src/template-probe.js';

it('preserves explicitly configured user environment variables', async () => {
  const exec = async (_name: string, argv: readonly string[]) => {
    if (argv[0] === 'getent')
      return {
        exitCode: 0,
        signal: null,
        stdout: 'dev:x:1234:1235::/home/dev:/bin/sh\n',
        stderr: '',
      };
    return { exitCode: 0, signal: null, stdout: '', stderr: '' };
  };
  const configured = { USER: 'custom-user', LOGNAME: 'custom-login', SHELL: '/bin/bash' };
  const result = await prepareGuest(exec, 'pod', 'dev', 'none', configured, {}, 'MARK', configured);
  expect(result.environment).toMatchObject(configured);
  expect(result.account.shell).toBe('/bin/bash');
});

it('uses the requested user string when merging sbin paths', async () => {
  let calls = 0;
  const exec = async () => {
    calls++;
    if (calls === 1)
      return { exitCode: 0, signal: null, stdout: 'admin:x:0:0::/root:/bin/sh\n', stderr: '' };
    if (calls === 2) return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    return { exitCode: 0, signal: null, stdout: 'MARKPATH=/usr/bin\0MARK', stderr: '' };
  };
  const prepared = await prepareGuest(exec, 'pod', 'admin', 'loginShell', {}, {}, 'MARK');
  expect(prepared.environment.PATH).not.toContain('/usr/sbin');
});

it('adds the guest hostname when execution environment does not provide it', async () => {
  const exec = async (_name: string, argv: readonly string[]) => ({
    exitCode: 0,
    signal: null,
    stdout: argv[0] === 'hostname' ? 'guest-node\n' : 'PATH=/bin\0',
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
    if (calls === 2) return { exitCode: 0, signal: null, stdout: '', stderr: '' };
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
    if (argv[0] === 'getent')
      return { exitCode: 0, signal: null, stdout: 'root:x:0:0:root:/root:/bin/sh\n', stderr: '' };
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
    if (calls === 2) return { exitCode: 0, signal: null, stdout: '', stderr: '' };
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
    if (calls === 2) return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    probe = argv;
    return { exitCode: 0, signal: null, stdout: 'MARKHOME=/home/dev\0MARK', stderr: '' };
  };
  await prepareGuest(exec, 'pod', 'dev', 'loginShell', { HOME: '/root', USER: 'root' }, {}, 'MARK');
  expect(probe).not.toContain('USER=root');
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
    if (calls === 2) return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    probe = argv;
    return { exitCode: 0, signal: null, stdout: 'MARKHOME=/home/dev\0MARK', stderr: '' };
  };
  await prepareGuest(exec, 'pod', 'dev', 'loginShell', { SHELL: '/bin/bash' }, {}, 'MARK');
  expect(probe).toContain('/bin/sh');
  expect(probe).not.toContain('/bin/bash');
});

it('preserves an explicitly configured HOME for a non-root guest user', async () => {
  const exec = async (_name: string, argv: readonly string[]) => {
    if (argv[0] === 'getent')
      return {
        exitCode: 0,
        signal: null,
        stdout: 'dev:x:1234:1235::/home/dev:/bin/sh\n',
        stderr: '',
      };
    return { exitCode: 0, signal: null, stdout: '', stderr: '' };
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
  const account = { name: 'dev', uid: 1, gid: 2, home: '/home/dev', shell: '/bin/sh' };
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
  expect(calls).toEqual([['env', '-0']]);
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
  const account = { name: 'dev', uid: 1, gid: 2, home: '/home/dev', shell: '/bin/sh' };
  await expect(verifyGuestCredentials(exec, 'pod', account)).rejects.toThrow('setpriv unavailable');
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
  });
  expect(command).toContain('--init-groups');
  expect(command.at(-1)).toBe('true');
});

it('prepares account and environment before any lifecycle command', async () => {
  const calls: string[][] = [];
  const exec = async (_name: string, argv: readonly string[]) => {
    calls.push([...argv]);
    return calls.length === 1
      ? { exitCode: 0, signal: null, stdout: 'dev:x:1001:1002::/home/dev:/bin/sh\n', stderr: '' }
      : { exitCode: 0, signal: null, stdout: 'MARKA=probe\0B=probe\0MARK', stderr: '' };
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
  expect(calls).toHaveLength(3);
  expect(calls[1]).toContain('--init-groups');
});

it('stops preparation before probing if credentials cannot be set', async () => {
  let calls = 0;
  const exec = async () => {
    calls++;
    return calls === 1
      ? { exitCode: 0, signal: null, stdout: 'dev:x:1001:1002::/home/dev:/bin/sh\n', stderr: '' }
      : { exitCode: 127, signal: null, stdout: '', stderr: 'setpriv unavailable' };
  };
  await expect(prepareGuest(exec, 'pod', 'dev', 'loginShell', {}, {}, 'MARK')).rejects.toThrow(
    'setpriv unavailable',
  );
  expect(calls).toBe(2);
});

it('supplies an exact environment without inheriting root-only variables', () => {
  const account = { name: 'dev', uid: 1, gid: 2, home: '/home/dev', shell: '/bin/sh' };
  const argv = guestCommand(account, ['printenv'], { VALUE: 'a=b' });
  expect(argv).toContain('env');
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
  const account = { name: 'dev', uid: 1, gid: 2, home: '/home/dev', shell: '/bin/sh' };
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
    { name: 'dev', uid: 1, gid: 2, home: '/home/dev', shell: '/bin/sh' },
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
  const account = { name: 'dev', uid: 1001, gid: 1002, home: '/home/dev', shell: '/bin/sh' };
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
  const account = { name: 'dev', uid: 1001, gid: 1002, home: '/home/dev', shell: '/bin/bash' };
  expect(
    await probeGuestEnvironment(exec, 'pod', account, 'loginInteractiveShell', 'MARK'),
  ).toEqual({ VALUE: 'yes' });
  expect(calls[0]).toContain('-lic');
  expect(calls[0]).toContain('--init-groups');
});

it('fails when the guest shell probe fails', async () => {
  const exec = async () => ({ exitCode: 1, signal: null, stdout: '', stderr: 'shell unavailable' });
  const account = { name: 'dev', uid: 1001, gid: 1002, home: '/home/dev', shell: '/bin/sh' };
  await expect(probeGuestEnvironment(exec, 'pod', account, 'loginShell', 'MARK')).rejects.toThrow(
    'shell unavailable',
  );
});

it('selects uid, primary gid and supplementary groups before running a command in home', () => {
  expect(
    guestCommand({ name: 'dev', uid: 1001, gid: 1002, home: '/home/dev', shell: '/bin/sh' }, [
      'id',
      '-G',
    ]),
  ).toEqual([
    'setpriv',
    '--reuid',
    '1001',
    '--regid',
    '1002',
    '--init-groups',
    '--',
    '/bin/sh',
    '-c',
    'cd "$1" && shift && exec "$@"',
    'template',
    '/home/dev',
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
  expect(calls).toEqual([['getent', 'passwd', 'dev']]);
});

it('fails account resolution when the guest reports an unknown user', async () => {
  const exec = async () => ({ exitCode: 2, signal: null, stdout: '', stderr: 'unknown user' });
  await expect(resolveGuestAccount(exec, 'pod', 'missing')).rejects.toThrow('unknown user');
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

it('merges container paths in order without duplicates', () => {
  expect(mergeProbePaths('/usr/bin:/home/dev/bin', '/usr/local/bin:/usr/bin:/bin', false)).toBe(
    '/usr/local/bin:/usr/bin:/bin:/home/dev/bin',
  );
});

it('omits missing sbin paths for non-root users but keeps them for root', () => {
  expect(mergeProbePaths('/usr/bin', '/usr/sbin:/usr/bin', false)).toBe('/usr/bin');
  expect(mergeProbePaths('/usr/bin', '/usr/sbin:/usr/bin', true)).toBe('/usr/sbin:/usr/bin');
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
