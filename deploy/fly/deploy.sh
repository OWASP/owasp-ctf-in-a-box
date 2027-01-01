#!/usr/bin/env bash
# Stand the kit up on fly.io: ONE app, ONE machine, every container in it.
#
# The machine runs the same five services docker-compose.yml defines — app,
# scorer, sync, srh, redis — from a compose file rendered out of that very
# file, so the deployed wiring cannot drift from the local one. See fly.toml
# for why it is one app rather than five (short version: srh's Redis client is
# IPv4-only and Fly's private network is IPv6-only, so the containers have to
# share a network namespace and talk over localhost).
#
# Idempotent by design, like ctf-setup.sh: every step checks before it acts, so
# re-running after a failure resumes rather than duplicating. Secrets are set
# through `fly secrets`, never written into a file.
set -euo pipefail
cd "$(dirname "$0")/../.."

# The env-file reader and the dry-run redactor every deploy path shares.
# shellcheck source=scripts/lib/dotenv.sh
. scripts/lib/dotenv.sh
# shellcheck source=scripts/lib/redact.sh
. scripts/lib/redact.sh
# shellcheck source=scripts/lib/claim-code.sh
. scripts/lib/claim-code.sh
# shellcheck source=scripts/lib/scorer-revision.sh
. scripts/lib/scorer-revision.sh

FLY_DIR=deploy/fly
CONFIG_TOML="$FLY_DIR/fly.toml"
RENDERED="compose.fly.yml"
DRY_RUN=""
ENV_FILE=".env.fly"
FROM_ENV=".env"
CMD="deploy"
REGION_ARG=""
REFRESH=""
SKIP_BUILD=""
NEW_ADMIN_CODE=""

usage() {
  cat <<'EOF'
usage: deploy/fly/deploy.sh [init] [--dry-run] [--env-file .env.fly]
                            [--from .env] [--region gru] [--skip-build]
                            [--new-admin-code]

  init --refresh
          Re-copy the values that must match an EXTERNAL system (GitHub
          OAuth, the sync App, the scorer image and the fork org) from
          --from into the env file, overwriting what is there, then tops up anything still missing (SRH_TOKEN, the region,
          REDIS_PASSWORD, the single-volume knobs) exactly as a plain init
          would. Run this after rotating anything. Fly-specific values
          (EVENT_URL, FLY_REGION, SRH_TOKEN, REDIS_PASSWORD) are left alone
          — they belong to this deployment, and so does
          ADMIN_CLAIM_CODE_HASH, which is never copied.

  init    Prepare an env file for Fly: copies --from (default .env), rewrites
          EVENT_URL to the app's Fly hostname, and fills in SRH_TOKEN,
          REDIS_PASSWORD and this deployment's own admin claim code (printed
          once; only its hash is written) if they are absent. Touches nothing on Fly and needs
          no CLI. Asks which Fly region to run in, or takes --region. Safe to
          re-run — it tops up an existing file rather than overwriting it, and
          tightens it to mode 600.

  (none)  Deploy: build and push the app and sync images, mirror the scorer
          image, render the compose file, set secrets, deploy the machine.

          The region comes from FLY_REGION in the env file (init asks), and
          drives both volumes and `fly deploy --primary-region`.

          It also WARNS — never refuses — when the env file's external
          credentials disagree with --from (default .env): the keys that
          differ are named, values never printed. That is the check that
          would have caught a re-created org's .env.fly going unrefreshed.

--skip-build reuses the images already in Fly's registry. Use it when only a
  secret or a runtime setting changed — it turns a multi-minute rebuild into
  a redeploy. NOT safe after changing SCORE_IMAGE: the mirror step is skipped
  too, so the machine keeps the scorer image already in the registry.
--new-admin-code (deploy only) writes a new ADMIN_CLAIM_CODE_HASH to the env
  file and prints its code once, then deploys so the app reads it. The
  lock-out recovery path (ADR 72): the new code works whether or not admins
  exist, and the old one stops working. Combine with --skip-build.
--dry-run prints every fly command it would run and makes NONE of them.
  Secret VALUES are redacted from that output.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    init) CMD="init"; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --from) FROM_ENV="$2"; shift 2 ;;
    --region) REGION_ARG="$2"; shift 2 ;;
    --refresh) REFRESH=1; shift ;;
    --env-file) ENV_FILE="$2"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --new-admin-code) NEW_ADMIN_CODE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 1 ;;
  esac
done

if [ "$CMD" = "init" ] && [ -n "$NEW_ADMIN_CODE" ]; then
  echo "--new-admin-code rotates a deployed box's code; init already writes one when the env file has none." >&2
  echo "Run: ./deploy/fly/deploy.sh --skip-build --new-admin-code" >&2
  exit 2
fi

# Every fly invocation goes through this, so --dry-run cannot leak a real call.
#
# --dry-run REDACTS SECRET VALUES. Without it a dry run prints the GitHub App
# private key, OAuth client secret and BETTER_AUTH_SECRET in full — into a
# terminal, a scrollback buffer, and whatever CI log or screen share happened
# to be capturing it. A dry run is the command people run FIRST, casually,
# precisely because they believe it is inert; printing credentials is the
# last thing it should do.
#
# The redaction is on the VALUE half of `NAME=value`, keyed on the name, so
# the run still shows exactly which variables are set — which is the whole
# point of previewing it — without showing what they are; URL userinfo is
# masked whatever the name. `redact_arg` and its rules live in
# scripts/lib/redact.sh, shared with deploy/aws-terraform/deploy.sh.

fly_run() {
  if [ -n "$DRY_RUN" ]; then
    printf 'DRY-RUN: fly'
    for arg in "$@"; do
      printf ' %s' "$(redact_arg "$arg")"
    done
    printf '\n'
    return 0
  fi
  fly "$@"
}

toml_value() {
  # `key = "value"` out of fly.toml, without a TOML parser (no jq/python on
  # this path, same rule as the provisioning scripts).
  sed -n "s/^$1 *= *\"\([^\"]*\)\".*/\1/p" "$CONFIG_TOML" | head -1
}

# One assignment out of an env file, read with compose's .env semantics by
# scripts/lib/dotenv.sh — the reader render-compose.sh, dev-stack and
# ctf-setup.sh share, so this script and `docker compose` cannot disagree
# about the same file. `SCORE_IMAGE=""` is empty to compose; a bare `sed`
# hands back the two-character string `""`, and every check downstream then
# validates a value the containers never see. `KEY = value`, `KEY: value`, a
# leading `export `, quotes, CRLF and a trailing ` # comment` all read the way
# compose reads them, and the LAST assignment wins — warn_duplicate_keys says
# so out loud, because the first line is the one a human edits.
dotenv_file_value() {
  dotenv_get "$1" "$2"
}

env_value() {
  # The env file being deployed. `--refresh` reads its SOURCE file through
  # dotenv_file_value directly, so a `SCORE_IMAGE = x`, `SCORE_IMAGE: x` or
  # quoted value in `.env` is read exactly as compose would read it — a bare
  # `sed -n "s/^$key=//p"` would miss all three forms.
  dotenv_file_value "$ENV_FILE" "$1"
}

# The same grammar as an ERE, for the two places that ask "is there a line for
# this key at all?" rather than "what does it say?": the refresh's
# replace-vs-append decision and the duplicate-assignment check below.
#
# A presence test NARROWER than the reader is how a key ends up assigned twice.
# `grep -q "^KEY="` answers no for a `KEY = old` line, the refresh appends
# `KEY=new`, and the file then carries two assignments of one key with only the
# last one live.
key_line_ere() {
  dotenv_key_ere "$1"
}

count_key_lines() {
  # $1 file, $2 key. `grep -c` exits 1 on zero matches, and 2 on a missing
  # file printing nothing at all, so neither may reach `set -e` or a `[` test
  # as an empty string.
  local n
  n="$(grep -cE "$(key_line_ere "$2")" "$1" 2>/dev/null || true)"
  printf '%s' "${n:-0}"
}

# Every key this script reads out of an env file. The duplicate check has
# nothing useful to say about a key nobody here looks at, and listing them is
# what lets it name the offender instead of printing a diff.
READ_KEYS="EVENT_URL BETTER_AUTH_SECRET GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET
SCORER_TOKEN SRH_TOKEN REDIS_PASSWORD SCORE_IMAGE GITHUB_ORG
ADMIN_CLAIM_CODE_HASH GITHUB_APP_ID GITHUB_APP_PRIVATE_KEY GITHUB_APP_INSTALLATION_ID
FLY_REGION FLY_AUTO_STOP FLY_VM_SIZE FLY_VM_MEMORY REDIS_DIR STATE_PATH
CLOUDFLARE_ORIGIN_SECRET"

