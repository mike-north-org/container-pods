/** Creation accepts the full local image ID (.Id), which can be a
 * manifest or index digest on the containerd store. Engine name lookup
 * can alias different registries or fall back to abbreviated IDs. */
const pattern = 'sha256:[0-9a-f]{64}';
const fullId = new RegExp('^' + pattern + '$');

/** Fixed guidance shared by planning and mutation admission. */
export const imageIdMessage =
  'Resolve the image name to a full image ID first (sha256: followed by 64 lowercase hex digits).';

/** Only full local image IDs (.Id) may enter either image inspection. */
export function isImageId(value: unknown): value is string {
  return typeof value === 'string' && fullId.test(value);
}

/** Apply the same restriction at the node before constructing an Engine path. */
export const imageClassifierSource = String.raw`
def is_image_id(value):
    return isinstance(value,str) and re.fullmatch(r'${pattern}',value) is not None
`;
