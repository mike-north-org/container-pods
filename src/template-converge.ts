/** Verify an existing LXD guest against a template before applying explicitly requested changes. */
import { randomUUID } from 'node:crypto';
import type { LxdDriver } from './lxd-driver.js';
import { providerDiagnosticText, isMutationError, type MutationOutcome } from './mutation-error.js';
import {
  bindTemplateUser,
  executeGuestUpdate,
  guestIdentityBlocker,
  guestObservationFailure,
  observeGuest,
  openGuestUpdate,
  planGuestUpdate,
  probeGuestUpdate,
  skippedGuestUpdate,
  usesTemplateUser,
  type GuestRunIdentity,
  type GuestUpdateBlocker,
  type GuestUpdateOptions,
  type GuestUpdateOutcome,
} from './guest-update.js';
import {
  configuredEnvironment,
  configRecord,
  diskDefinition,
  portDevice,
  proxyDefinition,
} from './lxd/template-config.js';
import { isApplyResultForRequest, type ParsedApplyResult } from './settings.js';
import { templateDeclarations, templateHooks, type ParsedTemplate } from './template.js';
import {
  mergeGuestEnvironment,
  observeGuestEnvironment,
  parseRemoteOptions,
  probeGuestEnvironment,
  resolveGuestAccount,
  resolveGuestGroups,
  verifyGuestCredentials,
  type UserEnvProbe,
} from './template-probe.js';

/**
 * A live template plan for one exact running instance. The caller serializes other writers.
 * Template-user steps share one preflight snapshot of credentials and environment,
 * including steps inside locked batches. Use separate calls to observe account changes made by a plan.
 * @public
 */
export interface ConvergeTemplateOptions extends GuestUpdateOptions<
  GuestRunIdentity | 'template-user'
> {
  /** Full LXD image fingerprint resolved by the caller for the template's image declaration. */
  readonly expectedImageFingerprint: string;
  /** Supplies the account or probe mode when a template-user run needs an omitted declaration. */
  readonly templateExecution?: {
    /** Account to use when the template omits one. */
    readonly userWhenOmitted: string;
    /** Probe mode to use when the template omits one. */
    readonly probeWhenOmitted: UserEnvProbe;
  };
}

/** Launch-time configuration keys that can be compared on the running instance. @public */
export type TemplateConfiguredKey = 'containerEnv' | 'mounts' | 'forwardPorts';

/** Evidence that prevented convergence from applying settings or dispatching the guest plan. @public */
export type ConvergeBlocker =
  | GuestUpdateBlocker
  | {
      /** Category of change or observation preventing convergence. */
      readonly kind: 'requires-recreate' | 'requires-offline-change' | 'unverified';
      /** Template declaration whose state prevented convergence. */
      readonly key: 'image' | TemplateConfiguredKey;
      /** Explanation of the blocking observation. */
      readonly reason: string;
    };

/** Preflight refusal or the evidence from applying settings and executing an ordered guest plan. @public */
export type TemplateConvergeResult =
  | {
      /** Preflight prevented convergence. */
      readonly status: 'refused';
      /** Observations that prevented dispatch. */
      readonly blockers: readonly ConvergeBlocker[];
    }
  | {
      /** Overall evidence from the attempted convergence. */
      readonly status: 'completed' | 'partial' | 'indeterminate';
      /** Ordered guest step outcomes. */
      readonly steps: readonly GuestUpdateOutcome[];
      /** Outcomes returned by apply, including failures and configured-only acknowledgements. */
      readonly applyResult?: ParsedApplyResult;
      /** Failure evidence from a settings request, including its original cause. */
      readonly settingsFailure?: {
        /** Dispatch evidence for the failed settings request. */
        readonly outcome: MutationOutcome;
        /** Failure description. */
        readonly message: string;
        /** Original failure. */
        readonly cause: unknown;
        /** Untrusted provider detail, possibly including configuration. */
        readonly providerDiagnostic?: string;
      };
      /** Explanation when an earlier phase prevents the guest plan from starting. */
      readonly reason?: string;
      /** Shell invocations handed to the executor and whether an environment was obtained. */
      readonly shellProbe?: {
        /** Whether probing completed or its outcome is uncertain. */
        readonly status: 'completed' | 'indeterminate';
        /** Number of shell invocations submitted to the executor. */
        readonly dispatches: number;
      };
      /** Declared launch configuration observed to match. This is configuration evidence. */
      readonly configuredKeys: readonly TemplateConfiguredKey[];
      /** Accepted declarations that have no effect during convergence. */
      readonly ignoredKeys: readonly string[];
      /** Declared launch hook keys in launch order, skipped during convergence. */
      readonly lifecycleOnly: readonly string[];
    };

