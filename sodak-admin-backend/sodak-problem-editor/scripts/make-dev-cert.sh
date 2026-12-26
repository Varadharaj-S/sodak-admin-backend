#!/bin/sh
# LOCAL REHEARSAL ONLY: creates a self-signed certificate in deploy/certs so nginx can start. Browsers will warn about it.
# Production: put a real certificate chain and key there instead (see deploy/nginx.conf).
set -eu
DIR="$(dirname "$0")/../deploy/certs"
mkdir -p "$DIR"
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -keyout "$DIR/privkey.pem" -out "$DIR/fullchain.pem" \
  -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" >/dev/null 2>&1
chmod 600 "$DIR/privkey.pem"
echo "self-signed certificate written to deploy/certs (valid 30 days, NOT for production)"
