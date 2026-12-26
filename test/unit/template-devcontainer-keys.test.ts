/* eslint-disable @typescript-eslint/require-await -- Fixture methods model asynchronous drivers. */
/** Devcontainer keys must either retain their semantics or be refused explicitly.
 * @see https://containers.dev/implementors/json_reference/
 * @see https://containers.dev/implementors/spec/
 * @see https://github.com/devcontainers/cli/blob/main/src/spec-common/injectHeadless.ts
 * @see https://github.com/devcontainers/cli/blob/main/src/spec-node/singleContainer.ts#L314-L320
 */
import { expect, it } from 'vitest';
import { launchTemplate, parseTemplate } from '../../src/template.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { parseApplyResult } from '../../src/settings.js';

it('fails a default root hook when setpriv is unavailable', async () => {
  const calls: string[][] = [];
  const driver = {
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    getConfiguredEnvironment: async () => ({}),
    apply: async () => {
      throw new Error('unexpected');
    },
    exec: async (_name: string, argv: readonly string[]) => {
      calls.push([...argv]);
      if (argv[0] === '/usr/bin/test') return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      if (argv[0] === '/usr/bin/env' && argv[1] === '-0')
        return { exitCode: 0, signal: null, stdout: 'HOSTNAME=guest\0', stderr: '' };
      if (argv.at(-1) === '/etc/passwd')
        return { exitCode: 0, signal: null, stdout: 'root:x:0:0:root:/root:/bin/sh\n', stderr: '' };
      if (argv.at(-1) === '/etc/group')
        return { exitCode: 0, signal: null, stdout: 'root:x:0:root\n', stderr: '' };
      return { exitCode: 127, signal: null, stdout: '', stderr: 'setpriv unavailable' };
    },
    execTerminal: async (_name: string, argv: readonly string[]) => {
      calls.push([...argv]);
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    },
  };
  const parsed = parseTemplate(
    '{"image":"image","userEnvProbe":"none","onCreateCommand":["/bin/true"]}',
  );
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  expect(result.steps.at(-1)).toMatchObject({ kind: 'user', status: 'failed' });
  expect(calls.some((argv) => argv.includes('/usr/bin/setpriv'))).toBe(true);
});

it('re-resolves user credentials for each lifecycle command', async () => {
  const hooks: string[][] = [];
  const driver = {
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    getConfiguredEnvironment: async () => ({}),
    apply: async () => {
      throw new Error('unexpected');
    },
    exec: async (_name: string, argv: readonly string[]) => {
      if (argv[0] === '/usr/bin/test') return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      if (argv[0] === '/usr/bin/env' && argv[1] === '-0')
        return { exitCode: 0, signal: null, stdout: 'HOSTNAME=guest\0', stderr: '' };
      if (argv.at(-1) === '/etc/passwd')
        return {
          exitCode: 0,
          signal: null,
          stdout: `dev:x:1234:${hooks.length ? '2222' : '1235'}::${hooks.length ? '/home/next' : '/home/dev'}:/bin/sh\n`,
          stderr: '',
        };
      if (argv.at(-1) === '/etc/group')
        return {
          exitCode: 0,
          signal: null,
          stdout: hooks.length
            ? 'main:x:2222:dev\nextra:x:3333:dev\n'
            : 'main:x:1235:dev\nextra:x:2002:dev\n',
          stderr: '',
        };
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    },
    execTerminal: async (_name: string, argv: readonly string[]) => {
      hooks.push([...argv]);
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    },
  };
  const parsed = parseTemplate(
    '{"image":"image","remoteUser":"dev","userEnvProbe":"none","onCreateCommand":["first"],"postCreateCommand":["second"]}',
  );
  if (!parsed.ok) throw new Error(parsed.error);
  await launchTemplate(driver, parsed.value, 'pod');
  expect(hooks).toHaveLength(2);
  expect(hooks[0]).toContain('1235,2002');
  expect(hooks[1]).toContain('2222,3333');
  expect(hooks[1]).toContain('2222');
  expect(hooks[0]).toContain('HOME=/home/dev');
  expect(hooks[1]).toContain('HOME=/home/next');
  expect(hooks[1]).toContain('--chdir=/home/next');
});

