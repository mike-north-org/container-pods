/** Explicit two-pass build admission, independent of publication and its start fence. */
import { types } from 'node:util';
import { posix } from 'node:path';
import { dockerMutation } from './mutation.js';
import { dispatch, option, nodePath } from './transport.js';
import { bindScope, DockerUnsupportedError, type Scope } from './scope.js';
import { isDockerTemplate, builtTemplate, type DockerTemplatePlan } from './template.js';
import { observeInput, preEffectRefusal, structuredRefusal } from '../invocation-boundary.js';
import { markLibraryError } from '../error-ownership.js';

/** Authority to read a stable dedicated tree, then decide on its exact executable snapshot.
 * @beta */
export interface DockerBuildOptions {
  /** Absolute node directory containing the template. No config file is read. */
  readonly configDirectory: string;
  /** Exact absolute selected context. Protect this tree and its ancestors from concurrent writers. */
  readonly contextDirectory: string;
  /** Positive total file content budget up to 64 MiB. */
  readonly maxBytes: number;
  /** Positive entry count including directories, at most 16384. */
  readonly maxMembers: number;
  /** Decide once after staging. A grant covers all transitive inputs including external
   * frontends, remote sources, mutable tags and inherited ONBUILD instructions. */
  readonly authorize: (snapshot: {
    /** Verified daemon identity. */ readonly daemonId: string;
    /** Engine release advertising BuildKit. */ readonly version: string;
    /** SHA-256 of the exact tar bytes. */ readonly digest: string;
    /** Context-relative Dockerfile. */ readonly dockerfile: string;
    /** Dedicated directory granted for this request. */ readonly contextDirectory: string;
  }) =>
    | false
    | {
        /** Assert a direct local Engine. */ readonly local: true;
        /** Assert exclusive management. */ readonly exclusive: true;
        /** All prior ambiguous operations have settled. */ readonly quiescent: true;
        /** Permit builder networking. */ readonly network: true;
        /** Approve all executable dependencies of this snapshot. */ readonly dependencies: true;
      };
}

function refuse(): never {
  throw markLibraryError(new DockerUnsupportedError());
}
function digest(value: unknown): string {
  if (typeof value !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(value))
    throw Error('Invalid Docker build digest');
  return value;
}

/** Never manufacture an image plan from a tag, progress text or an incomplete response. @internal */
export function dockerBuild(input: Scope) {
  const { connection, base } = bindScope(input);
  return dockerMutation(
    'docker.buildTemplate',
    async (_boundary, plan: DockerTemplatePlan, options: DockerBuildOptions) => {
      if (!isDockerTemplate(plan) || plan.source.kind !== 'build') return refuse();
      const { dockerfile: file, context } = plan.source;
      const config = nodePath(options, 'configDirectory'),
        root = nodePath(options, 'contextDirectory');
      const dockerfile = posix.relative(context === '.' ? '/' : '/' + context, '/' + file);
      const maxBytes = option(options, 'maxBytes'),
        maxMembers = option(options, 'maxMembers'),
        authorize = option(options, 'authorize');
      if (
        !base.dockerd ||
        [context, file, dockerfile].some((path) => path.split('/').includes('..')) ||
        posix.join(config, context) !== root ||
        !dockerfile ||
        typeof authorize !== 'function' ||
        typeof maxBytes !== 'number' ||
        !Number.isSafeInteger(maxBytes) ||
        maxBytes < 1 ||
        maxBytes > 64 * 1024 * 1024 ||
        typeof maxMembers !== 'number' ||
        !Number.isSafeInteger(maxMembers) ||
        maxMembers < 1 ||
        maxMembers > 16384
      )
        return refuse();
      const build = { root, dockerfile, maxBytes, maxMembers };
      const preview = await dispatch(connection, { ...base, action: 'build-preview', build });
      if (preview === 'unsupported') return refuse();
      const version = option(preview, 'version'),
        hash = digest(option(preview, 'digest'));
      if (typeof version !== 'string' || !version || option(preview, 'daemonId') !== base.daemonId)
        return refuse();
      const grant = observeInput(() =>
        (authorize as DockerBuildOptions['authorize'])(
          Object.freeze({
            daemonId: base.daemonId,
            version,
            digest: hash,
            dockerfile,
            contextDirectory: root,
          }),
        ),
      );
      if (
        !grant ||
        typeof grant !== 'object' ||
        types.isProxy(grant) ||
        !['local', 'exclusive', 'quiescent', 'network', 'dependencies'].every(
          (key) => Object.getOwnPropertyDescriptor(grant, key)?.value === true,
        )
      )
        return refuse();
      const result = await dispatch(connection, {
        ...base,
        action: 'build',
        build: { ...build, digest: hash, version },
      });
      if (result === 'unsupported')
        throw preEffectRefusal(markLibraryError(new DockerUnsupportedError()));
      if (result === 'failed') throw structuredRefusal(Error('Docker build failed'));
      if (option(result, 'digest') !== hash) throw Error('Docker build snapshot changed');
      return builtTemplate(plan, digest(option(result, 'image')));
    },
  );
}
