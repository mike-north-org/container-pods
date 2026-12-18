/** Admit a guest command only after its stored prioritization has been applied. */
import { randomUUID } from 'node:crypto';
import type { Exec, ExecResult } from '../exec.js';
import type { GuestExecOptions } from '../pod-driver.js';
import { BareSettingError } from './error.js';
import type { BareState } from './state.js';

/**
 * BSD renice(8) on macOS uses an absolute positional value and a relative -n.
 * util-linux renice(1) uses absolute -n with POSIXLY_CORRECT absent, including
 * versions before --priority was introduced.
 * https://manpages.ubuntu.com/manpages/noble/man1/renice.1.html
 *
 * https://github.com/apple-oss-distributions/system_cmds/blob/main/taskpolicy/taskpolicy.c
 * Each acknowledgement is emitted before exec, independently of the guest's
 * exit status and output. Positional values are never reparsed as shell code.
 */
const admission = String.raw`
token=$1
platform=$2
nice_value=$3
shift 3
if [ -n "$nice_value" ]; then
  if [ "$platform" = macos ]; then
    /usr/bin/renice "$nice_value" -p "$$" >/dev/null 2>&1 || exit 1
  else
    (unset POSIXLY_CORRECT; /usr/bin/renice -n "$nice_value" -p "$$") >/dev/null 2>&1 || exit 1
  fi
  observed=$(LC_ALL=C /bin/ps -o ni= -p "$$") || exit 1
  read -r observed <<EOF
$observed
EOF
  [ "$observed" = "$nice_value" ] || exit 1
  printf '%s nice\n' "$token" >&2
fi
exec "$@"
`;

/**
 * taskpolicy -b sets the internal mark on its own task and replaces itself.
 * taskpolicy -B -p only clears the external mark of another process. Read the
 * internal mark in the actual task and, for false, clear it there before exec.
 * Perl's builtins call getpriority(2) and setpriority(2) without a build step.
 * PRIO_DARWIN_PROCESS is the value from the Darwin SDK's sys/resource.h.
 */
const darwinAdmission = String.raw`
no warnings 'taint';
my ($mark, $token) = splice @ARGV, 0, 2;
my $prio_darwin_process = 4;
if ($mark eq '0') {
  setpriority($prio_darwin_process, 0, 0) or exit 1;
}
$! = 0;
my $observed = getpriority($prio_darwin_process, 0);
exit 1 if $! || !defined($observed) || $observed != $mark;
print STDERR "$token background\n";
exec { '/bin/sh' } '/bin/sh', @ARGV;
exit 1;
`;

/** Run argv in the workspace, preserving nonzero and signal results after admission. */
export async function runPrioritized(
  exec: Exec,
  platform: 'macos' | 'linux',
  state: BareState,
  cwd: string,
  argv: readonly [string, ...string[]],
  settings?: GuestExecOptions,
): Promise<ExecResult> {
  const input = { cwd, env: settings?.env, stdin: settings?.stdin };
  const [command, ...args] = argv;
  if (state.nice === undefined && state.background === undefined) {
    return exec({ ...input, command, args });
  }

  const token = randomUUID();
  const shellArgs = [
    '-c',
    admission,
    'container-pods-admission',
    token,
    platform,
    state.nice?.toString() ?? '',
    ...argv,
  ];
  let program = '/bin/sh';
  let programArgs = shellArgs;
  if (state.background !== undefined) {
    // -t and -f bypass startup hooks while allowing argv and the caller's
    // original environment to pass through an absolute, fixed shell exec.
    program = '/usr/bin/perl';
    programArgs = [
      '-tf',
      '-e',
      darwinAdmission,
      '--',
      state.background ? '1' : '0',
      token,
      ...shellArgs,
    ];
    if (state.background) {
      programArgs = ['-b', '--', program, ...programArgs];
      program = '/usr/sbin/taskpolicy';
    }
  }
  const result = await exec({ ...input, command: program, args: programArgs }).catch(
    (cause: unknown) => {
      throw new BareSettingError(state.background === undefined ? 'nice' : 'background', { cause });
    },
  );
  let { stderr } = result;
  for (const [setting, value] of [
    ['background', state.background],
    ['nice', state.nice],
  ] as const) {
    if (value === undefined) continue;
    const receipt = `${token} ${setting}\n`;
    if (!stderr.startsWith(receipt)) throw new BareSettingError(setting);
    stderr = stderr.slice(receipt.length);
  }
  return { ...result, stderr };
}
