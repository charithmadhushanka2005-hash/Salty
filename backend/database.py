import logging
import os
import time
from datetime import datetime, timezone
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
from sqlalchemy.exc import InternalError, OperationalError
from sqlalchemy.orm import declarative_base, sessionmaker
from sqlalchemy.schema import CreateTable


DEFAULT_DATABASE_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "store.db"
)
logger = logging.getLogger(__name__)
STOCK_CODE_LOWER_UNIQUE_INDEX_NAME = "uq_stock_items_shop_id_lower_code"
STOCK_CODE_LOWER_DUPLICATE_CHECK_SQL = """
    SELECT EXISTS (
        SELECT 1
        FROM "stock_items"
        GROUP BY shop_id, LOWER(code)
        HAVING COUNT(*) > 1
    )
"""
STOCK_CODE_LOWER_INDEX_DDL = (
    f'CREATE UNIQUE INDEX IF NOT EXISTS "{STOCK_CODE_LOWER_UNIQUE_INDEX_NAME}" '
    'ON "stock_items" (shop_id, LOWER(code))'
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
    (
        "bills",
        "is_exchange",
        "BOOLEAN DEFAULT FALSE",
        "BOOLEAN DEFAULT 0",
    ),
    (
        "bills",
        "original_bill_id",
        "INTEGER",
        "INTEGER",
    ),
    (
        "bills",
        "original_bill_number",
        "VARCHAR(40)",
        "VARCHAR(40)",
    ),
    (
        "bills",
        "return_credit_amount",
        "DOUBLE PRECISION DEFAULT 0.0",
        "REAL DEFAULT 0.0",
    ),
    (
        "bills",
        "new_items_total",
        "DOUBLE PRECISION DEFAULT 0.0",
        "REAL DEFAULT 0.0",
    ),
    (
        "shops",
        "next_bill_seq",
        "BIGINT DEFAULT 10001",
        "BIGINT DEFAULT 10001",
    ),
    (
        "shops",
        "last_archived_year",
        "INTEGER DEFAULT 0",
        "INTEGER DEFAULT 0",
    ),
    (
        "shops",
        "last_rollover_check_date",
        "VARCHAR(10)",
        "VARCHAR(10)",
    ),
    (
        "bill_return_items",
        "category",
        "VARCHAR(60)",
        "VARCHAR(60)",
    ),
    (
        "bill_return_items",
        "original_worker_id",
        "INTEGER",
        "INTEGER",
    ),
    (
        "bill_return_items",
        "original_worker_name",
        "VARCHAR(120)",
        "VARCHAR(120)",
    ),
    (
        "shops",
        "owner_sudo_password_hash",
        "VARCHAR(255)",
        "VARCHAR(255)",
    ),
    (
        "shops",
        "brand_logo_data_url",
        "TEXT",
        "TEXT",
    ),
    (
        "shops",
        "plan",
        "VARCHAR(20) DEFAULT 'large'",
        "VARCHAR(20) DEFAULT 'large'",
    ),
    (
        "shops",
        "is_trial",
        "BOOLEAN DEFAULT FALSE",
        "BOOLEAN DEFAULT 0",
    ),
    (
        "shops",
        "access_status",
        "VARCHAR(20) DEFAULT 'active'",
        "VARCHAR(20) DEFAULT 'active'",
    ),
    (
        "shops",
        "plan_expires_at",
        "TIMESTAMPTZ",
        "DATETIME",
    ),
    (
        "shops",
        "max_workers_override",
        "INTEGER",
        "INTEGER",
    ),
    (
        "shops",
        "max_items_per_category_override",
        "INTEGER",
        "INTEGER",
    ),
    (
        "shops",
        "admin_note",
        "TEXT",
        "TEXT",
    ),
    (
        "shops",
        "bill_footer_text",
        "TEXT",
        "TEXT",
    ),
    (
        "shops",
        "bill_footer_align",
        "VARCHAR(10) DEFAULT 'center'",
        "VARCHAR(10) DEFAULT 'center'",
    ),
    (
        "shops",
        "barcode_label_note",
        "VARCHAR(40)",
        "VARCHAR(40)",
    ),
    (
        "shops",
        "barcode_label_note_bold",
        "BOOLEAN DEFAULT FALSE",
        "BOOLEAN DEFAULT 0",
    ),
    (
        "shops",
        "barcode_label_note_uppercase",
        "BOOLEAN DEFAULT FALSE",
        "BOOLEAN DEFAULT 0",
    ),
)
DEFAULT_CATEGORY_MISSING_SQL = """
    SELECT EXISTS (
        SELECT 1 FROM shops
        WHERE NOT EXISTS (
            SELECT 1 FROM shop_categories
            WHERE shop_categories.shop_id = shops.id
              AND (
                LOWER(shop_categories.name) = LOWER(CAST(:chk_name AS TEXT))
                OR LOWER(shop_categories.code_prefix) = LOWER(CAST(:chk_prefix AS TEXT))
              )
        )
    )
"""
DEFAULT_CATEGORY_SEED_SQL = """
    INSERT INTO shop_categories (shop_id, name, code_prefix, is_default, created_at)
    SELECT
        shops.id,
        CAST(:ins_name AS VARCHAR(60)),
        CAST(:ins_prefix AS VARCHAR(2)),
        :is_default,
        CAST(:created_at AS VARCHAR(50))
    FROM shops
    WHERE NOT EXISTS (
        SELECT 1 FROM shop_categories
        WHERE shop_categories.shop_id = shops.id
          AND (
            LOWER(shop_categories.name) = LOWER(CAST(:chk_name AS TEXT))
            OR LOWER(shop_categories.code_prefix) = LOWER(CAST(:chk_prefix AS TEXT))
          )
    )
    ON CONFLICT DO NOTHING
"""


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
    connect_args = {"connect_timeout": 15}
    if parsed_url.scheme.startswith("postgresql"):
        connect_args["prepare_threshold"] = None
    return create_engine(
        normalized_url,
        pool_pre_ping=True,
        pool_recycle=240,
        pool_size=5,
        max_overflow=10,
        connect_args=connect_args,
    )


