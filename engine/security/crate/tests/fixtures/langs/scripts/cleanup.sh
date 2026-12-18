#!/bin/sh
set -e
# usage: cleanup.sh <build-dir> <hook>
BUILD_DIR="$1"
rm -rf $BUILD_DIR/
eval "$2"
rm -rf "${BUILD_DIR:?}/cache"
