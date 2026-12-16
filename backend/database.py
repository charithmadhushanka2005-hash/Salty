import os
from typing import Optional, Sequence, Tuple
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from sqlalchemy import (
    Column,
    MetaData,
    Table,
    create_engine,
    event,
    inspect,
    text,
)
from sqlalchemy.schema import CreateTable
from sqlalchemy.orm import declarative_base, sessionmaker


DEFAULT_DATABASE_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "store.db"
)
DATABASE_PATH = os.getenv("DATABASE_PATH", DEFAULT_DATABASE_PATH)
SAFE_COLUMN_MIGRATIONS: Sequence[Tuple[str, str, str, str]] = (
    ("bills", "customer_phone", "VARCHAR(30)", "VARCHAR(30)"),
    (
        "shops",
        "card_commission_rate",
        "DOUBLE PRECISION DEFAULT 3.0",
        "REAL DEFAULT 3.0",
    ),
    (
        "bills",
        "payment_method",
        "VARCHAR(20) DEFAULT 'cash'",
        "VARCHAR(20) DEFAULT 'cash'",
    ),
    (
        "bills",
        "card_commission_rate",
        "DOUBLE PRECISION DEFAULT 0.0",
        "REAL DEFAULT 0.0",
    ),
    (
        "bills",
        "card_commission_amount",
        "DOUBLE PRECISION DEFAULT 0.0",
        "REAL DEFAULT 0.0",
    ),
)


def normalize_database_url(url: str) -> str:
    """Normalize PostgreSQL URLs to SQLAlchemy's psycopg driver scheme."""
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
    """Create an engine configured for PostgreSQL or local SQLite."""
    normalized_url = normalize_database_url(database_url)
    if normalized_url.startswith("sqlite"):
        sqlite_engine = create_engine(
            normalized_url,
            connect_args={"check_same_thread": False},
        )

        @event.listens_for(sqlite_engine, "connect")
        def enable_sqlite_foreign_keys(connection, _record):
            cursor = connection.cursor()
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.close()

        return sqlite_engine
    parsed_url = urlsplit(normalized_url)
    if parsed_url.scheme.startswith("postgresql"):
        query_parameters = [
            (key, value)
            for key, value in parse_qsl(parsed_url.query, keep_blank_values=True)
            if key.lower() != "channel_binding"
        ]
        host = (parsed_url.hostname or "").lower()
        is_local_or_internal = (
            host in {"localhost", "127.0.0.1", "::1"} or "." not in host
        )
        has_sslmode = any(key.lower() == "sslmode" for key, _ in query_parameters)
        if host and not is_local_or_internal and not has_sslmode:
            query_parameters.append(("sslmode", "require"))
        normalized_url = urlunsplit(
            (
                parsed_url.scheme,
                parsed_url.netloc,
                parsed_url.path,
                urlencode(query_parameters, doseq=True),
                parsed_url.fragment,
            )
        )
    return create_engine(
        normalized_url,
        pool_pre_ping=True,
        pool_recycle=240,
        pool_size=5,
        max_overflow=10,
        connect_args={"connect_timeout": 15},
    )


def get_database_type(target_engine) -> str:
    """Return a concise database type label for the API health response."""
    return "postgresql" if target_engine.dialect.name == "postgresql" else "sqlite_temporary"


