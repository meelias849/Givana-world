#!/bin/sh
# Refuses any commit that modifies, renames or deletes a file under backups/. New backup files may be ADDED.
bad=$(git diff --cached --name-status -- backups/ | grep -v '^A' || true)
if [ -n "$bad" ]; then echo "BLOCKED: backups/ is protected (add new files only):"; echo "$bad"; exit 1; fi