/** Carries an identity refusal through the shared shell probe's executor callback. */
class ShellProbeIdentityError extends Error {
  constructor(readonly blocker: GuestUpdateBlocker) {
    super(blocker.reason);
  }
}

/** Full fingerprints represent base image identity independently of image aliases. */
const fingerprintPattern = /^[0-9a-f]{64}$/i;

/** Normalize LXD's recognized boolean spellings for fields with boolean semantics. */
function deviceBoolean(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const spelling = value.toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(spelling)) return 'true';
  if (['false', '0', 'no', 'off'].includes(spelling)) return 'false';
  return value;
}

/** Defaults equivalent to omission for container binds to host paths.
 * Explicit private propagation is excluded because omission can preserve incoming propagation.
 * @see https://canonical.com/lxd/docs/v5.21/reference/devices_disk/#device-options
 */
const diskDefaults: Readonly<Partial<Record<string, string>>> = {
  readonly: 'false',
  recursive: 'false',
  required: 'true',
  shift: 'false',
};

/** Provider defaults for host TCP proxies. Unix socket ownership and mode do not apply.
 * @see https://canonical.com/lxd/docs/v5.21/reference/devices_proxy/#device-options
 */
const proxyDefaults: Readonly<Partial<Record<string, string>>> = {
  bind: 'host',
  nat: 'false',
  proxy_protocol: 'false',
  'security.uid': '0',
  'security.gid': '0',
};

/** Compare selected effective devices. Extra devices are outside the declaration. */
function deviceMatch(
  expanded: unknown,
  declared: readonly (readonly [string, Record<string, string>])[],
): boolean | undefined {
  if (declared.length === 0) return true;
  if (!configRecord(expanded)) return undefined;
  let matches = true;
  for (const [name, expected] of declared) {
    if (!Object.hasOwn(expanded, name)) {
      matches = false;
      continue;
    }
    const observed = expanded[name];
    if (
      !configRecord(observed) ||
      Object.values(observed).some((value) => typeof value !== 'string')
    )
      return undefined;
    const defaults = expected.type === 'disk' ? diskDefaults : proxyDefaults;
    const canonical = { ...defaults, ...expected };
    const effective = { ...defaults, ...observed };
    matches &&=
      Object.keys(effective).length === Object.keys(canonical).length &&
      Object.entries(canonical).every(([key, value]) => {
        // Empty values select the provider default for these optional fields.
        const fallback = defaults[key];
        const actual = effective[key] === '' && fallback !== undefined ? fallback : effective[key];
        return (
          (fallback === 'true' || fallback === 'false' ? deviceBoolean(actual) : actual) === value
        );
      });
  }
  return matches;
}

/** Bind targets identify effective disks even when launch assigned different list indexes. */
function mountMatch(
  expanded: unknown,
  mounts: NonNullable<ParsedTemplate['mounts']>,
): boolean | undefined {
  if (mounts.length === 0) return true;
  if (!configRecord(expanded)) return undefined;
  const namesByTarget = new Map<string, string | null>();
  for (const [name, device] of Object.entries(expanded)) {
    if (!configRecord(device) || device.type !== 'disk') {
      continue;
    }
    // An unreadable target prevents proving either absence or uniqueness of a declared bind.
    const path = device.path;
    if (typeof path !== 'string' || !path.startsWith('/')) {
      return undefined;
    }
    namesByTarget.set(path, namesByTarget.has(path) ? null : name);
  }
  const declared: [string, Record<string, string>][] = [];
  let missing = false;
  for (const mount of mounts) {
    const name = namesByTarget.get(mount.target);
    if (name === null) return undefined;
    if (name === undefined) missing = true;
    else declared.push([name, diskDefinition(mount)]);
  }
  const matches = deviceMatch(expanded, declared);
  return matches === undefined ? undefined : matches && !missing;
}

