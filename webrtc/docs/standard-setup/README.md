# Run your own MoreInLaw

This guide is for the person who sets up and looks after your firm's own MoreInLaw site: you
rent a server, point your domain at it and run one command. You run MoreInLaw exactly as we
release it and change only its settings, and you take each new release with one more command.

You need to be comfortable typing commands on a Linux server. You do not need to know how
MoreInLaw is built.

## What you need before you start

1. **A Linux server** with a public IP address, at least 2 GB of memory and 20 GB of free disk,
   on an x86_64 (Intel or AMD) processor. Any provider works: AWS, DigitalOcean, Google Cloud,
   or a machine in your office.
2. **Docker** on that server, with the Compose plugin (`docker compose version` must answer).
3. **A domain name** you control, such as `moreinlaw.yourfirm.com`, and a second name
   `turn.moreinlaw.yourfirm.com`. Both must point at the server (see step 3 below).
4. **S3-compatible storage** with an access key that may create buckets: AWS S3, Cloudflare
   R2, Backblaze B2, Google Cloud Storage, DigitalOcean Spaces or your own MinIO.
5. **Your firm's name**, as other law firms will see it in MoreInLaw.
6. **The admin's npub**, if the person who will run MoreInLaw for your firm already has a Nostr
   account. If not, that is fine: you will get a one-time link for them at the end.

## Step 1: rent a server and install Docker

