---
'container-pods': patch
---

Validation refusals retain `ProcessLaunchRefusedError` and carry `not-applied`. Dispatched systemd launch failures now use a mutation error with `indeterminate`, so callers catching the refusal class should also handle mutation errors. Failed hook steps carry dispatch evidence when no exit was observed.
