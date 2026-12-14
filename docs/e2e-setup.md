# Local E2E environment

The full suite creates a local chain and real Fred containers, including retained
volumes. Run it on a Linux host with a local Docker Engine 28.1+ (API 1.49+) and Compose, initialized
submodules, `xfsprogs`, systemd, and sudo permission to launch the backend and
prepare its filesystem. Fred's stateful backend runs natively on the Docker host. Use a
dedicated development host or Linux VM; ordinary Docker Desktop setup on macOS or
Windows does not provide the required host-identical XFS path. Run the checkout,
Docker daemon, and commands inside the Linux VM, or use the project's Linux CI.
Unit tests and the read-only annotation suite need no XFS mount.

The PR and nightly workflows use Ubuntu 24.04 and install Docker Engine 29.7.2
with pinned containerd, Buildx, and Compose versions from Docker's signed package
repository before preflight. The installer also sets
`features.containerd-snapshotter: false` in `/etc/docker/daemon.json`, merged
with any existing settings, so the runner uses the classic `overlay2` image store
as production does. Docker 29 otherwise uses the containerd store on a data root
with no prior `overlay2` state. The installer prints the storage driver and fails
if it is not classic `overlay2`. It is restricted to GitHub Actions; local setup
uses the Docker installation you manage (see [Image admission](#image-admission)).

The full suite runs each of these stacks in a separate job. PRs run `production` and `next`.

| Stack | Fred | manifest-ledger | Billing settles |
|---|---|---|---|
| `production` | v0.14.3 (`d121e2635c670ed981720b7fccbc24d4c433ef69`) | v2.4.0 (`43e2e1abd00bf7a6b1c18c447f708cddbb61d3a8`) | per lease |
| `upgrade` | v0.15.0 (`f70a5f9`) | v2.4.0 (`43e2e1a`) | per lease |
| `next` | v0.15.0 (`f70a5f9`) | v2.5.0 (`c43b630`) | per stream |

`upgrade` tests a provider rollout before a ledger upgrade. Each stack starts from fresh chain data.
Each job deploys through the SDK, checks actual HTTP CORS preflight responses for
its maintenance headers, runs maintenance with command-key replay and retained
volume restore, and restarts with persistent state. The preflight check uses Node
HTTP requests; it does not launch a browser. The full suite's billing lifecycle
test follows the stack's settlement model (`e2e/helpers/stack.ts`). Fred v0.13 is
no longer tested: its devnet, Compose file and image were removed.

Fred supports the backend container image only for stateless development.
Do not run the stateful backend or its initializer in containers with a writable
bind of the XFS root: Fred correctly sees those mounts as potential writers to
every tenant volume and refuses a fresh launch. Providerd and the chain remain
containerized; the provider reaches the native backend through Docker's host gateway.

## Prepare a disposable volume

The native backend uses `/mnt/fred-xfs` directly and mounts individual tenant
volume directories into workload containers. It must be a **dedicated XFS mount with project quota
accounting and enforcement enabled**, not an ordinary directory on ext4.

These commands match the CI setup on Debian/Ubuntu. They require sudo and create
a disposable 2 GiB image. First verify that neither path contains existing data;
do not format an existing disk or overwrite a mount used by another application.
Run each command only after the previous one succeeds.

```bash
sudo apt-get install xfsprogs
test ! -e /tmp/manifest-e2e-xfs.img
! mountpoint -q /mnt/fred-xfs
sudo mkdir -p /mnt/fred-xfs
test -z "$(ls -A /mnt/fred-xfs)"
# noclobber prevents replacing an existing image if the earlier check raced.
(set -C; : > /tmp/manifest-e2e-xfs.img)
truncate -s 2G /tmp/manifest-e2e-xfs.img
sudo mkfs.xfs /tmp/manifest-e2e-xfs.img
sudo mount -o loop,prjquota /tmp/manifest-e2e-xfs.img /mnt/fred-xfs
sudo chmod 0777 /mnt/fred-xfs
findmnt --mountpoint /mnt/fred-xfs
xfs_quota -x -c 'state -p' /mnt/fred-xfs
```

The broad directory mode is for this disposable test mount. Do not apply it to
production data. `state -p` must report project `Accounting: ON` and
`Enforcement: ON`. Install `xfsprogs` and verify quota support if it does not.

## Verify and run

```bash
git submodule update --init --recursive
npm ci
npm run build
npm run check:e2e-env
bash e2e/scripts/devnet.sh build
bash e2e/scripts/devnet.sh up
npm run test:e2e
```

`check:e2e-env` is read-only. It checks the exact mount, filesystem, mount flags,
project quota state, local Docker socket selection, daemon reachability, and the
Docker API version required for Fred's image admission. It
does not install packages, mount filesystems, or start containers. A missing tool
or permission fails with setup guidance. Passing preflight cannot guarantee image
builds, registry availability, or chain/provider health. Use
`bash e2e/scripts/devnet.sh logs` to collect Compose and native backend logs.

### Stacks

The local launcher and the E2E tests select the stack with `E2E_STACK`, which
defaults to `next`: the submodules alone are enough for it. To run the
`production` stack, first perform the complete disposable storage reset below,
then clone its two sources separately. For `upgrade`, skip the Fred clone and
checkout and set `E2E_STACK=upgrade` instead.

```bash
git clone git@github.com:manifest-network/fred.git e2e/.production/fred
git -C e2e/.production/fred checkout --detach d121e2635c670ed981720b7fccbc24d4c433ef69
git clone https://github.com/manifest-network/manifest-ledger.git e2e/.production/manifest-ledger
git -C e2e/.production/manifest-ledger checkout --detach 43e2e1abd00bf7a6b1c18c447f708cddbb61d3a8
export E2E_STACK=production
bash e2e/scripts/devnet.sh build
bash e2e/scripts/devnet.sh up
npm run test:e2e
```

These ignored checkouts leave both submodules, and the manifest schema
provenance, on what comes next. `devnet.sh build` refuses a checkout that is
missing, at another commit or modified. The launcher adds
`e2e/docker-compose.<stack>.yml` for `production` and `upgrade`. Each stack has
its own image tags and chain state marker. All use the same Dockerfiles,
Go 1.26.12 for Fred, Go 1.26.11 for the ledger, and the native backend.
Move the production pins when the networks upgrade: the two
commits appear in `devnet.sh`, in both E2E workflows and in this document, and
`check:workflows` fails if the workflows and the launcher disagree.

The stacks share the Compose project, named volumes, fixed ports and the
dedicated XFS root, so they cannot run together, and **a devnet belongs to the
stack that created it**. Changing stacks requires the complete reset: removing
the named volumes **and recreating the matching XFS image**. Keep the same
`E2E_STACK` value for build, up, tests, down, and logs. The `chain` service
enforces this (see the chain's version boundary below).

A machine that still holds volumes of the removed Fred v0.13 devnet
(`mcp-e2e-v013-*`) is refused by the launcher: that devnet wrote the same XFS
root without a storage identity. Remove those volumes and recreate the XFS image.
The launcher's named-volume guard is supplemented by Fred's storage checks.
If named volumes were removed but managed tenant or retained data remains
on XFS, Fred's `--initialize-storage-identity new` refuses the nonempty managed
volume inventory before publishing new authority. Initialization failure stops
the launcher before backend or provider startup; removing named volumes alone
does not make a reset valid.

The launcher initializes Fred in order: billing/configuration containers, native
backend storage identity, native backend startup, placement authority, then
providerd. It extracts the static backend executable from the built Fred image
and starts the dedicated `manifest-mcp-e2e-backend` systemd unit. The placement
initializer verifies backend HTTPS using the generated test certificate and
proves that the new provider and backend are empty. It explicitly accepts this
isolated test chain's plaintext gRPC. Keep tenant lease traffic and the test
runner stopped until `devnet.sh up` completes. The Fred image builds with Go 1.26.12
and includes `placement-preflight` for this step.

For a normal restart, use `bash e2e/scripts/devnet.sh down`, then
`bash e2e/scripts/devnet.sh up`. Preserve the XFS image and every
Compose volume. The backend's primary identity marker lives on XFS; its anchor
and journals live in `mcp-e2e-docker-backend-data`, and placement authority lives
in `mcp-e2e-providerd-data`. The native backend opens the host paths of its
named-volume journals; they are not copied into temporary storage. Existing
authority is verified at service startup.
The initializers refuse to replace partial, mismatched, or old authority. The
pinned Fred no longer converts v0.13 data: a devnet created before this
bootstrap needs a complete reset of the disposable devnet using the cleanup
below followed by a new XFS image. Deleting only Docker volumes or only the XFS
image leaves an incomplete storage identity and prevents startup.

A devnet last started on a Fred v0.14 pin can keep its storage only if that
backend finished every volume deletion. Check that
`sum(fred_docker_backend_volume_delete_holds)` is zero while v0.14 is running.
After stopping it,
`ls -d /mnt/fred-xfs/.fred-xfs-delete-*` must list nothing. The pinned Fred
refuses to start on a v0.14 delete stage and leaves it untouched. It deletes a
volume by renaming it to a tombstone that Fred v0.14 refuses in turn, so do not
move this storage back to an older pin. When in doubt, reset the devnet.
Configuration bootstrap `4` adds image admission. A devnet initialized
with an earlier Fred pin stops at the `init` service with
`Fred bootstrap version '3' does not match required '4'`. Its generated backend
configuration lacks the limits below. Once the new backend admits an image, its
journals cannot be reopened by older Fred binaries. Perform the complete reset.
A bootstrap-4 devnet created at an earlier PR #242 revision and stopped with an
image import in flight can also refuse to start after a later re-pin ("legacy
image import allocation lacks complete metadata accounting"); reset it the same
way.

The chain has a version boundary of its own. The devnet starts the stack's
`manifestd` on whatever chain data `mcp-e2e-chain-data` holds and never runs a
scheduled upgrade, so no store migration runs. manifest-ledger v2.5.0 moves
x/billing to consensus version 3, whose migration creates the settlement
streams: chain data written by v2.4.0 or earlier would have ACTIVE leases
without a stream, which a provider withdrawal skips and whose close pays
nothing. The chain image therefore records, when it is built, the consensus
version of every `x/` module in its source (`billing-3,manifest-1,sku-1` for
v2.5.0, `billing-2,manifest-1,sku-1` for v2.4.0). `init_chain.sh` writes the
stack name and that record into new chain data, and refuses chain data that
carries another record or none: the `chain` service stops with
`chain state 'missing' does not match required 'next billing-3,manifest-1,sku-1'`
(read it with `bash e2e/scripts/devnet.sh logs`). A devnet of the other stack,
one created on an earlier ledger pin, one created before this guard and one whose
first initialization was interrupted are all refused that way. Perform the
complete reset. Nothing has to be updated with a ledger pin: the record is
derived from the source the binary is built from.

## Image admission

Fred stages and verifies each new registry image under
`<callback_db_path>.image-staging` before Docker imports it. Registry requests
come from the native backend process over HTTPS, using the host CA roots and the
proxy environment of the backend's systemd unit (the systemd manager's
environment; `devnet.sh` does not forward a shell's `HTTPS_PROXY`/`NO_PROXY`).
Docker daemon mirrors and `certs.d` do not apply. The generated
The configuration limits new images to `image_max_size_mb: 1024`. It keeps an
`image_disk_min_free_mb: 256` free-space floor instead of Fred's 10 GiB and
2 GiB defaults, because the 2 GiB XFS image can never have 2 GiB free. Values
are MiB, and zero selects Fred's default.

The floor applies before every launch to `/mnt/fred-xfs`, Docker's data root
(and, on the containerd image store, its content root), the backend journal
directory and its staging directory. Each concurrent image download also needs 1 GiB above the floor on
the staging filesystem. That is the Docker volume `mcp-e2e-docker-backend-data`,
usually `/var/lib/docker/volumes/mcp-e2e-docker-backend-data/_data/callbacks.db.image-staging`.
Refused admissions name the filesystem and the byte counts. The staging directory
belongs to the backend authority: preserve it across restarts, and do not
delete it or its `image-import-debit-v1` record by hand.
`devnet.sh down --volumes` removes it with the backend volume.

Fred supports two Docker image stores:

- **Classic `overlay2`** (Docker 28 and upgraded installations) needs no
  configuration. Fred accounts the data root that Docker reports.
- **Containerd `overlayfs`** is the default for fresh Docker 29 installations.
  `docker info` reports storage driver `overlayfs` with
  `driver-type io.containerd.snapshotter.v1`. Fred then requires the content
  root as `image_data_path`. `devnet.sh up` adds `/var/lib/containerd` when
  Docker uses the system containerd socket (`/run/containerd/containerd.sock`).
  Otherwise, set `FRED_IMAGE_DATA_PATH` to the containerd root before
  `devnet.sh up`. Admission on this store also creates and removes stopped
  inspection containers.

Fred refuses other drivers, including `btrfs`, `zfs`, `vfs` and
`fuse-overlayfs`, and `devnet.sh up` stops before initializing backend
authority. Switch Docker to one of the supported stores first.

On first start, the development-mode backend creates the Docker volume
`fred-image-cache-owner-v1` labeled `fred.image_cache_mode=shared`. It marks
the whole daemon as a shared, non-collecting image cache and is not devnet
state. `devnet.sh down --volumes` keeps it, and later devnets reuse it. Do not
remove it while any Fred backend on this daemon holds active or retained
authority. If backend startup reports `docker image store has exclusive
ownership`, a production-mode Fred owns this daemon; use a separate Docker
daemon for the E2E devnet.

## Cleanup

Stop the stack before unmounting. This removes test chain, backend, and provider state.
Remove the image only if it is the disposable image you created above.
Complete the whole cleanup before starting a fresh devnet; removing named volumes
alone does not remove the backend identity and tenant data on the XFS image.
The backend volume also holds the image staging directory. The daemon-wide
`fred-image-cache-owner-v1` marker and images Docker already imported remain.

```bash
bash e2e/scripts/devnet.sh down --volumes
# Confirm this mount is backed by the disposable image before unmounting.
findmnt --mountpoint /mnt/fred-xfs
sudo umount /mnt/fred-xfs
rm /tmp/manifest-e2e-xfs.img
sudo rmdir /mnt/fred-xfs
```

If unmount reports busy, find and stop the remaining test containers first. Do not
force unmount a filesystem still used by Docker.
