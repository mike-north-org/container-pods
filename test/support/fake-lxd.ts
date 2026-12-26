/** An isolated LXD command double for portable driver cases. */
import type { Exec, ExecResult } from '../../src/exec.js';
import { createHash } from 'node:crypto';
import { createLocalExec } from '../../src/exec.js';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Scenario as ConformanceScenario } from './fabricated-conformance.js';

interface Instance {
  name: string;
  type: 'container';
  status: string;
  description: string;
  config: Record<string, string>;
  devices: Record<string, unknown>;
  expanded_devices: Record<string, { type: string; name?: string; path?: string; pool?: string }>;
  volumeId?: string;
  state: { network: { eth0: { addresses: { family: string; address: string; scope: string }[] } } };
}

/** Models only commands exercised by the contract and rejects unexpected argv. */
export class FakeLxd {
  /** Scope all accepted commands to the configured project. */
  constructor(private readonly project = 'default') {}
  /** Architecture reported by the server for alignment decisions. */
  architecture = 'x86_64';
  /** Instance properties exposed to configuration reads. */
  instanceLocation: string | undefined;
  instanceType = 'container';
  memoryEnforcement: string | undefined;
  /** A profile-provided limit to expose when a local override is cleared. */
  profileMemory: string | undefined;
  /** Profile-provided raw LXC configuration, independent of local overrides. */
  profileRawLxc: string | undefined;
  /** Project policy controlling low-level container options. */
  restricted = false;
  /** Allow low-level configuration in an otherwise restricted project. */
  allowLowLevel = false;
  /** Refuse local raw LXC writes when set. */
  rawLxcRefusal: string | undefined;
  /** Live cgroup value and fault controls for host observations. */
  cpuWeight = '100';
  /** Count attempts to invoke the host-side CPU weight helper. */
  cpuWeightWriteAttempts = 0;
  cpuWeightWriteRefusal: string | undefined;
  /** Model init in a nested namespace whose root repeats the payload name. */
  nestedCpuNamespace = false;
  /** Model a static mount shadowing the payload or one of its descendants. */
  cpuMountShadow: string | undefined;
  /** Override effective guest memory independently of stored configuration. */
  memoryObservation: string | undefined;
  /** Refuse memory configuration writes when set. */
  memoryRefusal: string | undefined;
  /** Count configuration writes for unsupported-setting assertions. */
  memoryWrites = 0;
  /** Count every command that can mutate the backend. */
  writes = 0;
  /** Recorded bind devices let template tests inspect exact configuration. */
  readonly templateDisks: {
    name: string;
    device: string;
    source: string;
    path: string;
    readonly: string;
  }[] = [];
  private readonly ephemeral = new Set<string>();
  private readonly deferredEphemeral = new Set<string>();
  /** Simulate an ephemeral instance whose deletion has not completed. */
  deferEphemeralRemoval(name: string): void {
    this.deferredEphemeral.add(name);
  }
  /** Arrange automatic deletion after a forced stop. */
  markEphemeral(name: string): void {
    if (!this.instances.has(name)) throw new Error('Instance not found');
    this.ephemeral.add(name);
  }
  /** Stored provider state without the live cgroup value, for comparing effects independently of driver observations. */
  snapshot(): string {
    return JSON.stringify([[...this.instances.values()], [...this.tunDevices], this.templateDisks]);
  }
  /** Replace an instance with a new incarnation of the same name, status and configuration. */
  replaceIncarnation(name: string): void {
    const instance = this.instances.get(name);
    if (!instance) throw new Error('Instance not found');
    const id = String(this.nextId++);
    this.instances.set(name, {
      ...structuredClone(instance),
      config: { ...instance.config, 'volatile.uuid': id },
      volumeId: id,
    });
  }
  /** Simulate an instance whose provider does not report an identity. */
  omitIdentity(name: string): void {
    const instance = this.instances.get(name);
    if (!instance) throw new Error('Instance not found');
    delete instance.config['volatile.uuid'];
    delete instance.volumeId;
  }
  /** Number of explicit forced stop requests observed. */
  forceStopAttempts = 0;
  private readonly instances = new Map<string, Instance>();
  /** Resource collections are isolated by project where LXD scopes them. */
  private readonly nodeResources = new Map<string, Record<string, unknown>[]>();
  private nextId = 1;
  private readonly tunDevices = new Set<string>();
  private readonly pinnedAddresses = new Set<string>();
  private readonly runtimeMarkers = new Set<string>();
  private observation: ConformanceScenario | undefined;

