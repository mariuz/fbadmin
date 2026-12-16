#!/bin/sh
# deb: $1 = configure, $2 = the previous version (empty on a first install); rpm: $1 = 1 install, 2 upgrade
set -e
# the key that encrypts saved Firebird passwords: root only, outside /var/lib/fbadmin (so backups of the data
# don't carry it); systemd hands it to the service with LoadCredential=. Kept on upgrade and removal.
if [ ! -s /etc/fbadmin/secret.key ]; then
  mkdir -p /etc/fbadmin
  (umask 077; head -c 32 /dev/urandom | base64 > /etc/fbadmin/secret.key)
  chown root:root /etc/fbadmin/secret.key 2>/dev/null || true
  chmod 600 /etc/fbadmin/secret.key
fi
command -v systemctl >/dev/null 2>&1 || exit 0
[ -d /run/systemd/system ] || exit 0
systemctl daemon-reload || true
if { [ "$1" = configure ] && [ -z "$2" ]; } || [ "$1" = 1 ]; then
  systemctl enable --now fbadmin.service || true
else
  systemctl try-restart fbadmin.service || true
fi
