#!/usr/bin/env bash
#
# Deploy the quote server (srv/) and the web client (web/) to the production
# server. Server details live in deploy.config.sh (gitignored); see
# deploy.config.example.sh.
#
# Usage:
#   ./deploy.sh              build and test locally, sync, install, restart
#   ./deploy.sh --dry-run    build and test locally, then show what WOULD change
#                            on the server (no writes, no install, no restart)
#   ./deploy.sh --debug      trace every command, locally and on the server
#   yarn deploy [--dry-run] [--debug]   same, from srv/
#
# What it does:
#   1. Locally: `yarn install --immutable`, `yarn build` and `yarn test` in srv/.
#      dist/ is built here and shipped, so a broken build never reaches the
#      server.
#   2. rsyncs web/ to $DEPLOY_PATH/web (the nginx root) and srv/ to
#      $DEPLOY_PATH/srv, deleting files that no longer exist locally. The
#      server's own files are excluded, so --delete never touches them:
#      srv/.env, srv/data/ (the SQLite database), srv/node_modules/ and Yarn's
#      install state. Tests and the trmnl/ plugin are not shipped (TRMNL loads
#      the plugin from its own site).
#   3. On the server:
#      - removes what is left of the old git checkout ($DEPLOY_PATH/.git,
#        .gitignore, .nvmrc, ReadMe.md, screenshot.png and trmnl/). This only
#        does anything on the first deploy.
#      - installs dependencies with the Node version in srv/.nvmrc and the Yarn
#        release vendored in srv/.yarn/releases.
#      - restarts the app under pm2 on that same Node version (better-sqlite3
#        is a native module and must run on the Node it was installed with),
#        then saves the pm2 process list.
#      - checks /api/v1/health answers.

set -euo pipefail

DRY_RUN=0
DEBUG=0
for arg in "$@"; do
	case "$arg" in
		--dry-run|-n) DRY_RUN=1 ;;
		--debug|-d) DEBUG=1 ;;
		*)
			echo "error: unknown option '$arg' (expected --dry-run and/or --debug)" >&2
			exit 2
			;;
	esac
done

cd "$(dirname "$0")"

CONFIG="deploy.config.sh"
if [[ ! -f "$CONFIG" ]]; then
	echo "error: $CONFIG not found." >&2
	echo "Create it from the template and fill in your server details:" >&2
	echo "    cp deploy.config.example.sh $CONFIG" >&2
	exit 1
fi

# shellcheck source=deploy.config.example.sh
source "./$CONFIG"

: "${DEPLOY_HOST:?set DEPLOY_HOST in $CONFIG}"
: "${DEPLOY_PATH:?set DEPLOY_PATH in $CONFIG}"
DEPLOY_PATH="${DEPLOY_PATH%/}"

if [[ "$DEPLOY_HOST" == "user@your-server" ]]; then
	echo "error: DEPLOY_HOST in $CONFIG is still the placeholder." >&2
	exit 1