  /** Execute the host helper against an isolated representation of proc and cgroupfs. */
  private async runWeightHelper(
    script: string,
    weight: string,
    expected: string,
  ): Promise<ExecResult> {
    const root = await mkdtemp(join(tmpdir(), 'fake-lxd-weight-'));
    try {
      const proc = join(root, 'proc');
      const init = join(proc, '1234');
      const hierarchy = join(root, 'hierarchy');
      const payload = this.nestedCpuNamespace
        ? join(hierarchy, expected, 'child', expected)
        : join(hierarchy, expected);
      const fds = join(root, 'fds');
      await mkdir(payload, { recursive: true });
      await mkdir(init, { recursive: true });
      await mkdir(fds);
      await symlink(init, join(fds, '3'));
      await symlink(join(payload, 'cpu.weight'), join(fds, '4'));
      await symlink(join(payload, 'cpu.weight'), join(fds, '5'));
      // Regular files retain trailing bytes on short writes, unlike cgroup controls.
      const initial =
        this.cpuWeight.length > weight.length ? '1'.repeat(weight.length) : this.cpuWeight;
      await writeFile(join(payload, 'cpu.weight'), `${initial}\n`);
      await writeFile(
        join(init, 'cgroup'),
        `0::/${this.nestedCpuNamespace ? `${expected}/child/${expected}` : expected}/init.scope\n`,
      );
      await writeFile(
        join(init, 'mountinfo'),
        `1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n${this.cpuMountShadow === undefined ? '' : `2 1 0:2 / /sys/fs/cgroup/${expected}${this.cpuMountShadow} rw - tmpfs tmpfs rw\n`}`,
      );
      const curl = join(root, 'curl');
      await writeFile(
        curl,
        `#!/bin/sh\nprintf '%s\n' '{"metadata":{"status":"Running","pid":1234}}'\n`,
      );
      await chmod(curl, 0o700);
      const nsenter = join(root, 'nsenter');
      await writeFile(nsenter, '#!/bin/sh\nprintf "0::/init.scope\\n"\n');
      await chmod(nsenter, 0o700);
      if (this.cpuWeightWriteRefusal)
        return { exitCode: 1, signal: null, stdout: '', stderr: this.cpuWeightWriteRefusal };
      const result = await createLocalExec()({
        command: 'sh',
        args: [
          '-c',
          script,
          'cpu-weight',
          proc,
          '1234',
          'socket',
          'http://lxd/state',
          fds,
          weight,
          expected,
          join(init, 'mountinfo'),
          hierarchy,
        ],
        env: {
          PATH: `${root}:${process.env.PATH ?? ''}`,
          FIX_MOUNT: join(init, 'mountinfo'),
          FIX_WEIGHT: join(payload, 'cpu.weight'),
          FIX_FDS: fds,
        },
      });
      this.cpuWeight = (await readFile(join(payload, 'cpu.weight'), 'utf8')).trim();
      if (result.exitCode === 0) this.writes++;
      return result;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  /** Arrange fabricated observations or change the instance state. */
  readonly prepare = (scenario: ConformanceScenario, name: string): void => {
    if (scenario.kind === 'state') {
      const instance = this.instances.get(name);
      if (!instance) throw new Error('Instance not found');
      instance.status = {
        running: 'Running',
        stopped: 'Stopped',
        frozen: 'Frozen',
        other: 'Unknown',
      }[scenario.state];
    } else {
      this.observation = scenario;
    }
  };

  /** Interpret a command as LXD would for the supported contract. */
  readonly exec: Exec = (request) => {
    // Model a synchronous provider response while retaining the existing state transition logic.
    if (
      request.command === 'env' &&
      request.args?.includes('--raw') &&
      request.args.includes('--request')
    ) {
      const args = request.args.filter((arg) => arg !== '--raw');
      const separator = args.indexOf('--');
      if (separator < 0) throw new Error('Missing query separator');
      args.splice(separator, 0, '--wait');
      return this.exec({ ...request, args }).then((response) =>
        response.exitCode === 0 && response.signal === null
          ? { ...response, stdout: JSON.stringify({ type: 'sync', metadata: {} }) }
          : response,
      );
    }
    const ok = (stdout = ''): ExecResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
    const fail = (stderr: string): ExecResult => ({
      exitCode: 1,
      signal: null,
      stdout: '',
      stderr,
    });
    if (request.command === 'printenv') return Promise.resolve(fail('unset'));
    if (request.command === 'curl') {
      const args = request.args ?? [];
      const url = new URL(args[args.length - 1] ?? '');
      if (url.searchParams.get('project') !== this.project) throw new Error('Unexpected project');
      const methodIndex = args.indexOf('--request');
      const method = methodIndex < 0 ? undefined : args[methodIndex + 1];
      if (method === 'PUT' || method === 'DELETE' || method === 'POST') {
        const query = [
          'LXC_ALIASES=1',
          'lxc',
          'query',
          `${url.pathname}${url.search}`,
          '--request',
          method,
        ];
        if (request.stdin !== undefined) query.push('--data', String(request.stdin));
        query.push('--wait');
        return this.exec({ command: 'env', args: query }).then((response) =>
          response.exitCode === 0 && response.signal === null
            ? ok('HTTP/1.1 200 OK\r\n\r\n{"type":"sync"}')
            : {
                ...response,
                exitCode: 22,
                stdout: `HTTP/1.1 400 Bad Request\r\n\r\n${JSON.stringify({ type: 'error', error_code: 400, error: response.stderr })}`,
              },
        );
      }
      if (url.pathname === '/1.0')
        return Promise.resolve(
          ok(
            `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: { auth: 'trusted', auth_user_name: 'user', environment: { server_version: '5.21.11', server_clustered: false, server_name: 'node', server_pid: 42, certificate_fingerprint: 'fp', kernel_architecture: this.architecture } } })}`,
          ),
        );
      if (url.pathname === '/1.0/resources')
        return Promise.resolve(
          ok('HTTP/1.1 200 OK\r\n\r\n{"metadata":{"memory":{"total":8589934592}}}'),
        );
      if (url.pathname === '/1.0/profiles/test-profile')
        return Promise.resolve(
          ok(
            `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: { config: { 'limits.memory': this.profileMemory, 'raw.lxc': this.profileRawLxc } } })}`,
          ),
        );
      const stateMatch = /^\/1\.0\/instances\/([^/]+)\/state$/.exec(url.pathname);
      if (stateMatch) {
        const current = this.instances.get(decodeURIComponent(stateMatch[1] ?? ''));
        if (!current)
          return Promise.resolve({
            ...fail('not found'),
            exitCode: 22,
            stdout: 'HTTP/1.1 404 Not Found\r\n\r\n{}',
          });
        return Promise.resolve(
          ok(
            `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: { status: current.status, pid: current.status === 'Running' ? 1234 : 0, memory: { total: Number(this.memoryObservation ?? current.config['limits.memory'] ?? 8589934592) } } })}`,
          ),
        );
      }
      const match = /^\/1\.0\/instances\/([^/]+)$/.exec(url.pathname);
      if (!match && !args.includes('PATCH')) {
        return this.exec({
          command: 'env',
          args: ['LXC_ALIASES=1', 'lxc', 'query', `${url.pathname}${url.search}`],
        }).then((response) =>
          response.exitCode === 0
            ? ok(
                `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: JSON.parse(response.stdout) as unknown })}`,
              )
            : { ...response, exitCode: 22, stdout: 'HTTP/1.1 404 Not Found\r\n\r\n{}' },
        );
      }
      const instance = match ? this.instances.get(decodeURIComponent(match[1] ?? '')) : undefined;
      if (!instance)
        return Promise.resolve({
          ...fail('not found'),
          exitCode: 22,
          stdout: 'HTTP/1.1 404 Not Found\r\n\r\n{}',
        });
      const etag = `"${createHash('sha256')
        .update(JSON.stringify([instance.config, instance.devices]))
        .digest('hex')}"`;
      if (args.includes('PATCH')) {
        const validator = args.find((arg) => arg.startsWith('If-Match: '));
        if (validator !== undefined && validator !== `If-Match: ${etag}`)
          return Promise.resolve({
            ...fail('conflict'),
            exitCode: 22,
            stdout:
              'HTTP/1.1 412 Precondition Failed\r\n\r\n{"type":"error","error_code":412,"error":"precondition failed"}',
          });
        const data = JSON.parse(String(request.stdin)) as {
          config?: Record<string, string>;
          devices?: Record<string, unknown>;
          description?: string;
        };
        this.writes++;
        if (data.config) {
          if (Object.hasOwn(data.config, 'limits.memory')) this.memoryWrites++;
          const refusal =
            (Object.hasOwn(data.config, 'limits.memory') && this.memoryRefusal) ||
            (Object.hasOwn(data.config, 'raw.lxc') && this.rawLxcRefusal);
          if (refusal)
            return Promise.resolve({
              ...fail(refusal),
              exitCode: 22,
              stdout: `HTTP/1.1 403 Forbidden\r\n\r\n${JSON.stringify({ type: 'error', error_code: 403, error: refusal })}`,
            });
          for (const [key, value] of Object.entries(data.config)) {
            if (value === '') Reflect.deleteProperty(instance.config, key);
            else instance.config[key] = value;
          }
        }
        if (data.devices) {
          instance.devices = data.devices;
          if (Object.hasOwn(data.devices, 'eth0')) this.pinnedAddresses.add(instance.name);
        }
        instance.description = data.description ?? '';
        return Promise.resolve(ok('HTTP/1.1 200 OK\r\n\r\n{"type":"sync"}'));
      }
      const metadata = {
        description: instance.description,
        devices: instance.devices,
        expanded_devices: { ...instance.expanded_devices, ...instance.devices },
        status: instance.status,
        type: this.instanceType,
        config: instance.config,
        location: this.instanceLocation,
        expanded_config: {
          ...(this.profileRawLxc === undefined ? {} : { 'raw.lxc': this.profileRawLxc }),
          ...instance.config,
          ...(this.memoryEnforcement ? { 'limits.memory.enforce': this.memoryEnforcement } : {}),
        },
        profiles:
          this.profileMemory === undefined && this.profileRawLxc === undefined
            ? []
            : ['test-profile'],
      };
      return Promise.resolve(
        ok(`HTTP/1.1 200 OK\r\nETag: ${etag}\r\n\r\n${JSON.stringify({ metadata })}`),
      );
    }
    if (request.command === 'sh' && request.args?.[2] === 'cpu-weight') {
      this.cpuWeightWriteAttempts++;
      return this.runWeightHelper(
        request.args[1] ?? '',
        request.args[8] ?? '',
        request.args[9] ?? '',
      );
    }
    if (request.command !== 'env' || !request.args) throw new Error('Unexpected executable');
    const prefix = [...request.args];
    if (prefix.shift() !== 'LXC_ALIASES=1' || prefix.shift() !== 'lxc')
      throw new Error('Aliases not suppressed');
    if (prefix[0] === 'remote') {
      if (prefix[1] === 'get-default') return Promise.resolve(ok('local\n'));
      if (prefix[1] === 'list')
        return Promise.resolve(ok(JSON.stringify({ local: { Addr: 'unix:///tmp/lxd.socket' } })));
      throw new Error('Unexpected remote command');
    }
    if (prefix[0] === '--project') {
      if (prefix[2] === 'query') throw new Error('Query does not support --project');
      if (prefix.shift() !== '--project' || prefix.shift() !== this.project)
        throw new Error('Unexpected project');
    } else if (prefix[0] !== 'query') {
      throw new Error('Missing project');
    }
    const args = [...prefix];
    if (args[0] === 'query' && args.includes('--')) {
      const separator = args.indexOf('--');
      const path = args[separator + 1];
      if (!path) throw new Error('Missing query path');
      args.splice(0, args.length, 'query', path, ...args.slice(1, separator));
    }
    // A qualified local target addresses the same fixture instance as the default.
    if (args[0] === 'query' && args[1]?.startsWith('local:'))
      args[1] = args[1].slice('local:'.length);
    if (args[0] === 'query' && args[1]) {
      const url = new URL(args[1], 'http://lxd.invalid');
      const collection = url.pathname;
      if (collection === '/1.0/profiles/default' && url.searchParams.get('project'))
        return Promise.resolve(ok(JSON.stringify({ name: 'default', config: {}, devices: {} })));
      if (collection === `/1.0/projects/${this.project}`)
        return Promise.resolve(
          ok(
            JSON.stringify({
              name: this.project,
              config: {
                'features.networks': 'true',
                'features.profiles': 'true',
                restricted: String(this.restricted),
                ...(this.allowLowLevel ? { 'restricted.containers.lowlevel': 'allow' } : {}),
              },
            }),
          ),
        );
      const match = /^\/1\.0\/(projects|storage-pools|networks|profiles)\/([^/]+)$/.exec(
        collection,
      );
      if (match) {
        const kind = match[1];
        const scoped = kind === 'networks' || kind === 'profiles';
        const key = `/1.0/${kind ?? ''}:${scoped ? this.project : ''}`;
        const item = this.nodeResources.get(key)?.find((entry) => entry.name === match[2]);
        if (item)
          return Promise.resolve(
            ok(
              JSON.stringify({
                ...item,
                ...(kind === 'networks'
                  ? { managed: true, status: 'Created' }
                  : kind === 'storage-pools'
                    ? { status: 'Created' }
                    : {}),
              }),
            ),
          );
      }
      if (
        ['/1.0/projects', '/1.0/storage-pools', '/1.0/networks', '/1.0/profiles'].includes(
          collection,
        )
      ) {
        const scoped = collection === '/1.0/networks' || collection === '/1.0/profiles';
        if (scoped && url.searchParams.get('project') !== this.project)
          throw new Error('Unexpected project');
        const key = `${collection}:${scoped ? this.project : ''}`;
        const resources = this.nodeResources.get(key) ?? [];
        if (args.includes('POST')) {
          const item = JSON.parse(args[args.indexOf('--data') + 1] ?? '') as Record<
            string,
            unknown
          >;
          if (resources.some((existing) => existing.name === item.name))
            return Promise.resolve(fail('Already exists'));
          resources.push(item);
          this.nodeResources.set(key, resources);
          this.writes++;
          return Promise.resolve(ok());
        }
        if (url.searchParams.get('recursion') !== '1')
          throw new Error('Expected recursive listing');
        return Promise.resolve(ok(JSON.stringify(resources)));
      }
    }
    if (args[0] === 'query' && args[1]) {
      const suffix = `?project=${encodeURIComponent(this.project)}`;
      if (!args[1].endsWith(suffix)) throw new Error('Unexpected project');
      args[1] = `${args[1].slice(0, -suffix.length)}?project=default`;
    }
    if (args[0] === 'exec') {
      const dash = args.indexOf('--');
      if (dash < 1 || !args[dash + 1]) throw new Error('Missing guest operands');
      const name = (args[dash + 1] as string).replace(/^local:/, '');
      const env = args
        .slice(1, dash)
        .filter((value) => value !== '--force-interactive' && value !== '--force-noninteractive');
      const guest = args.slice(dash + 2);
      args.splice(0, args.length, 'exec', name, ...env, '--', ...guest);
    } else if (args[0] === 'list' && args[3] === '--') {
      const filter = args[4] === 'local:' ? args[5] : args[4];
      if (filter === undefined) throw new Error('Missing list filter');
      args.splice(0, args.length, 'list', filter, '--format', 'json');
    } else if (args[0] === 'stop' && args[1] === '--timeout' && args[3] === '--') {
      args.splice(0, args.length, 'stop', args[4] as string, '--timeout', args[2] as string);
    } else if (args.includes('--')) {
      args.splice(args.indexOf('--'), 1);
    }
    const verb = args[0];
    if (
      verb === 'query'
        ? args.includes('--request')
        : !['list', 'operation', 'exec'].includes(verb ?? '')
    )
      this.writes++;
    if (verb === 'query' && args[1] === '/1.0/resources?project=default' && args.length === 2)
      return Promise.resolve(ok(JSON.stringify({ memory: { total: 8589934592 } })));
    if (
      verb === 'query' &&
      args[1] === '/1.0/profiles/test-profile?project=default' &&
      args.length === 2
    )
      return Promise.resolve(
        ok(
          JSON.stringify({
            config: { 'limits.memory': this.profileMemory, 'raw.lxc': this.profileRawLxc },
          }),
        ),
      );
    if (verb === 'query' && args[1] === '/1.0?project=default' && args.length === 2)
      return Promise.resolve(
        ok(
          JSON.stringify({
            auth: 'trusted',
            auth_user_name: 'user',
            environment: {
              server_clustered: false,
              kernel_architecture: this.architecture,
              server_name: 'node',
              server_pid: 42,
              certificate_fingerprint: 'fp',
            },
          }),
        ),
      );
    if (verb === 'query' && args[1]?.startsWith('/1.0/storage-pools/pool/volumes/container/')) {
      const name = decodeURIComponent(
        args[1].slice('/1.0/storage-pools/pool/volumes/container/'.length).split('?')[0] ?? '',
      );
      const instance = this.instances.get(name);
      if (!instance) return Promise.resolve(fail('not found'));
      return Promise.resolve(
        ok(
          JSON.stringify({
            config: instance.volumeId === undefined ? {} : { 'volatile.uuid': instance.volumeId },
          }),
        ),
      );
    }
    if ((verb === 'launch' || verb === 'init') && args.length === 3) {
      const name = args[2] as string;
      if (this.instances.has(name)) return Promise.resolve(fail('already exists'));
      this.instances.set(name, {
        name,
        type: 'container',
        status: verb === 'launch' ? 'Running' : 'Stopped',
        description: 'existing description',
        config: { 'volatile.uuid': String(this.nextId) },
        volumeId: String(this.nextId++),
        devices: {},
        expanded_devices: {
          root: { type: 'disk', path: '/', pool: 'pool' },
          eth0: { type: 'nic', name: 'eth0' },
        },
        state: {
          network: {
            eth0: { addresses: [{ family: 'inet', address: '203.0.113.7', scope: 'global' }] },
          },
        },
      });
      return Promise.resolve(ok());
    }
    if (verb === 'list') {
      if (this.observation?.kind === 'malformed-inventory') {
        this.observation = undefined;
        return Promise.resolve(ok('{'));
      }
      let entries = [...this.instances.values()];
      if (args.length === 5 && args[2] === '--format' && args[3] === 'json')
        throw new Error('Unexpected list arguments');
      if (args.length === 4 && args[2] === '--format' && args[3] === 'json') {
        entries = entries.filter((entry) => `^${entry.name}$` === args[1]);
      } else if (args.length !== 3 || args[1] !== '--format' || args[2] !== 'json') {
        throw new Error('Unexpected list arguments');
      }
      return Promise.resolve(ok(JSON.stringify(entries)));
    }
    if (verb === 'operation' && args.join(' ') === 'operation list --format=json') {
      const scenario = this.observation;
      this.observation = undefined;
      if (scenario?.kind !== 'operation') throw new Error('Missing operation scenario');
      const name = 'ctr-1';
      const url = `/1.0/${scenario.outcome === 'pending-container' ? 'containers' : 'instances'}/${name}${scenario.outcome === 'pending-sibling' ? '-extra' : scenario.outcome === 'unrelated' ? '-other' : ''}?project=${encodeURIComponent(this.project)}`;
      const operation = {
        status_code: scenario.outcome === 'completed' ? 200 : 103,
        metadata:
          scenario.outcome === 'pending-resources'
            ? {}
            : scenario.outcome === 'pending-original'
              ? { original_entity_url: url }
              : { entity_url: url },
        resources: scenario.outcome === 'pending-resources' ? { instances: [url] } : {},
      };
      return Promise.resolve(ok(JSON.stringify([operation])));
    }
    if (verb === 'query' && typeof args[1] === 'string') {
      const instancePath = /^\/1\.0\/instances\/([^/]+)\?project=default$/.exec(args[1]);
      if (
        instancePath &&
        args[2] === '--request' &&
        args[3] === 'PATCH' &&
        args[4] === '--data' &&
        args[6] === '--wait' &&
        args.length === 7
      ) {
        const instance = this.instances.get(decodeURIComponent(instancePath[1] as string));
        if (!instance) return Promise.resolve(fail('not found'));
        const data = JSON.parse(args[5] as string) as { config: Record<string, string | null> };
        if (Object.keys(data.config).join() === 'raw.lxc') {
          if (this.rawLxcRefusal) return Promise.resolve(fail(this.rawLxcRefusal));
          const value = data.config['raw.lxc'];
          if (value === '' || value === null) delete instance.config['raw.lxc'];
          else if (typeof value === 'string') instance.config['raw.lxc'] = value;
          else throw new Error('Invalid raw LXC value');
          return Promise.resolve(ok());
        }
        if (Object.keys(data.config).every((key) => key.startsWith('environment.'))) {
          for (const [key, value] of Object.entries(data.config)) {
            if (typeof value !== 'string') throw new Error('Invalid environment');
            instance.config[key] = value;
          }
          return Promise.resolve(ok());
        }
        this.memoryWrites++;
        if (this.memoryRefusal) return Promise.resolve(fail(this.memoryRefusal));
        if (Object.keys(data.config).join() !== 'limits.memory')
          throw new Error('Unexpected configuration');
        const value = data.config['limits.memory'];
        if (value === '') delete instance.config['limits.memory'];
        else if (typeof value === 'string') instance.config['limits.memory'] = value;
        else throw new Error('Invalid memory value');
        return Promise.resolve(ok());
      }
      if (instancePath && args.length === 2) {
        const instance = this.instances.get(decodeURIComponent(instancePath[1] as string));
        if (!instance) return Promise.resolve(fail('not found'));
        return Promise.resolve(
          ok(
            JSON.stringify({
              devices: this.pinnedAddresses.has(instance.name) ? instance.expanded_devices : {},
              expanded_devices: instance.expanded_devices,
              status: instance.status,
              type: instance.type,
              config: instance.config,
              expanded_config: {
                ...(this.profileRawLxc === undefined ? {} : { 'raw.lxc': this.profileRawLxc }),
                ...instance.config,
              },
              profiles:
                this.profileMemory === undefined && this.profileRawLxc === undefined
                  ? []
                  : ['test-profile'],
              ephemeral: this.ephemeral.has(instance.name),
            }),
          ),
        );
      }
      if (instancePath && args.slice(2).join(' ') === '--request DELETE --wait') {
        const name = decodeURIComponent(instancePath[1] as string);
        const instance = this.instances.get(name);
        if (!instance) return Promise.resolve(fail('not found'));
        if (instance.status !== 'Stopped') return Promise.resolve(fail('running'));
        this.instances.delete(name);
        this.ephemeral.delete(name);
        this.deferredEphemeral.delete(name);
        this.pinnedAddresses.delete(name);
        this.tunDevices.delete(name);
        this.runtimeMarkers.delete(name);
        return Promise.resolve(ok());
      }
      const match = /^\/1\.0\/instances\/([^/]+)\/state\?project=default$/.exec(args[1]);
      if (!match) throw new Error('Unexpected query');
      const instance = this.instances.get(decodeURIComponent(match[1] as string));
      if (!instance) return Promise.resolve(fail('not found'));
      if (args.length === 2)
        return Promise.resolve(
          ok(
            JSON.stringify({
              status: instance.status,
              pid: instance.status === 'Running' ? 1234 : 0,
              cpu: { usage: 5 },
              memory: {
                usage: 8,
                total: Number(
                  this.memoryObservation ?? instance.config['limits.memory'] ?? 8589934592,
                ),
              },
            }),
          ),
        );
      if (args.slice(2).join(' ') === '--request PUT --data {"action":"unfreeze"} --wait') {
        instance.status = 'Running';
        return Promise.resolve(ok());
      }
      if (
        args[2] !== '--request' ||
        args[3] !== 'PUT' ||
        args[4] !== '--data' ||
        args[6] !== '--wait' ||
        args.length !== 7
      )
        throw new Error('Unexpected query arguments');
      const data: unknown = JSON.parse(args[5] ?? '');
      if (
        typeof data === 'object' &&
        data !== null &&
        'action' in data &&
        data.action === 'restart'
      ) {
        this.runtimeMarkers.delete(instance.name);
        instance.status = 'Running';
        return Promise.resolve(ok());
      }
      if (
        typeof data === 'object' &&
        data !== null &&
        'action' in data &&
        data.action === 'freeze'
      ) {
        if (instance.status !== 'Running') return Promise.resolve(fail('invalid state'));
        instance.status = 'Frozen';
        return Promise.resolve(ok());
      }
      if (
        typeof data === 'object' &&
        data !== null &&
        'action' in data &&
        (data.action === 'start' || data.action === 'unfreeze')
      ) {
        if (
          (data.action === 'start' && instance.status !== 'Stopped') ||
          (data.action === 'unfreeze' && instance.status !== 'Frozen')
        )
          return Promise.resolve(fail('invalid state'));
        instance.status = 'Running';
        return Promise.resolve(ok());
      }
      if (
        typeof data !== 'object' ||
        data === null ||
        !('action' in data) ||
        data.action !== 'stop' ||
        !('force' in data) ||
        typeof data.force !== 'boolean'
      )
        throw new Error('Invalid stop request');
      if (data.force) this.forceStopAttempts += 1;
      if (this.observation?.kind === 'graceful-stop-fails') {
        this.observation = undefined;
        if (data.force) throw new Error('Graceful stop must not force');
        return Promise.resolve(fail('stop timed out'));
      }
      if (
        !data.force &&
        (!('timeout' in data) || typeof data.timeout !== 'number' || data.timeout <= 0)
      )
        throw new Error('Missing stop timeout');
      instance.status = 'Stopped';
      if (
        data.force &&
        this.ephemeral.has(instance.name) &&
        !this.deferredEphemeral.has(instance.name)
      ) {
        this.instances.delete(instance.name);
        this.ephemeral.delete(instance.name);
        this.deferredEphemeral.delete(instance.name);
      }
      return Promise.resolve(ok());
    }
    if (verb === 'config' && args[1] === 'set' && args.length >= 4) {
      const instance = this.instances.get(args[2] as string);
      if (!instance) return Promise.resolve(fail('not found'));
      for (const pair of args.slice(3)) {
        const index = pair.indexOf('=');
        if (index < 1) throw new Error('Invalid config argument');
        instance.config[pair.slice(0, index)] = pair.slice(index + 1);
      }
      return Promise.resolve(ok());
    }
    if (verb === 'config' && args[1] === 'device') {
      const name = args[3];
      if (!name || !this.instances.has(name)) return Promise.resolve(fail('not found'));
      if (args[2] === 'add' && args[5] === 'disk' && args.length === 9) {
        const device = args[4];
        const source = args[6];
        const path = args[7];
        const readonly = args[8];
        if (
          !device ||
          !source?.startsWith('source=') ||
          !path?.startsWith('path=') ||
          !readonly?.startsWith('readonly=')
        )
          throw new Error('Invalid disk');
        this.templateDisks.push({
          name,
          device,
          source: source.slice(7),
          path: path.slice(5),
          readonly: readonly.slice(9),
        });
        return Promise.resolve(ok());
      }
      if (args.join(' ') === `config device override ${name} eth0 ipv4.address=203.0.113.7`) {
        if (this.pinnedAddresses.has(name)) return Promise.resolve(fail('already local'));
        this.pinnedAddresses.add(name);
        return Promise.resolve(ok());
      }
      if (args.join(' ') === `config device set ${name} eth0 ipv4.address=203.0.113.7`) {
        if (!this.pinnedAddresses.has(name)) return Promise.resolve(fail('not local'));
        return Promise.resolve(ok());
      }
      if (
        args.join(' ') ===
        `config device add ${name} tun unix-char source=/dev/net/tun path=/dev/net/tun`
      ) {
        this.tunDevices.add(name);
        return Promise.resolve(ok());
      }
      if (args.join(' ') === `config device list ${name}`)
        return Promise.resolve(ok(this.tunDevices.has(name) ? 'eth0\ntun\n' : 'eth0\n'));
      if (args.join(' ') === `config device get ${name} eth0 ipv4.address`)
        return Promise.resolve(ok(this.pinnedAddresses.has(name) ? '203.0.113.7\n' : '\n'));
      throw new Error('Unexpected device command');
    }
    if (verb === 'exec' && args[1] && this.instances.has(args[1])) {
      const delimiter = args.indexOf('--');
      if (delimiter < 2) throw new Error('Missing guest command');
      const env: Record<string, string> = {};
      for (let i = 2; i < delimiter; i += 2) {
        const pair = args[i + 1];
        if (args[i] === '--cwd' && pair !== undefined) continue;
        if (args[i] !== '--env' || pair === undefined || !pair.includes('='))
          throw new Error('Invalid guest environment');
        const index = pair.indexOf('=');
        env[pair.slice(0, index)] = pair.slice(index + 1);
      }
      let guest = args.slice(delimiter + 1);
      if (guest[0] === '/usr/bin/test') return Promise.resolve(ok(''));
      if (guest.join(' ') === '/usr/bin/env -0')
        return Promise.resolve(ok('HOME=/root\0PATH=/usr/bin:/bin\0HOSTNAME=guest\0'));
      if (guest.at(-1) === '/etc/passwd')
        return Promise.resolve(ok('root:x:0:0:root:/root:/bin/sh\n'));
      if (guest.at(-1) === '/etc/group') return Promise.resolve(ok('root:x:0:root\n'));
      if (guest.includes('/usr/bin/setpriv')) {
        const setpriv = guest.indexOf('/usr/bin/setpriv');
        const switchEnd = guest.indexOf('--', setpriv);
        guest = guest.slice(guest.indexOf('--', switchEnd + 1) + 1);
        while (guest[0]?.includes('=')) guest.shift();
        if (guest.join(' ') === '/bin/true') return Promise.resolve(ok());
        const probe = guest
          .at(-1)
          ?.match(/echo -n ([a-zA-Z0-9-]+); \/bin\/cat \/proc\/self\/environ; echo -n \1$/);
        if (probe?.[1])
          return Promise.resolve(ok(`${probe[1]}HOME=/root\0PATH=/usr/bin:/bin\0${probe[1]}`));
      }
      if (guest.join(' ') === 'cat /sys/fs/cgroup/cpu.weight')
        return Promise.resolve(ok(`${this.cpuWeight}\n`));
      if (guest.join(' ') === 'cat /sys/fs/cgroup/memory.max') {
        const instance = this.instances.get(args[1]);
        return Promise.resolve(
          ok(`${this.memoryObservation ?? instance?.config['limits.memory'] ?? 'max'}\n`),
        );
      }
      if (guest.join(' ') === 'id -u') return Promise.resolve(ok('0\n'));
      if (guest.join(' ') === 'touch /run/container-pods-marker') {
        this.runtimeMarkers.add(args[1]);
        return Promise.resolve(ok());
      }
      if (guest.join(' ') === 'test -e /run/container-pods-marker') {
        return Promise.resolve(this.runtimeMarkers.has(args[1]) ? ok() : { ...ok(), exitCode: 1 });
      }
      if (guest.join(' ') === 'test -c /dev/net/tun')
        return Promise.resolve(this.tunDevices.has(args[1]) ? ok() : fail('missing device'));
      if (guest.join(' ') === 'cat')
        return Promise.resolve(ok(typeof request.stdin === 'string' ? request.stdin : ''));
      if (guest.join(' ') === 'sh -c exit 7' || guest.join(' ') === '/bin/sh -c exit 7')
        return Promise.resolve({ ...ok(), exitCode: 7 });
      if (guest.join(' ') === 'sh -c printf %s "$EXAMPLE_LABEL"')
        return Promise.resolve(ok(env['EXAMPLE_LABEL'] ?? ''));
      throw new Error('Unexpected guest command');
    }
    if (['start', 'stop', 'restart', 'pause', 'delete'].includes(verb ?? '')) {
      const force = args[1] === '--force';
      if (verb === 'stop' && force) this.forceStopAttempts += 1;
      const name = args[force ? 2 : 1];
      const instance = name === undefined ? undefined : this.instances.get(name);
      if (!instance) return Promise.resolve(fail('not found'));
      if (verb === 'stop' && this.observation?.kind === 'graceful-stop-fails') {
        this.observation = undefined;
        if (force) throw new Error('Graceful stop must not force');
        return Promise.resolve(fail('stop timed out'));
      }
      if (
        verb === 'stop' &&
        !force &&
        (args.length !== 4 || args[2] !== '--timeout' || !/^[1-9][0-9]*$/.test(args[3] ?? ''))
      )
        throw new Error('Invalid stop arguments');
      if (verb !== 'stop' && args.length !== (force ? 3 : 2))
        throw new Error('Invalid lifecycle arguments');
      if (verb === 'delete') {
        if (!force && instance.status !== 'Stopped') return Promise.resolve(fail('running'));
        this.instances.delete(instance.name);
        this.ephemeral.delete(instance.name);
        this.deferredEphemeral.delete(instance.name);
        this.runtimeMarkers.delete(instance.name);
        this.pinnedAddresses.delete(instance.name);
        this.tunDevices.delete(instance.name);
      } else if (verb === 'start') {
        if (instance.status !== 'Stopped' && instance.status !== 'Frozen')
          return Promise.resolve(fail('already running'));
        instance.status = 'Running';
      } else if (verb === 'stop') instance.status = 'Stopped';
      else if (verb === 'pause') {
        if (instance.status !== 'Running') return Promise.resolve(fail('not running'));
        instance.status = 'Frozen';
      } else {
        instance.status = 'Running';
        if (verb === 'restart') this.runtimeMarkers.delete(instance.name);
        if (verb === 'restart' && !this.pinnedAddresses.has(instance.name)) {
          instance.state.network.eth0.addresses[0] = {
            family: 'inet',
            address: '203.0.113.8',
            scope: 'global',
          };
        }
      }
      return Promise.resolve(ok());
    }
    throw new Error(`Unexpected lxc arguments: ${args.join(' ')}`);
  };
}
