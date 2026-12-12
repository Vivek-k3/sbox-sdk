# Security policy

## Reporting a vulnerability

Please report suspected vulnerabilities **privately** through GitHub security
advisories:

<https://github.com/Vivek-k3/sbox-sdk/security/advisories/new>

If you cannot use GitHub security advisories, email <security@sbox-sdk.dev>.

Do not open a public issue or pull request for a security problem. Include what
you found, how to reproduce it, the affected `sbox-sdk` version and provider
adapter, and the impact you expect.

This is a small project maintained by one person. We aim to acknowledge reports
within a few days and to share a fix or a plan once the issue is confirmed. We
will credit you in the advisory unless you prefer not to be named.

## Scope

In scope: the `sbox-sdk` npm package and this repository, including the adapters,
the `sbox` CLI, the cloud client and the docs site in `apps/web`.

Out of scope: vulnerabilities in the third-party provider SDKs and platforms the
adapters wrap (report those to the provider), and issues that need an
already-compromised machine or leaked credentials.

## Supported versions

The project is alpha (`0.x`). Only the latest published release receives fixes.

## Telemetry and data

The SDK sends anonymous usage events by default and never sends credentials,
command strings, file contents or sandbox ids. See the README and
<https://www.sbox-sdk.dev/general/telemetry> for details and how to opt out.