# Both env files this script reads, checked once, here, in its own shell. A
# value the shared reader refuses (an unterminated quote, interpolation, an
# unreadable file; see scripts/lib/dotenv.sh) stops the script before any
# step: inside a `$(env_value ...)` the refusal would stop only the subshell,
# and a caller such as `require "$name" "$(env_value "$name")"` would read it
# as empty. An absent file passes: `init` creates it.
for checked_file in "$ENV_FILE" "$FROM_ENV"; do
  # shellcheck disable=SC2086 # the key list is split into words on purpose
  dotenv_check "$checked_file" $READ_KEYS || exit 1
done

# A key assigned twice is not an error — compose takes the last one and so does
# every reader here — but it is nearly always a mistake, and a silent one: an
# organizer editing the first occurrence changes nothing at all.
warn_duplicate_keys() {
  local file="$1" key dups=""
  [ -f "$file" ] || return 0
  for key in $READ_KEYS; do
    if [ "$(count_key_lines "$file" "$key")" -gt 1 ]; then
      dups="$dups $key"
    fi
  done
  [ -n "$dups" ] || return 0
  echo "WARNING: $file assigns these keys more than once:$dups" >&2
  echo "         The LAST assignment wins — here, in render-compose.sh and in" >&2
  echo "         docker compose — so editing the first one changes nothing." >&2
  echo "         Delete the extra lines. 'init --refresh' collapses the" >&2
  echo "         duplicates of any key it rewrites into one KEY=value line." >&2
  echo >&2
}

require() {
  if [ -z "$2" ]; then
    echo "FAIL: $1 is empty in $ENV_FILE" >&2
    exit 1
  fi
}

# write_claim_code — generate a code, put only its hash in $ENV_FILE (replacing
# any line already there), and print the code once. Called only off --dry-run.
write_claim_code() {
  local code hash tmp url rc recover
  code="$(claim_code_new)" || exit 1
  hash="$(claim_code_hash "$code")" || exit 1
  tmp="$(mktemp "${ENV_FILE}.tmp.XXXXXX")" || exit 1
  chmod 600 "$tmp" || { rm -f "$tmp"; exit 1; }
  # grep exits 1 when it selects no line (a file holding only this key), which
  # is fine; 2 is a read error, and a partial copy must never replace the file.
  if grep -vE "$(key_line_ere ADMIN_CLAIM_CODE_HASH)" "$ENV_FILE" > "$tmp"; then :; else
    rc=$?
    if [ "$rc" -ne 1 ]; then
      rm -f "$tmp"
      echo "FAIL: could not read $ENV_FILE to replace ADMIN_CLAIM_CODE_HASH — nothing changed." >&2
      exit 1
    fi
  fi
  printf 'ADMIN_CLAIM_CODE_HASH=%s\n' "$hash" >> "$tmp" || { rm -f "$tmp"; exit 1; }
  mv "$tmp" "$ENV_FILE" || { rm -f "$tmp"; exit 1; }
  chmod 600 "$ENV_FILE"
  url="$(env_value EVENT_URL)"
  # The recovery command names this env file when it is not the default: the
  # default one is another deployment's, or none at all.
  recover="./deploy/fly/deploy.sh --skip-build --new-admin-code"
  if [ "$ENV_FILE" != ".env.fly" ]; then
    recover="$recover --env-file $(printf '%q' "$ENV_FILE")"
  fi
  claim_code_announce "$code" "${url:-https://$APP.fly.dev}" "$recover"
}

# Refuse an unusable claim-code hash, naming the key and never the value: a
# value pasted where the hash belongs is usually the code itself.
require_claim_hash() {
  local v="$1"
  claim_code_is_hash "$v" && return 0
  if [ -z "$v" ]; then
    echo "FAIL: ADMIN_CLAIM_CODE_HASH is empty in $ENV_FILE — nobody could claim /admin with a bootstrap code." >&2
    echo "      Run: ./deploy/fly/deploy.sh init --env-file $ENV_FILE (writes one if absent)" >&2
    echo "       or: ./deploy/fly/deploy.sh --new-admin-code --env-file $ENV_FILE" >&2
  elif claim_code_normalize "$v" >/dev/null; then
    echo "FAIL: ADMIN_CLAIM_CODE_HASH in $ENV_FILE looks like the code itself, not its hash." >&2
    echo "      Run: ./deploy/fly/deploy.sh --new-admin-code --env-file $ENV_FILE" >&2
  else
    echo "FAIL: ADMIN_CLAIM_CODE_HASH in $ENV_FILE is not a 64-hex SHA-256." >&2
    echo "      Run: ./deploy/fly/deploy.sh --new-admin-code --env-file $ENV_FILE" >&2
  fi
  exit 1
}

APP="$(toml_value app)"

# Checked at the point of use, not up front: `init`'s env-file half needs no
# CLI at all, and refusing to prepare a file because flyctl is not installed
# yet would be a gate on the one step that does not touch Fly.
require_fly() {
  command -v fly >/dev/null || { echo "fly CLI missing: https://fly.io/docs/flyctl/install/" >&2; exit 1; }
}

