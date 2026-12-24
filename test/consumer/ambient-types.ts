import { createLxdDriver } from 'container-pods';
import type { AmbientLxdConnection, Exec } from 'container-pods';

declare const exec: Exec;
const ambient: AmbientLxdConnection = { kind: 'ambient-cli' };

// Ambient selection is explicit and does not require a project.
createLxdDriver({ connection: ambient, exec, canStart: () => true });

// A project would override the client configuration the caller opted to trust.
// @ts-expect-error ambient mode cannot specify a project
createLxdDriver({
  connection: { kind: 'ambient-cli' },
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
