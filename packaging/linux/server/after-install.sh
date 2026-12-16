#!/bin/sh
# deb: $1 = configure, $2 = the previous version (empty on a first install); rpm: $1 = 1 install, 2 upgrade
set -e
# The key that encrypts saved Firebird passwords, outside /var/lib/fbadmin so backups of the data don't carry it.
# With systemd-creds (systemd 250+) it is sealed: with the TPM2 and the host key where there is a TPM, else with
# the host key (/var/lib/systemd/credential.secret), and never written in plain text. Older systems get a plain
# key file readable by root only. A drop-in hands the one there is to the service. Kept on upgrade and removal.
mkdir -p /etc/fbadmin
cred=/etc/fbadmin/secret.cred
plain=/etc/fbadmin/secret.key
if [ ! -s "$cred" ] && [ -d /run/systemd/system ] && command -v systemd-creds >/dev/null 2>&1; then
  if [ -s "$plain" ]; then key() { cat "$plain"; }; else key() { head -c 32 /dev/urandom | base64; }; fi
  seal() { key | (umask 077; systemd-creds encrypt --name=fbadmin-secret-key "$@" - "$cred.tmp"); }
  # the default seals with the TPM2 when there is one; a TPM that can't be used (no tpm2-tss libraries, a
  # virtual TPM that refuses) falls back to the host key alone
  if seal 2>/dev/null || seal --with-key=host; then
    mv "$cred.tmp" "$cred"
    if [ -s "$plain" ]; then shred -u "$plain" 2>/dev/null || rm -f "$plain"; fi
  else
    rm -f "$cred.tmp"
    echo "fbadmin-server: systemd-creds could not seal the key; using $plain (root only)" >&2
  fi
fi
if [ -s "$cred" ]; then
  line="LoadCredentialEncrypted=fbadmin-secret-key:$cred"
else
  [ -s "$plain" ] || (umask 077; head -c 32 /dev/urandom | base64 > "$plain")
  chown root:root "$plain" 2>/dev/null || true
  chmod 600 "$plain"
  line="LoadCredential=fbadmin-secret-key:$plain"
fi
mkdir -p /etc/systemd/system/fbadmin.service.d
printf '# written by the fbadmin-server package: the key of saved passwords\n[Service]\n%s\n' "$line" \
  > /etc/systemd/system/fbadmin.service.d/secret-key.conf
command -v systemctl >/dev/null 2>&1 || exit 0
[ -d /run/systemd/system ] || exit 0
systemctl daemon-reload || true
if { [ "$1" = configure ] && [ -z "$2" ]; } || [ "$1" = 1 ]; then
  systemctl enable --now fbadmin.service || true
else
  systemctl try-restart fbadmin.service || true
fi
