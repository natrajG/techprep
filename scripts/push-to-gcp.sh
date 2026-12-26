#!/usr/bin/env bash
# Deploy TechPrep to the existing shared VM, not the Google OAuth project.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

if [[ $# -gt 1 || ( $# == 1 && $1 != --check ) ]]; then
  echo "Usage: $0 [--check]" >&2
  exit 2
fi

GCLOUD="$(command -v gcloud || echo "$HOME/google-cloud-sdk/bin/gcloud")"
vm() {
  "$GCLOUD" compute ssh "${GCP_VM:-hsai-prod}" --project="${GCP_PROJECT:-humanscriptai}" \
    --zone="${GCP_ZONE:-asia-south1-a}" --tunnel-through-iap --quiet --command="$1"
}

package() {
  git ls-files -z --cached --others --exclude-standard -- \
    Dockerfile .dockerignore frontend/react-web/{package.json,package-lock.json,index.html,vite.config.js,src,public} \
    services/api-fastapi/{requirements.txt,app} browser-extension/assessment |
    tar --create --gzip --file=- --exclude='.env*' --exclude='*.pem' --exclude='*.key' \
      --exclude='*.db*' --exclude='*.sqlite*' --exclude='__pycache__' --null --files-from=-
}

echo "Checking TechPrep storage and shared proxy..."
vm 'set -eu
  sudo test -s /srv/techprep/production.env
  sudo test -d /srv/techprep/releases
  sudo test -s /srv/caddy-sites/techprep.caddy
  sudo docker volume inspect techprep_techprep_data >/dev/null
  sudo docker network inspect edge >/dev/null
  sudo docker exec -i humanscriptai-caddy-1 caddy validate --adapter caddyfile --config -
' < infra/gcp/techprep.caddy
vm 'sudo docker compose -f - config -q' < infra/gcp/compose.yml

if [[ ${1:-} == --check ]]; then
  package | tar -tzf - >/dev/null
  echo "TechPrep deployment checks passed. No changes made."
  exit 0
fi

echo "Building TechPrep on the VM..."
package | vm 'sudo docker build -t techprep-api:gcp -'

tar -czf - infra/gcp/compose.yml infra/gcp/techprep.caddy |
  vm 'set -eu
    cd /srv/techprep/app
    sudo tar -xzf -
    cd infra/gcp
    sudo docker compose up -d --no-build --wait --wait-timeout 120 techprep-api
    sudo docker exec humanscriptai-caddy-1 wget -qO- http://techprep-api:8000/health
    site=/srv/caddy-sites/techprep.caddy
    sudo cp "$site" "$site.previous"
    sudo install -m 644 techprep.caddy "$site"
    if ! sudo docker exec humanscriptai-caddy-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile; then
      sudo mv "$site.previous" "$site"
      exit 1
    fi
    sudo rm "$site.previous"
  '

curl -fsS --max-time 15 --retry 3 https://interviewassistant.in/health |
  python3 -c 'import json,sys; r=json.load(sys.stdin); sys.exit(0 if r.get("status")=="ok" and r.get("service")=="api-fastapi" else "Unexpected TechPrep health response")'
echo "TechPrep is live at https://interviewassistant.in/"
