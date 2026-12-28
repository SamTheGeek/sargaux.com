# Database backups

Every night a GitHub Actions job copies the live Postgres database, encrypts it, and stores it in a
private S3 bucket. **Nothing runs until Sam has done the setup below.**

Neon also keeps its own short history, which is quicker for "undo the last hour". These backups cover
the rest: a mistake found weeks later, or losing the Neon account.

## Pieces

| Piece | Where |
|---|---|
| Nightly job, 08:17 UTC | `.github/workflows/database-backup.yml` |
| Dump and encrypt | `scripts/backup-database.sh` |
| Restore | `scripts/restore-backup.sh` |
| Bucket and upload role | `infra/database-backups.yml` (CloudFormation) |
| Read-only database login | `scripts/sql/readonly-role.sql` |
| Test: dump, encrypt, decrypt, restore, compare | `tests/backup-db.spec.ts`, run by `.github/workflows/db-tests.yml` |

## How it stays private

- The repo's logs are public. The scripts never print `pg_dump`'s messages, because they name the host.
- The dump is encrypted as it is made. Readable data is never on the runner's disk.
- It is encrypted to a certificate, which is public. Opening it takes the **private key, which only Sam
  has**. Neither GitHub nor AWS can read a backup.
- The database login can read and nothing else.
- The AWS role works only for runs on `main` of this repo, and can only add files. It cannot read, list
  or delete them. There is no AWS key to steal.
- Backups are never saved as Actions artifacts, which anyone can download from a public repo.

**If the private key is lost, every backup is unreadable.** Keep it in 1Password, shared with Margaux.

Daily copies are kept 35 days. The copy from the 1st of each month is kept 400 days.

The encryption is OpenSSL's CMS format with AES-256-GCM. It was chosen over `age` because OpenSSL 3 is
already on GitHub's runners and on this Mac.

## Setup (Sam)

Do this after the schema is on the live database. Use your own Terminal, not Claude Code, because these
steps handle secrets. Run everything from the repo root.

### 1. The encryption key

```bash
OPENSSL="$(brew --prefix openssl@3)/bin/openssl"
mkdir -m 700 ~/backup-key
"$OPENSSL" req -x509 -newkey rsa:4096 -nodes -days 3650 -subj "/CN=database-backup" \
  -keyout ~/backup-key/private.pem -out ~/backup-key/certificate.pem
gh variable set BACKUP_CERTIFICATE < ~/backup-key/certificate.pem
```

Save **`private.pem`** in 1Password as a document, open it there once to check it, then delete
`~/backup-key`.

### 2. The read-only database login

`NEON_LIVE_DIRECT_URL` must be in `.env.local`. This makes the login with a random password and hands
the address straight to GitHub without showing it:

```bash
export ROLE_PASSWORD="$(openssl rand -hex 24)"
psql "$(node --env-file=.env.local -p process.env.NEON_LIVE_DIRECT_URL)" \
  -v role=sargaux_backup -f scripts/sql/readonly-role.sql
node --env-file=.env.local -e '
  const url = new URL(process.env.NEON_LIVE_DIRECT_URL);
  url.username = "sargaux_backup";
  url.password = process.env.ROLE_PASSWORD;
  process.stdout.write(url.href);' | gh secret set BACKUP_DATABASE_URL
unset ROLE_PASSWORD
```

Don't create the login in Neon's console: logins made there are administrators.

### 3. The bucket and role

In the AWS console, pick a region (us-east-2 is where Neon is) and open **CloudShell**:

```bash
aws iam list-open-id-connect-providers   # copy the one ending in token.actions.githubusercontent.com
curl -sO https://raw.githubusercontent.com/SamTheGeek/sargaux.com/main/infra/database-backups.yml
aws cloudformation deploy --stack-name sargaux-database-backups --template-file database-backups.yml \
  --capabilities CAPABILITY_IAM --parameter-overrides GitHubOidcProviderArn=<that ARN>
aws cloudformation describe-stacks --stack-name sargaux-database-backups \
  --query "Stacks[0].Outputs" --output table
```

The photo stack already made that provider. An account can hold only one, so this stack reuses it.
The template must be on `main` before the `curl` works; until then, upload it with CloudShell's
**Actions → Upload file**.

### 4. GitHub

In **Settings → Secrets and variables → Actions → Variables**, add the three outputs:
`BACKUP_ROLE_ARN`, `BACKUP_BUCKET`, `BACKUP_AWS_REGION`. The job is skipped while `BACKUP_ROLE_ARN` is
missing, so add it last.

### 5. Prove it

1. Run **Actions → Database Backup → Run workflow** from `main`. It should end with `Saved …`.
2. Restore that file, as below. **A backup that has never been restored doesn't count.**

## Restoring

Needs Postgres 18 and OpenSSL 3 on the Mac (`brew install postgresql@18 openssl@3`).

1. Download a file from the bucket in the AWS console: `daily/` or `monthly/`, ending in `.dump.cms`.
2. Save the private key from 1Password as a file.
3. Restore into a new, empty database on the Mac:

   ```bash
   createdb sargaux_restore
   RESTORE_DATABASE_URL=postgresql://localhost/sargaux_restore \
     scripts/restore-backup.sh ~/Downloads/<file>.dump.cms ~/Downloads/private.pem
   ```

4. It prints the number of rows in every table. Compare them with what you expect.
5. When finished: `dropdb sargaux_restore`, then delete the backup and the key file.

| Message | Meaning |
|---|---|
| `Could not decrypt it` | Wrong private key, or a damaged file. Try another night's file |
| `already has tables` | It only restores into an empty database. Make a new one |
| `not on this machine` | You gave a remote address. Add `--remote` if you mean it |

**To replace the live database**, don't restore over it. Create a new, empty Neon database, restore
into it with `--remote`, run both files in `scripts/sql/` against it to make the logins again, check
it, then point the site at it. This changes production, so Sam decides. Not rehearsed.

## Keeping it working

- GitHub emails Sam when a run fails. The log gives no reason, on purpose. To see it, run `pg_dump`
  from the Mac with the backup login.
- GitHub stops scheduled runs after 60 days without activity in a public repo. It emails first.
- Restore a real backup every three months, and before any rollback.
- New tables are covered automatically, as long as the same database owner adds them.
- To replace the login's password, repeat step 2. To replace the key, repeat step 1, and keep the old
  private key for as long as its backups exist.

## The MCP server's login

`scripts/sql/mcp-role.sql` makes the restricted login the MCP server uses. It cannot delete anything,
change history, read passkeys or sign-in tokens, or approve an email. Make it the same way as step 2,
with `-v role=sargaux_mcp -f scripts/sql/mcp-role.sql`, but store the address in Netlify
(**Functions** scope, **Production**, marked secret) instead of GitHub. The MCP work decides the
variable's name. Run the file again after any migration that adds a table.
