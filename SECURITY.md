# Security

Please report suspected vulnerabilities privately using GitHub's
[security advisory form](https://github.com/mike-north-org/container-pods/security/advisories/new).
Include the affected version, a description, and steps to reproduce. Please allow
maintainers time to investigate before public disclosure.

Callers' inputs are untrusted. The node's daemon and host root are trusted;
this library does not protect against an adversarial daemon or host root. Bare
pods run with the host user's normal access and provide no isolation. The bare
filesystem boundary and its limits are described in the [bare driver reference](docs/bare-drivers.md).
