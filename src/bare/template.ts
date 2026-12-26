/** Bare-host devcontainer planning. Parsing never contacts a node or reads a path. */
import type { TemplateCommand } from '../template.js';
import { parseRemoteOptions, type UserEnvProbe } from '../template-probe.js';
import type { ParsedApplyRequest, ParseResult } from '../settings.js';
import {
  ignoredKeys,
  object,
  parseForwardPorts,
  parseHooks,
  rejectSubstitutions,
  templateHooks,
  templateInput,
  templateSettings,
} from '../template-syntax.js';

/**
 * Frozen bare launch intent. The starting folder is deliberately absent: the
 * caller supplies it at launch, so a template cannot select a host path.
 * @beta
 */
export interface BareTemplatePlan {
  /** Account the template expects. Launch verifies it and never switches users. */
  readonly remoteUser?: string;
  /** Environment added to lifecycle commands after the shell probe. */
  readonly remoteEnv: Readonly<Record<string, string>>;
  /** Declared probe mode. Absent when the template leaves the choice to the caller. */
  readonly userEnvProbe?: UserEnvProbe;
  /** Loopback ports. The pod shares the node's network, so nothing is configured or reserved. */
  readonly forwardPorts: readonly number[];
  /** Nonempty stages. Named commands within a stage are parallel. */
  readonly hooks: Readonly<
    Partial<
      Record<
        | 'onCreateCommand'
        | 'updateContentCommand'
        | 'postCreateCommand'
        | 'postStartCommand'
        | 'postAttachCommand',
        TemplateCommand
      >
    >
  >;
  /** Parser-owned settings applied before admission opens. */
  readonly settings?: ParsedApplyRequest;
  /** Accepted keys without a launch effect. Customizations for other tools are qualified by name. */
  readonly ignoredKeys: readonly string[];
}

const plans = new WeakSet<BareTemplatePlan>();

/** A copy cannot attest that its commands and settings passed validation. @internal */
export function isBareTemplate(value: unknown): value is BareTemplatePlan {
  return typeof value === 'object' && value !== null && plans.has(value as BareTemplatePlan);
}

const folder = 'a bare pod starts from the folder supplied by the caller';
const container = 'a bare pod has no container';
const refusals: ReadonlyMap<string, string> = new Map([
  ['image', folder],
  ['build', folder],
  ['dockerFile', folder],
  ['context', folder],
  ['dockerComposeFile', folder],
  ['service', folder],
  ['runServices', folder],
  ['features', 'features would install software on the host'],
  ['overrideFeatureInstallOrder', 'features would install software on the host'],
  ['containerEnv', 'a bare pod has no pod-wide environment; use remoteEnv for lifecycle commands'],
  ['containerUser', 'commands always run as the host user; use remoteUser to require an account'],
  ['mounts', 'a bare pod has no mount namespace'],
  ['workspaceMount', 'the workspace is a copy of the folder supplied by the caller'],
  ['workspaceFolder', 'the driver chooses the workspace path'],
  ['initializeCommand', 'commands outside the pod are not executed'],
  ['appPort', 'ports are not published; use forwardPorts'],
  ['runArgs', container],
  ['overrideCommand', container],
  ['init', container],
  ['privileged', container],
  ['capAdd', container],
  ['securityOpt', container],
  ['hostRequirements', 'node requirements are not verified'],
]);
const active: readonly string[] = [
  'remoteUser',
  'remoteEnv',
  'userEnvProbe',
  'forwardPorts',
  ...templateHooks,
];

/**
 * Plan a bare pod from devcontainer JSONC without contacting a node.
 * Keys that change the environment are honoured exactly or refused with a
 * reason. Unknown top-level keys are refused.
 * @beta
 */
export function parseBareTemplate(json: string): ParseResult<BareTemplatePlan> {
  try {
    const input = templateInput(json);
    const ignored: string[] = [];
    let settings: ParsedApplyRequest | undefined;
    for (const [key, value] of Object.entries(input)) {
      if (active.includes(key)) rejectSubstitutions(value, key);
      else if (ignoredKeys.includes(key)) ignored.push(key);
      else if (key === 'updateRemoteUserUID') {
        // Commands already run as the host user, so there is no second UID to align.
        if (typeof value !== 'boolean')
          throw new TypeError('Invalid updateRemoteUserUID: expected a boolean');
        ignored.push(key);
      } else if (key === 'customizations') {
        const tools = object(value, key);
        for (const name of Object.keys(tools))
          if (name !== 'container-pods') ignored.push(`customizations.${name}`);
        if (Object.hasOwn(tools, 'container-pods')) settings = templateSettings(tools);
      } else
        throw new TypeError(
          `Unsupported template key: ${key} (${refusals.get(key) ?? 'not a devcontainer property this library recognises'})`,
        );
    }
    const remote = parseRemoteOptions(input);
    const plan: BareTemplatePlan = Object.freeze({
      ...(remote.remoteUser === undefined ? {} : { remoteUser: remote.remoteUser }),
      remoteEnv: remote.remoteEnv ?? Object.freeze({}),
      ...(Object.hasOwn(input, 'userEnvProbe') ? { userEnvProbe: remote.userEnvProbe } : {}),
      forwardPorts: Object.hasOwn(input, 'forwardPorts')
        ? parseForwardPorts(input.forwardPorts)
        : Object.freeze([]),
      hooks: parseHooks(input, (program) => {
        if (program.startsWith('-')) throw new TypeError('argv[0] starts with a hyphen');
      }),
      ...(settings ? { settings } : {}),
      ignoredKeys: Object.freeze(ignored),
    });
    plans.add(plan);
    return { ok: true, value: plan };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Invalid bare template' };
  }
}
