# Salty Retail Manager

Salty is a Vite + React frontend backed by a FastAPI API and a persistent SQLite database.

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
uvicorn main:app --reload
```

The API is available at `http://localhost:8000`. On first startup, it creates `backend\store.db`, its tables, three sample workers, and sample stock in all seven categories.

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

   Publish the generated `frontend\Salty\dist` directory to a static web host configured for HTTPS and SPA fallback to `index.html`. The Vite variable is embedded at build time; rebuilding is required when the API URL changes. `frontend\Salty\.env.example` documents the local default. Vite environment variables are public client configuration—never put secrets in them.

2. **Configure and run the backend.** Install `backend\requirements.txt` in the server's Python environment, set `ALLOWED_ORIGINS` to the comma-separated, exact origins of the deployed frontend (scheme and hostname, no URL path), and start Uvicorn without reload mode. Example for PowerShell:

   ```powershell
   $env:ALLOWED_ORIGINS = "https://shop.your-domain.example"
   cd backend
   .\venv\Scripts\Activate.ps1
   uvicorn main:app --host 0.0.0.0 --port 8000
   ```

   For production, run Uvicorn under your host's process manager and put it behind an HTTPS reverse proxy. Restrict network access to the API port as appropriate. Configure `ALLOWED_ORIGINS` in the hosting service environment; the development origins are used only when it is unset.

3. **Keep the database on persistent storage.** SQLite is stored at `backend\store.db` regardless of the server's working directory. Ensure the backend process can write to this directory and that the hosting platform does not discard it during deploys. Back up `store.db` regularly; stop the backend or use a consistent SQLite backup method before copying it.

The frontend API default is `http://localhost:8000/api`, suitable only for local development. Set `VITE_API_URL` to the reachable HTTPS API URL before a production build, and set `ALLOWED_ORIGINS` to the frontend's production origin.

## Important security limitation

The current API does not authenticate users or authorize requests. CORS only controls browser origins; it does not prevent non-browser clients from reading, changing, or deleting data. Do not expose this API to the public internet until an authentication layer is implemented or the API is protected by a properly configured private access gateway.