it.each([
  ['{"image":"image","remoteEnv":{"A":"x","A":"y"}}', 'remoteEnv', 'duplicate'],
  ['{"image":"image","containerEnv":null}', 'containerEnv', 'object'],
  ['{"image":"image","remoteEnv":null}', 'remoteEnv', 'object'],
  ['{"image":"image","mounts":[4]}', 'mounts', 'object'],
  ['{"image":"image","containerEnv":{"EMPTY":""}}', 'containerEnv', 'empty'],
  ['{"image":"image","remoteEnv":{"EMPTY":""}}', 'remoteEnv', 'empty'],
  ['{"image":"image","remoteEnv":{"VALUE":42}}', 'remoteEnv', 'string'],
  ['{"image":"image","containerEnv":{"VALUE":null}}', 'containerEnv', 'string'],
  ['{"image":"image","mounts":[{"source":"/a","target":"/b"}]}', 'mounts', 'type'],
  ['{"image":"image","mounts":"bad"}', 'mounts', 'array'],
  ['{"image":"image","mounts":["type=volume,source=/a,target=/b"]}', 'mounts', 'bind'],
  ['{"image":"image","remoteUser":42}', 'remoteUser', 'string'],
  ['{"image":"image","userEnvProbe":"unknown"}', 'userEnvProbe', 'mode'],
  ['{"image":"image","forwardPorts":42}', 'forwardPorts', 'array'],
  ['{"image":42}', 'image', 'string'],
  ['{"image":"image","customizations":null}', 'customizations', 'object'],
  [
    '{"image":"image","customizations":{"container-pods":{"unknown":1}}}',
    'customizations',
    'unknown',
  ],
])('explains invalid input %s', (json, key, reason) => {
  const parsed = parseTemplate(json);
  expect(parsed.ok).toBe(false);
  if (!parsed.ok) {
    expect(parsed.error).toContain(key);
    expect(parsed.error.toLowerCase()).toContain(reason);
  }
});

