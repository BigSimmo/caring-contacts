<!-- prettier-ignore-start -->

<!-- BEGIN:shared-cloud-working-rules -->
# Shared working rules

Shared working rules live in the `ai-rules` repository (`core.md`, with detail in `working-rules.md` and `AGENT-CONTRACT.md`). Local and configured cloud hosts load `core.md` via global rules; hosted repository sessions without a local copy should read `core.md` from `ai-rules` directly. Do not copy shared rules into this file. For repository context and memory rules, read `docs/agents/shared-context-and-memory.md`.
<!-- END:shared-cloud-working-rules -->

<!-- prettier-ignore-end -->

# Caring Contacts project instructions

This is the standalone Caring Contacts repository. Read `README.md` for current project context and `docs/NEXT-STEPS.md` for owner-only prerequisites and outstanding clinical/privacy approval. Open only the relevant product, design, hazard, governance or verification documents for the task. Their current scoped safeguards remain binding; historical test counts are not fresh verification.

The repository documents a synthetic prototype, not approval for real patients. Use invented data. Real sending, live providers, production data, credentials, migrations, hosting and clinical release require their separately applicable authority and documented prerequisites. Do not run the sender, contact a real number or use a live database merely to test an instruction change. Database checks use a disposable local database as documented.

Keep Caring Contacts separate from PsychSift and Ward Flow. Its extraction history does not transfer their branch, remote, provider, deployment or model policies. Preserve this repository's security, privacy, sending, approval and governance controls. Shared personal preferences operate within the host hierarchy and complement these project safeguards.

Before writing, establish the actual checkout, branch, dirty state and ownership; preserve concurrent work. Use this repository's current README/package scripts and relevant docs for proportionate checks at the requested stage. An instruction-only edit does not authorize installing dependencies, launching providers, running broad release tests, committing, pushing or deploying.

For coding-task lifecycle and sanitised local handoff, read [task receipt guidance](docs/task-receipts.md).