def _sqlite_table_needs_rebuild(target_engine, table_name: str) -> bool:
    inspector = inspect(target_engine)
    columns = {column["name"]: column for column in inspector.get_columns(table_name)}
    shop_column = columns.get("shop_id")
    shop_foreign_keys = [
        foreign_key
        for foreign_key in inspector.get_foreign_keys(table_name)
        if "shop_id" in foreign_key.get("constrained_columns", [])
    ]
    has_cascade = any(
        (foreign_key.get("options") or {}).get("ondelete", "").upper() == "CASCADE"
        for foreign_key in shop_foreign_keys
    )
    if shop_column is None or shop_column["nullable"] or not has_cascade:
        return True

    unique_constraints = inspector.get_unique_constraints(table_name)
    indexes = inspector.get_indexes(table_name)
    if table_name == "stock_items":
        composite_columns = ("shop_id", "code")
        global_columns = ("code",)
    elif table_name == "bills":
        composite_columns = ("shop_id", "bill_number")
        global_columns = ("bill_number",)
    else:
        return False

    has_composite_unique = any(
        tuple(constraint.get("column_names") or ()) == composite_columns
        for constraint in unique_constraints
    ) or any(
        index.get("unique")
        and tuple(index.get("column_names") or ()) == composite_columns
        for index in indexes
    )
    has_global_unique = any(
        tuple(constraint.get("column_names") or ()) == global_columns
        for constraint in unique_constraints
    ) or any(
        index.get("unique")
        and tuple(index.get("column_names") or ()) == global_columns
        for index in indexes
    )
    return not has_composite_unique or has_global_unique


def _rebuild_sqlite_table(connection, target_table: Table, first_shop_id: Optional[int]) -> None:
    """Rebuild a legacy SQLite table while preserving its rows and extra columns."""
    inspector = inspect(connection)
    table_name = target_table.name
    old_columns = {column["name"]: column for column in inspector.get_columns(table_name)}
    row_count = connection.execute(
        text(f'SELECT COUNT(*) FROM "{table_name}"')
    ).scalar_one()
    if row_count and first_shop_id is None:
        raise RuntimeError(
            f"Cannot migrate {table_name}: legacy rows exist but no shop account is available."
        )

    temporary_name = f"_{table_name}_tenant_migration"
    temp_metadata = MetaData()
    from models import ShopAccount

    ShopAccount.__table__.to_metadata(temp_metadata)
    temporary_table = target_table.to_metadata(temp_metadata, name=temporary_name)

    for column_name, reflected in old_columns.items():
        if column_name not in temporary_table.c:
            temporary_table.append_column(
                Column(
                    column_name,
                    reflected["type"],
                    nullable=reflected["nullable"],
                )
            )

    connection.execute(CreateTable(temporary_table))

    target_columns = list(temporary_table.columns)
    insert_names = []
    select_expressions = []
    parameters = {}
    for column in target_columns:
        name = column.name
        insert_names.append(f'"{name}"')
        if name == "shop_id":
            if name in old_columns:
                select_expressions.append('COALESCE("shop_id", :first_shop_id)')
                parameters["first_shop_id"] = first_shop_id
            else:
                select_expressions.append(":first_shop_id")
                parameters["first_shop_id"] = first_shop_id
        elif name in old_columns:
            select_expressions.append(f'"{name}"')
        elif column.default is not None and not callable(column.default.arg):
            parameter_name = f"default_{name}"
            select_expressions.append(f":{parameter_name}")
            parameters[parameter_name] = column.default.arg
        elif column.nullable:
            select_expressions.append("NULL")
        else:
            raise RuntimeError(
                f"Cannot safely migrate {table_name}: required column {name!r} "
                "is missing from the existing table."
            )

    connection.execute(
        text(
            f'INSERT INTO "{temporary_name}" ({", ".join(insert_names)}) '
            f'SELECT {", ".join(select_expressions)} FROM "{table_name}"'
        ),
        parameters,
    )
    connection.execute(text(f'DROP TABLE "{table_name}"'))
    connection.execute(
        text(f'ALTER TABLE "{temporary_name}" RENAME TO "{table_name}"')
    )
    for index in target_table.indexes:
        index.create(connection, checkfirst=True)


