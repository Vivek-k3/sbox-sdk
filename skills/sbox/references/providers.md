# Providers

Import a provider from its own subpath, install its peer package, and pass credentials from the environment. Required variables come first. Without a required value the provider fails with `Unauthorized` or a missing-option error.

```ts
import { createSandboxClient } from "sbox-sdk";
import { daytona } from "sbox-sdk/daytona";

const client = createSandboxClient({
  provider: daytona({ apiKey: process.env.DAYTONA_API_KEY }),
});
const check = await client.verify();
console.log(check.ok);
```

`client.verify()` checks credentials without creating a sandbox. The same check from a shell: `npx sbox-sdk verify <provider>`. Capability tables: `npx sbox-sdk caps <provider>`.

| Provider id          | Import                                                            | Peer package                      | Required env                                                                  | Optional env                                                             |
| -------------------- | ----------------------------------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `e2b`                | `import { e2b } from "sbox-sdk/e2b"`                              | `@e2b/code-interpreter`           | `E2B_API_KEY`                                                                 | `E2B_DOMAIN`                                                             |
| `daytona`            | `import { daytona } from "sbox-sdk/daytona"`                      | `@daytona/sdk`                    | `DAYTONA_API_KEY`                                                             | `DAYTONA_TARGET`                                                         |
| `vercel`             | `import { vercel } from "sbox-sdk/vercel"`                        | `@vercel/sandbox`                 | `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID`, or `VERCEL_OIDC_TOKEN` |                                                                          |
| `modal`              | `import { modal } from "sbox-sdk/modal"`                          | `modal`                           | `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`                                        | `MODAL_ENVIRONMENT`                                                      |
| `docker`             | `import { docker } from "sbox-sdk/docker"`                        | none                              | none                                                                          | `DOCKER_HOST`                                                            |
| `microsandbox`       | `import { microsandbox } from "sbox-sdk/microsandbox"`            | `microsandbox`                    | none                                                                          | `MSB_IMAGE`                                                              |
| `microsandbox-cloud` | `import { microsandboxCloud } from "sbox-sdk/microsandbox-cloud"` | `microsandbox`                    | `MSB_API_KEY`, or `MSB_PROFILE`                                               | `MSB_API_URL`, `MSB_IMAGE`                                               |
| `agentos`            | `import { agentos } from "sbox-sdk/agentos"`                      | `@rivet-dev/agentos-core`         | none                                                                          |                                                                          |
| `tensorlake`         | `import { tensorlake } from "sbox-sdk/tensorlake"`                | `tensorlake`                      | `TENSORLAKE_API_KEY`                                                          | `TENSORLAKE_PROJECT_ID`                                                  |
| `superserve`         | `import { superserve } from "sbox-sdk/superserve"`                | `@superserve/sdk`                 | `SUPERSERVE_API_KEY`                                                          | `SUPERSERVE_BASE_URL`                                                    |
| `sprites`            | `import { sprites } from "sbox-sdk/sprites"`                      | `@fly/sprites`                    | `SPRITES_TOKEN`                                                               | `SPRITES_BASE_URL`                                                       |
| `fly`                | `import { fly } from "sbox-sdk/fly"`                              | none                              | `FLY_API_TOKEN`, `FLY_APP_NAME`                                               | `FLY_REGION`                                                             |
| `freestyle`          | `import { freestyle } from "sbox-sdk/freestyle"`                  | `freestyle`                       | `FREESTYLE_API_KEY`                                                           | `FREESTYLE_BASE_URL`                                                     |
| `together`           | `import { together } from "sbox-sdk/together"`                    | `together-sandbox`                | `TOGETHER_API_KEY`                                                            | `TOGETHER_BASE_URL`                                                      |
| `upstash-box`        | `import { upstashBox } from "sbox-sdk/upstash-box"`               | `@upstash/box`                    | `UPSTASH_BOX_API_KEY`                                                         | `UPSTASH_BOX_BASE_URL`                                                   |
| `styne`              | `import { styne } from "sbox-sdk/styne"`                          | none                              | `STYNE_API_KEY`                                                               | `STYNE_REGION`                                                           |
| `agent37`            | `import { agent37 } from "sbox-sdk/agent37"`                      | none                              | `AGENT37_API_KEY`                                                             | `AGENT37_INSTANCE_TYPE`, `AGENT37_REGION`                                |
| `boat`               | `import { boat } from "sbox-sdk/boat"`                            | `@boatdev/sdk`                    | `BOAT_API_KEY`                                                                | `BOAT_API_BASE`                                                          |
| `instabox`           | `import { instabox } from "sbox-sdk/instabox"`                    | `@insforge/instabox-sdk`          | `INSTABOX_API_KEY`                                                            | `INSTABOX_API_URL`                                                       |
| `baseten`            | `import { baseten } from "sbox-sdk/baseten"`                      | `@basetenlabs/sandbox`            | `BASETEN_API_KEY`                                                             | `BASETEN_TEAM_ID`, `BASETEN_REGION`, `BASETEN_IMAGE`, `BASETEN_BASE_URL` |
| `buddy`              | `import { buddy } from "sbox-sdk/buddy"`                          | `@buddy-works/sandbox-sdk`        | `BUDDY_TOKEN`, `BUDDY_WORKSPACE`, `BUDDY_PROJECT`                             | `BUDDY_REGION`, `BUDDY_API_URL`                                          |
| `luxor`              | `import { luxor } from "sbox-sdk/luxor"`                          | `@luxorai/sandbox`                | `LUXOR_API_KEY`, or `LUXOR_AUTH_TOKEN`                                        | `LUXOR_API_ENDPOINT`                                                     |
| `archil`             | `import { archil } from "sbox-sdk/archil"`                        | `disk`                            | `ARCHIL_API_KEY`                                                              | `ARCHIL_REGION`, `ARCHIL_BASE_URL`                                       |
| `boxd`               | `import { boxd } from "sbox-sdk/boxd"`                            | `@boxd-sh/sdk`                    | `BOXD_API_KEY`, or `BOXD_TOKEN`                                               | `BOXD_ORG`, `BOXD_REGION`, `BOXD_BASE_URL`                               |
| `maritime`           | `import { maritime } from "sbox-sdk/maritime"`                    | `maritime-sdk`                    | `MARITIME_API_KEY`                                                            | `MARITIME_API_URL`                                                       |
| `blaxel`             | `import { blaxel } from "sbox-sdk/blaxel"`                        | `@blaxel/core`                    | `BL_API_KEY`, `BL_WORKSPACE`                                                  |                                                                          |
| `beam`               | `import { beam } from "sbox-sdk/beam"`                            | `@beamcloud/beam-js`              | `BEAM_TOKEN`, `BEAM_WORKSPACE_ID`                                             |                                                                          |
| `railway`            | `import { railway } from "sbox-sdk/railway"`                      | `railway`                         | `RAILWAY_TOKEN`, or `RAILWAY_API_TOKEN` with `RAILWAY_ENVIRONMENT_ID`         |                                                                          |
| `northflank`         | `import { northflank } from "sbox-sdk/northflank"`                | `@northflank/js-client`           | `NORTHFLANK_API_TOKEN`, `NORTHFLANK_PROJECT_ID`                               | `NORTHFLANK_TEAM_ID`                                                     |
| `morph`              | `import { morph } from "sbox-sdk/morph"`                          | `morphcloud`                      | `MORPH_API_KEY`                                                               |                                                                          |
| `aws-lambda`         | `import { awsLambda } from "sbox-sdk/aws-lambda"`                 | `@aws-sdk/client-lambda-microvms` | `AWS_REGION`, `AWS_LAMBDA_MICROVM_IMAGE_ARN`                                  |                                                                          |

Other providers:

- `memory` (`import { memory } from "sbox-sdk/memory"`): in-process, no peer package, no credentials. The default when no provider is given. Use it for tests.
- `cloud` (`import { cloud } from "sbox-sdk/cloud"`): a client for an sbox gateway with one API key. It is async, so `await cloud({ apiKey: process.env.SBOX_API_KEY })`. It reads `SBOX_API_KEY` and optionally `SBOX_BASE_URL`. The hosted gateway is not generally available yet.
- Deprecated, do not use in new code: `cloudflare`, `codesandbox`, `runloop`.

Many providers support different features. Do not assume `code`, `ports`, `snapshots`, `pty` or `network` exist. For exact behavior of one provider, fetch `https://www.sbox-sdk.dev/llms.mdx/adapters/<provider>`.
