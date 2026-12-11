This Data Processing Addendum ("DPA") is part of the [Terms of Service](/terms) (the "Agreement") between **[LEGAL ENTITY NAME — owner to fill]**, [REGISTERED ADDRESS — owner to fill], the operator of sbox ("sbox"), and the customer that accepted the Agreement ("Customer"). It applies when sbox processes Customer Personal Data on Customer's behalf. If this DPA conflicts with the Agreement, this DPA controls for data protection matters.

Customer accepts this DPA by accepting the Terms of Service; no separate signature is needed. If Customer needs a countersigned copy, email [privacy@sbox-sdk.dev](mailto:privacy@sbox-sdk.dev) [CONFIRM].

## 1. Definitions

- **Data Protection Law:** the GDPR, the UK GDPR and Data Protection Act 2018, the Swiss FADP, India's Digital Personal Data Protection Act 2023, the CCPA/CPRA, and other privacy laws that apply.
- **Customer Personal Data:** personal data that Customer submits to sbox cloud and that sbox processes on Customer's behalf, as described in Annex 1.
- **Subprocessor:** a third party that sbox engages to process Customer Personal Data.
- **Security Incident:** a breach of security that leads to accidental or unlawful destruction, loss, alteration, unauthorized disclosure of, or access to Customer Personal Data.

Other terms such as "controller", "processor", and "processing" have the meanings given in Data Protection Law.

## 2. Roles

- Customer is the **controller**, or a processor acting for its own controller. sbox is the **processor**, or a subprocessor in that case.
- sbox is an independent **controller** for account and billing data about Customer's own users, as set out in the [Privacy Policy](/privacy). That data isn't covered by this DPA.
- Customer's **sandbox providers** (for example E2B, Daytona, Modal, and Vercel Sandbox) aren't sbox's subprocessors. Customer chooses them and contracts with them directly. sbox forwards requests to them only on Customer's instruction.

## 3. Processing instructions

sbox processes Customer Personal Data only:

- to provide the Service under the Agreement;
- on Customer's documented instructions, which include the Agreement, this DPA, and Customer's configuration of the Service;
- as required by law. If the law requires other processing, sbox will tell Customer first unless the law forbids it.

sbox will tell Customer if it believes an instruction violates Data Protection Law. sbox won't sell or share Customer Personal Data (as those terms are defined under the CCPA). It also won't combine that data with other data, or use it outside the direct business relationship, except as the law allows for service providers.

## 4. Confidentiality

Everyone at sbox who can access Customer Personal Data is bound by confidentiality obligations. Access is limited to people who need it to run, secure, or support the Service.

## 5. Security

sbox maintains the technical and organizational measures in Annex 2 and may update them, as long as the overall level of protection doesn't decrease.

## 6. Subprocessors

- Customer gives general authorization for the Subprocessors listed on the [Subprocessors page](/subprocessors).
- sbox will give at least **30 days' notice** [CONFIRM] before adding or replacing a Subprocessor, by email to workspace owners and by updating the Subprocessors page.
- Customer may object on reasonable data protection grounds within that notice period. The parties will discuss it in good faith. If they can't resolve the objection, Customer may terminate the affected part of the Service and receive a refund of prepaid fees for the unused period.
- sbox puts data protection terms in place with each Subprocessor that are at least as protective as this DPA, and remains responsible for its Subprocessors.

## 7. International transfers

Customer Personal Data is stored mainly in the **United States** and accessed from **India**. For transfers out of the EEA, the UK, or Switzerland to a country without an adequacy decision:

- the EU **Standard Contractual Clauses** (Commission Decision 2021/914) are incorporated by reference: **Module 2** (controller to processor) and, where Customer is a processor, **Module 3** (processor to processor);
- Clause 7 (docking clause) applies. In Clause 9, Option 2 (general authorization) applies, with the notice period in section 6. The optional wording in Clause 11 doesn't apply. In Clauses 17 and 18, the governing law and courts are those of **[EU MEMBER STATE — owner to fill]**;
- Annexes I and II of the SCCs are completed by Annexes 1 and 2 of this DPA. Annex III is the Subprocessor list;
- for UK transfers, the UK **International Data Transfer Addendum** applies. For Swiss transfers, the SCCs apply with references read as references to the FADP;
- where a recipient is certified under the EU–US Data Privacy Framework (or its UK and Swiss extensions), sbox may rely on that certification instead.

## 8. Assistance and data subject requests

If sbox receives a request from one of Customer's data subjects, it will forward the request to Customer without responding, unless Customer authorizes a response. Considering the nature of the processing, sbox will reasonably help Customer with:

- data subject requests;
- security;
- breach notification;
- data protection impact assessments;
- consultations with supervisory authorities.

To delete data tied to a particular end-customer ID, Customer can email [privacy@sbox-sdk.dev](mailto:privacy@sbox-sdk.dev) from a workspace owner's account email.

