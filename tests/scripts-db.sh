#!/usr/bin/env bash
# Creates and starts a throwaway local PostgreSQL 16 cluster for the LockLeaf test stack.
# It listens only on 127.0.0.1:54322, trusts local connections, and never touches your Supabase project.
set -euo pipefail
cd "$(dirname "$0")"
PGBIN="${PGBIN:-$(pg_config --bindir 2>/dev/null || echo /usr/lib/postgresql/16/bin)}"
if [ ! -d pgdata ]; then "$PGBIN/initdb" -D pgdata -U supabase_admin --auth=trust >/dev/null; fi
"$PGBIN/pg_ctl" -D pgdata -o "-p 54322 -k /tmp -c listen_addresses=127.0.0.1 -c max_connections=100" -l pgdata.log start
