# Salty Retail Manager

Salty is a multi-tenant Vite + React retail manager. Its FastAPI API uses SQLite locally or PostgreSQL in production, with separate shop accounts and shop-scoped stock, workers, bills, and backups.

## Requirements

- Python 3.9 or newer
- Node.js and npm

## Run locally

Open a terminal at the project root and start the backend:

```powershell
cd backend
python -m venv venv
.\venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
$env:JWT_SECRET_KEY = (python -c "import secrets; print(secrets.token_urlsafe(32))")
$env:HOST_ADMIN_PASSWORD = "<choose-a-local-host-password>"
uvicorn main:app --reload
```

Replace the host password placeholder with a private password before starting the API. The API is available at `http://localhost:8000`. On first startup, it creates `backend\store.db`, its tables, and a host admin account. New shop accounts start with empty inventory and worker lists. The host phone number is `0768295010`; the host password must be supplied through `HOST_ADMIN_PASSWORD` and is never stored in source code.

In a second terminal at the project root, start the frontend:

```powershell
cd frontend\Salty
npm install
npm run dev
```

Open the Vite URL (normally `http://localhost:5173`). Both servers must be running to use the app. If PowerShell blocks activation, run `Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass` in that terminal before activating the virtual environment.

## Backend API checks

Install the test-only dependency and run the automated API tests from `backend`:

```powershell
python -m pip install -r requirements-test.txt
$env:HOST_ADMIN_PASSWORD = "<same-local-host-password>"
python verify_api.py
```

The tests use a temporary SQLite database and remove it when finished; they do not modify `backend\store.db`.

## Pre-launch data reset

Back up the database first. Then stop the backend and run this from `backend`:

```powershell
python reset_for_launch.py --confirm
```

This permanently deletes all bills, bill line items, and stock items from `backend\store.db` while preserving worker records. The API will not recreate sample inventory after this reset. Add your real stock through the Stock Quantity page before opening the store.

The `--confirm` flag is required to reduce accidental data loss. Back up `store.db` first; this operation cannot be undone.

## Production deployment

1. **Build the frontend with its production API URL.** From `frontend\Salty`, set `VITE_API_URL` to the public API base URL (including `/api`) before building:

   ```powershell
   $env:VITE_API_URL = "https://api.your-domain.example/api"
   npm ci
   npm run build
   ```

   Publish the generated `frontend\Salty\dist` directory to a static web host configured for HTTPS and SPA fallback to `index.html`. When the frontend and API share an origin (for example, through a Render web service), the production default `/api` is sufficient. For a separately hosted API, set `VITE_API_URL` to its public API base URL, including `/api`, before building. The Vite variable is embedded at build time; rebuilding is required when the API URL changes. Vite environment variables are public client configuration—never put secrets in them.

2. **Configure and run the backend.** Install `backend\requirements.txt` in the server's Python environment, set `ALLOWED_ORIGINS` to the comma-separated, exact origins of the deployed frontend (scheme and hostname, no URL path), and start Uvicorn without reload mode. Example for PowerShell:

   ```powershell
   $env:APP_ENV = "production"
   $env:JWT_SECRET_KEY = "<set-a-long-random-secret-from-your-secret-manager>"
   $env:HOST_ADMIN_PASSWORD = "<set-a-strong-host-admin-password>"
   $env:ALLOWED_ORIGINS = "https://shop.your-domain.example"
   cd backend
   .\venv\Scripts\Activate.ps1
   uvicorn main:app --host 0.0.0.0 --port 8000
   ```

   For production, run Uvicorn under your host's process manager and put it behind an HTTPS reverse proxy. Restrict network access to the API port as appropriate. Configure `ALLOWED_ORIGINS` in the hosting service environment; the development origins are used only when it is unset.

3. **Keep the database on persistent storage.** For production, set `DATABASE_URL` to a managed PostgreSQL connection string (the backend uses psycopg). SQLite is the local default and is stored at `backend\store.db` regardless of the server's working directory. If you use SQLite, ensure the backend process can write to the directory and that the hosting platform does not discard it during deploys. Back up persistent data regularly.

The Docker image contains only the backend runtime modules; local database files, API verification tools, and the manual reset utility are excluded from the build context and image.

The frontend API default is `http://localhost:8000/api` in development and `/api` in production. Set `VITE_API_URL` only when the production API is hosted on another origin, and set `ALLOWED_ORIGINS` to the frontend's production origin. `HOST_ADMIN_PASSWORD` is required at startup; in production, also configure `JWT_SECRET_KEY` in the hosting provider's secret manager. Changing the host password environment value updates the host account.

## Authentication and tenant isolation

Shop owners sign in with their phone number and password. Each authenticated account can access only its own stock, workers, bills, and reports. Sales, receipt, inventory, worker, and full-store downloads are generated as branded PDF documents. The Dashboard can restore a previously saved JSON backup, but direct JSON backup exports are no longer available. The host portal is restricted to the host role. Use HTTPS in production, keep the JWT and host passwords in the hosting provider's secret manager, and never deploy with the local development defaults.
