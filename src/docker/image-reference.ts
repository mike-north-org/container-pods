/** Explicit local selectors use distribution/reference v0.6.0. Share the
 * ASCII patterns across the controller and the isolated Python process.
 * @see https://github.com/distribution/reference/blob/v0.6.0/regexp.go
 */
const label = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?';
const host = '(?:' + label + '(?:[.]' + label + ')*|\\[[A-Fa-f0-9:]+\\])(?::[0-9]+)?';
const part = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const tag = '[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}';
const digest = '(?:sha256:[a-f0-9]{64}|sha384:[a-f0-9]{96}|sha512:[a-f0-9]{128})';
// The length limit applies to the repository path, excluding domain and suffix.
const named =
  '(' + host + ')/(' + part + '(?:/' + part + ')*)(?::(' + tag + '))?(?:@(' + digest + '))?';
const identifier = '(?:sha256:)?[0-9a-f]{64}';
const fullId = new RegExp('^' + identifier + '$');
const reference = new RegExp('^' + named + '$');

// Classic storage indexes familiar names. A Hub namespace must remain a
// namespace after stripping docker.io or the lookup can select a registry.
// Require a second slash so a single library repository can contain dots.
const ambiguousPattern = '^(?:index[.])?docker[.]io/(?:localhost|[^/]*[.:][^/]*)/';
const ambiguous = new RegExp(ambiguousPattern);
/** Fixed refusal shared by planning and mutation admission. */
export const ambiguousImageMessage =
  'Ambiguous Docker Hub namespace. Use a full image ID or an unambiguous named digest instead.';
/** Detect the collision before resolving either a tag or a named digest. */
export function ambiguousHubImage(value: unknown): boolean {
  return typeof value === 'string' && ambiguous.test(value);
}

/** Normalize familiar names before applying the path limit, as in
 * distribution/reference v0.6.0 splitDockerDomain. A digest takes precedence
 * over an accompanying tag. Engine inspection can return familiar names too. */
export function imageSelector(value: unknown) {
  if (typeof value !== 'string' || ambiguousHubImage(value)) return null;
  if (fullId.test(value)) return { kind: 'id', canonical: 'sha256:' + value.slice(-64) } as const;
  const slash = value.indexOf('/');
  const first = value.slice(0, slash);
  const explicit = slash >= 0 && (first === 'localhost' || /[.:A-Z]/.test(first));
  const domain = explicit && first !== 'index.docker.io' ? first : 'docker.io';
  let path = explicit ? value.slice(slash + 1) : value;
  if (domain === 'docker.io' && !path.includes('/')) path = 'library/' + path;
  const match = reference.exec(domain + '/' + path);
  if (!match?.[2] || match[2].length > 255) return null;
  const name = domain + '/' + match[2];
  if (match[4]) return { kind: 'digest', canonical: name + '@' + match[4] } as const;
  return match[3] ? ({ kind: 'tag', canonical: name + ':' + match[3] } as const) : null;
}

/** The lookup domain is trustworthy only after excluding Hub collisions.
 * Restore the prefix for familiar tags that themselves resemble image IDs. */
export function matchesReportedImage(alias: unknown, canonical: string): boolean {
  if (typeof alias !== 'string') return false;
  return (
    imageSelector(alias)?.canonical === canonical ||
    (canonical.startsWith('docker.io/') &&
      imageSelector('docker.io/' + alias)?.canonical === canonical)
  );
}

/** Explicit selector kind, excluding bare names without a tag or digest. */
export function classifyImage(value: unknown) {
  return imageSelector(value)?.kind ?? null;
}

/** The helper validates the same grammar before interpolating any URL path. */
export const imageClassifierSource = String.raw`
def image_selector(value):
    if not isinstance(value,str) or re.match(r'${ambiguousPattern}',value): return None
    if re.fullmatch(r'${identifier}',value): return ('id','sha256:'+value[-64:])
    first,slash,rest=value.partition('/')
    explicit=slash and (first=='localhost' or re.search('[.:A-Z]',first))
    domain=first if explicit and first!='index.docker.io' else 'docker.io'
    path=rest if explicit else value
    if domain=='docker.io' and '/' not in path: path='library/'+path
    match=re.fullmatch(r'${named}',domain+'/'+path)
    if not match or len(match[2])>255: return None
    name=domain+'/'+match[2]
    if match[4]: return ('digest',name+'@'+match[4])
    return ('tag',name+':'+match[3]) if match[3] else None

def matches_reported_image(alias,selected):
    # Restore the domain lost in Docker Hub's familiar display spelling.
    return isinstance(alias,str) and (image_selector(alias)==selected or
        (selected[1].startswith('docker.io/') and image_selector('docker.io/'+alias)==selected))

def image_kind(value):
    selected=image_selector(value)
    return selected[0] if selected else None
`;
