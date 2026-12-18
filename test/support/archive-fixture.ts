/** A node-side fake export that records the injected failure only after writing. */
export const failingExportProgram =
  '#!/bin/sh\nset -e\nprintf partial > "$7"\nprintf called > "${0%/*}/called"\nexit 1\n';
