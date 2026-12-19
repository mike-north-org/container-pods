# Contributing

`npm run check:docs` checks Markdown links and heading anchors locally and
typechecks TypeScript fences. External URLs must be well-formed HTTPS URLs;
the check does not fetch them. Code fences require an allowed language label.
Use inline Markdown links and images or HTTPS angle autolinks. Raw HTML,
reference links and bare autolinks are rejected. Local targets must have the
exact spelling of a tracked Git path; stage new files before running the check.

Install dependencies with `npm ci`, then run `npm run check` for typechecking,
lint, formatting and unit tests. On macOS the archive publisher unit test needs
GNU `mv` installed as `gmv`.

Integration projects run separately:

- `npm run test:lxd` needs an exclusive, disposable LXD daemon and `lxc`; it
  creates and deletes resources.
- `npm run test:systemd` needs a systemd system manager and passwordless sudo.
- `npm run test:bare-macos` and `npm run test:bare-linux` need their respective
  bare host and `BARE_TEST_PYTHON` set to an absolute Python 3.12+ path. Run as a
  user able to raise nice, but not lower it; macOS also needs task policy access.
  The macOS tests compile a native probe with `cc` from the Xcode Command Line Tools.

CI runs these integration projects on their respective hosts. See the
[development reference](docs/overview.md#development) for details.