it.each([' ready', 'ready '])(
  'refuses container environment whitespace trimmed by LXC',
  (value) => {
    const result = parseTemplate(
      JSON.stringify({ image: 'image', containerEnv: { VALUE: value } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/VALUE.*LXC.*trim/i);
  },
);

it.each([3000, [3000, 4000]])(
  'refuses numeric appPort %j because the guest destination differs',
  (appPort) => {
    const result = parseTemplate(JSON.stringify({ image: 'image', appPort }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/appPort.*guest.*network/i);
  },
);

it('refuses string appPort syntax with a publish reason', () => {
  const parsed = parseTemplate('{"image":"image","appPort":"8080:80"}');
  expect(parsed.ok).toBe(false);
  if (!parsed.ok) expect(parsed.error).toContain('guest network address');
});

it('retains the last mount for each target in last-occurrence order', () => {
  const parsed = parseTemplate(
    JSON.stringify({
      image: 'image',
      mounts: [
        { type: 'bind', source: '/old', target: '/shared' },
        { type: 'bind', source: '/other', target: '/other' },
        { type: 'bind', source: '/new', target: '/shared', readonly: true },
      ],
    }),
  );
  expect(parsed.ok).toBe(true);
  if (parsed.ok)
    expect(parsed.value.mounts).toEqual([
      { source: '/other', target: '/other' },
      { source: '/new', target: '/shared', readonly: true },
    ]);
});

it('refuses a mount object that omits its required type', () => {
  const result = parseTemplate('{"image":"image","mounts":[{"source":"/a","target":"/b"}]}');
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toContain('mount');
});

it.each(['line one\nline two', 'line one\rline two'])(
  'refuses line breaks in container environment values',
  (value) => {
    const result = parseTemplate(
      JSON.stringify({ image: 'image', containerEnv: { BANNER: value } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('containerEnv');
      expect(result.error).toContain('line-oriented');
    }
  },
);

it.each([true, false])('reports ignored updateRemoteUserUID when true: %s', (value) => {
  const result = parseTemplate(JSON.stringify({ image: 'image', updateRemoteUserUID: value }));
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.value.ignoredKeys.includes('updateRemoteUserUID')).toBe(value);
});

it('runs a non-root hook with resolved groups and a probed value', async () => {
  let hook: readonly string[] = [];
  const driver = {
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    getConfiguredEnvironment: async () => ({}),
    apply: async () => {
      throw new Error('unexpected');
    },
    exec: async (_name: string, argv: readonly string[]) => {
      if (argv[0] === '/usr/bin/test') return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      if (argv[0] === '/usr/bin/env' && argv[1] === '-0')
        return { exitCode: 0, signal: null, stdout: 'HOME=/root\0HOSTNAME=guest\0', stderr: '' };
      if (argv.at(-1) === '/etc/passwd')
        return {
          exitCode: 0,
          signal: null,
          stdout: 'dev:x:1234:1235::/home/dev:/bin/sh\n',
          stderr: '',
        };
      if (argv.at(-1) === '/etc/group')
        return { exitCode: 0, signal: null, stdout: 'dev:x:1235:dev\n', stderr: '' };
      if (argv.at(-1) === '/bin/true') return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      const marker = argv.at(-1)?.match(/echo -n ([a-zA-Z0-9-]+);/)?.[1];
      if (!marker) throw new Error('unexpected preparation');
      return {
        exitCode: 0,
        signal: null,
        stdout: `${marker}PROBED=from-shell\0${marker}`,
        stderr: '',
      };
    },
    execTerminal: async (_name: string, argv: readonly string[]) => {
      hook = argv;
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    },
  };
  const parsed = parseTemplate('{"image":"image","remoteUser":"dev","onCreateCommand":["id"]}');
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  expect(result.steps.at(-1)).toMatchObject({ kind: 'hook', exitCode: 0 });
  expect(hook).toContain('--groups');
  expect(hook).toContain('1234');
  expect(hook).toContain('1235');
  expect(hook).toContain('PROBED=from-shell');
  expect(hook).toContain('HOME=/home/dev');
});

it('fails an unknown explicit remote user even without lifecycle hooks', async () => {
  const driver = {
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    getConfiguredEnvironment: async () => ({}),
    apply: async () => {
      throw new Error('unexpected');
    },
    exec: async (_name: string, argv: readonly string[]) =>
      argv[0] === 'env'
        ? { exitCode: 0, signal: null, stdout: 'HOSTNAME=guest\0', stderr: '' }
        : { exitCode: 2, signal: null, stdout: '', stderr: 'unknown user' },
  };
  const parsed = parseTemplate('{"image":"image","remoteUser":"missing"}');
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  expect(result.steps.at(-1)).toMatchObject({ kind: 'user', status: 'failed' });
});

it('does not probe a shell when an explicit user has no hooks', async () => {
  const calls: string[][] = [];
  const driver = {
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    apply: async () => {
      throw new Error('unexpected');
    },
    exec: async (_name: string, argv: readonly string[]) => {
      calls.push([...argv]);
      return {
        exitCode: 0,
        signal: null,
        stdout: 'dev:x:1234:1235::/home/dev:/bin/sh\n',
        stderr: '',
      };
    },
  };
  const parsed = parseTemplate('{"image":"image","remoteUser":"dev"}');
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  expect(result.steps.at(-1)).toMatchObject({ kind: 'user', status: 'ok' });
  expect(calls).toEqual([
    ['/usr/bin/env', '-i', '--', '/usr/bin/cat', '/etc/passwd'],
    ['/usr/bin/env', '-i', '--', '/usr/bin/cat', '/etc/group'],
  ]);
});

it('records missing group switching before executing a hook', async () => {
  const calls: string[][] = [];
  const driver = {
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    getConfiguredEnvironment: async () => ({}),
    apply: async () => {
      throw new Error('unexpected');
    },
    exec: async (_name: string, argv: readonly string[]) => {
      calls.push([...argv]);
      if (argv[0] === '/usr/bin/test')
        return { exitCode: 127, signal: null, stdout: '', stderr: 'probe-secret' };
      if (argv[0] === '/usr/bin/env' && argv[1] === '-0')
        return { exitCode: 0, signal: null, stdout: 'HOME=/root\0HOSTNAME=guest\0', stderr: '' };
      if (argv.at(-1) === '/etc/passwd')
        return {
          exitCode: 0,
          signal: null,
          stdout: 'dev:x:1234:1235::/home/dev:/bin/sh\n',
          stderr: '',
        };
      if (argv.at(-1) === '/etc/group')
        return { exitCode: 0, signal: null, stdout: 'dev:x:1235:dev\n', stderr: '' };
      return { exitCode: 127, signal: null, stdout: '', stderr: 'setpriv unavailable' };
    },
    execTerminal: async () => {
      throw new Error('hook must not run');
    },
  };
  const parsed = parseTemplate('{"image":"image","remoteUser":"dev","onCreateCommand":"true"}');
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  const last = result.steps.at(-1);
  expect(last).toMatchObject({ kind: 'user', status: 'failed' });
  expect(last).toMatchObject({
    error: 'Guest hook preparation failed',
    outcome: 'not-applied',
  });
  expect(last).not.toHaveProperty('providerDiagnostic');
  expect(calls).toContainEqual(['/usr/bin/test', '-d', '/home/dev']);
  expect(result.steps.some((step) => step.kind === 'hook')).toBe(false);
});

it.each(['{}', '{"expanded_config":null}', '{"expanded_config":{"environment.HOME":3}}'])(
  'rejects malformed configured environment %s',
  async (stdout) => {
    const driver = createLxdDriver({
      project: 'scope',
      canStart: () => true,
      exec: async () => ({ exitCode: 0, signal: null, stdout, stderr: '' }),
    });
    await expect(driver.getConfiguredEnvironment('pod')).rejects.toThrow();
  },
);

it('reports a failed configured environment read', async () => {
  const driver = createLxdDriver({
    project: 'scope',
    canStart: () => true,
    exec: async () => ({ exitCode: 1, signal: null, stdout: '', stderr: 'query failed' }),
  });
  await expect(driver.getConfiguredEnvironment('pod')).rejects.toMatchObject({
    message: 'lxc failed',
    providerDiagnostic: 'query failed',
  });
});

it('reports other consumers customizations while accepting container-pods settings', () => {
  const parsed = parseTemplate(
    JSON.stringify({
      image: 'image',
      customizations: { editor: { theme: 'dark' }, 'container-pods': { settings: {} } },
    }),
  );
  expect(parsed.ok).toBe(true);
  if (parsed.ok) expect(parsed.value.ignoredKeys).toContain('customizations');
});

it('retains an empty named shell command as a lifecycle member', () => {
  const parsed = parseTemplate('{"image":"image","onCreateCommand":{"empty":""}}');
  expect(parsed.ok).toBe(true);
  if (parsed.ok) expect(parsed.value.onCreateCommand).toEqual({ empty: '' });
});

it('names an invalid lifecycle key in its refusal', () => {
  const parsed = parseTemplate('{"image":"image","updateContentCommand":[1]}');
  expect(parsed.ok).toBe(false);
  if (!parsed.ok) expect(parsed.error).toContain('updateContentCommand');
});

it('refuses an argv executable containing an equals sign', () => {
  const result = parseTemplate('{"image":"image","onCreateCommand":["/opt/report=ready"]}');
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toMatch(/onCreateCommand.*=.*assignment/i);
});

it.each([[[]], [{}]])(
  'accepts an empty lifecycle command %j without scheduling a hook',
  (value) => {
    const parsed = parseTemplate(JSON.stringify({ image: 'image', onCreateCommand: value }));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).not.toHaveProperty('onCreateCommand');
  },
);

it.each(['onCreateCommand', 'updateContentCommand', 'postCreateCommand', 'postStartCommand'])(
  'accepts a whitespace-only %s without scheduling a hook',
  (key) => {
    const parsed = parseTemplate(JSON.stringify({ image: 'image', [key]: '  ' }));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).not.toHaveProperty(key);
  },
);

it('uses terminal execution for hooks and ordinary execution for preparation', async () => {
  const events: { transport: string; argv: readonly string[] }[] = [];
  const driver = {
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    getConfiguredEnvironment: async () => ({}),
    apply: async () => {
      throw new Error('unexpected');
    },
    exec: async (_name: string, argv: readonly string[]) => {
      events.push({ transport: 'exec', argv: [...argv] });
      if (argv[0] === '/usr/bin/test')
        return { exitCode: 127, signal: null, stdout: '', stderr: 'missing test' };
      if (argv[0] === '/usr/bin/env' && argv[1] === '-0')
        return { exitCode: 0, signal: null, stdout: 'HOME=/root\0HOSTNAME=guest\0', stderr: '' };
      if (argv.at(-1) === '/etc/passwd')
        return { exitCode: 0, signal: null, stdout: 'root:x:0:0:root:/root:/bin/sh\n', stderr: '' };
      if (argv.at(-1) === '/etc/group')
        return { exitCode: 0, signal: null, stdout: 'root:x:0:root\n', stderr: '' };
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    },
    execTerminal: async (_name: string, argv: readonly string[]) => {
      events.push({ transport: 'terminal', argv: [...argv] });
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    },
  };
  const parsed = parseTemplate('{"image":"image","userEnvProbe":"none","onCreateCommand":["id"]}');
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  expect(result.steps.at(-1)).toMatchObject({ kind: 'hook', exitCode: 0 });
  expect(events).toEqual([
    { transport: 'exec', argv: ['/usr/bin/env', '-0'] },
    { transport: 'exec', argv: ['/usr/bin/env', '-i', '--', '/usr/bin/cat', '/etc/passwd'] },
    { transport: 'exec', argv: ['/usr/bin/env', '-i', '--', '/usr/bin/cat', '/etc/group'] },
    {
      transport: 'exec',
      argv: [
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
        '/bin/true',
      ],
    },
    { transport: 'exec', argv: ['/usr/bin/env', '-i', '--', '/usr/bin/cat', '/etc/passwd'] },
    { transport: 'exec', argv: ['/usr/bin/env', '-i', '--', '/usr/bin/cat', '/etc/group'] },
    {
      transport: 'terminal',
      argv: [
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
        'TERM=xterm',
        'HOME=/root',
        'HOSTNAME=guest',
        'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        'id',
      ],
    },
  ]);
});

it('requests an interactive LXD terminal for lifecycle execution', async () => {
  const calls: string[][] = [];
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: async (request) => {
      calls.push([...(request.args ?? [])]);
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    },
  });
  await driver.execTerminal('pod', ['id'], { cwd: '/home/dev' });
  expect(calls[0]).toEqual([
    'LXC_ALIASES=1',
    'lxc',
    '--project',
    'default',
    'exec',
    '--force-interactive',
    '--cwd',
    '/home/dev',
    '--',
    'pod',
    'id',
  ]);
});

