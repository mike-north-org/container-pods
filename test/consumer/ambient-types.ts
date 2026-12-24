import {
  createLxdDriver,
  LxdInstanceNotFoundError,
  LxdWrongInstanceTypeError,
} from 'container-pods';
import type { AmbientLxdConnection, Exec } from 'container-pods';

declare const exec: Exec;
const takesString = (_value: string): void => {};
takesString(new LxdInstanceNotFoundError('example', 'project').project);
takesString(new LxdWrongInstanceTypeError('example', 'project', 'virtual-machine').project);
const unknownProject: undefined = new LxdInstanceNotFoundError('example', undefined).project;
const unknownTypeProject: undefined = new LxdWrongInstanceTypeError(
  'example',
  undefined,
  'virtual-machine',
).project;
void unknownProject;
void unknownTypeProject;
const ambient: AmbientLxdConnection = { kind: 'ambient-cli' };

// Ambient selection is explicit and does not require a project.
createLxdDriver({ connection: ambient, exec, canStart: () => true });

// A project would override the client configuration the caller opted to trust.
// @ts-expect-error ambient mode cannot specify a project
createLxdDriver({
  connection: ambient,
  project: 'chosen',
  exec,
  canStart: () => true,
});

// Identity fences require observations that ambient mode cannot safely perform.
// @ts-expect-error ambient mode cannot specify an identity fence
createLxdDriver({
  connection: { kind: 'ambient-cli' },
  exec,
  canStart: () => true,
  canStartIdentity: () => true,
});

// Omitting both an ambient opt-in and the project remains invalid.
// @ts-expect-error legacy mode requires a project
createLxdDriver({ exec, canStart: () => true });

const mixed = { ...ambient, remote: 'local' };
// @ts-expect-error ambient mode cannot specify an explicit client alias
createLxdDriver({ connection: mixed, exec, canStart: () => true });
