/** @see https://github.com/moby/moby/blob/docker-v29.10.1/daemon/internal/builder-next/builder.go
 * @see https://docs.python.org/3/library/tarfile.html
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { it, expect } from 'vitest';
import { buildFunctions, buildSource } from '../../src/docker/build-source.js';
import { DockerUnsupportedError } from '../../src/docker/scope.js';
import { dockerBuild } from '../../src/docker/build.js';
import { isDockerTemplate, parseDockerTemplate } from '../../src/docker/template.js';

it('documents the two limits outside the approved file snapshot', () => {
  const docs = readFileSync('docs/docker-driver.md', 'utf8');
  expect(docs).toContain('/etc/resolv.conf');
  expect(docs).toContain('procfs and sysfs');
  expect(docs).toContain('64 MiB including the enclosing archive and HTTP framing');
});

it('requires one BuildKit digest and parses errors even after success', () => {
  const result = spawnSync(
    'python3',
    [
      '-I',
      '-S',
      '-c',
      `
import json
def require(ok):
    if not ok: raise ValueError()
def decode(data): return json.loads(data)
` +
        buildFunctions +
        `
digest='sha256:'+'a'*64
ok=json.dumps(dict(id='moby.image.id',aux=dict(ID=digest))).encode()+bytes([10])
assert proof(ok)==digest
for fault in [b'{"error":"private"}',b'{"errorDetail":{"message":"private"}}']:
    assert proof(ok+fault+bytes([10])) is None
for raw in [ok+ok,ok[:-1],ok.replace(b'moby.image.id',b'classic'),ok+b'{',ok.replace(b'sha256',b'sha512')]:
    try: proof(raw)
    except ValueError: continue
    raise AssertionError(raw)
`,
    ],
    { encoding: 'utf8' },
  );
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
});

it('rejects escaping paths and forged plans before dispatch', async () => {
  let calls = 0;
  const build = dockerBuild({
    socket: '/socket',
    python: '/python',
    daemonId: 'fixture',
    namespace: 'test',
    stateDirectory: '/state',
    dockerd: '/dockerd',
    timeoutMs: 5000,
    exec: () => {
      calls++;
      return Promise.reject(Error());
    },
  });
  const plan = parseDockerTemplate('{"dockerFile":"../Dockerfile","context":".."}');
  if (!plan.ok) throw Error('fixture');
  const modern = parseDockerTemplate('{"build":{"dockerfile":"../Dockerfile","context":".."}}');
  if (!modern.ok) throw Error('fixture');
  let grants = 0;
  for (const p of [plan.value, modern.value, { ...plan.value }])
    await expect(
      build(p, {
        configDirectory: '/project/config',
        contextDirectory: '/project',
        maxBytes: 100,
        maxMembers: 2,
        authorize: () => {
          grants++;
          return false;
        },
      }),
    ).rejects.toMatchObject({ outcome: 'not-applied' });
  expect(calls).toBe(0);
  expect(grants).toBe(0);
});

it('compiles the exact build helper without contacting a node', () => {
  const compiled = spawnSync(
    'python3',
    ['-I', '-S', '-c', 'import sys; compile(sys.stdin.read(), "<build>", "exec")'],
    { input: buildSource, encoding: 'utf8' },
  );
  expect(compiled.stderr).toBe('');
  expect(compiled.status).toBe(0);
});
it.each(['approve', 'no dependencies', 'wrong digest', 'failed'])(
  'binds both passes to the grant: %s',
  async (scenario) => {
    const digest = 'sha256:' + 'b'.repeat(64),
      image = 'sha256:' + 'a'.repeat(64);
    const trace: unknown[] = [];
    const build = dockerBuild({
      socket: '/socket',
      python: '/python',
      daemonId: 'fixture',
      namespace: 'test',
      stateDirectory: '/state',
      dockerd: '/dockerd',
      timeoutMs: 5000,
      exec: (req) => {
        const frame = JSON.parse(
          Buffer.from(req.stdin ?? '')
            .subarray(4)
            .toString(),
        ) as { action: string; build: unknown };
        trace.push([frame.action, frame.build]);
        const result =
          frame.action === 'build-preview'
            ? { daemonId: 'fixture', version: '29.10.1', digest }
            : scenario === 'failed'
              ? 'failed'
              : { digest: scenario === 'wrong digest' ? image : digest, image };
        const data = Buffer.from(JSON.stringify({ protocol: 1, result }));
        const head = Buffer.alloc(4);
        head.writeUInt32BE(data.length);
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: '',
          stderr: '',
          stdoutBytes: Buffer.concat([head, data]),
        });
      },
    });
    const plan = parseDockerTemplate('{"dockerFile":"tree/Recipe","postCreateCommand":"true"}');
    if (!plan.ok) throw Error('fixture');
    const call = build(plan.value, {
      configDirectory: '/project',
      contextDirectory: '/project/tree',
      maxBytes: 100,
      maxMembers: 2,
      authorize: (snapshot) => {
        trace.push(snapshot);
        return {
          local: true,
          exclusive: true,
          quiescent: true,
          dependencies: (scenario !== 'no dependencies') as true,
        };
      },
    });
    const spec = { root: '/project/tree', maxBytes: 100, maxMembers: 2, dockerfile: 'Recipe' };
    if (scenario === 'approve') {
      const resolved = await call;
      expect(isDockerTemplate(resolved)).toBe(true);
      expect(Object.isFrozen(resolved.source)).toBe(true);
      expect(resolved.source).toEqual({ kind: 'image', image });
      expect(resolved.hooks).toBe(plan.value.hooks);
    } else {
      if (scenario === 'no dependencies')
        await expect(call).rejects.toBeInstanceOf(DockerUnsupportedError);
      if (scenario === 'failed')
        await expect(call).rejects.toMatchObject({
          cause: expect.objectContaining({ message: 'Docker build failed' }) as unknown,
        });
      await expect(call).rejects.toMatchObject({
        outcome: scenario === 'no dependencies' ? 'not-applied' : 'indeterminate',
      });
    }
    expect(trace).toEqual([
      ['build-preview', spec],
      {
        daemonId: 'fixture',
        version: '29.10.1',
        digest,
        contextDirectory: spec.root,
        dockerfile: 'Recipe',
      },
      ...(scenario === 'no dependencies'
        ? []
        : [['build', { ...spec, digest, version: '29.10.1' }]]),
    ]);
  },
);
it('drains progress while a bounded socket is still receiving the context', () => {
  const check = spawnSync(
    'python3',
    [
      '-I',
      '-S',
      '-c',
      `
import socket, threading
def require(value):
    if not value: raise ValueError()
` +
        buildFunctions +
        `
left,right=socket.socketpair()
left.settimeout(3)
right.settimeout(3)
data=b'z'*2097152
def server():
    right.sendall(data)
    with right.makefile('rb') as stream:
        require(stream.read(len(data))==data)
    right.sendall(b'ok')
worker=threading.Thread(target=server)
worker.start()
def response(stream,progress):
    require(progress)
    return stream.read(len(data)+2)
with left.makefile('rb') as stream:
    require(upload(left,stream,data)==data+b'ok')
worker.join()
`,
    ],
    { encoding: 'utf8', timeout: 7000 },
  );
  expect(check.stderr).toBe('');
  expect(check.status).toBe(0);
});
it('admits only a closed offline graph, including inherited effects', () => {
  const result = spawnSync(
    'python3',
    [
      '-I',
      '-S',
      '-c',
      `
def require(ok):
    if not ok: raise ValueError()
` +
        buildFunctions +
        String.raw`
base='sha256:'+'1'*64
for bad in ['FROM foo:tag','FROM scratch\nCOPY --from=repo:tag /a /b','# syntax=remote\nFROM scratch','FROM scratch\nRUN --mount=type=cache,target=/x true','FROM scratch\nRUN --network=host true','FROM scratch\nADD https://example.invalid/x /x','FROM scratch\nVOLUME /data','FROM scratch\nLABEL $KEY=x','FROM scratch\nLABEL devcontainer.metadata=[]','FROM scratch\nONBUILD RUN true','FROM scratch\nRUN <<EOF']:
    try: offline(bad.encode(),{},'amd64')
    except ValueError: continue
    raise AssertionError(bad)
for config in [dict(OnBuild=['RUN --mount=type=cache,target=/cache true']),dict(Labels={'devcontainer.metadata':'[]'}),dict(Volumes={'/data':{}})]:
    def read_engine(path): return dict(Id=base,Config=config,Os='linux',Architecture='amd64')
    try: offline(('FROM '+base).encode(),{},'amd64')
    except ValueError: continue
    raise AssertionError(config)
def local_image(ident):
    require(ident==base)
    return b'layer','linux/amd64'
files={}
recipe,target=offline(('FROM '+base+'\nCOPY --from='+base+' /data /copy\nRUN true').encode(),files,'amd64')
assert target=='linux/amd64'
try: offline(('FROM '+base).encode(),{},'arm64')
except ValueError: pass
else: raise AssertionError('foreign base')
assert base.encode() not in recipe and b'FROM scratch' in recipe and b'COPY --from=0' in recipe
assert list(files.values())==[b'layer']
`,
    ],
    { encoding: 'utf8' },
  );
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
});
it('stages the verified uncompressed diff only and refuses digest drift', () => {
  const check = spawnSync(
    'python3',
    [
      '-I',
      '-S',
      '-c',
      `
import json,gzip
def require(value):
    if not value: raise ValueError()
def decode(data,array=False):return json.loads(data)
` +
        buildFunctions +
        `
def pack(files):
    sink=io.BytesIO()
    with tarfile.open(fileobj=sink,mode='w') as archive:
        for key,content in files.items():
            entry=tarfile.TarInfo(key)
            entry.size=len(content)
            archive.addfile(entry,io.BytesIO(content))
    return sink.getvalue()
ident='sha256:'+'b'*64
layer=pack({'data':b'hello'})
archive=pack({'manifest.json':b'[{"Layers":["blob"]}]','blob':gzip.compress(layer)})
diff='sha256:'+hashlib.sha256(layer).hexdigest()
def read_engine(path):
    if path.endswith(b'/get'): return archive
    return dict(Id=ident,Os='linux',Architecture='arm',Variant='v7',Config={},RootFS=dict(Layers=[diff]))
assert local_image(ident)==(layer,'linux/arm/v7')
# https://github.com/moby/moby/blob/docker-v29.10.1/vendor/github.com/containerd/platforms/database.go
for arch,variant,expected in [('amd64','v1','amd64'),('x86_64','v2','amd64/v2'),('arm64','v8.0','arm64'),('aarch64','9','arm64/v9'),('arm','','arm/v7')]:
    assert image_platform(dict(Os='linux',Architecture=arch,Variant=variant))=='linux/'+expected
def read_engine(path):
    if path.endswith(b'/get'): return archive
    return dict(Id=ident,Os='linux',Architecture='amd64',Variant='v1',Config={},RootFS=dict(Layers=[diff]))
_,target=offline(('FROM '+ident).encode(),{},'amd64')
assert target==image_platform(dict(Os='linux',Architecture='amd64'))=='linux/amd64'
assert target!=image_platform(dict(Os='linux',Architecture='amd64',Variant='v2'))
diff=ident
try: local_image(ident)
except ValueError: pass
else: raise AssertionError('digest')
`,
    ],
    { encoding: 'utf8' },
  );
  expect(check.stderr).toBe('');
  expect(check.status).toBe(0);
});