def get_database_type(target_engine) -> str:
    """Return a concise database type label for the API health response."""
    return "postgresql" if target_engine.dialect.name == "postgresql" else "sqlite_temporary"


def _is_transient_migration_error(error: Exception) -> bool:
    message = str(error).lower()
    return any(
        marker in message
        for marker in ("lock", "timeout", "timed out", "deadlock", "idle-in-transaction")
    )


def _execute_autocommit_with_retry(
    target_engine,
    statement: str,
    parameters: Optional[dict] = None,
    fetch_scalar: bool = False,
):
    for attempt in range(3):
        try:
            with target_engine.connect().execution_options(
                isolation_level="AUTOCOMMIT"
            ) as connection:
                result = connection.execute(text(statement), parameters or {})
                return result.scalar() if fetch_scalar else None
        except (OperationalError, InternalError) as error:
            if attempt == 2 or not _is_transient_migration_error(error):
                raise
            time.sleep(1)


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
    first_shop_id = _execute_autocommit_with_retry(
        target_engine,
        "SELECT id FROM shops ORDER BY id ASC LIMIT 1",
        fetch_scalar=True,
    )

    for table_name in table_names:
        inspector = inspect(target_engine)
        if not inspector.has_table(table_name):
            continue
        columns = {
            column["name"]: column
            for column in inspector.get_columns(table_name)
        }
        added_shop_id = "shop_id" not in columns
        if added_shop_id:
            _execute_autocommit_with_retry(
                target_engine,
                f'ALTER TABLE "{table_name}" ADD COLUMN IF NOT EXISTS "shop_id" INTEGER '
                "REFERENCES shops(id) ON DELETE CASCADE",
            )

        has_rows_without_shop = _execute_autocommit_with_retry(
            target_engine,
            f'SELECT EXISTS (SELECT 1 FROM "{table_name}" WHERE shop_id IS NULL)',
            fetch_scalar=True,
        )
        if has_rows_without_shop:
            if first_shop_id is None:
                raise RuntimeError(
                    f"Cannot migrate {table_name}: legacy rows exist but no shop account is available."
                )
            _execute_autocommit_with_retry(
                target_engine,
                f'UPDATE "{table_name}" SET shop_id = :shop_id '
                "WHERE shop_id IS NULL",
                {"shop_id": first_shop_id},
            )

        if added_shop_id or columns["shop_id"]["nullable"]:
            _execute_autocommit_with_retry(
                target_engine,
                f'ALTER TABLE "{table_name}" ALTER COLUMN "shop_id" SET NOT NULL',
            )

        inspector = inspect(target_engine)
        shop_foreign_keys = [
            foreign_key
            for foreign_key in inspector.get_foreign_keys(table_name)
            if "shop_id" in foreign_key.get("constrained_columns", [])
        ]
        has_cascade = any(
            (foreign_key.get("options") or {}).get("ondelete", "").upper()
            == "CASCADE"
            for foreign_key in shop_foreign_keys
        )
        if not has_cascade:
            for foreign_key in shop_foreign_keys:
                if foreign_key.get("name"):
                    _execute_autocommit_with_retry(
                        target_engine,
                        f'ALTER TABLE "{table_name}" DROP CONSTRAINT IF EXISTS '
                        f'"{foreign_key["name"]}"',
                    )
            constraint_name = f"fk_{table_name}_shop_id_shops"
            _execute_autocommit_with_retry(
                target_engine,
                f"""
                DO $$
                BEGIN
                    IF NOT EXISTS (
                        SELECT 1 FROM pg_constraint
                        WHERE conname = '{constraint_name}'
                          AND conrelid = '"{table_name}"'::regclass
                    ) THEN
                        ALTER TABLE "{table_name}"
                        ADD CONSTRAINT "{constraint_name}"
                        FOREIGN KEY (shop_id) REFERENCES shops(id) ON DELETE CASCADE;
                    END IF;
                END
                $$;
                """,
            )

        indexes = {
            index["name"]: index
            for index in inspect(target_engine).get_indexes(table_name)
        }
        shop_index = f"ix_{table_name}_shop_id"
        if table_name == "workers" and shop_index not in indexes:
            _execute_autocommit_with_retry(
                target_engine,
                f'CREATE INDEX IF NOT EXISTS "{shop_index}" '
                f'ON "{table_name}" (shop_id)',
            )

    for table_name, constraint_name in (
        ("stock_items", "stock_items_code_key"),
        ("bills", "bills_bill_number_key"),
    ):
        if not inspect(target_engine).has_table(table_name):
            continue
        constraints = {
            constraint["name"]
            for constraint in inspect(target_engine).get_unique_constraints(table_name)
        }
        if constraint_name in constraints:
            _execute_autocommit_with_retry(
                target_engine,
                f'ALTER TABLE "{table_name}" DROP CONSTRAINT IF EXISTS '
                f'"{constraint_name}"',
            )

    for table_name, old_index, column_name, constraint_name in (
        ("stock_items", "ix_stock_items_code", "code", "uq_shop_item_code"),
        ("bills", "ix_bills_bill_number", "bill_number", "uq_shop_bill_number"),
    ):
        if not inspect(target_engine).has_table(table_name):
            continue
        indexes = {
            index["name"]: index
            for index in inspect(target_engine).get_indexes(table_name)
        }
        old_index_info = indexes.get(old_index)
        if old_index_info:
            _execute_autocommit_with_retry(
                target_engine, f'DROP INDEX IF EXISTS "{old_index}"'
            )
        unique_constraints = {
            constraint["name"]
            for constraint in inspect(target_engine).get_unique_constraints(table_name)
        }
        if constraint_name not in unique_constraints:
            _execute_autocommit_with_retry(
                target_engine,
                f"""
                DO $$
                BEGIN
                    IF NOT EXISTS (
                        SELECT 1 FROM pg_constraint
                        WHERE conname = '{constraint_name}'
                          AND conrelid = '"{table_name}"'::regclass
                    ) THEN
                        ALTER TABLE "{table_name}"
                        ADD CONSTRAINT "{constraint_name}"
                        UNIQUE (shop_id, "{column_name}");
                    END IF;
                END
                $$;
                """,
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
    """Apply additive schema changes and null backfills in short autocommit calls."""
    allowed_tables = set(table_names) if table_names is not None else None
    added_columns: set[Tuple[str, str]] = set()
    for table_name, column_name, postgres_type, sqlite_type in SAFE_COLUMN_MIGRATIONS:
        if allowed_tables is not None and table_name not in allowed_tables:
            continue
        inspector = inspect(target_engine)
        if not inspector.has_table(table_name):
            continue
        existing_columns = {
            column["name"] for column in inspector.get_columns(table_name)
        }
        if column_name in existing_columns:
            continue
        if target_engine.dialect.name == "postgresql":
            statement = (
                f'ALTER TABLE "{table_name}" ADD COLUMN IF NOT EXISTS '
                f'"{column_name}" {postgres_type}'
            )
        elif target_engine.dialect.name == "sqlite":
            statement = (
                f'ALTER TABLE "{table_name}" ADD COLUMN '
                f'"{column_name}" {sqlite_type}'
            )
        else:
            continue
        try:
            _execute_autocommit_with_retry(target_engine, statement)
            added_columns.add((table_name, column_name))
        except OperationalError:
            refreshed_columns = {
                column["name"]
                for column in inspect(target_engine).get_columns(table_name)
            }
            if column_name not in refreshed_columns:
                raise
            added_columns.add((table_name, column_name))

    non_exchange_condition = (
        "(is_exchange IS NULL OR is_exchange = FALSE)"
        if target_engine.dialect.name == "postgresql"
        else "(is_exchange IS NULL OR is_exchange = 0)"
    )
    backfills = (
        (
            "shops",
            "SELECT EXISTS (SELECT 1 FROM shops WHERE card_commission_rate IS NULL)",
            "UPDATE shops SET card_commission_rate = 3.0 "
            "WHERE card_commission_rate IS NULL",
        ),
        (
            "shops",
            "SELECT EXISTS (SELECT 1 FROM shops WHERE last_archived_year IS NULL)",
            "UPDATE shops SET last_archived_year = 0 "
            "WHERE last_archived_year IS NULL",
        ),
        (
            "shops",
            "SELECT EXISTS (SELECT 1 FROM shops WHERE plan IS NULL)",
            "UPDATE shops SET plan = 'large' WHERE plan IS NULL",
        ),
        (
            "shops",
            "SELECT EXISTS (SELECT 1 FROM shops WHERE is_trial IS NULL)",
            "UPDATE shops SET is_trial = FALSE WHERE is_trial IS NULL"
            if target_engine.dialect.name == "postgresql"
            else "UPDATE shops SET is_trial = 0 WHERE is_trial IS NULL",
        ),
        (
            "shops",
            "SELECT EXISTS (SELECT 1 FROM shops WHERE access_status IS NULL)",
            "UPDATE shops SET access_status = 'active' WHERE access_status IS NULL",
        ),
        (
            "bills",
            "SELECT EXISTS (SELECT 1 FROM bills WHERE payment_method IS NULL)",
            "UPDATE bills SET payment_method = 'cash' WHERE payment_method IS NULL",
        ),
        (
            "bills",
            "SELECT EXISTS (SELECT 1 FROM bills WHERE card_commission_rate IS NULL)",
            "UPDATE bills SET card_commission_rate = 0.0 "
            "WHERE card_commission_rate IS NULL",
        ),
        (
            "bills",
            "SELECT EXISTS (SELECT 1 FROM bills WHERE card_commission_amount IS NULL)",
            "UPDATE bills SET card_commission_rate = 0.0, "
            "card_commission_amount = 0.0 "
            "WHERE card_commission_amount IS NULL",
        ),
        (
            "bills",
            "SELECT EXISTS (SELECT 1 FROM bills WHERE is_exchange IS NULL)",
            "UPDATE bills SET is_exchange = FALSE WHERE is_exchange IS NULL"
            if target_engine.dialect.name == "postgresql"
            else "UPDATE bills SET is_exchange = 0 WHERE is_exchange IS NULL",
        ),
        (
            "bills",
            "SELECT EXISTS (SELECT 1 FROM bills WHERE return_credit_amount IS NULL)",
            "UPDATE bills SET return_credit_amount = 0.0 "
            "WHERE return_credit_amount IS NULL",
        ),
        (
            "bills",
            "SELECT EXISTS (SELECT 1 FROM bills WHERE new_items_total IS NULL OR "
            f"({non_exchange_condition} AND new_items_total = 0.0 AND grand_total != 0.0))",
            "UPDATE bills SET new_items_total = grand_total "
            "WHERE new_items_total IS NULL OR "
            f"({non_exchange_condition} AND new_items_total = 0.0 AND grand_total != 0.0)",
        ),
    )
    for table_name, condition, statement in backfills:
        if allowed_tables is not None and table_name not in allowed_tables:
            continue
        if inspect(target_engine).has_table(table_name) and _execute_autocommit_with_retry(
            target_engine,
            condition,
            fetch_scalar=True,
        ):
            _execute_autocommit_with_retry(target_engine, statement)

    if (allowed_tables is None or "shops" in allowed_tables) and inspect(
        target_engine
    ).has_table("shops"):
        newly_added_seq = ("shops", "next_bill_seq") in added_columns
        if newly_added_seq:
            needs_seq_backfill = bool(
                _execute_autocommit_with_retry(
                    target_engine,
                    "SELECT EXISTS (SELECT 1 FROM shops)",
                    fetch_scalar=True,
                )
            )
        else:
            needs_seq_backfill = bool(
                _execute_autocommit_with_retry(
                    target_engine,
                    "SELECT EXISTS (SELECT 1 FROM shops "
                    "WHERE next_bill_seq IS NULL OR next_bill_seq < 10001)",
                    fetch_scalar=True,
                )
            )
        if needs_seq_backfill:
            where_clause = (
                ""
                if newly_added_seq
                else " WHERE shops.next_bill_seq IS NULL OR shops.next_bill_seq < 10001"
            )
            if inspect(target_engine).has_table("bills"):
                if target_engine.dialect.name == "postgresql":
                    seq_backfill_sql = (
                        "UPDATE shops SET next_bill_seq = GREATEST("
                        "COALESCE(("
                        "SELECT MAX(CAST(SUBSTRING(bills.bill_number FROM 6) AS BIGINT)) + 1 "
                        "FROM bills "
                        "WHERE bills.shop_id = shops.id "
                        "AND UPPER(bills.bill_number) ~ '^BILL-[0-9]{1,18}$'"
                        "), 10001), 10001)"
                        f"{where_clause}"
                    )
                else:
                    seq_backfill_sql = (
                        "UPDATE shops SET next_bill_seq = MAX("
                        "COALESCE(("
                        "SELECT MAX(CAST(SUBSTR(bills.bill_number, 6) AS INTEGER)) + 1 "
                        "FROM bills "
                        "WHERE bills.shop_id = shops.id "
                        "AND LENGTH(bills.bill_number) BETWEEN 6 AND 23 "
                        "AND UPPER(bills.bill_number) GLOB 'BILL-[0-9]*' "
                        "AND SUBSTR(bills.bill_number, 6) NOT GLOB '*[^0-9]*'"
                        "), 10001), 10001)"
                        f"{where_clause}"
                    )
            else:
                seq_backfill_sql = (
                    f"UPDATE shops SET next_bill_seq = 10001{where_clause}"
                )
            _execute_autocommit_with_retry(target_engine, seq_backfill_sql)


def _remove_redundant_single_column_indexes(target_engine) -> None:
    inspector = inspect(target_engine)
    for table_name in inspector.get_table_names():
        indexes = inspector.get_indexes(table_name)
        unique_constraints = inspector.get_unique_constraints(table_name)
        primary_key_columns = set(
            inspector.get_pk_constraint(table_name).get("constrained_columns") or ()
        )
        composite_leading_columns = {
            columns[0]
            for columns in (
                [index.get("column_names") or () for index in indexes]
                + [constraint.get("column_names") or () for constraint in unique_constraints]
            )
            if len(columns) > 1
        }

        for index in indexes:
            columns = index.get("column_names") or ()
            if (
                index.get("unique")
                or len(columns) != 1
                or columns[0] not in primary_key_columns | composite_leading_columns
            ):
                continue
            index_name = index.get("name")
            if index_name:
                _execute_autocommit_with_retry(
                    target_engine,
                    f'DROP INDEX IF EXISTS "{index_name}"',
                )


def _ensure_case_insensitive_stock_code_index(target_engine) -> None:
    """Create a unique (shop_id, LOWER(code)) index only when no duplicates exist."""
    inspector = inspect(target_engine)
    if not inspector.has_table("stock_items"):
        return

    if target_engine.dialect.name == "postgresql":
        index_exists = _execute_autocommit_with_retry(
            target_engine,
            """
            SELECT EXISTS (
                SELECT 1 FROM pg_indexes
                WHERE schemaname = current_schema()
                  AND tablename = 'stock_items'
                  AND indexname = :index_name
            )
            """,
            {"index_name": STOCK_CODE_LOWER_UNIQUE_INDEX_NAME},
            fetch_scalar=True,
        )
    elif target_engine.dialect.name == "sqlite":
        index_exists = _execute_autocommit_with_retry(
            target_engine,
            """
            SELECT EXISTS (
                SELECT 1 FROM sqlite_master
                WHERE type = 'index'
                  AND tbl_name = 'stock_items'
                  AND name = :index_name
            )
            """,
            {"index_name": STOCK_CODE_LOWER_UNIQUE_INDEX_NAME},
            fetch_scalar=True,
        )
    else:
        return

    if index_exists:
        return

    has_duplicates = _execute_autocommit_with_retry(
        target_engine,
        STOCK_CODE_LOWER_DUPLICATE_CHECK_SQL,
        fetch_scalar=True,
    )
    if has_duplicates:
        logger.warning(
            "Skipping creation of %s because existing case-insensitive duplicate "
            "item codes were found within a shop.",
            STOCK_CODE_LOWER_UNIQUE_INDEX_NAME,
        )
        return

    _execute_autocommit_with_retry(target_engine, STOCK_CODE_LOWER_INDEX_DDL)


def run_safe_migrations(target_engine) -> None:
    """Create missing tables and safely upgrade legacy single-shop data."""
    from models import Base

    if target_engine.dialect.name == "postgresql":
        with target_engine.connect().execution_options(
            isolation_level="AUTOCOMMIT"
        ) as connection:
            Base.metadata.create_all(bind=connection)
    else:
        Base.metadata.create_all(bind=target_engine)

    if target_engine.dialect.name == "postgresql":
        _migrate_postgresql(target_engine)
    elif target_engine.dialect.name == "sqlite":
        _migrate_sqlite(target_engine)

    # Ensure additive columns and backfills complete BEFORE creating indexes that reference them.
    run_safe_column_migrations(target_engine)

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
        (
            "bills",
            "ix_bills_original_bill_id",
            "original_bill_id",
        ),
        (
            "bill_return_items",
            "ix_bill_return_items_shop_id_original_bill_id",
            "shop_id, original_bill_id",
        ),
    ):
        fresh_inspector = inspect(target_engine)
        if not fresh_inspector.has_table(table_name):
            continue
        existing_indexes = {
            index["name"] for index in fresh_inspector.get_indexes(table_name)
        }
        if index_name not in existing_indexes:
            _execute_autocommit_with_retry(
                target_engine,
                f'CREATE INDEX IF NOT EXISTS "{index_name}" '
                f'ON "{table_name}" ({columns})',
            )

    _remove_redundant_single_column_indexes(target_engine)
    _ensure_case_insensitive_stock_code_index(target_engine)

    from models import DEFAULT_CATEGORIES

    for name, code_prefix in DEFAULT_CATEGORIES:
        missing_default = _execute_autocommit_with_retry(
            target_engine,
            DEFAULT_CATEGORY_MISSING_SQL,
            {"chk_name": name, "chk_prefix": code_prefix},
            fetch_scalar=True,
        )
        if not missing_default:
            continue

        created_at = datetime.now(timezone.utc).isoformat()
        _execute_autocommit_with_retry(
            target_engine,
            DEFAULT_CATEGORY_SEED_SQL,
            {
                "ins_name": name,
                "ins_prefix": code_prefix,
                "chk_name": name,
                "chk_prefix": code_prefix,
                "is_default": True,
                "created_at": created_at,
            },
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