# ---------------------------------------------------------------------------
# init — prepare the env file.
#
# Split from `deploy` because the values it captures are then just ordinary
# env-file entries a human can read and edit. Idempotent: it never overwrites
# an existing env file, only tops it up.
# ---------------------------------------------------------------------------
if [ "$CMD" = "init" ]; then
  if [ -f "$ENV_FILE" ]; then
    echo "== $ENV_FILE exists — topping it up, not overwriting"
    # Tighten permissions even on a file we did not create. A hand-made env
    # file is usually 644 from a plain shell redirect, and this one holds
    # every secret the event has — the OAuth client secret, the App private
    # key, the session signing key. Chmod'ing only on creation left exactly
    # the files most likely to be wrong.
    [ -n "$DRY_RUN" ] || chmod 600 "$ENV_FILE"
  else
    [ -f "$FROM_ENV" ] || { echo "no $FROM_ENV to copy from — run ./setup/ctf-setup.sh secrets first" >&2; exit 1; }
    echo "== writing $ENV_FILE from $FROM_ENV"
    if [ -z "$DRY_RUN" ]; then
      {
        echo "# Fly deployment env, generated by deploy/fly/deploy.sh init."
        echo "# Separate from $FROM_ENV on purpose: a compose stack and a Fly"
        echo "# deployment need different EVENT_URLs, and one file cannot hold both."
        # Never the admin claim hash: this deployment gets its own code below.
        grep -vE "^(EVENT_URL|UPSTASH_REDIS_REST_URL|UPSTASH_REDIS_REST_TOKEN)=" "$FROM_ENV" |
          grep -vE "$(key_line_ere ADMIN_CLAIM_CODE_HASH)" |
          grep -vE "$(key_line_ere ADMIN_LOGINS)"
        echo "EVENT_URL=https://$APP.fly.dev"
      } > "$ENV_FILE"
      chmod 600 "$ENV_FILE"
    else
      echo "DRY-RUN: would write $ENV_FILE (mode 600) with EVENT_URL=https://$APP.fly.dev"
    fi
  fi

  # Said once per `init`, before anything is topped up: a duplicated key makes
  # every "already set" check below read the LAST line while the operator edits
  # the first.
  # (--refresh warns about both files itself, so it is not repeated here.)
  if [ -z "$REFRESH" ]; then warn_duplicate_keys "$ENV_FILE"; fi

  # ---- --refresh ---------------------------------------------------------
  #
  # init deliberately never overwrites an existing env file, which means a
  # rotated credential in .env never reaches .env.fly. That cost a live
  # debugging session: the OAuth client secret was rotated after a leak, the
  # Fly file kept the OLD one, and GitHub rejected the code exchange as
  # `?error=invalid_code` — an error that names nothing and points nowhere.
  #
  # The split is by OWNERSHIP, not convenience. These values must match an
  # external system (GitHub's OAuth app, GitHub's sync App, the registry) or
  # the identity of the event's target org, so a stale copy is always wrong
  # and refreshing is always right. EVENT_URL, FLY_REGION, SRH_TOKEN,
  # REDIS_PASSWORD and ADMIN_CLAIM_CODE_HASH belong to THIS deployment and must never be
  # pulled from a compose stack's file — sharing them is how two environments
  # end up fighting over one datastore.
  #
  # Deliberately does NOT exit after the loop: a stale .env.fly is
  # often ALSO missing keys a plain `init` would have topped up (SRH_TOKEN,
  # the region, REDIS_PASSWORD, the single-volume knobs). Falling through to
  # the same top-up steps below means `--refresh` never leaves a file
  # half-prepared.
  if [ -n "$REFRESH" ]; then
    [ -f "$FROM_ENV" ] || { echo "no $FROM_ENV to refresh from" >&2; exit 1; }
    echo "== refreshing external credentials from $FROM_ENV"
    # A duplicate in EITHER file matters here: in the source it decides which
    # value gets copied, in the destination which one the machine ends up with.
    warn_duplicate_keys "$FROM_ENV"
    warn_duplicate_keys "$ENV_FILE"
    # An EXPLICITLY BLANK source value is ASYMMETRIC, on purpose.
    #
    # GITHUB_APP_INSTALLATION_ID is the one key whose explicit blank means
    # something: empty tells sync to auto-discover the installation, so after
    # the App is re-created a PINNED id left behind in this file is not
    # stale-but-working, it is a permanent `GitHub 401 minting installation
    # token` on every poll. An explicitly blank source therefore CLEARS it.
    #
    # For every other key an explicitly blank source is far more likely to be
    # "not filled in yet" than "deliberately unset", and obeying it would be
    # destructive on a live box: clearing GITHUB_ORG stops sync from starting, clearing
    # SCORE_IMAGE disables Secure Development. Those keep the destination
    # value and say so.
    #
    # An ABSENT key is a third state, and it keeps the destination value for
    # EVERY key including the installation id: dotenv_file_value returns ""
    # for "assigned nothing" and for "never mentioned" alike, so without the
    # presence check below a `.env` that simply has no
    # GITHUB_APP_INSTALLATION_ID line would unpin a working id nobody asked to
    # unpin — and the docs promise only an explicit blank assignment clears.
    for key in GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET GITHUB_APP_ID \
               GITHUB_APP_PRIVATE_KEY GITHUB_APP_INSTALLATION_ID SCORE_IMAGE \
               GITHUB_ORG; do
      src="$(dotenv_file_value "$FROM_ENV" "$key")"
      cur="$(env_value "$key")"
      if [ "$(count_key_lines "$FROM_ENV" "$key")" -eq 0 ]; then
        echo "   WARNING: $key missing from $FROM_ENV — keeping the value already in $ENV_FILE" >&2
        if [ "$key" = "GITHUB_APP_INSTALLATION_ID" ]; then
          echo "            An explicit 'GITHUB_APP_INSTALLATION_ID=' line there is what clears it." >&2
        fi
        continue
      fi
      if [ -z "$src" ] && [ "$key" != "GITHUB_APP_INSTALLATION_ID" ]; then
        echo "   WARNING: $key blank in $FROM_ENV — keeping the value already in" >&2
        echo "            $ENV_FILE (refresh cannot tell \"deliberately unset\"" >&2
        echo "            from \"not filled in yet\")." >&2
        continue
      fi
      # Collapsing a duplicated key is a change even when the live value is
      # already right, so the rewrite runs for that too.
      dup_count="$(count_key_lines "$ENV_FILE" "$key")"
      if [ "$src" = "$cur" ] && [ "$dup_count" -le 1 ]; then
        echo "   $key unchanged"
        continue
      fi
      if [ -n "$DRY_RUN" ]; then
        if [ -z "$src" ]; then
          echo "DRY-RUN: would clear $key (source is blank — sync auto-discovers)"
        elif [ "$src" = "$cur" ]; then
          echo "DRY-RUN: would collapse $dup_count assignments of $key into one"
        else
          echo "DRY-RUN: would update $key"
        fi
        continue
      fi
      # REPLACE the line if it is there, APPEND it if it is not.
      #
      # The awk rewrite alone only ever replaces: with no line to match, it
      # copies the file through untouched and the loop would still print
      # "$key updated" — a lie on exactly the file that needs the most help.
      # A `.env.fly` written before config v2 has no GITHUB_ORG at all, so
      # without the append below `--refresh` would claim to carry it over and
      # carry nothing: the deploy would run with a sync that refuses to
      # start.
      if grep -qE "$(key_line_ere "$key")" "$ENV_FILE"; then
        # Rewritten in place with awk rather than sed -i, because these values
        # contain / and + (base64) and would need escaping in a sed pattern.
        # The value travels through the ENVIRONMENT, not `-v`: awk expands
        # backslash escapes in a -v assignment, so a value holding `\t` or a
        # literal backslash arrived mangled.
        #
        # The FIRST matching line carries the new value in the canonical
        # `KEY=value` form and later duplicates are dropped — normalising a
        # line we own and are rewriting anyway.
        #
        # The temp file is created 600 BEFORE anything is written into it: it
        # holds every credential the event has for as long as the rewrite takes.
        #
        # And it is created by mktemp rather than at a predictable
        # "$ENV_FILE.tmp": if the parent directory is writable by a
        # less-trusted user, that path can be pre-created as a symlink for the
        # rewrite to follow, and a chmod after the fact does not close the
        # window the write already went through (CWE-59). mktemp makes the
        # file atomically, at a name nobody could have guessed, and every
        # write below goes to that exact path.
        tmp_env="$(mktemp "${ENV_FILE}.tmp.XXXXXX")" || exit 1
        chmod 600 "$tmp_env" || { rm -f "$tmp_env"; exit 1; }
        # [ \t] rather than [[:space:]]: POSIX class support in awk is
        # version-dependent (mawk), and this has to match on the CI runner's
        # awk as well as macOS's. Same grammar as key_line_ere otherwise.
        REFRESH_VALUE="$src" awk -v k="$key" \
          -v pat="^[ \t]*(export[ \t]+)?${key}[ \t]*[:=]" '
            BEGIN { v = ENVIRON["REFRESH_VALUE"] }
            $0 ~ pat { if (!seen) { print k "=" v; seen = 1 } next }
            { print }
          ' "$ENV_FILE" > "$tmp_env" || { rm -f "$tmp_env"; exit 1; }
        mv "$tmp_env" "$ENV_FILE" || { rm -f "$tmp_env"; exit 1; }
        chmod 600 "$ENV_FILE"
        if [ -z "$src" ]; then
          echo "   $key cleared (source is blank — sync auto-discovers)"
        elif [ "$src" = "$cur" ]; then
          echo "   $key collapsed to one assignment"
        else
          echo "   $key updated"
        fi
      else
        printf '%s=%s\n' "$key" "$src" >> "$ENV_FILE"
        chmod 600 "$ENV_FILE"
        echo "   $key added"
      fi
    done
    echo
    echo "  Refreshed. Now checking for anything else still missing..."
  fi

  # SRH bearer token. Generated here rather than reused from $FROM_ENV so a
  # local stack and a Fly deployment never share one.
  if [ -n "$(env_value SRH_TOKEN)" ]; then
    echo "   SRH_TOKEN already set"
  elif [ -z "$DRY_RUN" ]; then
    printf 'SRH_TOKEN=%s\n' "$(openssl rand -hex 24)" >> "$ENV_FILE"
    echo "   generated SRH_TOKEN"
  else
    echo "DRY-RUN: would generate SRH_TOKEN"
  fi

  # ---- region ------------------------------------------------------------
  #
  # ASKED, not hardcoded. fly.toml carries `primary_region = "iad"` as a
  # default, and on the first real run that was wrong twice over: `fly volumes
  # create` prompted interactively mid-deploy (it needs an explicit --region),
  # and the operator — in Brazil — ended up with a volume in gru against an
  # app configured for iad. Volumes are region-pinned, so fixing that later
  # means destroying them.
  if [ -n "$(env_value FLY_REGION)" ]; then
    echo "   FLY_REGION already set ($(env_value FLY_REGION))"
  else
    default_region="${REGION_ARG:-$(toml_value primary_region)}"
    if [ -n "$REGION_ARG" ]; then
      # Given explicitly: no prompt. Lets a scripted or CI run set the region
      # without a tty, and makes the validation below directly testable.
      case "$REGION_ARG" in
        [a-z][a-z][a-z]) ;;
        *) echo "FAIL: '$REGION_ARG' is not a Fly region code (three lowercase letters, e.g. gru)." >&2; exit 1 ;;
      esac
      if [ -z "$DRY_RUN" ]; then printf 'FLY_REGION=%s\n' "$REGION_ARG" >> "$ENV_FILE"; fi
      echo "   region: $REGION_ARG"
    elif [ -n "$DRY_RUN" ]; then
      echo "DRY-RUN: would ask for a region (default $default_region)"
    elif [ -t 0 ]; then
      echo
      echo "  Which Fly region should the event run in?"
      echo "    Pick the one nearest your contestants — it is where the whole"
      echo "    event runs, and where both volumes live. Volumes are"
      echo "    region-pinned, so changing this later means recreating them."
      echo
      echo "    Common: iad (Virginia)  gru (Sao Paulo)  lhr (London)"
      echo "            fra (Frankfurt) syd (Sydney)     nrt (Tokyo)"
      echo "    Full list: fly platform regions"
      echo
      printf "  Region [%s]: " "$default_region"
      read -r reply
      region="${reply:-$default_region}"
      # A region code is three lowercase letters. Catching a typo here beats
      # discovering it as an opaque failure part-way through the deploy.
      case "$region" in
        [a-z][a-z][a-z]) ;;
        *) echo "FAIL: '$region' is not a Fly region code (three lowercase letters, e.g. gru)." >&2; exit 1 ;;
      esac
      printf 'FLY_REGION=%s\n' "$region" >> "$ENV_FILE"
      echo "   region: $region"
    else
      # Non-interactive (a test, a CI job): take the default rather than hang.
      printf 'FLY_REGION=%s\n' "$default_region" >> "$ENV_FILE"
      echo "   region: $default_region (no tty — took the default)"
    fi
  fi

  # Redis credential. The datastore is our own `redis:7-alpine` container,
  # authenticated with the same REDIS_PASSWORD the compose stack uses — so an
  # env file copied from a working compose deployment already has it.
  if [ -n "$(env_value REDIS_PASSWORD)" ]; then
    echo "   REDIS_PASSWORD already set"
  elif [ -z "$DRY_RUN" ]; then
    printf 'REDIS_PASSWORD=%s\n' "$(openssl rand -hex 24)" >> "$ENV_FILE"
    echo "   generated REDIS_PASSWORD"
  else
    echo "DRY-RUN: would generate REDIS_PASSWORD"
  fi

  # This deployment's own admin claim code (ADR 72): never copied from
  # $FROM_ENV, so one code cannot claim two boxes. Generated when the file has
  # no usable hash; `--new-admin-code` on a deploy is the rotation.
  if claim_code_is_hash "$(env_value ADMIN_CLAIM_CODE_HASH)"; then
    echo "   ADMIN_CLAIM_CODE_HASH already set"
  elif [ -z "$DRY_RUN" ]; then
    write_claim_code
    echo "   generated ADMIN_CLAIM_CODE_HASH"
  else
    echo "DRY-RUN: would generate ADMIN_CLAIM_CODE_HASH and print its code once"
  fi

  # ---- the single-volume layout ------------------------------------------
  #
  # A Fly machine permits exactly ONE volume ("invalid config.mounts, only 1
  # volume supported"), so redis and sync share it under separate directories.
  # docker-compose.yml declares both as knobs defaulting to the local paths;
  # these are the values that move them onto the shared mount.
  #
  # Written to the env file rather than hardcoded in the renderer so an
  # organizer can see — and change — where their data actually lives.
  for pair in "REDIS_DIR=/data/redis" "STATE_PATH=/data/sync/state.json"; do
    key="${pair%%=*}"
    if [ -n "$(env_value "$key")" ]; then
      echo "   $key already set"
    elif [ -z "$DRY_RUN" ]; then
      printf '%s\n' "$pair" >> "$ENV_FILE"
      echo "   set $pair"
    else
      echo "DRY-RUN: would set $pair"
    fi
  done

  echo
  echo "  Ready. Next:"
  echo "      ./deploy/fly/deploy.sh --dry-run --env-file $ENV_FILE"
  echo "      ./deploy/fly/deploy.sh --env-file $ENV_FILE"
  exit 0
