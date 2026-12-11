These terms are an agreement between you and **[LEGAL ENTITY NAME — owner to fill]**, [REGISTERED ADDRESS — owner to fill], the operator of sbox ("sbox", "we", "us"). They cover **sbox cloud** (Sandbox Cloud): the dashboard at platform.sbox-sdk.dev, the API at api.sbox-sdk.dev, and related services (together, the "Service").

sbox cloud is in **invite-only beta**. Features, limits, and pricing may change while it is in beta, and section 9 applies with particular force.

The open-source `sbox-sdk` package is licensed separately under the MIT License. These terms don't change that license. They apply only when you use the SDK with sbox cloud.

If you use the Service on behalf of a company or other organization, you confirm that you have authority to bind it, and "you" means that organization.

## 1. What sbox cloud does

sbox cloud is a gateway. You connect your own accounts with sandbox providers such as E2B, Daytona, Modal, and Vercel Sandbox by storing your API keys with us. sbox forwards your sandbox requests (create, exec, file operations, and similar) to those providers using your keys.

- **Compute is billed by your providers.** Today, sandboxes run in your provider accounts, and the provider bills you directly.
- **We don't store your command input or output, or file contents.** Those streams pass through the gateway but aren't kept.
- We do store metadata about your sandboxes and usage. The [Privacy Policy](/privacy) explains what we store and why.

## 2. Accounts

- You sign in with GitHub, and you can add passkeys. Keep your sign-in methods and sbox API keys secure. You're responsible for everything done under your account and API keys.
- Give us accurate information, and keep your contact email current. We send security and billing notices there.
- You must be at least **18 years old** to use the Service.
- Workspace owners control who on their team has access, and they're responsible for what team members do.
- Tell us right away at [security@sbox-sdk.dev](mailto:security@sbox-sdk.dev) [CONFIRM] if you think your account or keys have been compromised.

## 3. Your provider accounts and costs

**You're responsible for your provider accounts and everything you're charged there.** That includes:

- following each provider's terms, pricing, quotas, and acceptable-use rules;
- every charge your provider bills for sandboxes created or run through sbox, including sandboxes started by your code, your team, your end customers, or anyone using your sbox API keys;
- rotating or revoking provider keys if you think they've been exposed. You can delete a key from sbox at any time. You should also revoke it with the provider.

We aren't a party to your agreement with any provider. We aren't responsible for a provider's outages, pricing changes, data handling, or account decisions such as suspensions.

## 4. Spend estimates, budgets, and caps

sbox shows spend **estimates** and lets you set budget alerts and caps. Please read this section carefully:

- **Estimates aren't bills.** We calculate them from usage we observe and from public or configured pricing. They can be late, incomplete, or wrong. Your provider's invoice is the only authoritative figure.
- **Caps are best-effort.** When a cap is reached, sbox tries to stop _new_ sandboxes from being created through the gateway. A cap **doesn't guarantee** that spending will stop. In particular:
  - sandboxes that are already running keep running, and keep costing money, until they time out or you stop them;
  - activity that doesn't go through sbox (for example, direct calls to your provider) isn't seen or limited;
  - delays, outages, or estimation errors can let spending go past a cap.
- Alerts can be delayed or fail to arrive. Email, webhooks, and other channels aren't guaranteed.

If you need a hard spending limit, set it directly with your provider as well. We aren't liable for provider charges, including charges above a budget or cap you set in sbox.

## 5. Acceptable use

You must follow the [Acceptable Use Policy](/acceptable-use), which is part of these terms. We may enforce rate limits and usage limits to protect the Service.

## 6. Plans, fees, and payment

- sbox cloud has a free plan and paid plans. Current plans, prices, and limits are shown in the dashboard before you subscribe. Plan limits and features may change as described in section 13.
- **Dodo Payments is our Merchant of Record.** You buy paid plans from Dodo Payments. Dodo processes your payment details, issues invoices, and collects and remits sales tax, VAT, GST, and similar taxes. Dodo's own terms and privacy policy also apply to your purchase. We never receive your full card details.
- Paid plans renew automatically at the end of each billing period until you cancel. You can cancel at any time from the billing page in the dashboard (through the Dodo Payments customer portal) or by emailing [support@sbox-sdk.dev](mailto:support@sbox-sdk.dev) [CONFIRM]. Cancellation takes effect at the end of the current billing period, and you keep paid features until then.
- **Refunds.** We don't give refunds or credits for partial billing periods, unused features, or downgrades, except where the law requires it. Because Dodo Payments is the seller of record, any refund required by law is issued through Dodo.
- **Failed payments.** If a renewal payment fails, you have a **7-day grace period** to update your payment method. After that, we may move your workspace to the free plan.
- Our fees cover sbox cloud only. **Provider compute charges are separate.** You pay them to your providers.

