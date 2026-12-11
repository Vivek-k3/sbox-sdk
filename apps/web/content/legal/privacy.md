This policy explains how **[LEGAL ENTITY NAME — owner to fill]**, [REGISTERED ADDRESS — owner to fill], the operator of sbox ("sbox", "we", "us"), handles personal data. It covers:

- **the website** at www.sbox-sdk.dev, including the docs and the AI docs chat;
- **the SDK**, meaning the `sbox-sdk` npm package and its usage telemetry;
- **sbox cloud** (Sandbox Cloud, in invite-only beta), meaning the dashboard at platform.sbox-sdk.dev and the API at api.sbox-sdk.dev.

For data we collect about you, we're the **controller** (the "data fiduciary" under India's Digital Personal Data Protection Act). For personal data our customers send through sbox cloud about _their_ end customers, we act as a **processor** for that customer, and our [Data Processing Addendum](/dpa) covers it. If you're an end customer of one of our customers, please contact that company first.

Questions: [privacy@sbox-sdk.dev](mailto:privacy@sbox-sdk.dev) [CONFIRM]

## 1. What we collect and why

### Website

| Data                                                                                                                                                                      | Why                                                           | Legal basis (GDPR)                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Web analytics through PostHog: pages viewed, referrer, browser and device type, approximate location derived from your IP address, and errors that happen in your browser | To understand which docs help, and to fix problems            | Legitimate interests                                                               |
| Your docs chat conversation: the questions you type and the answers generated, plus the model used and timing                                                             | To answer your question, and to see where the docs fall short | Legitimate interests (providing the feature you asked for, and improving the docs) |
| Rate-limit counters for the docs chat, keyed by your IP address                                                                                                           | To stop abuse of the chat                                     | Legitimate interests                                                               |
| Server and security logs: IP address, user agent, path, timestamps                                                                                                        | To operate, secure, and debug the site                        | Legitimate interests                                                               |

**Analytics without cookies.** Website analytics run in a cookieless mode: PostHog keeps its identifiers in memory only, so it sets no cookies and writes nothing to your browser's storage. Each page load counts as a new anonymous visitor, and we don't build profiles of you. Because nothing is stored on your device for analytics, we don't show a cookie banner. If your browser sends a Do Not Track signal, analytics don't capture anything. We don't use session recording. PostHog requests go through a first-party path (`/ingest`) on our domain, then on to PostHog, which receives your IP address and may use it to derive an approximate location.

**Docs chat.** When you ask the docs chat a question, we send your conversation and matching docs pages to **OpenRouter**, which routes it to an AI model provider to generate the answer. By default it uses free models that OpenRouter picks per request, and those model providers may keep or use prompts under their own terms. We record each conversation (questions and answers) in PostHog's LLM analytics. **Please don't put personal or confidential information in the docs chat.** Your unsent question is kept in your browser's local storage (`__ai_search_input`) so it survives a page reload; it's removed when you send it.

### SDK telemetry

By default, the SDK sends anonymous usage telemetry to PostHog. That telemetry includes the SDK version, runtime and platform, the selected provider, the operation type, success or failure, durations, error categories, command exit codes, and the shape of a create request (size, region, timeouts, and similar settings). We use it to see which features are used and where things fail. The [telemetry docs](/general/telemetry) list every field.

- It **doesn't** include your provider API keys, the commands you run, their output, file paths or contents, environment variables, sandbox IDs, or names.
- Events carry a random ID that the SDK generates each time it starts. It isn't stored on disk, so it doesn't follow you between runs, and telemetry doesn't create a person profile.
- PostHog receives the IP address of the machine that sends the data, as any web service does, and may derive an approximate location from it. We don't use it to identify you.
- **To turn it off,** pass `telemetry: false` to the SDK, or set `DO_NOT_TRACK=1` or `SBOX_TELEMETRY_DISABLED=1`.
- Legal basis: legitimate interests, which are improving an open-source tool in a way that has minimal privacy impact and can be easily switched off.

### sbox cloud

