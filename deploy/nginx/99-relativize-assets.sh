#!/bin/sh
# Prefix-independent deployment: rewrite the SPA entry's root-relative asset references to
# document-relative ones, so the identical image works at the origin root, behind any
# reverse-proxy subpath (e.g. location /nexbuild/ { proxy_pass http://platform:3100/; }) or on a
# subdomain — with zero deploy-time configuration. Together with hash routing and src/lib/rel-url.ts
# (all runtime URLs relativized) this removes every absolute path from the served HTML.
set -e
ENTRY=/usr/share/nginx/html/index.html
[ -f "$ENTRY" ] || exit 0
sed -i -E 's#(src|href)="/([^"/][^"]*)"#\1="./\2"#g' "$ENTRY"
