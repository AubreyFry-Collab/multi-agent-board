#!/bin/sh
# Even on a minimal Ubuntu installation, use only the distribution Python.
set -eu
case $0 in
    */*) directory=${0%/*} ;;
    *) directory=. ;;
esac
exec /usr/bin/python3 -IBS -- "$directory/setup-server.py" "$@"