fi

# ---------------------------------------------------------------------------
# deploy
# ---------------------------------------------------------------------------
if [ -z "$DRY_RUN" ]; then
  require_fly
  [ -f "$ENV_FILE" ] || { echo "no $ENV_FILE — run: ./deploy/fly/deploy.sh init" >&2; exit 1; }
fi

echo "== app: $APP (one machine, five containers)"

warn_duplicate_keys "$ENV_FILE"

# ---------------------------------------------------------------------------
# The single-volume layout has to be IN the env file (init writes it; see the
# block in init). An env file from before that step still deploys — with redis
# at the volume root and sync's state file on the machine's ephemeral disk.
# The cursor lives in Redis (ctf:sync:state), not the file (ADR 64), and the
# file only seeds it once on upgrade, but the layout is still named here
# rather than left to the volume listing.
# ---------------------------------------------------------------------------
missing_knobs=""
for key in REDIS_DIR STATE_PATH; do
  if [ -z "$(env_value "$key")" ]; then missing_knobs="$missing_knobs $key"; fi
done
if [ -n "$missing_knobs" ]; then
  echo "WARNING: not set in $ENV_FILE:$missing_knobs" >&2
  echo "         This env file predates the single-volume layout. Without them" >&2
  echo "         redis writes at the volume root and sync's legacy state file sits" >&2
  echo "         on the machine's ephemeral disk. (sync's cursor itself is in" >&2
  echo "         Redis, ctf:sync:state; the file only seeds it on an upgrade.)" >&2
  echo "         Add to $ENV_FILE:" >&2
  echo "           REDIS_DIR=/data/redis" >&2
  echo "           STATE_PATH=/data/sync/state.json" >&2
  echo >&2
fi

# ---------------------------------------------------------------------------
# EVENT_URL must be the fly hostname, and it must be https.
#
# The app refuses to serve a production event over plain HTTP to a non-local
# host (ADR 39) — so a leftover http://localhost would deploy an app that
# answers 500 to everything. Catch it here, where the message can name the
# fix, rather than in a container log.
# ---------------------------------------------------------------------------
EVENT_URL="$(env_value EVENT_URL)"
EXPECTED_URL="https://$APP.fly.dev"
# A placeholder that was never filled in. It passes the https:// test below,
# so without this it deploys — and the failure surfaces much later as a
# redirect_uri mismatch at sign-in, on a BETTER_AUTH_URL nobody can resolve.
case "$EVENT_URL" in
  *"<"*|*">"*|*" "*)
    echo "FAIL: EVENT_URL in $ENV_FILE is '$EVENT_URL' — that still has a placeholder in it." >&2
    echo "      Set it to your real hostname, normally:" >&2
    echo "        EVENT_URL=https://$APP.fly.dev" >&2
    exit 1 ;;
esac

case "$EVENT_URL" in
  https://*) ;;
  *)
    echo "FAIL: EVENT_URL in $ENV_FILE is '${EVENT_URL:-<empty>}'." >&2
    echo "      On Fly it must be your app's https hostname, normally:" >&2
    echo "        EVENT_URL=$EXPECTED_URL" >&2
    echo "      The app refuses to serve a production event over plain HTTP." >&2
    exit 1 ;;
esac

# EVENT_URL's host vs the app it will actually be served from.
#
# WARNS, NEVER FAILS. A custom domain is a first-class setup — `fly certs add`
# then EVENT_URL pointing at it — so a mismatch is not wrong by itself. What
# IS wrong, and common, is a *.fly.dev host naming an app that does not exist.
EVENT_HOST="${EVENT_URL#https://}"
EVENT_HOST="${EVENT_HOST%%/*}"
case "$EVENT_HOST" in
  "$APP.fly.dev") ;;                           # exactly right
  *.fly.dev)
    # A fly.dev host is a claim about an app name, and this one disagrees.
    echo "WARNING: EVENT_URL is https://$EVENT_HOST, but the app deploys as '$APP'" >&2
    echo "         and will be served at https://$APP.fly.dev." >&2
    echo "         Sign-in will fail with a redirect_uri mismatch. Either set" >&2
    echo "           EVENT_URL=https://$APP.fly.dev" >&2
    echo "         or rename the app in deploy/fly/fly.toml to match." >&2
    echo >&2 ;;
  *)
    # A custom domain. Legitimate, but it only works once a certificate
    # exists, so say the command rather than assuming it was run.
    echo "NOTE: EVENT_URL is a custom domain ($EVENT_HOST), not *.fly.dev." >&2
    echo "      That needs: fly certs add $EVENT_HOST --app $APP" >&2
    echo >&2 ;;
esac

# Every one of these is fatal-if-empty, and each is named individually by
# `require` so the message points at the one key that is missing.
#
# GITHUB_ORG joins the sweep below as a runtime read (config v2): nothing
# bakes it, and it does not fail loudly on its own — an empty GITHUB_ORG
# leaves sync exiting at start-up on a machine whose other four containers
# look healthy.
# Poll is the score transport everywhere (#377, ADR 56) and this module has
# always been poll-only, so sync always runs here and the org is never
# optional.
# GITHUB_CLIENT_ID/SECRET stay required because Fly always runs Secure
# Development (SCORE_IMAGE is required below).
for name in BETTER_AUTH_SECRET GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET SCORER_TOKEN \
            GITHUB_ORG; do
  require "$name" "$(env_value "$name")"
done

# The admin claim code (ADR 72). Without --new-admin-code the hash in the file
# must already be usable. With it, the rotation itself waits until every
# preflight refusal below has passed (see the block after SCORE_IMAGE), so a
# refused deploy never leaves a new code the box does not know.
if [ -z "$NEW_ADMIN_CODE" ]; then
  require_claim_hash "$(env_value ADMIN_CLAIM_CODE_HASH)"
fi
if [ "$(count_key_lines "$ENV_FILE" ADMIN_LOGINS)" -gt 0 ]; then
  echo "WARNING: ADMIN_LOGINS is ignored — admins are kit accounts that claimed a" >&2
  echo "         code at /admin/claim. Delete the line from $ENV_FILE." >&2
  echo >&2
fi