it('reads expanded configured environment including profile values', async () => {
  const calls: string[][] = [];
  const driver = createLxdDriver({
    project: 'scope',
    canStart: () => true,
    exec: async (request) => {
      calls.push([...(request.args ?? [])]);
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          expanded_config: {
            'environment.HOME': '/custom',
            'environment.TEST': 'yes',
            'limits.cpu': '2',
          },
        }),
        stderr: '',
      };
    },
  });
  expect(await driver.getConfiguredEnvironment('pod')).toEqual({ HOME: '/custom', TEST: 'yes' });
  expect(calls[0]).toContain('/1.0/instances/pod?project=scope');
});

it('passes remote environment overrides to the lifecycle command', async () => {
  let hook: readonly string[] = [];
  const driver = {
    getConfiguredEnvironment: () => Promise.resolve({}),
    execTerminal(name: string, argv: readonly string[]) {
      return this.exec(name, argv);
    },
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    apply: async () => {
      throw new Error('unexpected');
    },
    exec: async (_name: string, argv: readonly string[]) => {
      if (argv[0] === '/usr/bin/env' && argv[1] === '-0')
        return {
          exitCode: 0,
          signal: null,
          stdout: 'HOME=/root\0VALUE=container\0HOSTNAME=guest\0',
          stderr: '',
        };
      if (argv.at(-1) === '/etc/passwd')
        return { exitCode: 0, signal: null, stdout: 'root:x:0:0:root:/root:/bin/sh\n', stderr: '' };
      if (argv.at(-1) === '/etc/group')
        return { exitCode: 0, signal: null, stdout: 'root:x:0:root\n', stderr: '' };
      if (argv.at(-1) === '/bin/true') return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      hook = argv;
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    },
  };
  const parsed = parseTemplate(
    JSON.stringify({
      image: 'image',
      userEnvProbe: 'none',
      remoteEnv: { VALUE: 'remote' },
      onCreateCommand: ['printenv'],
    }),
  );
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  expect(result.steps.at(-1)).toMatchObject({ kind: 'hook', exitCode: 0 });
  expect(hook).toContain('VALUE=remote');
  expect(hook).not.toContain('VALUE=container');
});

