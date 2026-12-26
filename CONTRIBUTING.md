# Contributing

`npm run check:docs` checks fence labels and typechecks TypeScript examples.
When lychee is installed, it also checks local links and fragments offline;
otherwise it reports that link checking runs in CI. CI runs lychee on all
tracked Markdown files. External links are not checked.
Use Markdown links and images; raw HTML anchors and images and links into
`.git` are rejected.

Install dependencies with `npm ci`, then run `npm run check` for typechecking,
lint, formatting and unit tests. On macOS the archive publisher unit test needs
GNU `mv` installed as `gmv`.

Include a changeset with each pull request that changes published behavior.
Changeset note basenames use lowercase letters, digits and hyphens; `readme`
is reserved and does not count as a note.
Run `npx changeset` and describe the user-visible change; use `npx changeset
--empty` when there is nothing to announce. During 0.x, select a minor bump
for breaking changes and a patch bump for other changes. See the
[release guide](docs/releasing.md) for versioning and publication.

The API reports in `etc/` record the declarations exposed by each entry point.
After an intentional API change, run `npm run build`, then run API Extractor
with `--local` for each affected configuration, for example
`node scripts/lxd-api-report.mjs --update` for the index report. Review and
commit the report changes. `npm run check:api` checks the reports without
updating them; it builds the declarations first.
When the package export map changes intentionally, review and update
`etc/exports.api.json` alongside the declarations and runtime targets.

Integration projects run separately:

- `npm run test:docker` needs a disposable Docker Engine on a Linux host.
- `npm run test:lxd` needs an exclusive, disposable LXD daemon and `lxc`; it
  creates and deletes resources.
- `npm run test:systemd` needs a systemd system manager and passwordless sudo.
- `npm run test:bare-macos` and `npm run test:bare-linux` need their respective
  bare host and `BARE_TEST_PYTHON` set to an absolute Python 3.12+ path. Run as a
  user able to raise nice, but not lower it; macOS also needs task policy access.
  The macOS tests compile a native probe with `cc` from the Xcode Command Line Tools.

CI runs these integration projects on their respective hosts. See the
[development reference](docs/overview.md#development) for details.
