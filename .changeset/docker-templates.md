---
'container-pods': minor
---

Add the Docker beta template planner, offline builder, stopped creation and explicit hook runner with an installed example. Docker remains outside the 0.1.0 support set. Builds require local image IDs and use standard Engine isolation without networking. Kernel information and generated DNS configuration remain visible. Exec returns Engine-delivered bytes and can lose late output from background writers.