| Data                                                                                                                                                                                         | Why                                                                     | Legal basis                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------- |
| **Account profile** from GitHub sign-in: name, email, avatar, and GitHub user ID, plus the sign-in tokens GitHub issues to us                                                                | To create and secure your account and contact you                       | Contract                                             |
| **Sign-in sessions**: the IP address and browser user agent recorded with each session                                                                                                       | To keep you signed in and spot suspicious sign-ins                      | Contract; legitimate interests (security)            |
| **Passkeys**: public-key credentials only (we never receive your private key or biometrics)                                                                                                  | Sign-in                                                                 | Contract                                             |
| **Workspaces, projects, team membership, and invitations** (including the email address of the person invited)                                                                               | To run the Service                                                      | Contract                                             |
| **sbox API keys**, stored only as hashes plus a short prefix so you can tell them apart                                                                                                      | To authenticate API calls                                               | Contract                                             |
| **Provider API keys** you store, which are encrypted, write-only, and never shown again (we keep the last four characters as a hint)                                                         | To forward your sandbox requests to your providers                      | Contract                                             |
| **Sandbox metadata**: IDs, provider, lifetimes, sizes, and state                                                                                                                             | Dashboard, spend estimates, cleanup of abandoned sandboxes, and support | Contract                                             |
| **Usage events**: operation type, timestamp, latency, success or failure, exit code, bytes transferred, error code, sandbox ID, project, and an optional end-customer ID _you_ choose to tag | Usage views, spend estimates, provider health, and debugging            | Contract; legitimate interests (service reliability) |
| **End customers**: the end-customer IDs you send, plus any display name and budget you set for them                                                                                          | Per-customer usage and caps                                             | Contract                                             |
| **Spend estimates, budget settings, and alert records**                                                                                                                                      | Alerts and caps                                                         | Contract                                             |
| **Webhook URLs**, with signing secrets stored encrypted                                                                                                                                      | To deliver alerts to you                                                | Contract                                             |
| **Activity log**: who did what in a workspace, and to what (for example a key name, a provider, or an invited email)                                                                         | Security and auditing for your team                                     | Contract; legitimate interests (security)            |
| **Rate-limit counters**, keyed by API key, and by IP address for failed authentication attempts and waitlist sign-ups                                                                        | To protect the Service and your provider accounts                       | Legitimate interests (security)                      |
| **Billing**: plan, subscription status, and the customer and subscription IDs from Dodo Payments                                                                                             | To manage your plan                                                     | Contract; legal obligation (records)                 |
| **Emails we send** through Resend, such as budget alerts and service notices, plus delivery status                                                                                           | To deliver alerts and notices                                           | Contract; legitimate interests                       |
| **Waitlist**: your email address, if you join the waitlist before launch                                                                                                                     | To tell you when you can get access                                     | Consent (you can unsubscribe at any time)            |

The dashboard doesn't use PostHog or any other analytics.

**What we don't store:** the input and output of commands, and the file contents that pass through the gateway. These are streamed between you and your provider and aren't kept. Our gateway doesn't write them to logs either; its logs record operation names, error types, and IDs.

