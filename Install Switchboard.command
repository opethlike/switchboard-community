#!/bin/sh
# Finder opens this in Terminal; the guided installer owns the rest.
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
/bin/sh "$DIR/install.sh"
result=$?
printf '\nPress Return to close this installer.\n'
read -r ignored
exit "$result"