/** A matching config is evidence about declarations, including inherited entries. */
function launchEvidence(
  template: ParsedTemplate,
  fields: Readonly<Record<string, unknown>>,
  expectedImage: string,
) {
  const blockers: ConvergeBlocker[] = [];
  const configuredKeys: TemplateConfiguredKey[] = [];
  const config = fields['config'];
  const expanded = fields['expanded_config'];
  const baseImage = configRecord(config) ? config['volatile.base_image'] : undefined;
  const expandedImage = configRecord(expanded) ? expanded['volatile.base_image'] : undefined;
  if (typeof baseImage !== 'string' || !fingerprintPattern.test(baseImage)) {
    blockers.push({
      kind: 'unverified',
      key: 'image',
      reason: 'Base image fingerprint is unavailable',
    });
  } else if (
    expandedImage !== undefined &&
    (typeof expandedImage !== 'string' || expandedImage.toLowerCase() !== baseImage.toLowerCase())
  ) {
    blockers.push({
      kind: 'unverified',
      key: 'image',
      reason: 'Instance and effective base image fingerprints disagree',
    });
  } else if (baseImage.toLowerCase() !== expectedImage) {
    blockers.push({
      kind: 'requires-recreate',
      key: 'image',
      reason: 'Base image fingerprint differs',
    });
  }

  let environment: Readonly<Record<string, string>> | undefined;
  try {
    environment = configuredEnvironment(expanded);
  } catch {
    // An unavailable config is distinguishable from a verified missing variable.
  }
  const recordMatch = (key: TemplateConfiguredKey, matches: boolean | undefined) => {
    if (matches === true) configuredKeys.push(key);
    else
      blockers.push(
        matches === undefined
          ? { kind: 'unverified', key, reason: 'Effective launch configuration is unavailable' }
          : {
              kind: 'requires-offline-change',
              key,
              reason: 'Effective launch configuration differs',
            },
      );
  };
  if (template.containerEnv !== undefined) {
    const entries = Object.entries(template.containerEnv);
    recordMatch(
      'containerEnv',
      entries.length === 0
        ? true
        : environment &&
            entries.every(
              ([key, value]) => Object.hasOwn(environment, key) && environment[key] === value,
            ),
    );
  }
  if (template.mounts !== undefined)
    recordMatch('mounts', mountMatch(fields['expanded_devices'], template.mounts));
  if (template.forwardPorts !== undefined)
    recordMatch(
      'forwardPorts',
      deviceMatch(
        fields['expanded_devices'],
        template.forwardPorts.map((port) => [portDevice(port), proxyDefinition(port)]),
      ),
    );
  return { blockers, configuredKeys, environment };
}

