#!/usr/bin/env bash
# Deploy the Habla cloud service to Cloud Run.
#   cloud/deploy.sh            (uses the defaults below)
# Secrets (Secret Manager, project $PROJECT): habla-openrouter-key, habla-app-key, habla-session-secret.
# The web app at the service's address works from a plain link, with no app key (anyone with the link can
# use it). WEB_OPEN=0 cloud/deploy.sh makes it ask for the key again.
set -euo pipefail
PROJECT="${PROJECT:-parlonto-prod}"
ACCOUNT="${ACCOUNT:-alexanderpotter@manitobabooking.ca}"
REGION="${REGION:-us-central1}"
SERVICE="${SERVICE:-habla-api}"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/app" "$STAGE/scene_gen"
cp "$ROOT/cloud/main.py" "$ROOT/cloud/Dockerfile" "$STAGE/"
cp "$ROOT"/app/{server,srs,storage,clips,lang_lex,asr,tts}.py "$STAGE/app/"
cp -R "$ROOT/app/content" "$STAGE/app/content"
mkdir -p "$STAGE/app/static"
cp "$ROOT/app/static/asr-test.html" "$STAGE/app/static/"
# The test page's example audio: the voice files its cards name (a: "<sha1>")
mkdir -p "$STAGE/app/static/asr-voice"
grep -oE 'a: "[0-9a-f]{40}"' "$ROOT/app/static/asr-test.html" | grep -oE '[0-9a-f]{40}' | sort -u | while read -r k; do
  cp "$ROOT/HablaApp/Habla/Resources/Voice/$k.m4a" "$STAGE/app/static/asr-voice/"
done
cp "$ROOT"/scene_gen/{openrouter_client,roleplay_engine}.py "$STAGE/scene_gen/"
# The web app, with the content, voice, fonts and stage files its assets/ and stage/ link to
cp -RL "$ROOT/web" "$STAGE/web"
rm -rf "$STAGE/web/tests" "$STAGE/web/serve.py"

gcloud run deploy "$SERVICE" \
  --project "$PROJECT" --account "$ACCOUNT" --region "$REGION" \
  --source "$STAGE" \
  --no-invoker-iam-check \
  --cpu 1 --memory 512Mi --concurrency 20 --min-instances 0 --max-instances 3 --timeout 120 \
  --set-secrets "OPENROUTER_KEY=habla-openrouter-key:latest,HABLA_APP_KEY=habla-app-key:latest,HABLA_SESSION_SECRET=habla-session-secret:latest" \
  --set-env-vars "HABLA_WEB_OPEN=${WEB_OPEN:-1}" \
  --quiet
gcloud run services describe "$SERVICE" --project "$PROJECT" --account "$ACCOUNT" --region "$REGION" --format 'value(status.url)'