# ---------------------------------------------------------------------------
# CREDENTIAL DRIFT: does $ENV_FILE still agree with $FROM_ENV?
#
# Drift is silent: a plain `deploy` can ship an OLD org's credentials with
# nothing pointing at the cause. When the event org is re-created — new OAuth
# app, new sync App, new scorer image, all written to `.env` — while `.env.fly`
# is never refreshed, every sign-in bounces with `?error=application_suspended`
# and sync logs `GitHub 401 minting installation token` for all six targets
# every 30 seconds. Nothing in the deploy, in /health or in `doctor` (which
# reads `.env`, not `.env.fly`) points anywhere near the cause.
#
# WARNS, NEVER REFUSES. Separate OAuth apps per environment — one for
# localhost, one for the public box — are a legitimate and common setup, so a
# refusal here would break a working deployment over a difference its owner
# chose on purpose.
#
# NEVER PRINTS A VALUE, for any key. Two of these are secrets (the client
# secret and the App private key) and the rest identify the event's org; this
# output goes to terminals, scrollback and screen shares, which is the same
# reasoning that made --dry-run redact (see redact_arg). Key names only.
#
# Runs in every deploy mode, --skip-build included, and it is printed twice:
# once here, before the multi-minute build, so it is actionable, and again in
# the closing summary, so it cannot scroll away behind the build log.
# ---------------------------------------------------------------------------
DRIFT_KEYS="GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET GITHUB_APP_ID
GITHUB_APP_PRIVATE_KEY GITHUB_APP_INSTALLATION_ID SCORE_IMAGE GITHUB_ORG"
DRIFTED=""

# A missing --from is not an error: the file is the compose stack's, and a
# machine that only ever deploys to Fly has no reason to carry one.
if [ -f "$FROM_ENV" ] && [ -f "$ENV_FILE" ]; then
  for name in $DRIFT_KEYS; do
    if [ "$(env_value "$name")" != "$(dotenv_file_value "$FROM_ENV" "$name")" ]; then
      DRIFTED="$DRIFTED $name"
    fi
  done
fi

warn_credential_drift() {
  [ -n "$DRIFTED" ] || return 0
  echo "WARNING: $ENV_FILE and $FROM_ENV disagree on:$DRIFTED" >&2
  echo "         (Key names only — no value is printed, ever.)" >&2
  echo "         These are the keys that must match an EXTERNAL system: the" >&2
  echo "         OAuth app, the sync App, the scorer image and the fork org." >&2
  echo "         A stale copy deploys the PREVIOUS" >&2
  echo "         event's identity, and says nothing: sign-in bounces with" >&2
  echo "         ?error=application_suspended and sync logs a GitHub 401" >&2
  echo "         minting installation token on every poll (#381)." >&2
  echo "         Per-environment OAuth apps are legitimate, so this is a" >&2
  echo "         warning, not a refusal. If it is NOT deliberate:" >&2
  echo "           ./deploy/fly/deploy.sh init --refresh --from $FROM_ENV --env-file $ENV_FILE" >&2
  echo >&2
}
warn_credential_drift

SRH_TOKEN="$(env_value SRH_TOKEN)"
REDIS_PASSWORD="$(env_value REDIS_PASSWORD)"

# Name the variable that is ACTUALLY missing. Listing several when one is
# absent sends the reader to check the ones they already set — the exact wrong
# turn, on the message whose only job is to shorten the search.
missing=""
[ -n "$SRH_TOKEN" ] || missing="SRH_TOKEN"
if [ -z "$REDIS_PASSWORD" ]; then
  if [ -n "$missing" ]; then missing="$missing and REDIS_PASSWORD"; else missing="REDIS_PASSWORD"; fi
fi
if [ -n "$missing" ]; then
  echo "FAIL: $missing missing from $ENV_FILE." >&2
  echo "      Run: ./deploy/fly/deploy.sh init --env-file $ENV_FILE" >&2
  echo "      (It generates both. REDIS_PASSWORD is the same credential the" >&2
  echo "       compose stack uses, so an env file copied from one already has it.)" >&2
  exit 1
fi

REGION="$(env_value FLY_REGION)"
[ -n "$REGION" ] || REGION="$(toml_value primary_region)"

# The image the FORKS already pull to judge PRs — same one, not a rebuild.
SCORE_IMAGE="$(env_value SCORE_IMAGE)"
require SCORE_IMAGE "$SCORE_IMAGE"

# --new-admin-code: rotate now, after the last preflight refusal and before
# the first Fly step, so the rendered compose file carries the new hash.
if [ -n "$NEW_ADMIN_CODE" ]; then
  if [ -n "$DRY_RUN" ]; then
    echo "DRY-RUN: would write a new ADMIN_CLAIM_CODE_HASH to $ENV_FILE and print its code once"
  else
    write_claim_code
    echo "   The new code is live once this deploy finishes. If the deploy fails, the"
    echo "   box keeps the old one until $ENV_FILE is deployed: re-run without --new-admin-code."
    require_claim_hash "$(env_value ADMIN_CLAIM_CODE_HASH)"
  fi
fi

# Everything lives in one machine, so every address is loopback. srh's Redis
# client is IPv4-only, which is precisely why 127.0.0.1 — and not a Fly
# private hostname — is the only address that works here (see fly.toml).
SRH_CONNECTION_STRING="redis://:$REDIS_PASSWORD@127.0.0.1:6379"

# Build stamp baked into the app image, served by GET /health. This is what
# makes "did my fix reach the box?" answerable without Fly credentials: the
# machine version `fly status` prints counts deploys, not commits.
#
# `git` may be absent, or this may be a tarball with no .git — both are fine.
# An empty value reports "unknown"/null from /health rather than failing, and
# `git rev-parse` is allowed to fail without taking the deploy with it, which
# is why each falls back explicitly instead of relying on `set -e`.
# cwd is the repo root (line 15), so plain `git` is already scoped correctly.
if APP_BUILD_REV="$(git rev-parse --short=12 HEAD 2>/dev/null)"; then
  # A dirty tree would otherwise report a sha that does not describe the image.
  # `status --porcelain`, not `diff HEAD`: the build context is the working
  # tree, so an UNTRACKED file is baked in just as surely as a modified one,
  # and `diff` cannot see it.
  #
  # SCOPED to what actually reaches the image. The Dockerfile does
  # `COPY apps/web/ ./`, so a dirty `docs/`, `scorer/`, `sync/` or a stray
  # `.DS_Store` cannot change the app build — yet checking the whole repo
  # would suppress the revision on every machine that had one, which is every
  # machine. `unknown` is indistinguishable from "this build predates the
  # stamp", so the field would stop meaning anything at all.
  if [ -n "$(git status --porcelain -- apps/web 2>/dev/null)" ]; then
    echo "   NOTE: working tree is dirty — /health will report revision unknown"
    APP_BUILD_REV=""
  fi
else
  APP_BUILD_REV=""
fi
APP_BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

APP_IMAGE="registry.fly.io/$APP:app"
SYNC_IMAGE="registry.fly.io/$APP:sync"
SCORER_IMAGE="registry.fly.io/$APP:scorer"

create_app() {
  # `fly apps create` fails if the app exists, which is the normal state on a
  # re-run — check first so re-running is not an error.
  if [ -n "$DRY_RUN" ]; then
    echo "DRY-RUN: fly apps create $1 (if absent)"
    return 0
  fi
  # Existence is asked DIRECTLY, not scraped out of `fly apps list`'s
  # human-readable table. That table is formatted for people, and matching
  # "^name<whitespace>" against it silently failed on a real re-run: the app
  # existed, the check said it did not, `fly apps create` ran, and the deploy
  # died on `Validation failed: Name has already been taken`. A check-then-act
  # step that cannot see the state it is checking is not idempotent, which is
  # the one property this whole script is supposed to have.
  if fly status --app "$1" >/dev/null 2>&1; then
    echo "   app $1 exists"
    return 0
  fi
  if fly apps create "$1"; then
    return 0
  fi
  # Fly app names are unique across ALL of Fly, not just this organization, so
  # a plausible name may be held by someone else entirely. Say that, because
  # the raw error reads like a bug in this script.
  echo "FAIL: could not create app '$1'." >&2
  echo "      Fly app names are globally unique — this one may be taken by an" >&2
  echo "      app you cannot see, or held by an earlier attempt in another org." >&2
  echo "      Rename it to something event-specific:" >&2
  echo "        sed -i '' 's/^app = \"owasp-ctf\"/app = \"my-event\"/' $CONFIG_TOML" >&2
  echo "      then set EVENT_URL to match the new app name." >&2
  exit 1
}

make_volume() {
  # A volume MUST be created in the same region the machine runs in, and
  # `fly volumes create` PROMPTS when no --region is given — which on a real
  # run put the volume in `gru` while the app's primary_region said `iad`.
  if [ -n "$DRY_RUN" ]; then
    echo "DRY-RUN: fly volumes create $1 --app $APP --size 1 --region $REGION (if absent)"
  elif fly volumes list --app "$APP" 2>/dev/null | grep -q "$1"; then
    echo "   volume $1 exists"
  else
    fly volumes create "$1" --app "$APP" --size 1 --region "$REGION" --yes
  fi
}

echo "== 1/5 app exists"
create_app "$APP"
# ONE volume: a Fly machine permits no more than one ("invalid config.mounts,
# only 1 volume supported"). redis and sync share it under separate
# directories, set by REDIS_DIR and STATE_PATH in the env file.
make_volume ctf_data

