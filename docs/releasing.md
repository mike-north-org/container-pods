# Releasing

During 0.x, breaking changes increment the minor version; all other changes
increment the patch version. Prereleases use a suffix such as `-rc.1`.

## Checklist

The release tag determines the published package version; keep the development
version in the manifest. Update the README install and checkout pins to the
topmost stable release in the changelog, which the docs check uses.

1. Confirm CI passes on the commit to release. For every release, add a
   `## VERSION` heading and user-facing bullet notes (`- `) to `CHANGELOG.md` using LF line endings; include the
   complete prerelease suffix when applicable. Commit and merge that entry
   before tagging. Review the changes for breaking behavior and check the version
   bump against the 0.x policy here; this classification is a maintainer judgment.
2. Before the first release, configure the npm package's trusted publisher for
   this repository, workflow `release.yml`, and environment `npm`, with **Allow
   npm publish** enabled in the [trusted publisher settings](https://docs.npmjs.com/trusted-publishers/#for-github-actions).
   Configure required reviewers for that GitHub environment and disable **Allow
   administrators to bypass configured protection rules**. Trusted publishing
   is bound to that workflow and environment; maintainer approval gates every
   publish, including releases from older tagged commits. Verify the commit and
   workflow before approving. No npm token is needed.
3. Create and publish a GitHub release targeting the intended commit with a tag
   such as `v0.1.0-rc.1` (mark it as a prerelease). Approve the waiting `npm`
   environment job. The workflow checks the exact changelog heading, tests the
   packed archive, and publishes that archive with provenance. Prereleases go
   to `next`; versions without a prerelease suffix go to `latest`.
4. Confirm the workflow succeeded, the expected version and provenance appear
   on npm, and `next` points to the candidate. In a new empty directory on
   macOS or Linux, install the exact candidate and run the bare example below.
   Use Node.js 22.14.0 or later and an absolute path to Python 3.12 or later.
   Export the interpreter path and set `VERSION` to the exact candidate version
   before running the example:
   The example creates
   and removes a temporary workspace and executes a local command as your user.
   Confirm it prints `hello from the pod` and exits successfully.
5. Fix any failure before the final release. Give each new candidate its own
   version and changelog heading, repeat the checks, then publish the final tag
   (for example `v0.1.0`) through the same workflow and verify its installation.

The following commands verify the selected version:

```sh reference
export PYTHON=/absolute/path/to/python3
"$PYTHON" --version
mkdir release-check
cd release-check
npm init -y
npm install "container-pods@$VERSION"
```

Save the following as `bare.mts`, set `PYTHON` to an absolute executable path,
and run `node --experimental-strip-types bare.mts`:

```ts
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBareLinuxDriver, createBareMacosDriver, createLocalExec } from 'container-pods';

const python = process.env.PYTHON;
if (!python || !python.startsWith('/')) throw new Error('Set PYTHON to an absolute path');
const create = process.platform === 'darwin' ? createBareMacosDriver : createBareLinuxDriver;
if (!['darwin', 'linux'].includes(process.platform)) throw new Error('Unsupported host');
const directory = await mkdtemp(join(tmpdir(), 'pod-release-check-'));
try {
  const root = join(directory, 'pods');
  const image = join(directory, 'image');
  await mkdir(root);
  await mkdir(image);
  const driver = create({ exec: createLocalExec(), python, root, startFence: () => true });
  await driver.launch(image, 'example');
  const result = await driver.exec('example', ['/bin/echo', 'hello from the pod']);
  if (result.exitCode !== 0 || result.stdout !== 'hello from the pod\n') {
    throw new Error(`Unexpected result: ${JSON.stringify(result)}`);
  }
  console.log(result.stdout.trim());
} finally {
  await rm(directory, { recursive: true, force: true });
}
```
