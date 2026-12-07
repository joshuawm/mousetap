#!/bin/sh
set -e
sudo apk add --no-cache python3
PYDIR=$(ls -d /usr/lib/python3.* | head -n 1)
echo "Trimming $PYDIR..."
sudo rm -rf \
  "$PYDIR/test" \
  "$PYDIR/idlelib" \
  "$PYDIR/pydoc_data" \
  "$PYDIR/ensurepip" \
  "$PYDIR/tkinter" \
  "$PYDIR/turtledemo" \
  "$PYDIR/unittest" \
  "$PYDIR/lib2to3"
sudo find "$PYDIR" -type d -name "__pycache__" -exec rm -rf {} + 2>/dev/null || true
sudo mkdir -p /opt/lc-debug
sudo cp /mnt/lc/python/harness.py /mnt/lc/python/dbg_daemon.py /opt/lc-debug/
sudo chmod 644 /opt/lc-debug/harness.py
sudo chmod 755 /opt/lc-debug/dbg_daemon.py
echo "Packing / into /mnt/lc/assets/base-thin.tar..."
sudo tar -cf /mnt/lc/assets/base-thin.tar \
  --exclude='proc/*' \
  --exclude='sys/*' \
  --exclude='dev/*' \
  --exclude='tmp/*' \
  --exclude='run/*' \
  --exclude='mnt/*' \
  --exclude='var/cache/apk/*' \
  -C / .
echo "TAR DONE"
