#!/bin/sh
# Start-up shim that exists for one reason: a mounted volume arrives owned by
# root, and the app runs as the unprivileged `node` user.
#
# The Dockerfile chowns /app/var at build time, but a volume mounted at that
# path *shadows* the built directory — so the chown applies to something no
# longer visible and SQLite fails with "unable to open database file". This is
# what crash-looped the first Railway deploy.
#
# So: if we start as root, fix the ownership of the mount and immediately drop
# to `node`. If we are already unprivileged (a plain `docker run` with no
# volume, or a platform that drops privileges itself), just exec.
set -e

DATA_DIR="${DATA_DIR:-/app/var}"

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  # Only the mount point, never the whole app tree.
  chown -R node:node "$DATA_DIR"
  # setpriv comes from util-linux in the base image; --init-groups gives the
  # process node's supplementary groups rather than root's.
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi

exec "$@"