# ---------------------------------------------------------------------------
# 2/5 Images.
#
# Fly builds NOTHING here, and that is deliberate. Its compose parser refuses
# a file where more than one service declares `build:` — which
# docker-compose.yml does twice. Building here instead means the machine runs
# the exact images this checkout produces, which is a stronger parity
# guarantee than a rebuild.
#
# --platform linux/amd64 is not optional. Fly machines are amd64; an image
# built on Apple Silicon without it is arm64 and fails at start with an exec
# format error, after a successful-looking deploy.
#
# --skip-build never risks a stale config: the app bakes nothing but the
# health-check build stamp (config v2) — GITHUB_ORG, ADMIN_CLAIM_CODE_HASH and
# everything else are runtime reads that flow through the rendered compose
# file below, on every deploy, with or without --skip-build.
#
# It DOES risk a stale scorer. The `imagetools create` line below is the only
# thing that copies whatever SCORE_IMAGE names into Fly's registry, and it is
# skipped along with the builds — so a changed SCORE_IMAGE plus --skip-build
# either redeploys the previous scorer or names a tag Fly has never seen.
# Deploy once without the flag after changing it (docs/fly.md says so too).
# ---------------------------------------------------------------------------
echo "== 2/5 images"

if [ -n "$DRY_RUN" ]; then
  echo "DRY-RUN: fly auth docker"
  echo "DRY-RUN: docker build --platform linux/amd64 --provenance=false --sbom=false -f apps/web/Dockerfile --build-arg APP_BUILD_REV=${APP_BUILD_REV:-<none>} --build-arg APP_BUILT_AT=$APP_BUILT_AT -t $APP_IMAGE ."
  echo "DRY-RUN: docker push $APP_IMAGE"
  echo "DRY-RUN: docker build --platform linux/amd64 --provenance=false --sbom=false -t $SYNC_IMAGE ./sync"
  echo "DRY-RUN: docker push $SYNC_IMAGE"
  echo "DRY-RUN: docker buildx imagetools create --tag $SCORER_IMAGE $SCORE_IMAGE"
  echo "DRY-RUN: compare $SCORER_IMAGE's $SCORER_REVISION_LABEL label with scorer/"
elif [ -n "$SKIP_BUILD" ]; then
  echo "   --skip-build: reusing $APP_IMAGE, $SYNC_IMAGE and $SCORER_IMAGE"
else
  command -v docker >/dev/null || {
    echo "FAIL: docker is required to build and mirror the images." >&2
    exit 1
  }
  # Authenticates the local docker client for registry.fly.io; the GHCR side
  # uses the login the operator already has from pushing the scorer image.
  fly auth docker >/dev/null || { echo "FAIL: fly auth docker failed" >&2; exit 1; }

  echo "   building app -> $APP_IMAGE"
  # --provenance=false --sbom=false: a modern buildx build attaches a
  # provenance/SBOM attestation by default, which makes it export a manifest
  # LIST (the real image manifest plus a separate attestation-only manifest)
  # instead of one plain manifest. registry.fly.io intermittently returns
  # "error from registry: app repository not found" when that second,
  # attestation manifest gets pushed right after the first — the image
  # layers and manifest push fine, then this extra push races and fails.
  # Turning attestations off removes the second manifest entirely, so there
  # is nothing left for that race to hit.
  docker build --platform linux/amd64 --provenance=false --sbom=false -f apps/web/Dockerfile \
    --build-arg "APP_BUILD_REV=$APP_BUILD_REV" \
    --build-arg "APP_BUILT_AT=$APP_BUILT_AT" -t "$APP_IMAGE" .
  docker push "$APP_IMAGE"

  echo "   building sync -> $SYNC_IMAGE"
  docker build --platform linux/amd64 --provenance=false --sbom=false -t "$SYNC_IMAGE" ./sync
  docker push "$SYNC_IMAGE"

  # MIRROR, DO NOT REBUILD. Fly cannot pull from a private third-party
  # registry ("Authentication required to access image ...") and has no flag
  # for supplying credentials; its documented answer is its own registry. The
  # scorer serving the leaderboard has to be the same artifact the forks pull
  # to judge PRs, or a rubric difference between them shows up as totals that
  # disagree. `buildx imagetools create` copies the manifest
  # registry-to-registry, preserving the digest exactly.
  echo "   mirroring $SCORE_IMAGE -> $SCORER_IMAGE"
  if ! docker buildx imagetools create --tag "$SCORER_IMAGE" "$SCORE_IMAGE" 2>/dev/null; then
    echo "   (buildx imagetools unavailable — falling back to pull/tag/push)"
    docker pull --platform linux/amd64 "$SCORE_IMAGE" || {
      echo "FAIL: cannot pull $SCORE_IMAGE. Run: docker login ghcr.io" >&2
      exit 1
    }
    docker tag "$SCORE_IMAGE" "$SCORER_IMAGE"
    docker push "$SCORER_IMAGE" || {
      echo "FAIL: cannot push to $SCORER_IMAGE" >&2
      # Fly's registry has refused OCI manifests with a bare 400.
      echo "      If the error above is a 400, rebuild the scorer as Docker v2 and deploy again:" >&2
      scorer_revision_rebuild_hint "$SCORE_IMAGE" >&2
      exit 1
    }
  fi

  # ---- the mirrored image must actually run on a Fly machine ---------------
  #
  # `buildx imagetools create` MIRRORS: it faithfully copies whatever the
  # source is, including a single-arch arm64 image built on an Apple Silicon
  # laptop. Fly machines are amd64, and the failure surfaces at the very END of
  # the deploy — after both images are rebuilt, pushed and the secrets set:
  #
  #   failed to resolve image for container "scorer":
  #   platform not found: linux/amd64
  #
  # The app and sync images cannot hit this because THIS script builds them
  # with --platform linux/amd64. The scorer is the one image built elsewhere,
  # by hand, following docs/scorer.md — so it is the one that needs checking.
  # ONLY fails when the platforms are KNOWN and amd64 is absent.
  #
  # Treating "inspect failed" as "no amd64" blocks a perfectly good deploy:
  # registry.fly.io returns transient errors (the same flakiness that produces
  # `app repository not found` on a push), stderr goes to /dev/null, and an
  # empty result reads as a missing platform. A check that cannot tell
  # "absent" from "could not look" is worse than no check — it fails exactly
  # when the registry is briefly unwell, which is unrelated to the thing it
  # is guarding.
  #
  # One retry, because the flakiness is transient. If both attempts fail the
  # deploy CONTINUES with a warning: an unverified platform is Fly's problem to
  # report, and it reports it clearly.
  platforms=""
  for _ in 1 2; do
    platforms="$(docker buildx imagetools inspect "$SCORER_IMAGE" 2>&1 || true)"
    case "$platforms" in *Platform:*) break ;; esac
    platforms=""
  done
  if [ -z "$platforms" ]; then
    echo "   NOTE: could not inspect $SCORER_IMAGE to verify its platform — continuing." >&2
  elif ! printf '%s' "$platforms" | grep -q "linux/amd64"; then
    echo "FAIL: $SCORE_IMAGE has no linux/amd64 build, so Fly cannot run it." >&2
    echo "      Fly machines are amd64. An image built on Apple Silicon without" >&2
    echo "      an explicit platform is arm64 only, and this mirrors it faithfully." >&2
    echo "      Rebuild it and push again:" >&2
    scorer_revision_rebuild_hint "$SCORE_IMAGE" >&2
    exit 1
  fi

  # ---- the mirrored scorer should be as new as scorer/ here ----------------
  #
  # The scorer is the one image this script does not build, so nothing else
  # notices when it predates the code being deployed: the app and sync come
  # from this checkout, the scorer from whenever SCORE_IMAGE was last pushed.
  # Read from the mirror just pushed, so the label is the one on the image the
  # machine will run. Warn-only (scripts/lib/scorer-revision.sh), and an
  # inspect that fails says so instead of reading as "no label".
  # .Image is a platform map for a multi-platform image and one config
  # otherwise (a single manifest, or an index with one runnable platform), and
  # `index` errors on the latter. Read the amd64 entry Fly runs, else the lone
  # config; a map read by the fallback is dropped, so a label is never taken
  # from another platform.
  scorer_json=""
  for _ in 1 2; do
    scorer_json="$(docker buildx imagetools inspect "$SCORER_IMAGE" --format '{{json (index .Image "linux/amd64")}}' 2>/dev/null || true)"
    [ -n "$scorer_json" ] && break
    scorer_json="$(docker buildx imagetools inspect "$SCORER_IMAGE" --format '{{json .Image}}' 2>/dev/null || true)"
    if scorer_json_is_platform_map "$scorer_json"; then scorer_json=""; fi
    [ -n "$scorer_json" ] && break
  done
  if [ -z "$scorer_json" ]; then
    echo "   NOTE: could not read $SCORER_IMAGE's build revision — not checking its age." >&2
  else
    scorer_revision_check "$(printf '%s\n' "$scorer_json" | scorer_label_revision)" . "$SCORE_IMAGE" >&2
  fi
