## Conformance suite

`container-pods/conformance` exports `podDriverConformance`, an array of
runner-independent cases using Node assertions. Supply each case a fresh name,
driver, image and timeout. Declare optional backend features
and use `conformanceSkipReason` to explain unsupported cases.

Declare `pause` for C6 and C22, and `fenced-restart-resume` for C29 if both
restart and resume refuse a denied fence before issuing any command. Declare
`unsupported-apply-observation` for C28 with an `unsupportedApply` write
counter. This case runs on bare hosts.

The published cases are C1–C6, C8–C13, C16–C18, C20–C25, C27–C30,
and C32. Other numbered cases are internal tests and are not part of the
published suite.
