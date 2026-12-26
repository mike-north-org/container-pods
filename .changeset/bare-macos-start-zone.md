---
'container-pods': patch
---

On macOS bare hosts, recorded process start times are now read in a fixed time zone, so changing the host's time zone no longer makes a running recorded process look like a reused process ID.
