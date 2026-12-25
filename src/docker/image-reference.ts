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
  '(?:' + host + '/)?(' + part + '(?:/' + part + ')*)(?::(' + tag + '))?(?:@(' + digest + '))?';
const identifier = '(?:sha256:)?[0-9a-f]{64}';
const fullId = new RegExp('^' + identifier + '$');
const reference = new RegExp('^' + named + '$');

/** Full IDs pin the configuration directly. Tags and manifest digests must
 * first resolve to a local configuration ID. Bare names cannot select latest. */
export function classifyImage(value: unknown): 'id' | 'tag' | 'digest' | null {
  if (typeof value !== 'string') return null;
  if (fullId.test(value)) return 'id';
  const match = reference.exec(value);
  if (!match?.[1] || match[1].length > 255) return null;
  return match[3] ? 'digest' : match[2] ? 'tag' : null;
}

/** The helper validates the same grammar before interpolating any URL path. */
export const imageClassifierSource = String.raw`
def image_kind(value):
    if not isinstance(value,str): return None
    if re.fullmatch(r'${identifier}',value): return 'id'
    match=re.fullmatch(r'${named}',value)
    if not match or len(match[1])>255: return None
    return 'digest' if match[3] else 'tag' if match[2] else None
`;