Make a server with the size above, on Ubuntu or Debian. Then, on the server:

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo docker compose version
```

On a machine in your office, give it a fixed address on your network and make sure your
internet connection has a fixed public IP address.

## Step 2: open the ports

In your provider's firewall, let these in from anywhere:

| Port | For |
|---|---|
| TCP 80 and 443 | the website and its HTTPS certificate |
| TCP and UDP 3478 | the video relay |
| UDP 49152 to 50175 | the video relay's sound and picture |

Where this is:

- **AWS:** EC2 → your instance → Security → the security group → Edit inbound rules.
- **DigitalOcean:** Networking → Firewalls, then apply the firewall to your Droplet.
- **Google Cloud:** VPC network → Firewall → Create firewall rule, targeting your VM.
- **Office machine:** forward the same ports on your router to the machine, and open them in
  the machine's own firewall if it has one.

The setup page in step 5 tests them from your browser, all but TCP 3478, which you confirm
yourself. The installer in the terminal cannot test them, so it reminds you and asks before going on.

## Step 3: point your domain at the server

At whoever manages your domain's DNS, add two **A records**, both pointing at the server's
public IP address:

| Name | Points at |
|---|---|
| `moreinlaw.yourfirm.com` | the server's public IP |
| `turn.moreinlaw.yourfirm.com` | the same IP |

The second name lets video calls get through office and hotel networks that only allow web
traffic. Owning the domain is not enough: HTTPS cannot work until both records point at the
server. A change can take a few minutes, sometimes longer, to be seen everywhere.

## Step 4: get a storage key

MoreInLaw keeps uploaded files and nightly database backups in five buckets, and the installer
makes them for you. Give it a key that may create buckets and read, write and delete files.
Write down four things: the **endpoint URL**, the **region**, the **access key ID** and the
**secret access key**.

| Provider | Endpoint | Region | Where the key is made |
|---|---|---|---|
| AWS S3 | `https://s3.<region>.amazonaws.com` | for example `eu-west-1` | IAM → Users → a user for MoreInLaw → Security credentials → Create access key |
| Cloudflare R2 | `https://<account-id>.r2.cloudflarestorage.com` | `auto` | R2 → Manage API tokens → a token with Admin Read & Write |
| Backblaze B2 | `https://s3.<region>.backblazeb2.com` | the region in the endpoint, for example `us-west-004` | App Keys → Add a New Application Key, for all buckets |
| Google Cloud Storage | `https://storage.googleapis.com` | for example `asia-southeast1`; the buckets are made there (`auto` leaves Google's default, the US) | Cloud Storage → Settings → Interoperability → an HMAC key for a service account with Storage Admin |
| DigitalOcean Spaces | `https://<region>.digitaloceanspaces.com` | for example `sgp1` | API → Spaces Keys → Generate New Key |
| MinIO | your MinIO address | `us-east-1` unless you set another | an access key whose policy allows creating buckets |

If the key cannot create buckets on your provider, the installer does not fail: it stops,
prints the five bucket names and the upload rule, and waits while you make them yourself (see
"Making the buckets by hand" below).

## Step 5: install

On the server:

```bash
sudo mkdir -p /opt/moreinlaw
sudo docker run --rm asia-southeast1-docker.pkg.dev/moreinlaw-public-images/moreinlaw/setup:latest | sudo tar xz -C /opt/moreinlaw
sudo /opt/moreinlaw/scripts/standard-setup/install.sh
```

It checks the server, then asks how you want to set up: press Enter for your web browser
(`--web` skips the question). It prints a one-time link such as
`http://203.0.113.10/#code=ABCD-EFGH-JKMN-PQRS`. Open it in a browser on your own computer. The
browser warns that the connection is not private: that is expected, because the setup page uses a
temporary certificate until MoreInLaw gets its own. Choose **Advanced**, then **Proceed** (in Safari:
**Show Details**, then **visit this website**). If the page does not open within two minutes, ports
80 and 443 are still closed (step 2); the same link works as soon as they are open.

The page asks, one screen at a time, for your firm's name and how the admin signs in, the domain,
your storage and the server's public IP. It offers Google Cloud Storage and DigitalOcean Spaces,
each with a list of its regions; for any other provider, use the installer in the terminal (below). It shows the two DNS records to add, then tests
the firewall from your browser. Every port must pass before it goes on. If the video ports show
**Blocked** although they are open, your own network may block them: test from another
connection, such as a phone hotspot.

Then it checks the DNS records and the storage key, makes the buckets, and shows the admin link
and the settings file (step 6). **Start MoreInLaw** closes the page and starts the site. The
server's terminal shows the rest and ends with **Done.**

Only the first browser that opens the link can use the page. It closes after an hour without
that browser, or on Ctrl+C in the terminal.

### In the terminal instead

Choose 2 (or run it with `--terminal`) and the installer asks in the terminal. It does the same
on a server without python3, and when its answers come from a pipe:

1. the domain, such as `moreinlaw.yourfirm.com`;
2. the storage endpoint, region, access key ID and secret (the secret is not shown as you type);
3. the admin's npub, or Enter if they do not have one yet;
4. your firm's name;
5. the server's public IP address. It shows the one it found: press Enter if it is right, or
   type the right one. Many providers give a server a private address and hide the public one.

Then it checks the server, the two DNS records and the storage key before it changes anything.
If one is wrong, it says exactly what and stops: fix it and run the same command again. It
remembers your answers and does not ask again.

When everything is ready it writes the settings, makes the buckets, starts MoreInLaw, gets the
HTTPS certificates, turns on nightly backups and ends with **Done.**

## Step 6: save your settings file

`/opt/moreinlaw/.env.deploy` holds every key of your site; the setup page offers it as a download
before it starts MoreInLaw. **Save a copy off the server now**,
somewhere only you can reach, such as your password manager. Without it, stored chats and
lawyers' verification files can never be read again if the server is lost.

## The first admin

The admin is the one person who runs MoreInLaw for your firm: they invite staff and manage
the site from the Host Dashboard. There is one admin account. Nothing in MoreInLaw can add a
second one later, so the admin should keep their key safe.

- **If you gave an npub,** the admin signs in at your site with that Nostr account and lands
  on the Host Dashboard.
- **If you did not,** the installer printed a link such as
  `https://moreinlaw.yourfirm.com/claim-admin?code=7KQ9-XM2P-4VRT-LW8N`. Send it to the admin,
  and only to them: whoever opens it first becomes the admin. They open it on their own
  computer or phone, either create a new key there or enter their existing npub, and become
  the admin. The link works once and only for 24 hours.

If the link expired before the admin used it, make a new one (the old one stops working):

```bash
sudo /opt/moreinlaw/scripts/standard-setup/install.sh --new-claim-link
```

## Backups

Every night at 02:00 server time the database is copied to your backups bucket (the name ends
in `-backups`); the last seven copies also stay on the server in `/opt/moreinlaw/backups/nightly`.

**Set how long backups are kept.** The installer does not delete old backups, so add a rule on
the backups bucket that deletes files older than, for example, 30 days:

- **AWS:** the bucket → Management → Create lifecycle rule → Expire current versions of objects.
- **Cloudflare R2:** the bucket → Settings → Object lifecycle rules.
- **Backblaze B2:** the bucket → Lifecycle Settings.
- **Google Cloud:** the bucket → Lifecycle → Add a rule → Delete object, age 30 days.
- **DigitalOcean Spaces and MinIO:** an expiry rule through their S3 lifecycle settings.

To check backups: `systemctl list-timers moreinlaw-backup.timer` shows the next run, and
`journalctl -u moreinlaw-backup.service` shows the last ones. To make one now:
`sudo systemctl start moreinlaw-backup.service`.

The storage key on the server can also delete backups. A separate key that may only add
backups would protect them better; that is a later improvement.

## Updating

The **Updates** tab in the Host Dashboard shows the version you are running, the newer releases and
their release notes. It checks once a day. The notes come from each release's tag: when we publish a
release, `publish-images.sh` puts them into the setup image.

When we publish a new release, the **Host Dashboard** bell says so, and the Updates tab shows the command to run. There are two ways to update, and both run the same four steps.

**In a browser.** On the server:

```bash
sudo /opt/moreinlaw/scripts/standard-setup/update.sh --web
```

The page listens only on the server itself, so the internet cannot reach it. On your own computer,
open a tunnel to it:

```bash
ssh -L 8443:localhost:8443 <you>@<server>
```

Then open the `https://localhost:8443/#code=...` link the server prints. The browser warns that the
connection is not private, because the page uses a temporary certificate: choose **Advanced**, then
**Proceed**. Keep the tunnel open until the update finishes. If port 8443 is already taken, pick a
free port with `MIL_WEB_HTTPS_PORT`, for example `sudo MIL_WEB_HTTPS_PORT=8444 /opt/moreinlaw/scripts/standard-setup/update.sh --web`,
and use that number in the tunnel (`-L 8444:localhost:8444`) and in the link.

**In the terminal.** Give the version, or leave it out for the latest:

```bash
sudo /opt/moreinlaw/scripts/standard-setup/update.sh 1.3.0
```

The terminal shows four numbered steps: **Download** gets the new release, **Settings** checks
`.env.deploy` for anything new it needs from you, **Files** puts the new files in place, and
**Restart** backs up the database, starts the new version and checks that the site answers.

Leave out the version to take the latest one. The update backs up the database first, then
moves to the new release and checks that the site answers. If it does not, it puts the
previous version back by itself.

If a release needs a new setting that only you can give, the update stops before changing
anything and names it; add it to `.env.deploy` as the release notes say, then run the update
again. A new secret it can make by itself is added for you: save a fresh copy of
`.env.deploy` afterwards.

To go back to an earlier release, run the same command with that version.

## Restoring a backup

Restoring replaces everything in the database with the backup. First download the backup you
want from the backups bucket (or pick one in `/opt/moreinlaw/backups/nightly`), then:

```bash
cd /opt/moreinlaw
DC="docker compose -f docker-compose.deploy.yaml --env-file .env.deploy"
sudo $DC stop backend paywall yjs peerjs web
sudo $DC exec -T db pg_restore -U test_user -d autodrafter --clean --if-exists --no-owner < moreinlaw-<date>.dump
sudo bash scripts/deploy-roll.sh "$(cat .deployed-tag)"
```

The last command starts MoreInLaw again, and first saves a copy of the database as it was
before, in `backups/`.

## Making the buckets by hand

On Google Cloud the installer sets the upload rule itself, in Google's own format. On any
provider, when the storage key cannot create the buckets or set their upload rule, the installer
stops and prints:

- the five bucket names to create, all **private** (no public access);
- the upload rule (called CORS) for the first four, which lets browsers upload files to your
  buckets from your site only. The chat bucket's rule also allows deleting.

Create them in your provider's console, add the rule to the four buckets (on AWS: the bucket →
Permissions → Cross-origin resource sharing; on R2: Settings → CORS policy; on B2: the bucket's
CORS rules; on Google Cloud, with `gcloud storage buckets update gs://<bucket>
--cors-file=cors.json` using the Google form the installer prints), then press Enter. The
installer then writes, reads and deletes a test file in every bucket and names any that fails.

