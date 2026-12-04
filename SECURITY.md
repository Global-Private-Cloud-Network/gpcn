# Security policy

## Supported versions

Security fixes land on `main` first, and CHANGELOG.md names them. Fixes are released in the latest version.

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately to **security@gpcn.com**. You can also report privately through GitHub's private vulnerability reporting on this repository. Include the CLI version (`gpcn --version`), the Node.js version, what you observed, and how to reproduce it. If the problem is in the GPCN API rather than the CLI, say so; we will route it.

You will receive an acknowledgment within three business days and a status update when the report has been assessed. We ask that you give us reasonable time to fix the problem before any public disclosure, and we will credit you in CHANGELOG.md unless you prefer otherwise.

## What counts

- A way to make the CLI print or store a credential beyond its config file, for example an API key appearing in output, logs, or error details.
- A way to make the CLI act on a resource the command did not name.
- Dependency vulnerabilities that are exploitable through the CLI. CI runs `npm audit` and CodeQL on every pull request marked ready for review and weekly, and Dependabot checks the dependencies weekly.

Behavioral bugs without a security impact belong in a normal issue.