fi

# ---------------------------------------------------------------------------
# PIN EVERY IMAGE BY DIGEST, not by tag.
#
# A tag is a moving pointer, and Fly resolves it when the machine starts. A
# rebuilt-and-repushed `:scorer` therefore did NOT reach a running machine: the
# registry held the new image, the machine kept serving the old one, and the
# only symptom was a 404 on a route the new build has and the old one does not.
# Nothing in the deploy output was wrong, which is what made it expensive.
#
# Resolving here means the rendered compose names the exact artifact that was
# just pushed, so what runs is what was built. It matches how docker-compose.yml
# already pins srh, and it makes a deploy reproducible: the same file redeployed
# later brings up the same bytes rather than whatever the tag points at then.
#
# Falls back to the tag if resolution fails (an old buildx without --format).
# A deploy that still works on a tag beats a deploy that refuses to run.
# ---------------------------------------------------------------------------
pin_digest() {
  local ref="$1" repo digest
  repo="${ref%%:*}"
  digest="$(docker buildx imagetools inspect "$ref" --format '{{.Manifest.Digest}}' 2>/dev/null || true)"
  case "$digest" in
    sha256:*) echo "$repo@$digest" ;;
    *) echo "$ref" ;;
  esac
}

if [ -z "$DRY_RUN" ] && command -v docker >/dev/null; then
  APP_IMAGE="$(pin_digest "$APP_IMAGE")"
  SYNC_IMAGE="$(pin_digest "$SYNC_IMAGE")"
  SCORER_IMAGE="$(pin_digest "$SCORER_IMAGE")"
  echo "   pinned scorer -> ${SCORER_IMAGE#*@}"
fi

# ---------------------------------------------------------------------------
# 3/5 Render the compose file Fly deploys, out of the real docker-compose.yml.
# ---------------------------------------------------------------------------
echo "== 3/5 rendering $RENDERED from docker-compose.yml"
if [ -n "$DRY_RUN" ] && [ ! -f "$ENV_FILE" ]; then
  echo "DRY-RUN: would render $RENDERED (no $ENV_FILE to render from)"
else
  # Compose lets the shell environment win over --env-file, so an
  # ADMIN_CLAIM_CODE_HASH exported in this shell would replace the file's
  # validated (and possibly just rotated) hash in the render, and the code
  # printed for the file could not claim. The renderer gets the file's value.
  render_claim_hash="$(env_value ADMIN_CLAIM_CODE_HASH)" || exit 1
  ADMIN_CLAIM_CODE_HASH="$render_claim_hash" "$FLY_DIR/render-compose.sh" --env-file "$ENV_FILE" --out "$RENDERED" \
    --app-image "$APP_IMAGE" --sync-image "$SYNC_IMAGE" --scorer-image "$SCORER_IMAGE"
fi

# The rendered file holds every credential the event has, so it does not
# outlive the deploy that needs it. Removed on ANY exit — including a failed
# or interrupted deploy, which is exactly when a forgotten credential file is
# most likely to be left behind and least likely to be noticed.
#
# A dry run keeps it: reviewing it is the point of previewing, nothing has
# been sent anywhere, and it is mode 600 and gitignored either way.
cleanup_rendered() {
  if [ -z "$DRY_RUN" ]; then
    rm -f "$RENDERED"
  fi
  # The autostop config is a derived copy of fly.toml and holds nothing
  # sensitive, but it goes too: leaving it behind invites someone to edit the
  # copy and wonder why their change never deploys.
  rm -f "$FLY_DIR/.fly.autostop.toml" "$FLY_DIR/.fly.vm.toml"
}
trap cleanup_rendered EXIT INT TERM

# ---------------------------------------------------------------------------
# 4/5 Secrets.
#
# ONE app, so ONE `fly secrets set`. These do not reach the containers: a
# machine's containers receive only their own `environment:` from the
# rendered compose file, which carries each service's credentials and so
# scopes them — the app container never receives REDIS_PASSWORD, and redis
# never receives GITHUB_CLIENT_SECRET (see render-compose.sh's header). The
# secrets are set as well as a fallback, so nothing regresses if Fly starts
# injecting them into every container.
#
# NOTE: no `--stage`. `--stage` means "hold these, apply on the next deploy",
# and on a real run it left six secrets permanently staged — better-auth with
# no baseURL and no signing secret answers 403 to /api/auth/sign-in/social, so
# sign-in was broken with nothing in the app's own logs to explain it.
# `--detach` keeps it from blocking on the machine restart, since the deploy
# that follows waits anyway.
# ---------------------------------------------------------------------------
echo "== 4/5 secrets"
fly_run secrets set --detach --app "$APP" \
  "BETTER_AUTH_SECRET=$(env_value BETTER_AUTH_SECRET)" \
  "BETTER_AUTH_URL=$EVENT_URL" \
  "GITHUB_CLIENT_SECRET=$(env_value GITHUB_CLIENT_SECRET)" \
  "CLOUDFLARE_ORIGIN_SECRET=$(env_value CLOUDFLARE_ORIGIN_SECRET)" \
  "SRH_TOKEN=$SRH_TOKEN" \
  "SRH_CONNECTION_STRING=$SRH_CONNECTION_STRING" \
  "UPSTASH_REDIS_REST_TOKEN=$SRH_TOKEN" \
  "CTF_SCORE_BEARER_TOKEN=$(env_value SCORER_TOKEN)" \
  "SCORER_TOKEN=$(env_value SCORER_TOKEN)" \
  "GITHUB_APP_ID=$(env_value GITHUB_APP_ID)" \
  "GITHUB_APP_PRIVATE_KEY=$(env_value GITHUB_APP_PRIVATE_KEY)" \
  "GITHUB_APP_INSTALLATION_ID=$(env_value GITHUB_APP_INSTALLATION_ID)" \
  "REDIS_PASSWORD=$REDIS_PASSWORD" \
  "REDISCLI_AUTH=$REDIS_PASSWORD"

# ---------------------------------------------------------------------------
# FLY_VM_SIZE / FLY_VM_MEMORY — the machine size, per deployment.
#
# fly.toml carries the minimum (shared-cpu-1x, 1 GB): right between events,
# too small for one — the pre-event load check wants machine memory under 80 %
# at 10 req/s, and the idle stack alone is ~65 % of 1 GB. A `fly scale vm` by
# hand is undone by the next deploy, so a hotfix shipped mid-event would
# silently shrink the machine. Set here, the event size survives every deploy
# until someone changes the env file.
#
# Rendered into a temporary copy of fly.toml's [[vm]] block, not passed as
# `fly deploy --vm-*` flags: fly.toml's [[vm]] can take precedence over them,
# and a flag it outranks would look honoured and change nothing. Same
# reasoning, and same never-edit-fly.toml rule, as FLY_AUTO_STOP below.
#
#   FLY_VM_SIZE    a Fly preset, e.g. shared-cpu-2x (empty: fly.toml's)
#   FLY_VM_MEMORY  megabytes, at least 1024 (empty: fly.toml's)
# ---------------------------------------------------------------------------
DEPLOY_TOML="$CONFIG_TOML"
VM_SIZE="$(env_value FLY_VM_SIZE)"
VM_MEMORY="$(env_value FLY_VM_MEMORY)"
# Fly's presets (`fly platform vm-sizes`) and the memory range each takes:
# 256 to 2048 MB per shared CPU, 2048 to 8192 MB per performance CPU. Listed
# here rather than asked of flyctl because --dry-run makes no fly calls. With
# no preset the machine keeps fly.toml's one shared CPU, so 2048 MB at most.
# Fly allocates shared memory in 256 MB steps and performance memory in
# 1024 MB steps; any other value is refused mid-deploy.
PRESET_MIN_MB=0
PRESET_MAX_MB=2048
PRESET_STEP_MB=256
if [ -n "$VM_SIZE" ]; then
  case "$VM_SIZE" in
    shared-cpu-[12468]x)
      n="${VM_SIZE#shared-cpu-}"; n="${n%x}"
      PRESET_MIN_MB=$(( n * 256 )); PRESET_MAX_MB=$(( n * 2048 )) ;;
    performance-[12468]x|performance-1[0246]x)
      n="${VM_SIZE#performance-}"; n="${n%x}"
      PRESET_MIN_MB=$(( n * 2048 )); PRESET_MAX_MB=$(( n * 8192 ))
      PRESET_STEP_MB=1024 ;;
    *)
      echo "FAIL: FLY_VM_SIZE=$VM_SIZE is not a Fly machine preset." >&2
      echo "      Use shared-cpu-1x/2x/4x/6x/8x or performance-1x/2x/4x/.../16x" >&2
      echo "      (\`fly platform vm-sizes\` lists them)." >&2
      exit 1 ;;
  esac