## Locked retention (optional)

Some firms must keep files for a fixed time even against deletion by the site itself. Storage
providers call this locked retention, retention lock or object lock. The installer never turns
it on, because once locked it cannot be undone. MoreInLaw works with or without it: deletions
wait until the bucket allows them.

If you want it, turn it on in your provider's console for the media, documents and identity
buckets. On AWS, object lock can only be chosen when a bucket is created: create those buckets
yourself with it on, with the names the installer prints (see "Making the buckets by hand").

## Optional settings

Add these to `/opt/moreinlaw/.env.deploy`, then restart MoreInLaw on the version it already
runs, so it reads them:

```bash
sudo bash /opt/moreinlaw/scripts/deploy-roll.sh "$(cat /opt/moreinlaw/.deployed-tag)"
```

| Setting | What it does |
|---|---|
| `HOST_ORG_GEOHASH` | lets clients sort law firms by distance; a geohash of your office, 1 to 12 characters |
| `HOST_BADGE_NAME`, `HOST_BADGE_DESCRIPTION`, `HOST_BADGE_IMAGE_URL`, `HOST_BADGE_THUMB_URL` | the badge other Nostr apps show for your approved lawyers; set all four or none |
| `HOST_BADGE_RELAYS` | more relays for your badges and your firm's listing, comma-separated |
| `CORS_ALLOWED_ORIGINS` | every address your site is served from, if more than your domain |
| `LOG_FORMAT` | `json` for one JSON object per log line |
| `PAYMENTS_ENABLED` and the payment settings | paid booking; without it clients book with pro bono codes only |

## When something goes wrong

| Message | What to do |
|---|---|
| `… points at …, not at this server` | the DNS record points elsewhere; change it, wait, run again |
| `… has no DNS A record` | add the record from step 3 |
| `the storage key was refused` | check the endpoint, region, key ID and secret |
| `port 80 is already used by another program` | stop the other web server on this machine |
| `MoreInLaw did not come up` | most often ports 80 and 443 are closed in the provider's firewall |
| `the registration was not published` | the site works, but other firms cannot find yours yet; the message says which setting to fix |

To see what MoreInLaw itself reports:
`sudo docker compose -f /opt/moreinlaw/docker-compose.deploy.yaml --env-file /opt/moreinlaw/.env.deploy logs --tail 100 backend`
