# syntax=docker/dockerfile:1

FROM node:24-slim AS frontend-builder
WORKDIR /frontend

COPY frontend/Salty/package*.json ./
RUN npm ci

COPY frontend/Salty/ ./
ARG VITE_API_URL=/api
ENV VITE_API_URL=${VITE_API_URL}
RUN npm run build

FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

COPY backend/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY backend/auth.py backend/database.py backend/main.py backend/models.py backend/plan_config.py backend/schemas.py ./
COPY --from=frontend-builder /frontend/dist ./static

ENV PORT=8000
EXPOSE 8000

CMD ["sh", "-c", "uvicorn main:app --host 0.0.0.0 --port ${PORT:-8000}"]
