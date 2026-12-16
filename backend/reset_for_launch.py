import argparse

from sqlalchemy.orm import Session

from database import Base, DATABASE_URL, create_db_engine
from models import AppSetting, Bill, BillItem, StockItem


CONFIRMATION_PHRASE = "RESET STORE DATA"


def reset_database(database_url: str = DATABASE_URL) -> tuple[int, int]:
    engine = create_db_engine(database_url)
    try:
        Base.metadata.create_all(bind=engine)
        with Session(engine) as db:
            bill_items_deleted = db.query(BillItem).delete(synchronize_session=False)
            bills_deleted = db.query(Bill).delete(synchronize_session=False)
            stock_items_deleted = db.query(StockItem).delete(synchronize_session=False)
            seed_marker = db.query(AppSetting).filter_by(
                key="initial_sample_seed_complete"
            ).first()
            if seed_marker is None:
                db.add(
                    AppSetting(
                        key="initial_sample_seed_complete",
                        value="true",
                    )
                )
            db.commit()
            return bills_deleted + bill_items_deleted, stock_items_deleted
    finally:
        engine.dispose()


def main():
    parser = argparse.ArgumentParser(
        description="Remove all bills and stock items while preserving worker records."
    )
    parser.add_argument(
        "--database-url",
        default=DATABASE_URL,
        help="SQLAlchemy database URL (defaults to DATABASE_URL env var or backend/store.db).",
    )
    parser.add_argument(
        "--confirm",
        action="store_true",
        help="Required confirmation before permanently deleting bills and stock.",
    )
    args = parser.parse_args()
    if not args.confirm:
        parser.error("Pass --confirm to permanently delete bills and stock.")

    print(
        "WARNING: This will permanently delete ALL bills, bill items, and stock items."
    )
    try:
        typed = input(f'Type "{CONFIRMATION_PHRASE}" to continue: ').strip()
    except (EOFError, KeyboardInterrupt):
        print("\nAborted: no data was deleted.")
        raise SystemExit(1)

    if typed != CONFIRMATION_PHRASE:
        print("Confirmation phrase did not match. Aborted without deleting any data.")
        raise SystemExit(1)

    bills_deleted, stock_deleted = reset_database(args.database_url)
    print(
        f"Launch reset complete: deleted {bills_deleted} bill/bill-item records "
        f"and {stock_deleted} stock items. Worker records were preserved."
    )


if __name__ == "__main__":
    main()