**Payments:** Dodo Payments is our Merchant of Record and collects your payment details directly, under [its own privacy policy](https://dodopayments.com/privacy-policy). We never receive your full card number.

We don't sell personal data, and we don't use it for third-party advertising.

## 2. How long we keep data

| Data                                                                    | Retention                                                                                                                                                                                   |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account, workspace, and project data                                    | While your account is active, then deleted within 30 days of account or workspace deletion (undo is possible during the first 7 days)                                                       |
| Provider API keys                                                       | Until you delete them, or until a workspace deletion completes. A deleted key's encrypted copy is kept only while a sandbox created with it may still be running, then purged automatically |
| Raw usage events                                                        | 90 days. Hourly and daily usage totals are kept for the life of the workspace                                                                                                               |
| Sandbox metadata, end customers, spend estimates, and budget settings   | For the life of the workspace                                                                                                                                                               |
| Activity log                                                            | 1 year [CONFIRM]                                                                                                                                                                            |
| Sign-in sessions                                                        | Until the session expires or you sign out                                                                                                                                                   |
| Rate-limit counters                                                     | Minutes to an hour (the length of the rate-limit window)                                                                                                                                    |
| Server and security logs                                                | A short period set by our hosting provider, usually days                                                                                                                                    |
| Website analytics, docs chat conversations, and SDK telemetry (PostHog) | Up to 12 months [CONFIRM]                                                                                                                                                                   |
| Waitlist emails                                                         | Until you unsubscribe, or 12 months after sbox cloud launches, whichever comes first                                                                                                        |
| Billing records                                                         | As long as tax and accounting law requires (held mostly by Dodo Payments)                                                                                                                   |
| Backups                                                                 | Overwritten within 35 days [CONFIRM]                                                                                                                                                        |

## 3. Who we share data with

We use the service providers ("subprocessors") listed on our [Subprocessors page](/subprocessors). They include database hosting, website and API hosting, rate limiting, email, payments, analytics, sign-in, and the docs chat. Each one gets only the data it needs to do its job.

When you use sbox cloud, we also send your sandbox requests to **the sandbox providers you've connected**, using your keys. Those providers handle the data under their own terms with you.

We may also disclose data if the law requires it, to protect our rights or users' safety, or as part of a transfer of the business (for example, to a company set up to run sbox, or in a merger or acquisition). In a transfer, we'll give notice.

## 4. International transfers

sbox is operated from India. Our main infrastructure is in the **United States**: our database runs on MongoDB Atlas in AWS us-east-1, and our website, dashboard, and API run on Vercel in its US East (iad1) region. Your data is therefore stored in the United States and accessed from India. If you're in the EEA, the UK, or Switzerland, we rely on the European Commission's Standard Contractual Clauses (with the UK Addendum where relevant), or the EU–US Data Privacy Framework where a provider is certified under it, together with safeguards such as encryption.

## 5. Your rights

Depending on where you live (for example, under the GDPR, the UK GDPR, India's Digital Personal Data Protection Act, or California law), you may have the right to:

- access the personal data we hold about you, and get a copy;
- correct it;
- delete it;
- restrict or object to some processing, including processing based on legitimate interests;
- receive your data in a portable format;
- withdraw consent at any time (this doesn't affect processing that already happened);
- nominate someone to exercise your rights if you die or become unable to;
- complain to your local data protection authority.

**How to exercise them:** email [privacy@sbox-sdk.dev](mailto:privacy@sbox-sdk.dev) from your account email. This is also our contact for grievances. You can also delete workspaces yourself in the dashboard. We'll answer within one month (45 days for California requests). We may need to verify your identity first.

To opt out of SDK telemetry, use `telemetry: false` or `DO_NOT_TRACK=1`. To opt out of website analytics, turn on your browser's Do Not Track setting, or block `/ingest` requests with a content blocker.

## 6. Cookies and similar technologies

| Cookie / storage                            | Where                 | Purpose                                                                      | Type               |
| ------------------------------------------- | --------------------- | ---------------------------------------------------------------------------- | ------------------ |
| `__Secure-sbox.session_token`               | platform.sbox-sdk.dev | Keeps you signed in (up to 7 days, renewed while you use the dashboard)      | Strictly necessary |
| Short-lived `sbox.*` cookies during sign-in | platform.sbox-sdk.dev | Protect the GitHub and passkey sign-in steps; they expire within minutes     | Strictly necessary |
| `sbox_banner`                               | platform.sbox-sdk.dev | Remembers that you closed the announcement banner for this sign-in (30 days) | Functional         |
| `__ai_search_input` (local storage)         | www.sbox-sdk.dev      | Keeps your unsent docs chat question across a reload                         | Functional         |
| Theme preference (local storage)            | www.sbox-sdk.dev      | Remembers light or dark mode, if you change it                               | Functional         |

The website sets **no analytics or advertising cookies**: PostHog runs in memory only, as described above. The dashboard has no analytics. We don't need consent for strictly necessary or functional storage, so there's no cookie banner. You can block cookies in your browser, but you won't be able to sign in to sbox cloud without the session cookie.

## 7. Security

We encrypt data in transit with TLS. Provider API keys are protected with envelope encryption: each key is encrypted with AES-256-GCM under its own data key, and the data keys are wrapped by a master key held on our servers. Access to production systems is restricted. See our [Security page](/security) for details. No system is perfectly secure. If we learn of a breach that affects your personal data, we'll notify you and regulators as the law requires.

## 8. Children

The Service is for developers and businesses. sbox cloud requires users to be at least 18, and the website isn't directed at children. We don't knowingly collect children's data. If you think a child has given us personal data, contact [privacy@sbox-sdk.dev](mailto:privacy@sbox-sdk.dev) and we'll delete it.

## 9. Changes

We'll post updates here and change the effective date. For material changes, we'll notify account holders by email or in the dashboard at least 30 days before the changes take effect.

## 10. Contact

[LEGAL ENTITY NAME — owner to fill] (sbox) · [REGISTERED ADDRESS — owner to fill] · [privacy@sbox-sdk.dev](mailto:privacy@sbox-sdk.dev)
