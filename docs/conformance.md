## Conformance suite

`container-pods/conformance` exports `podDriverConformance`, an array of
runner-independent cases using Node assertions. Supply each case a fresh name,
driver, image and timeout, and a scenario preparation hook where needed. Cases
marked `fabricated` require observations a real backend cannot produce on
demand; skip those when testing a live provider. Declare optional backend features
and use `conformanceSkipReason` to explain unsupported cases.

Declare `pause` for C6 and C22, and `fenced-restart-resume` for C29 if both
restart and resume refuse a denied fence before issuing any command. Declare
`archive-failure-injection` for C26 with an `archiveFailure` fixture, and
`unsupported-apply-observation` for C28 with an `unsupportedApply` write
counter. These two cases run on bare hosts. The other fabricated cases
require injection of malformed inventory, unknown state, pending operation
or graceful-stop failure observations.
