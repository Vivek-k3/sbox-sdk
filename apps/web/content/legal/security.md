sbox cloud holds credentials for your sandbox providers, so we've designed it so that those credentials are hard to misuse. This page explains how it works, and what we haven't done yet. sbox cloud is in invite-only beta.

## How we store your provider keys

- **Envelope encryption.** Each provider API key is encrypted with **AES-256-GCM** under a fresh data key that is used for that secret only. The encryption is bound to your workspace, the credential, and the provider, so an encrypted key copied onto another record won't decrypt.
- **Wrapped data keys.** Each data key is itself encrypted ("wrapped") by a master key held on our servers, so a copy of the database alone doesn't reveal your keys. The dashboard never holds the master key; the API alone encrypts and decrypts provider keys.
- **Write-only.** After you save a key, no API, dashboard view, or support process returns it. You see only its last four characters. You can replace or delete it, but you can't read it back.
- **Decrypted only to use it.** A key is decrypted in the API's memory when the gateway forwards a request to your provider. A running API instance reuses a decrypted key for at most 10 minutes [CONFIRM] before decrypting it again. Decrypted keys are never written to disk or logs.
- **Deletion.** When you delete a workspace, its stored provider keys are removed when the deletion completes, within 30 days (you can undo a deletion during the first 7 days). Deleting never destroys sandboxes in your provider accounts. When you delete a single key, we keep its encrypted copy only while a sandbox created with it may still be running, so that sandbox can still be reached and stopped, then purge it automatically. We recommend revoking the key with your provider too.

## Other secrets

- **sbox API keys** are shown once when you create them. After that, we store only a hash and a short prefix.
- **Webhook signing secrets** are stored encrypted.
- **Passkeys:** we store only public-key credentials.

## What passes through and what's stored

The gateway forwards sandbox operations (create, exec, files) to your provider. **The input and output of commands, and file contents, are streamed through and not stored or logged.** We store operational metadata: sandbox IDs, provider, lifetimes, sizes, and usage events such as operation, latency, exit code, and error code. The [Privacy Policy](/privacy) has the full list.

## Access control

- **Customers:** sign-in uses GitHub OAuth and passkeys. Access is scoped by workspace and project, with roles. A workspace activity log records who changed what.
- **Our side:** sbox is run by one person, and production access is limited to them.
- **Rate limiting** protects the API and your provider accounts from runaway or abusive traffic: per API key, and per IP address for failed authentication attempts.

## Data in transit and at rest

- All public endpoints (www, platform, and api.sbox-sdk.dev) require HTTPS with TLS 1.2 or later, and send HSTS headers [CONFIRM].
- Connections to our database and subprocessors are encrypted.
- The database (MongoDB Atlas) is encrypted at rest, and provider keys are additionally encrypted as described above.

## Infrastructure

sbox cloud runs on Vercel, with MongoDB Atlas on AWS in the United States and Upstash Redis for rate limiting and provider health. See the full list on our [Subprocessors page](/subprocessors).

## Certifications

**sbox doesn't have SOC 2, ISO 27001, or any other third-party certification.** It's an early-stage service run by one person. If you need security details for a vendor review, email [security@sbox-sdk.dev](mailto:security@sbox-sdk.dev) [CONFIRM] and we'll answer your questionnaire directly.

## The open-source SDK

`sbox-sdk` is MIT-licensed and developed in public on [GitHub](https://github.com/vivek-k3/sbox-sdk). By default it sends anonymous usage telemetry. That telemetry never includes your keys, commands, or output. You can turn it off with `telemetry: false` or `DO_NOT_TRACK=1`. See [Anonymous usage data](/general/telemetry).

## Reporting a vulnerability

We welcome reports from security researchers.

- **sbox cloud** (dashboard, API, website): email **[security@sbox-sdk.dev](mailto:security@sbox-sdk.dev)**.
- **The SDK:** report privately through [GitHub security advisories](https://github.com/vivek-k3/sbox-sdk/security/advisories/new), or email security@sbox-sdk.dev.

Please include steps to reproduce the issue and its impact. Our commitments to you:

- we'll acknowledge your report within 3 business days [CONFIRM];
- we'll keep you updated, and aim to fix critical issues within 30 days;
- we'll credit you publicly if you'd like.

**Safe harbor:** if you act in good faith under this policy, we won't pursue legal action against you. Acting in good faith means:

- you avoid privacy violations, data destruction, and service disruption;
- you only access your own accounts, or test accounts you created;
- you don't use other customers' provider keys or run up costs on their provider accounts;
- you give us reasonable time to fix the issue before disclosing it.

**Out of scope:** denial-of-service testing, social engineering, physical attacks, attacks on our subprocessors or on sandbox providers themselves, and findings from automated scanners that have no demonstrated impact.

We don't run a paid bug bounty.

Our [security.txt](/.well-known/security.txt) lists these contacts in machine-readable form.