it('records probe failure and never runs a lifecycle command', async () => {
  const calls: string[][] = [];
  const driver = {
    getConfiguredEnvironment: () => Promise.resolve({}),
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    apply: async () => {
      throw new Error('unexpected');
    },
    exec: async (_name: string, argv: readonly string[]) => {
      calls.push([...argv]);
      if (argv[0] === '/usr/bin/env' && argv[1] === '-0')
        return { exitCode: 0, signal: null, stdout: 'HOME=/root\0HOSTNAME=guest\0', stderr: '' };
      if (argv.at(-1) === '/etc/passwd')
        return { exitCode: 0, signal: null, stdout: 'root:x:0:0:root:/root:/bin/sh\n', stderr: '' };
      if (argv.at(-1) === 'true') return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      return { exitCode: 1, signal: null, stdout: '', stderr: 'probe failed' };
    },
  };
  const parsed = parseTemplate('{"image":"image","onCreateCommand":["must-not-run"]}');
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  const last = result.steps.at(-1);
  expect(last).toMatchObject({ kind: 'user', status: 'failed' });
  expect(last).toMatchObject({ error: 'Guest hook preparation failed', outcome: 'not-applied' });
  expect(calls.some((argv) => argv.includes('must-not-run'))).toBe(false);
});

it('records a busy proxy port as a start failure without running hooks', async () => {
  const events: string[] = [];
  const driver = {
    create: async () => {
      events.push('create');
    },
    addProxyDevice: async () => {
      events.push('proxy');
    },
    start: async () => {
      events.push('start');
      throw new Error('listen 127.0.0.1:3000: address in use');
    },
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    apply: async () => {
      throw new Error('unexpected');
    },
    exec: async () => {
      events.push('hook');
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    },
  };
  const parsed = parseTemplate('{"image":"image","forwardPorts":[3000],"onCreateCommand":"true"}');
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  expect(events).toEqual(['create', 'proxy', 'start']);
  expect(result.steps.at(-1)).toMatchObject({
    kind: 'start',
    status: 'failed',
    error: 'Template step failed',
    providerDiagnostic: 'listen 127.0.0.1:3000: address in use',
  });
});