## 9. Security Incidents

sbox will notify Customer **without undue delay, and in any case within 72 hours** [CONFIRM], after becoming aware of a Security Incident affecting Customer Personal Data. The notice will include what sbox knows at the time: the nature of the incident, the categories and approximate volume of data affected, likely consequences, and the measures taken or proposed. sbox will send updates as it learns more. Notifying Customer isn't an admission of fault.

## 10. Deletion and return

When the Agreement ends, or when Customer deletes a workspace, sbox will delete Customer Personal Data **within 30 days**. Backups will be overwritten within a further 35 days [CONFIRM]. Before the Agreement ends, Customer may ask for a copy of available data by emailing [support@sbox-sdk.dev](mailto:support@sbox-sdk.dev). sbox may keep data where the law requires it, and that data stays protected under this DPA.

## 11. Audits

sbox will make available the information reasonably needed to demonstrate compliance with this DPA, including written answers to one security questionnaire **per year**. sbox does **not** currently hold a SOC 2 or ISO 27001 certification. If the information sbox provides isn't enough, or if a regulator requires it, Customer may audit sbox, at Customer's cost, no more than once a year. The audit requires 30 days' notice and must happen during business hours under confidentiality terms, and it can't include other customers' data.

## 12. Liability

Each party's liability under this DPA is subject to the limitations in the Agreement, unless Data Protection Law doesn't allow that limitation.

---

## Annex 1: Details of processing

|                                 |                                                                                                                                                                                                                                                                                        |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Subject matter and duration** | Providing sbox cloud for the term of the Agreement, plus the deletion period in section 10                                                                                                                                                                                             |
| **Nature and purpose**          | Hosting, storing, and transmitting data to forward sandbox operations to Customer's providers, record usage, estimate spend, enforce caps, send alerts, and keep an activity log                                                                                                       |
| **Data subjects**               | Customer's end customers (when Customer tags requests with an end-customer ID); Customer's team members as they appear in the activity log; any individuals whose data appears in sandbox metadata, webhook URLs, or values Customer configures                                        |
| **Categories of data**          | End-customer identifiers and display names chosen by Customer; usage events (operation, timestamp, latency, success, exit code, bytes transferred, error code); sandbox metadata (IDs, provider, lifetimes, sizes); spend estimates linked to an end-customer ID; activity log entries |
| **Transient data**              | Command input and output and file contents in sandbox operations pass through the gateway in transit only. They aren't stored or logged                                                                                                                                                |
| **Special category data**       | None intended. Customer shouldn't use sensitive or directly identifying values, such as email addresses, as end-customer IDs. Use pseudonymous IDs                                                                                                                                     |
| **Frequency**                   | Continuous                                                                                                                                                                                                                                                                             |
| **Retention**                   | Raw usage events: 90 days. Usage totals and other data: for the term of the Agreement, plus section 10                                                                                                                                                                                 |

**Parties.** Data exporter: Customer, with contact details from Customer's account. Data importer: [LEGAL ENTITY NAME — owner to fill] (sbox), [REGISTERED ADDRESS — owner to fill], [privacy@sbox-sdk.dev](mailto:privacy@sbox-sdk.dev).

**Competent supervisory authority:** determined under Clause 13 of the SCCs.

## Annex 2: Technical and organizational measures (summary)

- **Encryption in transit:** HTTPS with TLS 1.2 or later and HSTS on all public endpoints [CONFIRM], and encrypted connections to Subprocessors.
- **Encryption at rest:** the database is encrypted at rest (MongoDB Atlas). Provider API keys also use envelope encryption: each key is encrypted with AES-256-GCM under its own fresh data key, bound to its workspace, credential, and provider, and each data key is wrapped by a master key held on sbox's servers. The dashboard never holds the master key; the API alone encrypts and decrypts provider keys. Keys are write-only and never returned by the API or dashboard.
- **Secrets:** sbox API keys are stored only as hashes. Webhook signing secrets are stored encrypted.
- **Access control:** production access is limited to the operator of sbox. Customer access is scoped to workspaces with role-based membership. Sign-in uses GitHub OAuth and passkeys.
- **Data minimization:** command input and output aren't stored or logged. End-customer IDs are optional and chosen by Customer.
- **Logging and monitoring:** a workspace activity log, plus short-lived infrastructure logs.
- **Resilience:** managed database backups, kept up to 35 days [CONFIRM]. Rate limiting and shared provider health checks run through Upstash Redis.
- **Development:** code changes are made through pull requests in version control, and dependencies are kept up to date.
- **Incident response:** the notification commitment in section 9.
- **Vulnerability disclosure:** [security@sbox-sdk.dev](mailto:security@sbox-sdk.dev) [CONFIRM], as described on the [Security page](/security).