fi
if [[ "$DEPLOY_PATH" != /* || "$DEPLOY_PATH" == "/" ]]; then
	echo "error: DEPLOY_PATH must be an absolute path below / (got '$DEPLOY_PATH')." >&2
	exit 1
fi

SSH_CMD="${DEPLOY_RSH:-ssh}"

# --no-perms: keep the modes of files already on the server, and let new files
# take the directory's default ACL (it grants www-data access). Copying this
# Mac's 644 modes would narrow the ACL mask on every file.
RSYNC_OPTS=(-az --no-perms --delete --itemize-changes -e "$SSH_CMD")
STEPS=5
if [[ "$DRY_RUN" == "1" ]]; then
	RSYNC_OPTS+=(--dry-run)
	STEPS=4
	echo "== DRY RUN: nothing will be written to the server =="
fi
if [[ "$DEBUG" == "1" ]]; then
	RSYNC_OPTS+=(-v)
	echo "== DEBUG: tracing commands here and on the server =="
	PS4='+ [${SECONDS}s] '
	set -x
fi

# Prints a numbered step header; finish_step reports how long it took.
STEP=0
step () {
	STEP=$((STEP + 1))
	STEP_START=$SECONDS
	echo "== [$STEP/$STEPS] $* =="
}
finish_step () {
	echo "   done in $((SECONDS - STEP_START))s"
}

# Runs a bash script (read from stdin) on the server, with APP_DIR and DRY_RUN
# set. Piping the script avoids an escaping exercise inside `ssh host "..."`;
# printf %q makes the interpolated values shell-safe. Not a login shell: the
# scripts load nvm themselves, and Ubuntu's ~/.bash_logout (clear_console, which
# fails without a terminal) would otherwise turn a success into exit status 1.
remote () {
	{
		printf 'APP_DIR=%q\nDRY_RUN=%q\n' "$DEPLOY_PATH" "$DRY_RUN"
		if [[ "$DEBUG" == "1" ]]; then
			printf 'set -x\n'
		fi
		cat
	} | $SSH_CMD "$DEPLOY_HOST" "bash -s"
}

if [[ -n "$(git status --porcelain -- srv web 2>/dev/null)" ]]; then
	echo "note: srv/ or web/ has uncommitted changes; they will be deployed as they are."
fi

step "Building and testing srv/ locally"
BUILD_LOG="$(mktemp)"
if ! (
	cd srv
	yarn install --immutable
	yarn build
	yarn test
) > "$BUILD_LOG" 2>&1; then
	cat "$BUILD_LOG" >&2
	rm -f "$BUILD_LOG"
	echo "error: local build or tests failed; nothing was deployed." >&2
	exit 1
fi
grep -E '^ℹ (tests|pass|fail) ' "$BUILD_LOG" | sed 's/^/   /' || true
rm -f "$BUILD_LOG"
finish_step

step "Removing old git checkout files from ${DEPLOY_HOST}:${DEPLOY_PATH}"
remote <<'REMOTE'
set -euo pipefail
mkdir -p "$APP_DIR"
cd "$APP_DIR"
found=0
for f in .git .gitignore .nvmrc ReadMe.md screenshot.png trmnl; do
	if [ -e "$f" ]; then
		found=1
		if [ "$DRY_RUN" = "1" ]; then
			echo "   would remove $APP_DIR/$f"
		else
			echo "   removing $APP_DIR/$f"
			rm -rf -- "$f"
		fi
	fi
done
[ "$found" = "1" ] || echo "   nothing to remove"
REMOTE
finish_step

step "Syncing web/ and srv/ -> ${DEPLOY_HOST}:${DEPLOY_PATH}"
rsync "${RSYNC_OPTS[@]}" \
	--exclude '.DS_Store' \
	web/ "${DEPLOY_HOST}:${DEPLOY_PATH}/web/"
# Anchored (leading /) patterns apply to srv/'s top level only. Excluded paths
# are also protected from --delete, which is what keeps the server's .env,
# database and installed packages in place.
rsync "${RSYNC_OPTS[@]}" \
	--exclude '.DS_Store' \
	--exclude '*.log' \
	--exclude '/.env' \
	--exclude '/data/' \
	--exclude '/node_modules/' \
	--exclude '/test/' \
	--include '/.yarn/' \
	--include '/.yarn/releases/***' \
	--exclude '/.yarn/*' \
	srv/ "${DEPLOY_HOST}:${DEPLOY_PATH}/srv/"
finish_step

if [[ "$DRY_RUN" == "1" ]]; then
	step "Checking the server's Node and pm2 (read only)"
else
	step "Installing dependencies and restarting the app"
fi
remote <<'REMOTE'
set -euo pipefail

# ssh runs a non-interactive shell, and Ubuntu's ~/.bashrc returns before its
# nvm block in that case, so load nvm by hand.
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [ ! -s "$NVM_DIR/nvm.sh" ]; then
	echo "error: nvm not found at $NVM_DIR on the server." >&2
	exit 1
fi
. "$NVM_DIR/nvm.sh"

# pm2 belongs to nvm's default Node (the one its daemon runs on). Look it up
# before anything else changes PATH.
PM2_BIN="$(command -v pm2 || true)"
if [ -z "$PM2_BIN" ]; then
	echo "error: pm2 is not on PATH for nvm's default Node ($(command -v node || echo 'no node'))." >&2
	exit 127
fi

# In a dry run these files are the server's current copies, not the ones this
# deploy would ship.
cd "$APP_DIR/srv"
WANT="$(tr -d '[:space:]' < .nvmrc)"
NODE_BIN="$(nvm which "$WANT" 2>/dev/null || true)"
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
	echo "error: Node $WANT (srv/.nvmrc) is not installed on the server. Run: nvm install $WANT" >&2
	exit 1
fi
NAME="$(node -p "require('./ecosystem.config.cjs').apps[0].name" 2>/dev/null || echo 'Wisdom Document Quotes Server')"

CURRENT="$("$PM2_BIN" jlist 2>/dev/null | node -e '
let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
	const p = JSON.parse(s || "[]").find((a) => a.name === process.argv[1]);
	console.log(p ? `${p.pm2_env.status}, interpreter ${p.pm2_env.exec_interpreter}` : "not running");
});' "$NAME" 2>/dev/null || echo unknown)"
echo "   Node for the app: $NODE_BIN ($("$NODE_BIN" -v))"
echo "   pm2: $PM2_BIN; \"$NAME\" is $CURRENT"

if [ "$DRY_RUN" = "1" ]; then
	exit 0
fi

YARN_JS="$(sed -n 's/^yarnPath: *//p' .yarnrc.yml)"
if [ -z "$YARN_JS" ] || [ ! -f "$YARN_JS" ]; then
	echo "error: vendored Yarn release not found (yarnPath in srv/.yarnrc.yml)." >&2
	exit 1
fi

# Put the target Node first on PATH for the install only, so native modules
# (better-sqlite3) are built for the Node that will run them.
INSTALL_LOG="$(mktemp)"
if ! PATH="$(dirname "$NODE_BIN"):$PATH" "$NODE_BIN" "$YARN_JS" install --immutable > "$INSTALL_LOG" 2>&1; then
	cat "$INSTALL_LOG" >&2
	rm -f "$INSTALL_LOG"
	echo "error: yarn install failed on the server; the running app was not touched." >&2
	exit 1
fi
tail -1 "$INSTALL_LOG" | sed 's/^/   /'
rm -f "$INSTALL_LOG"

# Delete and start rather than reload: a reload keeps the old interpreter, and
# the first deploy moves the app to the .nvmrc Node.
"$PM2_BIN" delete "$NAME" >/dev/null 2>&1 || true
WISDOM_NODE="$NODE_BIN" "$PM2_BIN" start ecosystem.config.cjs >/dev/null
"$PM2_BIN" save --force >/dev/null

PORT="$(sed -n 's/^PORT=//p' .env 2>/dev/null | tail -1 | tr -d '[:space:]"')"
PORT="${PORT:-3001}"
for i in $(seq 1 20); do
	if body="$(curl -fsS "http://127.0.0.1:$PORT/api/v1/health" 2>/dev/null)"; then
		echo "   health: $body"
		"$PM2_BIN" list
		exit 0
	fi
	sleep 1
done
echo "error: the app did not answer http://127.0.0.1:$PORT/api/v1/health within 20 seconds." >&2
"$PM2_BIN" logs "$NAME" --lines 40 --nostream >&2 || true
exit 1
REMOTE
finish_step

if [[ "$DRY_RUN" == "1" ]]; then
	echo "== Dry run done in ${SECONDS}s; nothing was deployed =="
else
	echo "== Deployed in ${SECONDS}s =="
fi
