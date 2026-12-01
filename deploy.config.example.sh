# Deploy configuration for the wisdom quote server and web client.
#
# Copy this file to deploy.config.sh (which is gitignored) and fill in your
# real values. deploy.sh sources it as plain shell, so keep values quoted.
#
#     cp deploy.config.example.sh deploy.config.sh

# SSH target, optionally including a user (user@host), or an ssh config alias.
#   e.g. joe@example.com   or   com
DEPLOY_HOST="user@your-server"

# Absolute path of the app on the server, without a trailing slash. The web
# client lands in $DEPLOY_PATH/web (the nginx root) and the server in
# $DEPLOY_PATH/srv (where pm2 runs it).
DEPLOY_PATH="/srv/wisdom"

# Optional: custom ssh command (non-standard port, explicit key, etc.).
# Leave commented to use your default ssh config.
#   e.g. DEPLOY_RSH="ssh -p 2222 -i ~/.ssh/wisdom"
# DEPLOY_RSH="ssh -p 22"