it('explains why a forward to another host is refused', () => {
  const parsed = parseTemplate('{"image":"image","forwardPorts":["example.com:8080"]}');
  expect(parsed.ok).toBe(false);
  if (!parsed.ok) expect(parsed.error).toContain('another host');
});

it.each([0, 65536, 1.5, Number.NaN])(
  'refuses invalid proxy port %s without invoking LXD',
  async (port) => {
    let calls = 0;
    const driver = createLxdDriver({
      project: 'default',
      canStart: () => true,
      exec: async () => {
        calls++;
        return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      },
    });
    await expect(driver.addProxyDevice('pod', 'port', port)).rejects.toMatchObject({
      outcome: 'not-applied',
      cause: { message: 'Invalid proxy port' },
    });
    expect(calls).toBe(0);
  },
);

it('records an unknown remote user and runs no lifecycle command', async () => {
  const commands: string[][] = [];
  const driver = {
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    getConfiguredEnvironment: async () => ({}),
    apply: async () => {
      throw new Error('unexpected');
    },
    exec: async (_name: string, argv: readonly string[]) => {
      commands.push([...argv]);
      if (argv[0] === '/usr/bin/env' && argv[1] === '-0')
        return { exitCode: 0, signal: null, stdout: 'HOSTNAME=guest\0', stderr: '' };
      return { exitCode: 2, signal: null, stdout: '', stderr: 'unknown user' };
    },
  };
  const parsed = parseTemplate(
    '{"image":"image","remoteUser":"missing","onCreateCommand":["must-not-run"]}',
  );
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  expect(commands.some((argv) => argv.includes('must-not-run'))).toBe(false);
  expect(result.steps.at(-1)).toMatchObject({ kind: 'user', status: 'failed' });
  expect(commands).toContainEqual(['/usr/bin/env', '-i', '--', '/usr/bin/cat', '/etc/passwd']);
  const last = result.steps.at(-1);
  expect(last).toHaveProperty('error');
  expect(last).toMatchObject({
    error: 'Guest hook preparation failed',
    outcome: 'not-applied',
  });
});

