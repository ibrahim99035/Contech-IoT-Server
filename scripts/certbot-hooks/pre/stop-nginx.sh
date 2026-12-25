#!/usr/bin/env bash
#
# Certbot pre-hook for standalone renewal: stop nginx so certbot can bind :80.
# Installed by scripts/install-certbot-hooks.sh. Idempotent and never fails the
# renewal if nginx is already stopped or does not exist.

set -u

docker stop contech-nginx >/dev/null 2>&1 || true