/** Converge a verified running container through conditional settings and explicit guest steps. @public */
export async function convergeTemplate(
  driver: LxdDriver,
  template: ParsedTemplate,
  name: string,
  options: ConvergeTemplateOptions,
): Promise<TemplateConvergeResult> {
  const declarations = templateDeclarations(template);
  const { expectedImageFingerprint, templateExecution } = options;
  if (
    typeof expectedImageFingerprint !== 'string' ||
    !fingerprintPattern.test(expectedImageFingerprint)
  )
    throw new TypeError('Expected a full LXD image fingerprint');
  const validated = planGuestUpdate(driver, name, options, true);
  const refuse = (...blockers: ConvergeBlocker[]): TemplateConvergeResult => ({
    status: 'refused',
    blockers,
  });
  if ('kind' in validated) return refuse(validated);

  // Resolve omissions from caller input before any observations or guest commands.
  let execution: { user: string; mode: UserEnvProbe } | undefined;
  if (usesTemplateUser(validated)) {
    const user = template.remoteUser ?? templateExecution?.userWhenOmitted;
    const mode = declarations.has('userEnvProbe')
      ? template.userEnvProbe
      : templateExecution?.probeWhenOmitted;
    if (user === undefined || mode === undefined)
      throw new TypeError(
        'Template-user steps require a user and probe mode from the template or caller',
      );
    parseRemoteOptions({ remoteUser: user, userEnvProbe: mode });
    execution = { user, mode };
  }

  const planned = await openGuestUpdate(validated);
  if ('kind' in planned) return refuse(planned);
  const { scope, id, signal } = planned;
  let observed;
  try {
    observed = await scope.observeWithConfig(signal);
  } catch (error) {
    signal?.throwIfAborted();
    return refuse(guestObservationFailure(error));
  }
  signal?.throwIfAborted();
  if (!observed) return refuse({ kind: 'not-found', reason: 'Guest instance was not found' });
  const identity = guestIdentityBlocker(observed.pod, id);
  if (identity) return refuse(identity);
  const evidence = launchEvidence(
    template,
    observed.fields,
    expectedImageFingerprint.toLowerCase(),
  );
  if (evidence.blockers.length > 0) return refuse(...evidence.blockers);

  const prerequisites = await probeGuestUpdate(planned);
  if (prerequisites) return refuse(prerequisites);
  let dispatches = 0;
  let probeStatus: 'completed' | 'indeterminate' = 'indeterminate';
  let applyResult: ParsedApplyResult | undefined;
  let settingsFailure:
    | { outcome: MutationOutcome; message: string; cause: unknown; providerDiagnostic?: string }
    | undefined;
  /** Acknowledgements survive later refusal, cancellation, or transport failure. */
  const report = () => ({
    configuredKeys: evidence.configuredKeys,
    ignoredKeys: declarations.has('updateRemoteUserUID')
      ? [...template.ignoredKeys, 'updateRemoteUserUID']
      : template.ignoredKeys,
    lifecycleOnly: templateHooks.filter((key) => declarations.has(key)),
    ...(dispatches === 0 ? {} : { shellProbe: { status: probeStatus, dispatches } }),
    ...(applyResult === undefined ? {} : { applyResult }),
    ...(settingsFailure === undefined ? {} : { settingsFailure }),
  });
  const stopped = (
    status: 'partial' | 'indeterminate',
    reason: string,
  ): TemplateConvergeResult => ({
    status,
    reason,
    ...report(),
    steps: skippedGuestUpdate(planned, reason),
  });
  let plan = planned;
  if (execution) {
    const configured = evidence.environment;
    if (!configured)
      return refuse({
        kind: 'unverified',
        key: 'containerEnv',
        reason: 'Effective environment for template execution is unavailable',
      });
    const target = await observeGuest(scope, id, signal);
    signal?.throwIfAborted();
    if (target) return refuse(target);
    const exec: typeof driver.exec = (_guest, argv, settings) => {
      signal?.throwIfAborted();
      return scope.exec(argv, { ...settings, ...(signal ? { signal } : {}) });
    };
    try {
      const observedEnvironment = await observeGuestEnvironment(exec, name);
      const resolved = await resolveGuestAccount(exec, name, execution.user);
      const groups = resolveGuestGroups(exec, name, resolved);
      const account = { ...resolved, groups, shell: configured.SHELL || resolved.shell };
      // The supervisor checks each requested cwd after applying the run's credentials.
      await verifyGuestCredentials(exec, name, account, '/');
      const baseline = {
        ...observedEnvironment,
        HOME: account.home,
        USER: account.name,
        LOGNAME: account.name,
        SHELL: account.shell,
        ...configured,
      };
      const probed = await probeGuestEnvironment(
        async (guest, argv, settings) => {
          // Each attempt can run startup files, including the fallback after a missing payload.
          const blocker = await observeGuest(scope, id, signal);
          signal?.throwIfAborted();
          if (blocker) throw new ShellProbeIdentityError(blocker);
          dispatches++;
          return exec(guest, argv, settings);
        },
        name,
        account,
        execution.mode,
        randomUUID(),
        baseline,
        { signal },
      );
      probeStatus = 'completed';
      signal?.throwIfAborted();
      // Bind the same verified account to every template-user action in the plan.
      plan = bindTemplateUser(
        planned,
        { uid: account.uid, gid: account.gid, supplementaryGroups: groups },
        mergeGuestEnvironment(baseline, probed, template.remoteEnv ?? {}),
      );
    } catch (error) {
      if (error instanceof ShellProbeIdentityError) {
        return dispatches === 0
          ? refuse(error.blocker)
          : stopped('indeterminate', error.blocker.reason);
      }
      const reason = 'Template execution account or environment could not be prepared';
      if (dispatches > 0) {
        return stopped(probeStatus === 'completed' ? 'partial' : 'indeterminate', reason);
      }
      signal?.throwIfAborted();
      return refuse({ kind: 'uncertain-observation', reason });
    }
  }

  if (template.settings) {
    const target = await observeGuest(scope, id, signal);
    if (signal?.aborted && dispatches > 0)
      return stopped('partial', 'Guest update was cancelled before settings');
    signal?.throwIfAborted();
    if (target) return dispatches > 0 ? stopped('partial', target.reason) : refuse(target);
    try {
      applyResult = await scope.apply(template.settings);
      if (!isApplyResultForRequest(applyResult, template.settings))
        return stopped('indeterminate', 'Settings outcome is incomplete');
    } catch (error) {
      const outcome = isMutationError(error) ? error.outcome : 'indeterminate';
      settingsFailure = {
        outcome,
        message: 'Settings change failed',
        cause: error,
        providerDiagnostic: providerDiagnosticText(error),
      };
      return stopped(
        outcome === 'indeterminate' ? 'indeterminate' : 'partial',
        'Settings change did not complete',
      );
    }
    const outcomes = [
      applyResult.memoryMax,
      applyResult.cpuWeight,
      applyResult.nice,
      ...Object.values(applyResult.extensions ?? {}),
    ];
    // Apply's failed outcomes can include writes whose acknowledgement or read-back was lost.
    if (outcomes.some((outcome) => outcome?.status === 'failed'))
      return stopped('indeterminate', 'A settings change failed or could not be confirmed');
    if (
      outcomes.some(
        (outcome) => outcome?.status === 'unsupported' || outcome?.status === 'conflict',
      )
    )
      return stopped('partial', 'A settings change was refused');
  }
  const updated = await executeGuestUpdate(plan, dispatches > 0 || applyResult !== undefined);
  return updated.status === 'refused' ? updated : { ...updated, ...report() };
}
