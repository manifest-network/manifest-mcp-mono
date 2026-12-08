# Fred PR #240 compatibility

[ENG-1028](https://linear.app/liftedinit/issue/ENG-1028) prepared this repository
against Fred revision `4f00091cd7ace41c92bb2d1ebcd2c1a68fb7d234` from
[PR #240](https://github.com/manifest-network/fred/pull/240). The submodule and
generated manifest artifacts now use Fred `main` at
`d9614e3c56c57fb7f637ec1f7823d424899f98b3` (PR #387), 70 commits after the
`v0.14.3` tag `d121e26`; no Fred release carries them yet. It adds
[PR #242](https://github.com/manifest-network/fred/pull/242), which fixes
[ENG-1055](https://linear.app/liftedinit/issue/ENG-1055),
[PR #243](https://github.com/manifest-network/fred/pull/243), the operator
controls of [PR #244](https://github.com/manifest-network/fred/pull/244) and
[PR #245](https://github.com/manifest-network/fred/pull/245), PRs #247
through #387, and the release cuts (#258, #286, #304, #308) to PR #240's merge.
Runtime clients continue defaulting to released Fred v0.13; PR240 behavior
requires explicit opt-in. Fred v0.14 is the first release with the PR240
contract. The final `v0.14.0` tag is the `v0.14.0-rc.1` commit `5f3341e`.

PR #243 adds tenant `410` answers with a `reason`: `backend_storage_lost` for a
lease whose backend an operator retired as lost, and `maintenance_expired` for a
restart or update older than the newest command Fred has accepted for the lease.
PR #242 adds `429` with `maintenance_capacity_reserved` when the provider's
shared maintenance capacity is held for tenants without pending work. A lost
lease's `/status` instead reports `provision_status: failed` with the failure
reason `BackendStorageLost`. Mono treats `reason` as an open string and records
any well-formed body `reason` as `details.provider_reason`. Only these three
exact status and reason pairs replace the exact-retry advice with a specific
`next_step`: a new key after `maintenance_expired`, no further maintenance or
restore after `backend_storage_lost`, and the same command for
`maintenance_capacity_reserved` once the tenant's command pending on another
lease completes. The automatic-retry veto and `outcome: 'unknown'` are
unchanged. `app_diagnostics` and the restore pre-flight report storage loss as
a definitive answer instead of the raw body. Fred gives these answers only
until the lease has ended and a later sweep prunes its placement record; it
then answers like any other ended lease.

PR #243 also lets an operator keep pre-PR240 clients working: a tenant address
listed in `maintenance_legacy_idempotency_tenants` may omit `Idempotency-Key`,
and Fred keys each such request by its single-use signed token, so every retry
is a new command, as in v0.13. Any other keyless restart or update receives
`400` (`Idempotency-Key header must occur exactly once`) before Fred records it.
In v0.13 mode mono reports that refusal as a command that did not run, with the
fix. The list holds exact addresses, so it suits a fixed agent wallet; an
application whose users sign with their own wallets, such as a browser front
end, should instead map each upgraded provider URL to `pr240` as it upgrades.
The list exists only in Fred v0.14: PR #312 removed it, so mono names `pr240`
as the fix and the list as a v0.14-only alternative.

PR #242 pins each admitted image to its lease and manifest. Resubmitting an
unchanged manifest, including an exact retry, reuses the pinned image even if
its tag has moved, and a restart reuses it too. To deploy new image content,
change the image reference, preferably to a digest. Image admission also
requires an HTTPS registry and enforces the provider's image size budget
(10 GiB by default), at most 128 layers, a manifest for the provider platform,
and supported layer contents; a refusal surfaces as `ImagePullFailed`, which a
`ready` lease can retain after a failed update.

## Client changes

- SDK clients accept `fredCompatibility: 'v0.13' | 'pr240'` or a map keyed by
  provider API URL. Unlisted providers use v0.13. Use `pr240` for providers
  running Fred v0.14, the first release with PR #240's contract, and `v0.13` for
  Fred v0.13.x. Deploy and maintenance calls
  can override the configured mode. Raw restart/update helpers take the mode
  after the optional key argument and also default to v0.13.
- Legacy restart/update omit the command header and returned key, so the v0.13
  browser CORS contract remains usable. Supplied keys are rejected locally.
  Legacy failures preserve recovery context and prevent automatic replay;
  reconcile lease status and releases before deliberately submitting again.
- PR240 restart/update send a canonical UUIDv4 command key. SDK lifecycle options
  use `idempotencyKey`; MCP input and result/error context use `idempotency_key`.
- In PR240, a lost response or 503 can leave an admitted command pending. Exact retries
  retain the key and final manifest bytes and use fresh authentication. Raw and
  high-level errors prevent generic automatic retries from creating new work.
- Readiness errors preserve their public subclasses, reason, timing, and failure
  guidance while identifying the accepted command. Native call deadlines remain
  timeouts. MCP error budgeting preserves the lease and command identity.
- Manifest validation applies the selected provider policy before mutation.
  The default preserves v0.13 admission; PR240 adds reserved Compose labels,
  Unicode case folding, and stricter user syntax. The vendored schema remains a
  PR240 drift/test artifact. Image-baked reserved labels also cause PR240
  admission refusal; rebuilding the image is required in that case. Since
  PR #242, the three exact Compose build stamps (`com.docker.compose.project`,
  `.service`, and `.version`) are the exception: Fred discards their image
  values, so Compose-built images carrying only those need no rebuild. Manifest
  labels with the `com.docker.compose.` prefix remain reserved.
- Previews identify their applied policy in `validation.fred_compatibility`.
  Standalone MCP preview with a provider map uses v0.13 until a provider is
  selected. Orchestrated previews use the selected provider's actual policy,
  including after edits, and show validation in the confirmation plan.
- Restore continues preserving both lease IDs after every uncertain POST result.
  A missing retention deadline is valid when age-based expiry is disabled.

See the [SDK command-key contract](library-usage.md#restarting-and-updating-with-a-command-key).
Legacy label and user-syntax admission deliberately matches v0.13; applying the
PR240 restrictions in both modes would reject previously accepted inputs. The
provider remains responsible for enforcing its admission rules.

MCP operators set `MANIFEST_FRED_COMPATIBILITY` to `v0.13`, `pr240`, or a JSON
provider URL map; the `FredMCPServer` constructor's `fredCompatibility` option
takes precedence. No provider version is inferred from a failed mutation.
Deduplication requires the upgraded provider: configuring an older Fred as PR240
cannot add that guarantee and can break browser CORS. Keep the restore safety fix
in any client release adopted for
the rollout; [ENG-980](https://linear.app/liftedinit/issue/ENG-980) tracks its
publication and consumer adoption.

## Devnet and verification

The local devnet independently defaults to `FRED_COMPATIBILITY=pr240`; this does
not change the SDK/MCP default. Its v0.13 mode uses a separate legacy backend
topology. Never start either mode against the other version's persisted authority.

The PR240 devnet builds Go 1.26.11 and includes `placement-preflight`. CI installs a
pinned compatible Docker daemon before checking the required server API floor.
The devnet launcher seals a fresh backend storage identity and runs the backend
natively on the Docker host under systemd. Stateful backend containers are
unsupported by the new writer inventory: their writable XFS-root mount covers
every tenant volume. Provider placement initialization and providerd remain
containerized and reach the native backend over verified HTTPS. Journals, the identity
anchor, XFS data, and provider state must remain together across restarts. The
initializers never reseal partial or existing authority. Follow
[local E2E setup](e2e-setup.md) for fresh setup or a complete disposable reset.
The pinned Fred no longer converts v0.13 data; upstream, that upgrade goes
through the final v0.14 release.

At the PR #242 pin, a restart or update can overlap admitted lifecycle work
whose outcome is not yet journaled: a maintenance just after Ready, a not yet
journaled close, or a pending provision or restore. Fred then answers `503` and
keeps the command
pending, where it previously refused it with `409 invalid state`. A command that
overlaps a journaled but undelivered completion still receives
`409 invalid state`. Fred's tenant `503` body is generic, so the devnet
maintenance harness retries only Fred's own `503` body for the same command
key, within a bounded budget, and rethrows the final answer unchanged. Fred
deduplicates the command, and its own recovery may already have applied it. An
update now remains pending until its signed completion callback succeeds. A new
command in that interval receives `409` "already undergoing a lifecycle
operation".

PR #244 and PR #245 add operator controls that need no client change: rolling
HMAC key rotation, online placement snapshots, a `placement-repair` generation
adoption mode, and `backends[].fenced`. Leases on a fenced backend keep their
placement and wait. Their restart, update and restore answer Fred's generic
`503` before anything is journaled, which mono reports as the usual uncertain
outcome; an exact retry keeps receiving `503` until the operator lifts the
fence. Reads fail closed: `/provision` answers `500`, and `/status` omits
`provision_status`, exactly as for any backend Fred cannot read. The devnet
configures no fence and keeps its legacy shared `callback_secret`, so the new
per-backend key rules do not apply to it.

PRs #247 through #257 change four things a client sees. PR #254 bounds
`health_check` timings at admission: a negative value, or one between 0 and
Docker's 1ms minimum, is refused, and mono's `pr240` preflight now refuses the
same. PR #252 closes an ACTIVE lease for repeated failure only when the backend
reports an exhausted consecutive-failure budget. `/status` and `/provision`
carry it as `terminal_budget`, which mono surfaces, and on such a provider
`fail_count` becomes a lifetime diagnostic. A v0.13 provider sends no budget and
still closes at its `fail_count` reprovision limit, so mono's prompt and tool
text keep both readings. PR #255 fails a startup crash definitely instead of leaving
the lease provisioning, with the new reasons `HealthCheckFailed` and
`ContainerStartFailed`. PR #250 adds `VolumeDeletePending` and
`VolumeDeletionInProgress` for held volume deletions. Mono has curated guidance
for all four reasons. Only Fred v0.14 sends the last two; see the `d9614e3` pin
below. PR #251 runs tenant containers under a restricted seccomp
profile, PR #257 fixes restart and update of leases adopted from v0.13, and PR
#256 documents the existing token scope; none needs a client change.

PRs #259 through #265 need no client change. PR #265 re-provisions a restored
lease after it loses its container, PR #260 re-provisions a v0.13-adopted lease
after maintenance, and PR #262 retries lifecycle callbacks; all three are
server-side. PR #263 raises Fred's Go floor to 1.26.9, so the devnet builder
moves with it. PRs #259 and #261 bring Fred's documentation in line with its
code. The published manifest schema now rejects ingress on a UDP port and
accepts only clean tmpfs paths; mono's preflight already enforced the first and
follows Go's path cleaning for the second, so the contract test records a path
such as `/data/` as schema-invalid but admitted. The tenant docs now state
behavior mono already handles: a payload upload can answer `409` when the
provider could not store it (mono treats any non-2xx upload as a failure), an
unrecognized lease state arrives as a numeric string, and `provision_status`
can be `unknown`.

Of PRs #268 through #275, only PR #270 needs a client change. It makes Fred's
`depends_on` chain limit independent of the order services are visited: a chain
longer than 10 links is always refused at admission. Mono's preflight had the
same order dependence and accepted such a chain when its services were listed
tail-first; it now computes each service's longest chain as Fred does. The
published manifest schema and limits are unchanged. PR #268 adds opt-in
billing-only SKUs: Fred acknowledges such a lease without deploying it, so it
bills at once, and refuses a payload upload or restore for it with `400`. Fred
publishes no list of those SKUs, so mono cannot refuse one before creating the
lease. It recognizes the payload refusal by its exact body instead: `deploy_app`
reports `details.billing_only` with guidance to close the lease unless the
tenant meant to buy that service, and the orchestrated recovery prompt says the
same. A restore into such a lease keeps the restore POST's in-doubt handling. PRs #271 and #272 give every
lease its own Docker network, so service names resolve only within the lease;
the devnet runs with `network_isolation: false`. PR #274 adds an operator-only
`/runtime_refresh` on the backend that providerd never calls; a refresh adds one
release entry with the same manifest. PR #275 fixes adoption of v0.13 release
histories, and PR #273 updates Fred's CI actions.

Of PRs #276 through #283 and the v0.14.0-rc.1 release cut (#258), only PR #276
is visible to tenants. Both billing-only refusals now carry
`reason: billing_only`, with their messages unchanged, and Fred checks for a
billing-only lease before the lease state. Because Fred acknowledges such a
lease on sight, an upload or restore that lost that race used to find it
ACTIVE and receive `404 lease not pending` or `409 target_not_pending`; it now
receives the billing-only refusal. `deploy_app` matches the reason code first
and keeps the exact-text match for v0.13.1 and v0.13.2, which already ship
billing-only SKUs without the reason. A restore refusal still keeps the restore
POST's in-doubt handling. PR #277 lets a container running as root write its
stateful `VOLUME`; PRs #282 and #283 fix a worker-drain race and a test. PR #279
raises Fred's Go floor to 1.26.10, so the devnet builder moves with it. The
published manifest schema and limits are unchanged.

v0.14.1 adds one tenant-visible fix, PR #285 (ENG-2117): a payload upload and a
restore can no longer both take the same lease. An upload into a lease a restore
owns is refused with `409 reason: restore_in_progress`, and a restore into a
lease that already holds a payload with `409 reason: target_has_payload`. An
upload into a lease that already has a deployment is refused with `409`, and one
into a lease whose placement awaits operator repair with `503`. `deploy_app`
uploads only into the lease it just created and `restore_app` never uploads, so
neither reaches these refusals on its own. An upload refusal is reported as an
upload failure, and a restore refusal keeps the restore POST's in-doubt
handling. The manifest schema, limits and Go floor are unchanged.

v0.14.2 carries PRs #287 through #305. Two are tenant-visible. PR #298
(ENG-2130): a `REJECTED` lease with retained data is now an eligible restore
source alongside `CLOSED` and `EXPIRED`. v0.14.0 and v0.14.1 answered such a
restore with `404 no retained data found`, after `restore_app` had created the
new lease; v0.13 has no chain-state gate on the source. Now that providers on
v0.14.1 run v0.14.2, `app_status` also queries the provider for `REJECTED`
leases, and the tool text and guides name `REJECTED` sources. `restore_app`
does not check the source's chain state, so it needs no change. PR #305
(ENG-2161): a restore, restart or update that arrives while a reconciliation
sweep is still collecting backend inventory answers `503` with
`reason: inventory_reconciling` and `Retry-After: 1`, where it previously got
the generic `503`. Fred refuses it before recording anything. A restart or
update reports the reason as `details.provider_reason` and keeps the uncertain
outcome of any `503`; a restore keeps the restore POST's in-doubt handling.
The PR240 devnet maintenance harness joins it with the same key, as it does the
generic `503`. The other PRs are provider-side: panic boundaries around maintenance recovery and chain
inventory reads (#287), frozen v0.13 retention sizing (#288), a non-zero
providerd exit when a component fails (#289), closes that outlive their request
with a `503 lifecycle_pending` answer to a still-running `/deprovision` (#290),
`klauspost/compress` v1.20.3 (#291), counter series exported from startup
(#292, #294), a test fix (#293), redispatched deaths that race Ready after a
restart, update or restore (#295), no timeout rejection after an authenticated
Success callback (#296), and acknowledgment batches that retry their eligible
members (#297), a bounded `method` label on the API request metrics and a
64 KiB request-header limit (#299), Go 1.26.11 (#301), and docker-backend
recovery passes that no longer stop on a close that superseded a cohort
divergence (#302) or report a just-completed close as failed (#300). Fred's
Go floor rises to 1.26.11, so the devnet builder moves with it. The manifest
schema is unchanged. `manifest.go`
adds `MaxDependencyLevels`, defined as `dependsOnMaxDepth + 1` to size
docker-backend's close budget. The schema sync acknowledges it as a derived
constant instead of recording a new limit, and fails if the definition changes.

The `d9614e3` pin carries v0.14.3 (PR #307) and PRs #309 through #387, which no
Fred release carries yet. v0.14.3 is one provider-side security fix (ENG-2181):
a link inside one tenant's volume can no longer block other leases' launches.
Most of the later PRs remove what only a v0.13 upgrade needed, or move tests.
Four changes reach a tenant:

- **Repeated restore (PR #372).** A restore POST repeated for the same target
  and source, after a lost answer or an error, used to get
  `409 target_not_pending` once the first restore had made the target ACTIVE.
  It now gets `202` again, without contacting a backend, and `409 target_busy`
  while the first restore still runs. Only that `202` is evidence: a backend
  accepted the restore. A refusal proves nothing about adoption. Fred looks
  for a repeat only while the target is ACTIVE, so a target that adopted the
  data and has since closed, through credit exhaustion for example, still
  gets `409 target_not_pending`, as every non-PENDING target does on earlier
  Fred. `restore_app` creates a new target on every call and never repeats
  the POST, so it is unchanged, and its in-doubt handling stays. A library
  caller can repeat the POST with `restoreLease`, then check the target's
  status and the source's retention whatever the answer; see
  [restoring a closed lease](library-usage.md#restoring-a-closed-lease).
- **No keyless maintenance (PR #312).** The
  `maintenance_legacy_idempotency_tenants` list is gone, and a provider config
  that still sets it does not load. Every restart and update must carry one
  canonical UUIDv4 `Idempotency-Key`, for every tenant. The wire answer to a
  keyless command is the `400` Fred v0.14 already gave an unlisted tenant, so
  mono's detection is unchanged; its `next_step` now leads with `pr240` and
  names the list as a v0.14-only alternative. In v0.13 mode, restart and
  update cannot succeed against such a provider. The default stays `v0.13`.
- **Volume deletion by rename (PRs #352 through #356).** docker-backend commits
  a deletion by renaming the volume to a tombstone, so a close no longer waits
  for the volume's bytes and a provision of the same lease is no longer
  refused. The reasons `VolumeDeletePending` and `VolumeDeletionInProgress` are
  gone from Fred. Mono keeps their curated guidance while providers on Fred
  v0.14 can send them, and marks both as v0.14 only. Fred's failure reasons
  are an open set, so nothing in mono depended on either.
- **A failed deploy survives a backend restart (PR #341).** A deploy that
  failed just before the backend stopped used to read `provisioning` again
  until `provision_timeout`. It now settles as `failed` with the same reason at
  startup. Mono's readiness polling already handles both.

PRs #383 through #387 ready providerd for a chain that settles billing per
stream (manifest-ledger v2.5.0, which the devnet chain now runs). They change no
tenant API, schema or configuration: a lease the chain does not know is reported
as `chain_unknown` again (#383), a backend's `close_deferred` answer counts as
pending (#384), 30,000 gas is reserved for each stream payout a gas simulation
may have missed (#385), and `lease_auto_closed` and `lease_expired` are received
as the block events the chain emits (#386), so a workload is removed when its
lease is closed for exhausted credit or expires, not at the next reconciliation.
Fred v0.13.0 subscribes to those two as transaction events and relies on
reconciliation for them.

The rest is provider-side: no capacity kept for a refused provision (#381), a
live lease sized only from its frozen profiles (#382), XFS project IDs with a
leftover quota record passed over (#348), OpenTelemetry v1.47.0 for
GO-2026-6974 and GO-2026-6975 (#329), and removals. Fred no longer has the
`k3s-backend` scaffold (#310), ZFS or btrfs volumes (#311, #314), the v0.13
storage-lineage adoption, release backfills, retention sizing and volume-name
form (#333, #335, #336, #379), or `placement-preflight`'s v0.13 upgrade modes
(#332). Backends serve mutations only at `/_fred/storage/{storage_id}/...`
(#380), which providerd has used since v0.14. An operator upgrades from v0.13
through the final v0.14 release, and must let v0.14 finish every held volume
deletion first. The devnet uses XFS, `-initialize-storage-identity new` and
`placement-preflight -initialize-fresh`, all unchanged, and sets no removed
config key, so its scripts are unchanged; an existing local devnet needs the
check in [local E2E setup](e2e-setup.md). The manifest schema, limits and Go
floor are unchanged. `manifest.go` drops its unused single-manifest parser and
its k3s comments only.

Run builds and the unit suite sequentially: architecture tests temporarily create
source probes, and building during those tests can collect the probes.

```bash
npm ci
npm run check:fred-manifest-schema
npm run check:review-tooling
npm run lint:e2e
npm exec -- vitest run --maxWorkers=2 --testTimeout=30000
npm run check
npm run depcruise
```

Live acceptance additionally requires a dedicated `/mnt/fred-xfs` mount with
project quota accounting/enforcement. It must exercise initial bootstrap,
deployment, restart/update, retained restore, and startup with the existing state
after service recreation against both pinned revisions. Exact-key replay and
placement-authority checks apply to PR240. PR CI runs the single SDK acceptance
flow plus lifecycle and restore tests in a two-version matrix; the nightly job
runs the full E2E suite against both. Live OPTIONS checks verify that the selected
maintenance headers fit each provider's CORS policy; these are not a browser run.

`e2e/fred-wire-golden.json` preserves its original baseline provenance alongside
the latest live status/release observation. That observation records its Fred
revision and run; it still comes from the green full E2E run at the Fred `v0.14.2`
tag `3172ee2`, because no live run at the `d9614e3` pin has been recorded yet. Its key sets match the `ea12d3b`, `aa138cf` (v0.14.1), `5f3341e`, `4e99b8f`,
`9388c86` and `9c063b4` observations. Those status and
diagnostics key sets add only `terminal_budget` to the earlier `315ed5a`,
`8a26371` and `4f00091` observations. The golden lists that key as conditional,
because the v0.13 leg never sends it. Replace the
observation only from a green live run at a newer pin. The diagnostics
projection records `lease_state` as a required field derived by mono. Conditional
fields not seen in a healthy run retain their baseline provenance; do not invent
observations from Go source. Local unit and bootstrap-script tests do not
establish live XFS or rollout acceptance.