## 7. Your data

- You own the data you put into the Service ("Customer Data"). You give us permission to host, process, and transmit it only as needed to run, secure, and support the Service, and as described in the Privacy Policy.
- If you send us personal data about your own end customers (for example, an end-customer ID you choose to tag on requests), the [Data Processing Addendum](/dpa) applies, and we act as your processor. The DPA is part of these terms; you accept it when you accept these terms.
- We may use aggregated, de-identified data to operate and improve the Service, such as provider latency and error rates. That data doesn't identify you or your end customers.

## 8. Feedback

If you send us suggestions, we may use them without any obligation to you.

## 9. Invite-only beta; no warranty

sbox cloud is a new service in invite-only beta. **The Service is provided "as is" and "as available."** To the extent the law allows, we disclaim all warranties, whether express or implied. That includes merchantability, fitness for a particular purpose, non-infringement, and any warranty that the Service will be uninterrupted, error-free, or secure, or that spend estimates, provider health signals, or alerts will be accurate or timely.

We don't offer a service level agreement (SLA).

## 10. Limitation of liability

To the extent the law allows:

- Neither party is liable for indirect, incidental, special, consequential, or punitive damages, or for lost profits, revenue, or data. **This includes charges from your sandbox providers.**
- Each party's total liability arising from these terms or the Service is limited to **the greater of (a) the fees you paid us in the 12 months before the claim, or (b) US$100**.

These limits don't apply to liability that can't be limited by law, such as liability for fraud or, where applicable, for death or personal injury caused by negligence.

## 11. Indemnity

You'll defend and indemnify us against third-party claims arising from your use of the Service in breach of these terms or the Acceptable Use Policy, or from your violation of a provider's terms.

## 12. Suspension and termination

- **You** can stop using the Service at any time. You can delete a workspace from its settings in the dashboard, and you can ask us to delete your account by emailing [support@sbox-sdk.dev](mailto:support@sbox-sdk.dev).
- **We** may suspend or end your access if you materially breach these terms, if you create a security or legal risk, if your use harms a provider or other customers, or if your payment fails. Where it's reasonable, we'll give you notice and a chance to fix the problem first. For serious abuse or security risks, we may act immediately.
- We may discontinue the Service with at least **30 days'** notice. If we do, we'll refund any prepaid fees for the unused period.

**What happens to your data:**

- Deleting a workspace or account completes within **30 days**; you can undo it during the first 7 days. sbox never destroys sandboxes in your provider accounts when you delete.
- When you delete a workspace, its sbox API keys stop working, and its stored provider keys are removed when the deletion completes. When you delete a single provider key, we keep the encrypted copy only while a sandbox created with that key may still be running, so it can still be reached and stopped; it's purged automatically after that.
- Other Customer Data is deleted when the deletion completes. Backups are overwritten within a further 35 days [CONFIRM].
- We may keep limited records as required by law, or as needed to resolve disputes and prevent abuse, such as billing records held by Dodo Payments or abuse reports.
- If you'd like a copy of your data before deletion, email [support@sbox-sdk.dev](mailto:support@sbox-sdk.dev) and we'll provide what we reasonably can in a common format.

Sections 3, 4, 7, 9, 10, 11, 12, and 14 survive termination.

## 13. Changes

We may update the Service and these terms. For material changes to these terms, we'll give at least **30 days'** notice by email or in the dashboard, unless the change is required by law or addresses a security issue. If you keep using the Service after a change takes effect, you accept the change. If you don't agree, you can stop using the Service and cancel your plan.

## 14. Governing law and disputes

These terms are governed by the laws of **[GOVERNING LAW — owner to fill]**, excluding its conflict-of-laws rules. The courts of **[JURISDICTION — owner to fill]** have exclusive jurisdiction over disputes arising from these terms or the Service. Nothing here takes away mandatory consumer protections you may have where you live.

## 15. General

- These terms, together with the Acceptable Use Policy, the Privacy Policy, and the DPA, are the whole agreement between us about the Service.
- If any part is found unenforceable, the rest still applies.
- If we don't enforce a right, we haven't waived it.
- You may not assign these terms without our consent. We may assign them to a company we set up to run sbox, or in connection with a merger, acquisition, or sale of assets.
- Neither party is responsible for delays caused by events beyond its reasonable control, including provider outages.
- We'll send notices to your account email. Send notices to us at [support@sbox-sdk.dev](mailto:support@sbox-sdk.dev).

## Contact

[LEGAL ENTITY NAME — owner to fill] (sbox) · [REGISTERED ADDRESS — owner to fill] · [support@sbox-sdk.dev](mailto:support@sbox-sdk.dev)