def _migrate_postgresql(target_engine) -> None:
    table_names = ("stock_items", "workers", "bills")
    inspector = inspect(target_engine)
    with target_engine.begin() as connection:
        first_shop_id = connection.execute(
            text("SELECT id FROM shops ORDER BY id ASC LIMIT 1")
        ).scalar_one_or_none()

        for table_name in table_names:
            if not inspector.has_table(table_name):
                continue
            columns = {
                column["name"] for column in inspector.get_columns(table_name)
            }
            added_shop_id = "shop_id" not in columns
            if added_shop_id:
                connection.execute(
                    text(
                        f'ALTER TABLE "{table_name}" ADD COLUMN "shop_id" INTEGER '
                        "REFERENCES shops(id) ON DELETE CASCADE"
                    )
                )
            if first_shop_id is not None:
                connection.execute(
                    text(
                        f'UPDATE "{table_name}" SET shop_id = :shop_id '
                        "WHERE shop_id IS NULL"
                    ),
                    {"shop_id": first_shop_id},
                )
            elif connection.execute(
                text(f'SELECT EXISTS (SELECT 1 FROM "{table_name}" LIMIT 1)')
            ).scalar_one():
                raise RuntimeError(
                    f"Cannot migrate {table_name}: legacy rows exist but no shop account is available."
                )

            connection.execute(
                text(f'ALTER TABLE "{table_name}" ALTER COLUMN "shop_id" SET NOT NULL')
            )

            foreign_keys = [] if added_shop_id else inspector.get_foreign_keys(table_name)
            shop_foreign_keys = [
                foreign_key
                for foreign_key in foreign_keys
                if "shop_id" in foreign_key.get("constrained_columns", [])
            ]
            cascade_key = next(
                (
                    foreign_key
                    for foreign_key in shop_foreign_keys
                    if (foreign_key.get("options") or {}).get("ondelete", "").upper()
                    == "CASCADE"
                ),
                None,
            )
            if cascade_key is None:
                for foreign_key in shop_foreign_keys:
                    if foreign_key.get("name"):
                        connection.execute(
                            text(
                                f'ALTER TABLE "{table_name}" DROP CONSTRAINT '
                                f'"{foreign_key["name"]}"'
                            )
                        )
                constraint_name = f"fk_{table_name}_shop_id_shops"
                connection.execute(
                    text(
                        f'ALTER TABLE "{table_name}" ADD CONSTRAINT "{constraint_name}" '
                        "FOREIGN KEY (shop_id) REFERENCES shops(id) ON DELETE CASCADE"
                    )
                )
            connection.execute(
                text(
                    f'CREATE INDEX IF NOT EXISTS "ix_{table_name}_shop_id" '
                    f'ON "{table_name}" (shop_id)'
                )
            )

        connection.execute(
            text("ALTER TABLE stock_items DROP CONSTRAINT IF EXISTS stock_items_code_key")
        )
        connection.execute(
            text("ALTER TABLE bills DROP CONSTRAINT IF EXISTS bills_bill_number_key")
        )

        for table_name, old_index, column_name, constraint_name in (
            ("stock_items", "ix_stock_items_code", "code", "uq_shop_item_code"),
            ("bills", "ix_bills_bill_number", "bill_number", "uq_shop_bill_number"),
        ):
            indexes = {index["name"]: index for index in inspector.get_indexes(table_name)}
            old_index_info = indexes.get(old_index)
            if old_index_info and old_index_info.get("unique"):
                connection.execute(text(f'DROP INDEX IF EXISTS "{old_index}"'))
                connection.execute(
                    text(
                        f'CREATE INDEX IF NOT EXISTS "{old_index}" '
                        f'ON "{table_name}" ("{column_name}")'
                    )
                )
            unique_constraints = {
                constraint["name"]
                for constraint in inspector.get_unique_constraints(table_name)
            }
            if constraint_name not in unique_constraints:
                connection.execute(
                    text(
                        f'ALTER TABLE "{table_name}" ADD CONSTRAINT "{constraint_name}" '
                        f"UNIQUE (shop_id, {column_name})"
                    )
                )