it('preserves remote user, probe mode and remote environment values', () => {
  const parsed = parseTemplate(
    JSON.stringify({
      image: 'image',
      remoteUser: 'developer',
      userEnvProbe: 'loginShell',
      remoteEnv: { EDITOR: 'vi' },
    }),
  );
  expect(parsed.ok).toBe(true);
  if (parsed.ok) {
    expect(parsed.value).toMatchObject({
      remoteUser: 'developer',
      userEnvProbe: 'loginShell',
      remoteEnv: { EDITOR: 'vi' },
    });
    expect(Object.isFrozen((parsed.value as unknown as { remoteEnv: unknown }).remoteEnv)).toBe(
      true,
    );
  }
});

it('refuses a null remote environment value with an unset reason', () => {
  const parsed = parseTemplate('{"image":"image","remoteEnv":{"REMOVE":null}}');
  expect(parsed.ok).toBe(false);
  if (!parsed.ok) expect(parsed.error).toContain('unset');
});

it.each(['none', 'interactiveShell', 'loginShell', 'loginInteractiveShell'])(
  'accepts the specified user environment probe %s',
  (userEnvProbe) => {
    expect(parseTemplate(JSON.stringify({ image: 'image', userEnvProbe })).ok).toBe(true);
  },
);

it('defaults to the login interactive probe', () => {
  const parsed = parseTemplate('{"image":"image"}');
  expect(parsed.ok).toBe(true);
  if (parsed.ok) expect(parsed.value).toMatchObject({ userEnvProbe: 'loginInteractiveShell' });
});

it('adds a proxy before environment, settings and start', async () => {
  const events: string[] = [];
  const applied = parseApplyResult({});
  if (!applied.ok) throw new Error(applied.error);
  const driver = {
    create: async () => {
      events.push('create');
    },
    addProxyDevice: async (_name: string, device: string, port: number) => {
      events.push(`${device}:${String(port)}`);
    },
    setEnvironment: async () => {
      events.push('environment');
    },
    start: async () => {
      events.push('start');
    },
    addDiskDevice: async () => {},
    apply: async () => {
      events.push('apply');
      return applied.value;
    },
    exec: async () => ({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
  };
  const parsed = parseTemplate(
    '{"image":"image","forwardPorts":[3000],"containerEnv":{"A":"b"},"customizations":{"container-pods":{"settings":{}}}}',
  );
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  expect(events).toEqual(['create', 'template-port-3000:3000', 'environment', 'apply', 'start']);
  expect(result.steps.map((step) => step.kind)).toEqual([
    'create',
    'proxy',
    'environment',
    'apply',
    'start',
  ]);
});

it.each([
  ['image', '${localEnv:IMAGE}'],
  ['containerEnv', { VALUE: '${containerEnv:VALUE}' }],
  ['onCreateCommand', 'echo ${localWorkspaceFolder}'],
])('identifies substitutions in %s and the missing context', (key, value) => {
  const result = parseTemplate(JSON.stringify({ image: 'image', [key]: value }));
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toContain(key);
    expect(result.error).toContain('context');
  }
});

it('adds the port while stopped and stops launch if the device fails', async () => {
  const events: string[] = [];
  const driver = {
    create: async () => {
      events.push('create');
    },
    addProxyDevice: async () => {
      events.push('proxy');
      throw new Error('port busy');
    },
    start: async () => {
      events.push('start');
    },
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    apply: async () => {
      throw new Error('unexpected');
    },
    exec: async () => ({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
  };
  const parsed = parseTemplate('{"image":"image","forwardPorts":[3000]}');
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  expect(events).toEqual(['create', 'proxy']);
  expect(result.steps.at(-1)).toMatchObject({
    kind: 'proxy',
    status: 'failed',
    error: 'Template step failed',
    providerDiagnostic: 'port busy',
  });
});

it('configures a loopback TCP proxy with identical ports', async () => {
  const calls: readonly string[][] = [];
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: async (request) => {
      (calls as string[][]).push([...(request.args ?? [])]);
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    },
  });
  await driver.addProxyDevice('pod', '42', 3000);
  expect(calls[0]).toEqual([
    'LXC_ALIASES=1',
    'lxc',
    '--project',
    'default',
    'config',
    'device',
    'add',
    'pod',
    '42',
    'proxy',
    'listen=tcp:127.0.0.1:3000',
    'connect=tcp:127.0.0.1:3000',
  ]);
});

it('normalizes supported TCP port forms into a frozen list', () => {
  const result = parseTemplate(
    JSON.stringify({ image: 'image', forwardPorts: [3000, 'localhost:4000', '127.0.0.1:5000'] }),
  );
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.value).toMatchObject({ forwardPorts: [3000, 4000, 5000] });
    expect(
      Object.isFrozen((result.value as unknown as { forwardPorts: unknown }).forwardPorts),
    ).toBe(true);
  }
});

