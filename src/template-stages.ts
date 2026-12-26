/** Ordered template lifecycle execution. Providers own credentials, dispatch and evidence. */
import { templateHooks } from './template-syntax.js';
import type { TemplateCommand } from './template.js';

/** Place of one command in the lifecycle. */
export interface StagePosition {
  /** Lifecycle property that declared the command. */
  readonly hook: (typeof templateHooks)[number];
  /** Parallel member name, absent for a single command. */
  readonly member?: string;
}

/**
 * Run declared stages in lifecycle order. Members of a stage start together
 * and all settle before the stage is judged, so a failed sibling never hides
 * another result. Later stages run only when every outcome may continue.
 */
export async function runTemplateStages<Outcome>(
  hooks: Readonly<Partial<Record<(typeof templateHooks)[number], TemplateCommand>>>,
  run: (position: StagePosition, command: string | readonly string[]) => Promise<Outcome>,
  mayContinue: (outcome: Outcome) => boolean,
): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  for (const hook of templateHooks) {
    // Optional properties on the prototype carry no execution authority.
    if (!Object.hasOwn(hooks, hook)) continue;
    const value = hooks[hook];
    if (value === undefined) continue;
    const commands: [string | undefined, string | readonly string[]][] =
      typeof value === 'string' || Array.isArray(value)
        ? [[undefined, value as string | readonly string[]]]
        : Object.entries(value);
    const stage = await Promise.all(
      commands.map(([member, command]) =>
        run({ hook, ...(member === undefined ? {} : { member }) }, command),
      ),
    );
    outcomes.push(...stage);
    if (!stage.every(mayContinue)) break;
  }
  return outcomes;
}

/**
 * Interruptions are recorded but do not prevent subsequent lifecycle stages.
 * @see https://github.com/devcontainers/cli/blob/main/src/spec-common/injectHeadless.ts#L490-L505
 */
export function commandMayContinue(outcome: object): boolean {
  if (!('exitCode' in outcome)) return false;
  return (
    outcome.exitCode === 0 ||
    outcome.exitCode === 130 ||
    ('signal' in outcome && outcome.signal === 'SIGINT')
  );
}