def _migrate_sqlite(target_engine) -> None:
    inspector = inspect(target_engine)
    table_names = ("stock_items", "workers", "bills")
    needs_rebuild = {
        table_name: _sqlite_table_needs_rebuild(target_engine, table_name)
        for table_name in table_names
        if inspector.has_table(table_name)
    }
    if not any(needs_rebuild.values()):
        return

    with target_engine.connect() as connection:
        connection.exec_driver_sql("PRAGMA foreign_keys=OFF")
        connection.commit()
        try:
            with connection.begin():
                first_shop_id = connection.execute(
                    text("SELECT id FROM shops ORDER BY id ASC LIMIT 1")
                ).scalar_one_or_none()
                for table_name, rebuild in needs_rebuild.items():
                    if rebuild:
                        from models import Bill, StockItem, Worker

                        target_tables = {
                            "stock_items": StockItem.__table__,
                            "workers": Worker.__table__,
                            "bills": Bill.__table__,
                        }
                        _rebuild_sqlite_table(
                            connection,
                            target_tables[table_name],
                            first_shop_id,
                        )
            connection.exec_driver_sql("PRAGMA foreign_keys=ON")
            connection.commit()
        except Exception:
            if connection.in_transaction():
                connection.rollback()
            connection.exec_driver_sql("PRAGMA foreign_keys=ON")
            connection.commit()
            raise


def run_safe_column_migrations(
    target_engine,
    table_names: Optional[Sequence[str]] = None,
) -> None:
    """Add safe nullable columns and backfill legacy values without rebuilding tables."""
    allowed_tables = set(table_names) if table_names is not None else None
    inspector = inspect(target_engine)
    with target_engine.begin() as connection:
        for table_name, column_name, postgres_type, sqlite_type in SAFE_COLUMN_MIGRATIONS:
            if allowed_tables is not None and table_name not in allowed_tables:
                continue
            if not inspector.has_table(table_name):
                continue
            existing_columns = {
                column["name"] for column in inspector.get_columns(table_name)
            }
            if column_name in existing_columns:
                continue
            if target_engine.dialect.name == "postgresql":
                connection.execute(
                    text(
                        f'ALTER TABLE "{table_name}" ADD COLUMN IF NOT EXISTS '
                        f'"{column_name}" {postgres_type}'
                    )
                )
            elif target_engine.dialect.name == "sqlite":
                connection.execute(
                    text(
                        f'ALTER TABLE "{table_name}" ADD COLUMN '
                        f'"{column_name}" {sqlite_type}'
                    )
                )
            inspector.clear_cache()

        for table_name, statement in (
            (
                "shops",
                "UPDATE shops SET card_commission_rate = 3.0 "
                "WHERE card_commission_rate IS NULL",
            ),
            (
                "bills",
                "UPDATE bills SET payment_method = 'cash' "
                "WHERE payment_method IS NULL",
            ),
            (
                "bills",
                "UPDATE bills SET card_commission_rate = 0.0 "
                "WHERE card_commission_rate IS NULL",
            ),
            (
                "bills",
                "UPDATE bills SET card_commission_rate = 0.0, "
                "card_commission_amount = 0.0 "
                "WHERE card_commission_amount IS NULL",
            ),
        ):
            if allowed_tables is None or table_name in allowed_tables:
                if inspector.has_table(table_name):
                    connection.execute(text(statement))


def run_safe_migrations(target_engine) -> None:
    """Create missing tables and safely upgrade legacy single-shop data."""
    from models import Base

    Base.metadata.create_all(bind=target_engine)
    if target_engine.dialect.name == "postgresql":
        _migrate_postgresql(target_engine)
    elif target_engine.dialect.name == "sqlite":
        _migrate_sqlite(target_engine)

    inspector = inspect(target_engine)
    with target_engine.begin() as connection:
        for table_name, index_name, columns in (
            (
                "stock_items",
                "ix_stock_items_shop_id_category",
                "shop_id, category",
            ),
            (
                "bills",
                "ix_bills_shop_id_created_at",
                "shop_id, created_at",
            ),
        ):
            if inspector.has_table(table_name):
                connection.execute(
                    text(
                        f'CREATE INDEX IF NOT EXISTS "{index_name}" '
                        f'ON "{table_name}" ({columns})'
                    )
                )

    run_safe_column_migrations(target_engine)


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