it.each([[[0]], [[65536]], [['example.com:80']], [['localhost:80', 80]], [['80']]])(
  'refuses unsupported or duplicate port entries %j',
  (forwardPorts) => {
    expect(parseTemplate(JSON.stringify({ image: 'image', forwardPorts })).ok).toBe(false);
  },
);

it.each([
  ['build', 'changes the image'],
  ['dockerFile', 'changes the image'],
  ['dockerComposeFile', 'changes the image'],
  ['features', 'changes the image'],
  ['overrideFeatureInstallOrder', 'changes the image'],
  ['service', 'changes the image'],
  ['runServices', 'changes the image'],
  ['workspaceMount', 'no local workspace'],
  ['workspaceFolder', 'no local workspace'],
  ['initializeCommand', 'local machine'],
  ['runArgs', 'Docker CLI arguments'],
  ['containerUser', 'init always runs as root'],
  ['overrideCommand', 'LXD boots the image init'],
  ['privileged', 'Docker security'],
  ['capAdd', 'Docker security'],
  ['securityOpt', 'Docker security'],
  ['init', 'Docker security'],
  ['hostRequirements', 'cannot verify'],
])('explains why %s is refused', (key, reason) => {
  const result = parseTemplate(JSON.stringify({ image: 'image', [key]: true }));
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toContain(`Unsupported template key: ${key} (` + reason);
});

it('retains the update content lifecycle command', () => {
  const result = parseTemplate('{"image":"image","updateContentCommand":["echo","ready"]}');
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.value).toMatchObject({ updateContentCommand: ['echo', 'ready'] });
});

it('runs update content between creation and post-creation hooks', async () => {
  const calls: string[] = [];
  const driver = {
    getConfiguredEnvironment: () => Promise.resolve({}),
    execTerminal(name: string, argv: readonly string[]) {
      return this.exec(name, argv);
    },
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    apply: async () => {
      throw new Error('unexpected');
    },
    exec: async (_name: string, argv: readonly string[]) => {
      if (argv[0] === '/usr/bin/env' && argv[1] === '-0')
        return { exitCode: 0, signal: null, stdout: 'HOME=/root\0HOSTNAME=guest\0', stderr: '' };
      if (argv.at(-1) === '/etc/passwd')
        return { exitCode: 0, signal: null, stdout: 'root:x:0:0:root:/root:/bin/sh\n', stderr: '' };
      if (argv.at(-1) === '/etc/group')
        return { exitCode: 0, signal: null, stdout: 'root:x:0:root\n', stderr: '' };
      if (argv[0] !== '/usr/bin/test' && argv.at(-1) !== '/bin/true') calls.push(argv.at(-1) ?? '');
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    },
  };
  const result = parseTemplate(
    JSON.stringify({
      image: 'image',
      userEnvProbe: 'none',
      onCreateCommand: ['first'],
      updateContentCommand: ['second'],
      postCreateCommand: ['third'],
      postStartCommand: ['fourth'],
    }),
  );
  if (!result.ok) throw new Error(result.error);
  await launchTemplate(driver, result.value, 'pod');
  expect(calls).toEqual(['first', 'second', 'third', 'fourth']);
});

it('reports properties without launch effects as ignored', () => {
  const result = parseTemplate(
    JSON.stringify({ image: 'image', waitFor: 'postCreateCommand', secrets: {}, name: 'example' }),
  );
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.value.ignoredKeys).toEqual(['waitFor', 'secrets', 'name']);
});

it('refuses unknown properties with a reason', () => {
  const result = parseTemplate('{"image":"image","futureProperty":true}');
  expect(result).toEqual({
    ok: false,
    error:
      'Unsupported template key: futureProperty (not a devcontainer property this library recognises)',
  });
});
