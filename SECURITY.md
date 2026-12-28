# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue: open the repository's
**Security** tab and choose **Report a vulnerability**
(<https://github.com/mariuz/fbadmin/security/advisories/new>). Only the maintainers see the report.

Useful to include: the fbadmin version (**About**), how it runs (desktop, server mode, Docker,
Windows service, ...), the Firebird version, and the steps or a request that shows the problem.

What happens next:

- We acknowledge the report within a week and keep you informed.
- We fix confirmed problems in a release as soon as we can, and publish a GitHub security
  advisory (with a CVE where it applies) once the fixed release is out, crediting you unless you
  prefer otherwise.
- Please give us a reasonable time to release a fix before you publish details.

## Supported versions

Fixes go into the latest release. Upgrading within a major version needs no changes to settings
or data, so please upgrade to the latest release before reporting.

| Version | Supported |
|---|---|
| latest 2.x release | ✅ |
| older releases | ❌ |

## Scope

In scope: fbadmin itself, its packages (PyPI, Docker image, desktop and server installers, Helm
chart, Kubernetes operator) and its documentation's security advice. Problems in Firebird, in a
dependency, or in a deployment that ignores the [security guide](docs/SECURITY.md) (for example
desktop mode exposed to a network) belong to their own projects or are hardening advice; report
them anyway if you are unsure.

## Verifying what you install

Releases carry signed build provenance and CycloneDX SBOMs, and the Docker image is signed with
cosign: see [Verifying a release](docs/PACKAGING.md#verifying-a-release). For how fbadmin protects
passwords, sessions and server mode, see the [security guide](docs/SECURITY.md).
