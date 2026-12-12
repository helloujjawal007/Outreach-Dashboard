# Docker & Kubernetes Deployment

## 1. Local Docker Compose (App + PostgreSQL)
```bash
# Ensure .env exists (copy from .env.example if needed)
docker compose up --build -d

# Optional: include local Mailpit SMTP sandbox (UI on :8025, SMTP on :1025)
docker compose --profile sandbox up --build -d
```
App runs on `http://localhost:5001` with Chromium pre-installed at `/usr/bin/chromium` and IPv4 DNS priority enabled.

## 2. Kubernetes (`k8s/`)
```bash
# Build image (or push to your registry and update k8s/deployment.yaml)
docker build -t outreach-dashboard:latest .

# Create namespace and config
kubectl apply -f k8s/namespace.yaml
kubectl apply -f k8s/configmap.yaml

# Copy k8s/secret.example.yaml -> k8s/secret.yaml, fill in real credentials, then:
kubectl apply -f k8s/secret.yaml

# Deploy PostgreSQL (skip if using managed RDS/Supabase) and app
kubectl apply -f k8s/postgres.yaml
kubectl apply -f k8s/deployment.yaml

# Check status
kubectl -n outreach-dashboard get pods,svc
```
