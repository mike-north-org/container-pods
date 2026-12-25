/** Local image selectors accepted by both planning and stopped creation. */
export function isLocalImage(image: unknown): image is string {
  return (
    typeof image === 'string' &&
    image.length <= 255 &&
    /^(?:sha256:[a-f0-9]{64}|(?:[a-z0-9]+(?:[.-][a-z0-9]+)*:[0-9]+\/)?(?:[a-z0-9]+(?:[._-][a-z0-9]+)*\/)*[a-z0-9]+(?:[._-][a-z0-9]+)*:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127})$/.test(
      image,
    )
  );
}
