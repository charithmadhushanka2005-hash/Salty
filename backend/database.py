import os
from typing import Sequence, Tuple

from sqlalchemy import create_engine, inspect, text
from sqlalchemy.orm import declarative_base, sessionmaker


DEFAULT_DATABASE_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "store.db"
)
DATABASE_PATH = os.getenv("DATABASE_PATH", DEFAULT_DATABASE_PATH)

# Register non-destructive additive column migrations here as:
# (table_name, column_name, postgresql_column_def, sqlite_column_def)
# Example:
# ("stock_items", "notes", "VARCHAR(255) NOT NULL DEFAULT ''", "VARCHAR(255) NOT NULL DEFAULT ''")
SAFE_COLUMN_MIGRATIONS: Sequence[Tuple[str, str, str, str]] = ()


def normalize_database_url(url: str) -> str:
    """Normalize PostgreSQL URLs to SQLAlchemy's postgresql+psycopg:// scheme."""
    trimmed = url.strip()
    if trimmed.startswith("postgres://"):
        return trimmed.replace("postgres://", "postgresql+psycopg://", 1)
    if trimmed.startswith("postgresql://"):
        return trimmed.replace("postgresql://", "postgresql+psycopg://", 1)
    return trimmed


def resolve_database_url() -> str:
    env_url = os.getenv("DATABASE_URL")
    if env_url and env_url.strip():
        return normalize_database_url(env_url)
    db_dir = os.path.dirname(os.path.abspath(DATABASE_PATH))
    if db_dir:
        os.makedirs(db_dir, exist_ok=True)
    return f"sqlite:///{DATABASE_PATH}"


def create_db_engine(database_url: str):
    """Create a SQLAlchemy engine configured for PostgreSQL or local SQLite."""
    normalized_url = normalize_database_url(database_url)
    if normalized_url.startswith("sqlite"):
        return create_engine(
            normalized_url,
            connect_args={"check_same_thread": False},
        )
    return create_engine(
        normalized_url,
        pool_pre_ping=True,
        pool_recycle=300,
    )


def get_database_type(target_engine) -> str:
    """Return 'postgresql' for PostgreSQL engines or 'sqlite_temporary' for local SQLite."""
    return "postgresql" if target_engine.dialect.name == "postgresql" else "sqlite_temporary"


def run_safe_migrations(target_engine) -> None:
    """Safely add new columns to existing tables without ever dropping shop data.

    `Base.metadata.create_all(bind=engine)` only creates missing tables; it does not
    alter existing tables when new columns are added in future releases. Add any new
    columns to `SAFE_COLUMN_MIGRATIONS` with a sensible default so existing rows in
    `stock_items`, `workers`, `bills`, and `bill_items` are preserved intact.
    """
    if not SAFE_COLUMN_MIGRATIONS:
        return

    inspector = inspect(target_engine)
    is_postgres = target_engine.dialect.name == "postgresql"

    with target_engine.begin() as connection:
        for table_name, column_name, pg_type, sqlite_type in SAFE_COLUMN_MIGRATIONS:
            if not inspector.has_table(table_name):
                continue
            existing_columns = {col["name"] for col in inspector.get_columns(table_name)}
            if column_name in existing_columns:
                continue
            if is_postgres:
                connection.execute(
                    text(
                        f'ALTER TABLE "{table_name}" '
                        f'ADD COLUMN IF NOT EXISTS "{column_name}" {pg_type}'
                    )
                )
            else:
                connection.execute(
                    text(
                        f'ALTER TABLE "{table_name}" '
                        f'ADD COLUMN "{column_name}" {sqlite_type}'
                    )
                )


DATABASE_URL = resolve_database_url()
engine = create_db_engine(DATABASE_URL)
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
