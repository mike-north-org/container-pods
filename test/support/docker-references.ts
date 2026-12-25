/** Docker's explicit local selector subset. Untagged names never imply latest.
 * @see https://github.com/distribution/reference/blob/v0.6.0/reference_test.go
 * @see https://github.com/distribution/reference/blob/v0.6.0/regexp.go
 */
const id = 'f'.repeat(64);
/** Classic storage drops the Hub prefix, making these selectors ambiguous.
 * @see https://github.com/moby/moby/blob/docker-v29.10.1/daemon/internal/refstore/store.go
 */
export const ambiguousHubNames = [
  'docker.io/acme.dev/tool:dev',
  'index.docker.io/acme.dev/tool:dev',
  'docker.io/localhost/tool:dev',
  'docker.io/registry:5000/tool:dev',
  'docker.io/acme.dev/tool@sha256:' + id,
];
/** Expected classifications, shared by planner, admission and node tests. */
export const references = [
  ...[
    'test.com:tag',
    'test.com:5000',
    'sha256:5000/example:dev',
    'registry--cache.example:5000/example:dev',
    '[::1]:5000/repo:tag',
    'Example.COM/path__name:Dev',
    'repo---name:_v',
    'repo:' + 'a'.repeat(128),
    'sha256:abcd',
    'example.com/' + 'a'.repeat(255) + ':tag',
  ].map((value) => [value, 'tag']),
  // Request, kind, Engine inspection spelling and unambiguous lookup key.
  // @see https://github.com/distribution/reference/blob/v0.6.0/normalize.go
  ['index.docker.io/tool:dev', 'tag', 'tool:dev', 'docker.io/library/tool:dev'],
  ['docker.io/library/tool:dev', 'tag', 'tool:dev', 'docker.io/library/tool:dev'],
  ['team/tool:dev', 'tag', 'team/tool:dev', 'docker.io/team/tool:dev'],
  ['tool:dev', 'tag', 'tool:dev', 'docker.io/library/tool:dev'],
  ...ambiguousHubNames.map((value) => [value, null]),
  ['docker.io/library/tool.dev:dev', 'tag', 'tool.dev:dev', 'docker.io/library/tool.dev:dev'],
  ['acme.dev/tool:dev', 'tag', 'acme.dev/tool:dev', 'acme.dev/tool:dev'],
  ['localhost:5000/tool:dev', 'tag', 'localhost:5000/tool:dev', 'localhost:5000/tool:dev'],

  [
    'docker.io/library/tool@sha256:' + id,
    'digest',
    'tool@sha256:' + id,
    'docker.io/library/tool@sha256:' + id,
  ],
  [id, 'id'],
  ['sha256:' + id, 'id'],
  ['test:5000/repo@sha256:' + id, 'digest'],
  ['test:5000/repo:tag@sha256:' + id, 'digest'],
  ['repo@sha512:' + id + id, 'digest'],
  ...[
    '',
    ':justtag',
    'test:5000/repo',
    'Uppercase:tag',
    'test:5000/Uppercase/name:tag',
    'domain/' + 'a'.repeat(255) + ':tag',
    'example.com/' + 'a'.repeat(256) + ':tag',
    'repo@invalid:' + id,
    'repo@sha256:abcd',
    'repo___bad:t',
    'host-:80/name:t',
    'repo:bad\n',
    'repo:' + 'a'.repeat(129),
    'repo:tag?x',
  ].map((value) => [value, null]),
] as const;
