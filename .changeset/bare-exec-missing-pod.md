---
'container-pods': patch
---

Bare-host `exec` on a pod that does not exist now fails with "Bare pod does not exist" instead of an admission error that implied the command may have run.
