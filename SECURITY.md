# Security boundaries

Credentials belong in the operator's environment or private local configuration,
not commits, client-side state, public logs, Issues or PRs. Do not print `.env` or
raw provider payloads. Use `npm run security:scan` before publishing changes or
artifacts that could contain private data.

If a credential is exposed, inform the owner; do not silently rotate it or switch
providers. The operator controls credential changes and any explicit plaintext
transport opt-in.

The ARC model tools do not expose an unrestricted host shell, arbitrary host
filesystem, or generic network access. In `minimal-v2`/`current-v2`, native file
tools (`read`, `edit`, `write`, `grep`, `find`, `ls`) are strictly jailed to the
per-game workspace (rejecting `~`, NUL bytes, traversal escapes, symlinks via
`O_NOFOLLOW`, hardlinks, `environment_files/`, `runs/private/`, and `.env*`).
In `isolated-python`, `bash` and legacy `workspace_python` run inside an isolated
hardened container (`--network=none`, `--read-only`, `--cap-drop=ALL`,
`no-new-privileges`, `--pids-limit`, memory/CPU bounds) with zero provider/ARC/`PI_*`
secrets and never silently fall back to host execution. `host-jailed` is an
explicit opt-in mode with a scrubbed environment (`buildArcHostJailedChildEnvironment`)
attested honestly with `containerRequired: false` in `avo.run-capsule.v3`.
`PI_OFFLINE=1` is enforced so upstream coding-agent helpers never download binaries
from the network. Reuse the existing path, file, process and container ownership
helpers when modifying those boundaries.

Mission Control keeps provider configuration server-side and uses authenticated,
same-origin controls. Raw runs and scorecard tokens stay private; missing evidence
must not be replaced by invented values or another run's data.

The separate, explicitly selected `general-browser-v1` entry executes arbitrary
Python under a configured existing unprivileged account when the host is root,
or the current account otherwise. Python has that account's host filesystem,
subprocess and network authority. **Privilege separation is not a sandbox.**
Chrome retains its sandbox; no sandbox-disabling flags or system privilege
changes are supported. General tools are never ARC actions/observations.

General browser children receive a fresh allowlisted environment, private clean
profile/cwd/helper/runtime directories, and an owned loopback endpoint. Provider/
ARC/Cloud credentials, ambient proxies, loader paths and BU_AUTOSPAWN are absent.
Dotenv/logging flags precede package imports; exact manual loader roots reject
unexpected dotenv/helpers without reading values. These controls prevent automatic
ambient routing; authorized Python can deliberately read files/change its own
environment. Web data never expands task authority.

Root hosts retain the run parent and a private `host/` sibling for metadata and
output captures. Browser directories transfer through held descriptors, leaves
before parents; later screenshot creation runs only under the browser account.
PNG verification, registration and delivery bind to one bounded byte snapshot
and reject file changes.

General task code, stdout/stderr, PNGs, cookies, endpoints and artifacts stay in
private local run/temp directories and must not be published. The entry prints
structural counts only, not whole Pi events, task summaries or raw payloads.
Ownership cleanup is separate from process/business completion; interrupted
effects can be unknown and are never automatically replayed. See
[GENERAL_BROWSER.md](docs/GENERAL_BROWSER.md) for exact limits and boundaries.