fi
if [ -n "$VM_MEMORY" ]; then
  # Digits only, no leading zero (shell arithmetic would read 02000 as octal
  # 1024), and at most six of them: Fly's largest machine is 131072 MB, and
  # a longer string would overflow the arithmetic below.
  case "$VM_MEMORY" in
    *[!0-9]*|0*|???????*)
      echo "FAIL: FLY_VM_MEMORY=$VM_MEMORY is not a whole number of megabytes" >&2
      echo "      (digits only, no leading zero, e.g. 2048)." >&2
      exit 1 ;;
  esac
  if [ "$VM_MEMORY" -lt 1024 ]; then
    echo "FAIL: FLY_VM_MEMORY=$VM_MEMORY is below 1024. The five containers hold" >&2
    echo "      about 665 MB idle; less than 1 GB leaves them nothing to grow into." >&2
    exit 1
  fi
  if [ "$VM_MEMORY" -lt "$PRESET_MIN_MB" ]; then
    echo "FAIL: FLY_VM_MEMORY=$VM_MEMORY is below $VM_SIZE's minimum of $PRESET_MIN_MB MB." >&2
    exit 1
  fi
  if [ "$VM_MEMORY" -gt "$PRESET_MAX_MB" ]; then
    size_label="${VM_SIZE:-shared-cpu-1x}"
    echo "FAIL: FLY_VM_MEMORY=$VM_MEMORY is above $size_label's maximum of $PRESET_MAX_MB MB." >&2
    echo "      Pick a larger FLY_VM_SIZE as well." >&2
    exit 1
  fi
  if [ $(( VM_MEMORY % PRESET_STEP_MB )) -ne 0 ]; then
    echo "FAIL: FLY_VM_MEMORY=$VM_MEMORY is not a multiple of $PRESET_STEP_MB MB," >&2
    echo "      the step Fly allocates ${VM_SIZE:-shared-cpu-1x} memory in." >&2
    exit 1
  fi
elif [ "$PRESET_MIN_MB" -gt 1024 ]; then
  # A preset alone would keep fly.toml's 1 GB, below what the preset takes —
  # a config Fly refuses mid-deploy. Raise it to the preset's own minimum.
  VM_MEMORY="$PRESET_MIN_MB"
fi
if [ -n "$VM_SIZE$VM_MEMORY" ]; then
  # A preset replaces cpu_kind/cpus outright (keeping both would let the
  # explicit cpus line contradict the preset); memory replaces memory.
  DEPLOY_TOML="$FLY_DIR/.fly.vm.toml"
  awk -v size="$VM_SIZE" -v mem="$VM_MEMORY" '
    /^\[\[vm\]\]/ { invm = 1; print; if (size != "") print "  size = \"" size "\""; next }
    /^\[/          { invm = 0 }
    invm && size != "" && /^ *(cpu_kind|cpus|size) *=/ { next }
    invm && mem != "" && /^ *memory *=/ { print "  memory = \"" mem "mb\""; next }
    { print }
  ' "$CONFIG_TOML" > "$DEPLOY_TOML"
  # Fail loudly rather than deploy a config where the substitution missed: a
  # reshaped [[vm]] block would otherwise ship the minimum to an event.
  if { [ -n "$VM_SIZE" ] && ! grep -qF "size = \"$VM_SIZE\"" "$DEPLOY_TOML"; } ||
     { [ -n "$VM_MEMORY" ] && ! grep -qF "memory = \"${VM_MEMORY}mb\"" "$DEPLOY_TOML"; }; then
    echo "FAIL: could not set the machine size in $CONFIG_TOML's [[vm]] block." >&2
    rm -f "$DEPLOY_TOML"
    exit 1
  fi
  echo "   machine size from $ENV_FILE:"
  sed -n '/^\[\[vm\]\]/,/^\[/p' "$DEPLOY_TOML" | grep -E '^ *(size|memory|cpu_kind|cpus) *=' | sed 's/^/     /'
else
  echo
  echo "NOTE: machine size is fly.toml's minimum (shared-cpu-1x, 1 GB) — fine" >&2
  echo "      between events, too small for one. Before an event set, in $ENV_FILE:" >&2
  echo "        FLY_VM_SIZE=shared-cpu-2x" >&2
  echo "        FLY_VM_MEMORY=2048" >&2
  echo "      and redeploy; remove them after the event to drop back." >&2
  echo
fi

# ---------------------------------------------------------------------------
# FLY_AUTO_STOP — let the machine stop when idle. OFF unless asked for.
#
# There is no `fly deploy` flag for this: `auto_stop_machines` lives in
# fly.toml, and `fly machine update --autostop` is undone by the next deploy.
# So when the knob is set, the committed fly.toml is rendered to a temporary
# copy with the value substituted and THAT is deployed. fly.toml itself is
# never edited — a deploy that dirties a tracked file is a deploy that gets
# committed by accident.
#
#   off      (default) always running
#   stop     stopped when idle; cold start on the next request
#   suspend  memory snapshotted and restored; much faster wake, costs storage
#
# min_machines_running must drop to 0 alongside it, or Fly keeps one machine up
# and the setting does nothing — a silent no-op that looks like it worked.
# ---------------------------------------------------------------------------
AUTO_STOP="$(env_value FLY_AUTO_STOP)"
[ -n "$AUTO_STOP" ] || AUTO_STOP="off"
case "$AUTO_STOP" in
  off) ;;
  stop|suspend)
    echo
    echo "WARNING: FLY_AUTO_STOP=$AUTO_STOP — this machine will stop when idle." >&2
    echo "         It holds redis AND the sync poller, so while it is stopped the" >&2
    echo "         leaderboard does not advance: PR score comments pile up on" >&2
    echo "         GitHub and are only collected once someone loads a page and" >&2
    echo "         wakes the machine. Fine between events, wrong during one." >&2
    echo "         Set FLY_AUTO_STOP=off in $ENV_FILE before the event starts." >&2
    echo
    AUTOSTOP_SRC="$DEPLOY_TOML"
    DEPLOY_TOML="$FLY_DIR/.fly.autostop.toml"
    if [ -z "$DRY_RUN" ]; then
      # From the current copy, so a machine size set above is kept.
      sed -e "s/^  auto_stop_machines = false/  auto_stop_machines = \"$AUTO_STOP\"/" \
          -e "s/^  min_machines_running = 1/  min_machines_running = 0/" \
          "$AUTOSTOP_SRC" > "$DEPLOY_TOML"
      # Fail loudly rather than deploying a config where the substitution
      # silently missed — a renamed key here would just quietly keep the
      # machine running forever while the operator believed otherwise.
      grep -q "auto_stop_machines = \"$AUTO_STOP\"" "$DEPLOY_TOML" || {
        echo "FAIL: could not set auto_stop_machines in $CONFIG_TOML." >&2
        rm -f "$DEPLOY_TOML"
        exit 1
      }
    fi
    ;;
  *)
    echo "FAIL: FLY_AUTO_STOP=$AUTO_STOP is not valid. Use off, stop or suspend." >&2
    exit 1 ;;
esac

echo "== 5/5 deploy"
# `--image`, AND IT IS REQUIRED HERE.
#
# flyctl's compose parser is happy with zero buildable services — it only
# rejects MORE than one ("only one service can specify build") — but `fly
# deploy` still resolves a machine image of its own before it gets that far,
# and with no `[build]` section it has nothing to resolve:
#
#   Error: failed to fetch an image or build from source: app does not have a
#   Dockerfile or buildpacks configured.
#
# Passing an already-built image skips that step entirely. The app image is
# the right one to hand it: it is the container Fly's proxy routes to
# (internal_port 3000), and the compose file assigns every container its own
# image regardless, so this cannot disagree with what actually runs.
#
# The alternative — leaving one service buildable so flyctl builds it — still
# does not work: flyctl's compose parser refuses a file where more than one
# service declares `build:` ("only one service can specify build"), which
# docker-compose.yml does twice (app and sync).
fly_run deploy --config "$DEPLOY_TOML" --app "$APP" --image "$APP_IMAGE" --primary-region "$REGION"

echo "== done"
cat <<EOF

  Deployed. Finish these by hand:

  1. OAuth callback must match the deployed host exactly:
       $EVENT_URL/api/auth/callback/github
     Update it at https://github.com/settings/developers if it still points
     somewhere else. Sign-in fails with a redirect_uri mismatch otherwise.

  2. Confirm every container came up, and that srh reached redis:
       fly logs --app $APP
       fly ssh console --app $APP -C "redis-cli PING"

  3. Open $EVENT_URL/admin/claim, sign in, and enter the admin claim code
     (printed once when $ENV_FILE got its hash). Lost it, or locked out?
       ./deploy/fly/deploy.sh --skip-build --new-admin-code --env-file $ENV_FILE

  Custom domain instead of *.fly.dev:
       fly certs add <domain> --app $APP
     then set EVENT_URL to it, update the OAuth callback, and redeploy
     (BETTER_AUTH_URL is a secret, and the cookie's Secure flag follows it).
EOF

# Said again, last: the copy printed before the build is thousands of lines up
# by now, and a drifted credential is invisible until an organizer tries to
# sign in.
warn_credential_drift
