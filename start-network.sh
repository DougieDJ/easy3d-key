#!/bin/bash
# Linux: starts Easy3D Key for every device on your home network. This computer does the heavy work.
exec "$(dirname "$0")/start.sh" --network
