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


def _migrate_single_store_to_multi_tenant(target_engine) -> None:
    """Safely upgrade legacy single-store tables (`stock_items`, `workers`, `bills`)
    by adding `shop_id`, dropping global unique constraints on `code`/`bill_number`,
    adding per-shop composite unique constraints, and assigning orphaned rows to the
    first shop account without dropping any existing shop data.
    """
    inspector = inspect(target_engine)
    if not inspector.has_table("shops"):
        return

    is_postgres = target_engine.dialect.name == "postgresql"
    tenant_tables = ("stock_items", "workers", "bills")

    with target_engine.begin() as connection:
        first_shop_id = connection.execute(
            text("SELECT id FROM shops ORDER BY id ASC LIMIT 1")
        ).scalar()

        if is_postgres:
            # Drop old single-store global unique constraints/indexes if present.
            if inspector.has_table("stock_items"):
                connection.execute(
                    text("ALTER TABLE stock_items DROP CONSTRAINT IF EXISTS stock_items_code_key")
                )
                stock_indexes = {
                    idx["name"]: idx for idx in inspector.get_indexes("stock_items")
                }
                code_idx = stock_indexes.get("ix_stock_items_code")
                if code_idx and code_idx.get("unique"):
                    connection.execute(text("DROP INDEX IF EXISTS ix_stock_items_code"))
                    connection.execute(
                        text("CREATE INDEX IF NOT EXISTS ix_stock_items_code ON stock_items (code)")
                    )

            if inspector.has_table("bills"):
                connection.execute(
                    text("ALTER TABLE bills DROP CONSTRAINT IF EXISTS bills_bill_number_key")
                )
                bill_indexes = {
                    idx["name"]: idx for idx in inspector.get_indexes("bills")
                }
                bill_idx = bill_indexes.get("ix_bills_bill_number")
                if bill_idx and bill_idx.get("unique"):
                    connection.execute(text("DROP INDEX IF EXISTS ix_bills_bill_number"))
                    connection.execute(
                        text("CREATE INDEX IF NOT EXISTS ix_bills_bill_number ON bills (bill_number)")
                    )

        for table_name in tenant_tables:
            if not inspector.has_table(table_name):
                continue
            existing_columns = {col["name"] for col in inspector.get_columns(table_name)}
            if "shop_id" not in existing_columns:
                if is_postgres:
                    connection.execute(
                        text(
                            f'ALTER TABLE "{table_name}" '
                            'ADD COLUMN IF NOT EXISTS "shop_id" INTEGER '
                            'REFERENCES shops(id) ON DELETE CASCADE'
                        )
                    )
                else:
                    connection.execute(
                        text(f'ALTER TABLE "{table_name}" ADD COLUMN "shop_id" INTEGER')
                    )

            if first_shop_id is not None:
                connection.execute(
                    text(f'UPDATE "{table_name}" SET shop_id = :shop_id WHERE shop_id IS NULL'),
                    {"shop_id": first_shop_id},
                )
                if is_postgres:
                    connection.execute(
                        text(f'ALTER TABLE "{table_name}" ALTER COLUMN "shop_id" SET NOT NULL')
                    )

            if is_postgres:
                connection.execute(
                    text(
                        f'CREATE INDEX IF NOT EXISTS "ix_{table_name}_shop_id" '
                        f'ON "{table_name}" (shop_id)'
                    )
                )

        if is_postgres:
            if inspector.has_table("stock_items"):
                stock_uqs = {
                    uq["name"] for uq in inspector.get_unique_constraints("stock_items")
                }
                if "uq_shop_item_code" not in stock_uqs:
                    connection.execute(
                        text(
                            "ALTER TABLE stock_items "
                            "ADD CONSTRAINT uq_shop_item_code UNIQUE (shop_id, code)"
                        )
                    )
            if inspector.has_table("bills"):
                bill_uqs = {
                    uq["name"] for uq in inspector.get_unique_constraints("bills")
                }
                if "uq_shop_bill_number" not in bill_uqs:
                    connection.execute(
                        text(
                            "ALTER TABLE bills "
                            "ADD CONSTRAINT uq_shop_bill_number UNIQUE (shop_id, bill_number)"
                        )
                    )


def run_safe_migrations(target_engine) -> None:
    """Safely migrate legacy schemas and add new columns without ever dropping shop data.

    `Base.metadata.create_all(bind=engine)` only creates missing tables; it does not
    alter existing tables when new columns are added in future releases. Add any new
    columns to `SAFE_COLUMN_MIGRATIONS` with a sensible default so existing rows in
    `shops`, `stock_items`, `workers`, `bills`, and `bill_items` are preserved intact.
    """
    _migrate_single_store_to_multi_tenant(target_engine)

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
