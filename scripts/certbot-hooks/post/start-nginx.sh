#!/usr/bin/env bash
#
# Certbot post-hook: make sure nginx is running again after standalone renewal.
# Installed by scripts/install-certbot-hooks.sh. Idempotent and harmless if the
# deploy hook already started nginx.

set -u

docker start contech-nginx >/dev/null 2>&1 || true
