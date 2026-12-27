import json
import math
import os
import re
from contextlib import asynccontextmanager
from datetime import date, datetime, time as datetime_time, timedelta, timezone
from pathlib import Path
from typing import List

from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response, status
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import ValidationError
from sqlalchemy import func, or_, select, text
from sqlalchemy.exc import IntegrityError, OperationalError, SQLAlchemyError
from sqlalchemy.orm import Session, selectinload

from auth import (
    create_access_token,
    get_current_shop,
    hash_password,
    require_host,
    verify_password,
)
from database import (
    Base,
    engine,
    get_database_type,
    get_db,
    run_safe_migrations,
)
from models import (
    DEFAULT_CATEGORIES,
    Bill,
    BillItem,
    BillReturnItem,
    ShopAccount,
    ShopCategory,
    StockItem,
    Worker,
    YearlyReport,
)
from schemas import (
    AuthResponse,
    BackupRestoreRequest,
    BackupRestoreResponse,
    BillCreate,
    BillItemResponse,
    BillResponse,
    BillReturnItemResponse,
    BillUpdate,
    CategoryCreate,
    CategoryResponse,
    ExchangeBillCreate,
    HostOverviewResponse,
    HostStorageResponse,
    HostShopSummary,
    RestockRequest,
    ReturnLookupItem,
    ReturnLookupResponse,
    ShopLoginRequest,
    ShopRegisterRequest,
    ShopSettingsUpdate,
    ShopUserResponse,
    StockCreate,
    StockResponse,
    StockUpdate,
    WorkerCreate,
    WorkerResponse,
    WorkerUpdate,
    normalize_item_code,
)


HOST_ADMIN_PASSWORD = os.getenv("HOST_ADMIN_PASSWORD")
MAX_BACKUP_BYTES = 10 * 1024 * 1024
NEON_FREE_QUOTA_BYTES = 1024 * 1024 * 1024
SRI_LANKA_TZ = timezone(timedelta(hours=5, minutes=30))
RETURN_WINDOW_DAYS = 10
POSTGRES_TABLE_STORAGE_QUERY = """
    SELECT relname AS table_name,
           pg_total_relation_size(relid)::BIGINT AS size_bytes,
           n_dead_tup::BIGINT AS dead_tuples
    FROM pg_stat_user_tables
    WHERE schemaname = current_schema()
"""


def ensure_host_account() -> None:
    if not HOST_ADMIN_PASSWORD or not HOST_ADMIN_PASSWORD.strip():
        raise RuntimeError(
            "HOST_ADMIN_PASSWORD must be configured before the host account can be initialized."
        )
    if len(HOST_ADMIN_PASSWORD.encode("utf-8")) > 72:
        raise RuntimeError("HOST_ADMIN_PASSWORD must not exceed bcrypt's 72-byte limit.")

    db = next(get_db())
    try:
        host_account = (
            db.query(ShopAccount)
            .filter(ShopAccount.phone_number == "0768295010")
            .first()
        )
        is_new = host_account is None
        if host_account is None:
            host_account = ShopAccount(
                shop_name="Salty Hosting Admin",
                owner_name="Charith Madhushanka",
                phone_number="0768295010",
                password_hash=hash_password(HOST_ADMIN_PASSWORD),
                role="host",
                is_active=True,
            )
            db.add(host_account)

        def configure_account(account: ShopAccount) -> None:
            account.shop_name = "Salty Hosting Admin"
            account.owner_name = "Charith Madhushanka"
            account.role = "host"
            account.is_active = True
            if not verify_password(HOST_ADMIN_PASSWORD, account.password_hash):
                account.password_hash = hash_password(HOST_ADMIN_PASSWORD)

        if not is_new:
            configure_account(host_account)
        try:
            if is_new:
                db.flush()
                add_default_categories(db, host_account.id)
            db.commit()
        except IntegrityError:
            db.rollback()
            if not is_new:
                raise
            host_account = (
                db.query(ShopAccount)
                .filter(ShopAccount.phone_number == "0768295010")
                .first()
            )
            if host_account is None:
                raise
            configure_account(host_account)
            db.commit()
    finally:
        db.close()


def initialize_database():
    run_safe_migrations(engine)
    ensure_host_account()


def add_default_categories(db: Session, shop_id: int) -> None:
    created_at = datetime.now(timezone.utc).isoformat()
    db.add_all(
        ShopCategory(
            shop_id=shop_id,
            name=name,
            code_prefix=code_prefix,
            is_default=True,
            created_at=created_at,
        )
        for name, code_prefix in DEFAULT_CATEGORIES
    )


@asynccontextmanager
async def lifespan(_app: FastAPI):
    initialize_database()
    yield


app = FastAPI(title="Salty Retail API", lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=500)


@app.exception_handler(RequestValidationError)
async def validation_error_handler(_request: Request, exc: RequestValidationError):
    errors = exc.errors()
    for error in errors:
        value = error.get("input")
        if isinstance(value, float) and not math.isfinite(value):
            error["input"] = repr(value)
        context = error.get("ctx")
        if isinstance(context, dict) and isinstance(context.get("error"), Exception):
            context["error"] = str(context["error"])
    return JSONResponse(status_code=422, content={"detail": errors})


configured_origins = os.getenv(
    "ALLOWED_ORIGINS",
    "http://localhost:5173,http://127.0.0.1:5173",
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[origin.strip() for origin in configured_origins.split(",") if origin.strip()],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def disable_api_caching(request: Request, call_next):
    response = await call_next(request)
    if request.url.path == "/api" or request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate"
        response.headers["Pragma"] = "no-cache"
    return response


def build_health_payload(db: Session) -> dict:
    for attempt in range(2):
        try:
            db.execute(text("SELECT 1"))
            break
        except OperationalError as error:
            db.rollback()
            if attempt == 1:
                raise HTTPException(
                    status_code=503,
                    detail="Database is unavailable.",
                ) from error
        except SQLAlchemyError as error:
            raise HTTPException(
                status_code=503,
                detail="Database is unavailable.",
            ) from error
    return {
        "status": "ok",
        "database": "postgresql" if engine.dialect.name == "postgresql" else "sqlite",
    }


@app.get("/health")
def health_check(db: Session = Depends(get_db)):
    try:
        db.execute(text("SELECT 1"))
    except SQLAlchemyError as error:
        raise HTTPException(status_code=503, detail="Database is unavailable.") from error
    return {"status": "ok"}


@app.get("/api/health")
def api_health_check(db: Session = Depends(get_db)):
    return build_health_payload(db)


@app.post("/api/auth/register", response_model=AuthResponse, status_code=status.HTTP_201_CREATED)
def register_shop(payload: ShopRegisterRequest, db: Session = Depends(get_db)):
    shop_name = payload.shop_name.strip()
    owner_name = payload.owner_name.strip()
    phone_number = payload.phone_number.strip()
    if not shop_name or not owner_name or not phone_number or not payload.password.strip():
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Shop name, owner name, phone number, and password are required.",
        )
    if len(payload.password.encode("utf-8")) > 72:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Password must not exceed bcrypt's 72-byte limit.",
        )

    existing = (
        db.query(ShopAccount)
        .filter(ShopAccount.phone_number == phone_number)
        .first()
    )
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Phone number is already registered",
        )

    shop = ShopAccount(
        shop_name=shop_name,
        owner_name=owner_name,
        phone_number=phone_number,
        password_hash=hash_password(payload.password),
        role="owner",
        is_active=True,
    )
    db.add(shop)
    try:
        db.flush()
        add_default_categories(db, shop.id)
        db.commit()
        db.refresh(shop)
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Phone number is already registered",
        )
    return AuthResponse(
        access_token=create_access_token(shop),
        user=ShopUserResponse.model_validate(shop),
    )


@app.post("/api/auth/login", response_model=AuthResponse)
def login_shop(payload: ShopLoginRequest, db: Session = Depends(get_db)):
    phone_number = payload.phone_number.strip()
    shop = (
        db.query(ShopAccount)
        .filter(ShopAccount.phone_number == phone_number)
        .first()
    )
    if shop is None or not verify_password(payload.password, shop.password_hash):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid phone number or password.",
        )
    if not shop.is_active:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This shop account is inactive.",
        )
    return AuthResponse(
        access_token=create_access_token(shop),
        user=ShopUserResponse.model_validate(shop),
    )


@app.get("/api/auth/me", response_model=ShopUserResponse)
def get_me(current_shop: ShopAccount = Depends(get_current_shop)):
    return current_shop


@app.get("/api/categories", response_model=List[CategoryResponse])
def list_categories(
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    return (
        db.query(ShopCategory)
        .filter(ShopCategory.shop_id == current_shop.id)
        .order_by(ShopCategory.is_default.desc(), ShopCategory.name.asc())
        .all()
    )


@app.post(
    "/api/categories",
    response_model=CategoryResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_category(
    payload: CategoryCreate,
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    name = payload.name.strip()
    duplicate_name = (
        db.query(ShopCategory)
        .filter(
            ShopCategory.shop_id == current_shop.id,
            func.lower(ShopCategory.name) == name.lower(),
        )
        .first()
    )
    if duplicate_name:
        raise HTTPException(
            status_code=400,
            detail="A category with this name already exists in your shop.",
        )
    duplicate_prefix = (
        db.query(ShopCategory)
        .filter(
            ShopCategory.shop_id == current_shop.id,
            func.lower(ShopCategory.code_prefix) == payload.code_prefix,
        )
        .first()
    )
    if duplicate_prefix:
        raise HTTPException(
            status_code=400,
            detail="This 2-letter code initial is already used in your shop.",
        )

    category = ShopCategory(
        shop_id=current_shop.id,
        name=name,
        code_prefix=payload.code_prefix,
        is_default=False,
        created_at=datetime.now(timezone.utc).isoformat(),
    )
    db.add(category)
    try:
        db.commit()
        db.refresh(category)
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=400,
            detail="A category with this name or code initial already exists in your shop.",
        )
    return category


@app.patch("/api/shop/settings", response_model=ShopUserResponse)
def update_shop_settings(
    payload: ShopSettingsUpdate,
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    current_shop.card_commission_rate = payload.card_commission_rate
    db.commit()
    db.refresh(current_shop)
    return ShopUserResponse.model_validate(current_shop)


@app.get("/api/host/overview", response_model=HostOverviewResponse)
def get_host_overview(
    _host: ShopAccount = Depends(require_host),
    db: Session = Depends(get_db),
):
    owner_shops = (
        db.query(ShopAccount)
        .filter(ShopAccount.role == "owner")
        .order_by(ShopAccount.created_at.desc(), ShopAccount.id.desc())
        .all()
    )
    stock_counts = dict(
        db.query(StockItem.shop_id, func.count(StockItem.id))
        .filter(StockItem.shop_id.in_([shop.id for shop in owner_shops]))
        .group_by(StockItem.shop_id)
        .all()
    )
    worker_counts = dict(
        db.query(Worker.shop_id, func.count(Worker.id))
        .filter(Worker.shop_id.in_([shop.id for shop in owner_shops]))
        .group_by(Worker.shop_id)
        .all()
    )
    bill_counts = dict(
        db.query(Bill.shop_id, func.count(Bill.id))
        .filter(Bill.shop_id.in_([shop.id for shop in owner_shops]))
        .group_by(Bill.shop_id)
        .all()
    )
    summaries = [
        HostShopSummary(
            id=shop.id,
            shop_name=shop.shop_name,
            owner_name=shop.owner_name,
            phone_number=shop.phone_number,
            created_at=shop.created_at,
            stock_count=int(stock_counts.get(shop.id, 0)),
            worker_count=int(worker_counts.get(shop.id, 0)),
            bill_count=int(bill_counts.get(shop.id, 0)),
        )
        for shop in owner_shops
    ]
    return HostOverviewResponse(
        total_shops=len(owner_shops),
        total_stock_items=sum(stock_counts.values()),
        total_bills=sum(bill_counts.values()),
        shops=summaries,
    )


@app.get("/api/host/storage", response_model=HostStorageResponse)
def get_host_storage(
    _host: ShopAccount = Depends(require_host),
    db: Session = Depends(get_db),
):
    database_name = engine.dialect.name
    if database_name == "postgresql":
        database_size = int(
            db.execute(text("SELECT pg_database_size(current_database())")).scalar_one()
        )
        table_storage = {
            row["table_name"]: {
                "size_bytes": int(row["size_bytes"]),
                "dead_tuples": int(row["dead_tuples"]),
            }
            for row in db.execute(text(POSTGRES_TABLE_STORAGE_QUERY)).mappings()
        }
    elif database_name == "sqlite":
        database_list = db.execute(text("PRAGMA database_list")).first()
        database_path = database_list[2] if database_list else ""
        database_size = os.path.getsize(database_path) if database_path else 0
        table_storage = {}
    else:
        raise HTTPException(status_code=503, detail="Storage monitoring is unsupported for this database.")

    tables = []
    for table in Base.metadata.sorted_tables:
        row_count = int(db.execute(select(func.count()).select_from(table)).scalar_one())
        storage = table_storage.get(table.name, {})
        tables.append(
            {
                "table_name": table.name,
                "row_count": row_count,
                "size_bytes": storage.get("size_bytes"),
                "dead_tuples": storage.get("dead_tuples", 0),
            }
        )

    return HostStorageResponse(
        database="postgresql" if database_name == "postgresql" else "sqlite",
        database_size_bytes=database_size,
        database_size_mb=round(database_size / (1024 * 1024), 2),
        quota_bytes=NEON_FREE_QUOTA_BYTES,
        quota_percent=round(database_size / NEON_FREE_QUOTA_BYTES * 100, 2),
        tables=tables,
    )


@app.delete("/api/host/shops/{shop_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_shop_as_host(
    shop_id: int,
    current_shop: ShopAccount = Depends(require_host),
    db: Session = Depends(get_db),
):
    shop = db.query(ShopAccount).filter(ShopAccount.id == shop_id).first()
    if shop is None:
        raise HTTPException(status_code=404, detail="Shop account not found.")
    if shop.role == "host" or shop.id == current_shop.id:
        raise HTTPException(status_code=400, detail="Host accounts cannot be deleted.")

    try:
        bill_ids = [
            bill_id
            for (bill_id,) in db.query(Bill.id).filter(Bill.shop_id == shop.id).all()
        ]
        if bill_ids:
            db.query(BillItem).filter(BillItem.bill_id.in_(bill_ids)).delete(
                synchronize_session=False
            )
        db.query(BillReturnItem).filter(BillReturnItem.shop_id == shop.id).delete(
            synchronize_session=False
        )
        db.query(Bill).filter(Bill.shop_id == shop.id).delete(
            synchronize_session=False
        )
        db.query(YearlyReport).filter(YearlyReport.shop_id == shop.id).delete(
            synchronize_session=False
        )
        db.query(StockItem).filter(StockItem.shop_id == shop.id).delete(
            synchronize_session=False
        )
        db.query(Worker).filter(Worker.shop_id == shop.id).delete(
            synchronize_session=False
        )
        db.query(ShopCategory).filter(ShopCategory.shop_id == shop.id).delete(
            synchronize_session=False
        )
        db.delete(shop)
        db.commit()
    except Exception:
        db.rollback()
        raise
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def next_item_code(db: Session, shop_id: int, category: str) -> str:
    category_row = (
        db.query(ShopCategory)
        .filter(
            ShopCategory.shop_id == shop_id,
            func.lower(ShopCategory.name) == category.strip().lower(),
        )
        .first()
    )
    if category_row is None:
        raise HTTPException(status_code=400, detail="Unknown stock category.")
    prefix = category_row.code_prefix.strip().lower()
    pattern = re.compile(rf"^{re.escape(prefix)}(\d+)$", re.IGNORECASE)
    highest = 0
    codes = (
        db.query(StockItem.code)
        .filter(
            StockItem.shop_id == shop_id,
            func.lower(StockItem.code).like(f"{prefix}%"),
        )
        .all()
    )
    for (code,) in codes:
        match = pattern.match(normalize_item_code(code))
        if match:
            highest = max(highest, int(match.group(1)))
    if highest >= 999:
        raise HTTPException(
            status_code=409,
            detail=f"No item codes remain for the {category_row.name} category.",
        )
    return normalize_item_code(f"{prefix}{highest + 1:03d}")


def calculate_bill_days_ago(created_at_str: str) -> int:
    normalized = (
        created_at_str[:-1] + "+00:00"
        if created_at_str.endswith("Z")
        else created_at_str
    )
    bill_dt = datetime.fromisoformat(normalized)
    if bill_dt.tzinfo is None:
        bill_dt = bill_dt.replace(tzinfo=timezone.utc)
    bill_dt_sl = bill_dt.astimezone(SRI_LANKA_TZ)
    now_sl = datetime.now(SRI_LANKA_TZ)
    return (now_sl.date() - bill_dt_sl.date()).days


def parse_bill_number_digits(raw_input: str) -> str:
    cleaned = raw_input.strip()
    if cleaned.upper().startswith("BILL-"):
        cleaned = cleaned[5:].strip()
    if not cleaned or not re.fullmatch(r"\d+", cleaned):
        raise HTTPException(
            status_code=400,
            detail="Enter a valid numeric bill ID (digits only, e.g., 1010).",
        )
    return cleaned


def compute_original_bill_return_state(
    db: Session, shop_id: int, original_bill: Bill
) -> list[dict]:
    existing_returns = (
        db.query(
            BillReturnItem.original_bill_item_id,
            BillReturnItem.item_code,
            BillReturnItem.quantity,
        )
        .filter(
            BillReturnItem.shop_id == shop_id,
            BillReturnItem.original_bill_id == original_bill.id,
        )
        .all()
    )
    returned_by_item_id: dict[int, int] = {}
    legacy_returned_by_code: dict[str, int] = {}
    for orig_item_id, item_code, qty in existing_returns:
        if orig_item_id is not None:
            returned_by_item_id[orig_item_id] = (
                returned_by_item_id.get(orig_item_id, 0) + qty
            )
        else:
            norm = normalize_item_code(item_code)
            legacy_returned_by_code[norm] = legacy_returned_by_code.get(norm, 0) + qty

    state = []
    for item in original_bill.items:
        norm_code = normalize_item_code(item.item_code)
        already = min(item.quantity, returned_by_item_id.get(item.id, 0))
        remaining = item.quantity - already
        if remaining > 0 and legacy_returned_by_code.get(norm_code, 0) > 0:
            consume = min(remaining, legacy_returned_by_code[norm_code])
            already += consume
            remaining -= consume
            legacy_returned_by_code[norm_code] -= consume
        state.append(
            {
                "bill_item": item,
                "norm_code": norm_code,
                "sold_qty": item.quantity,
                "already_returned_qty": already,
                "remaining_qty": remaining,
            }
        )
    return state


def enrich_bill_return_items(
    db: Session, shop_id: int, bills: List[Bill]
) -> dict[int, dict[str, object]]:
    """Batch-load original category and worker info for returned items (shop-scoped)."""
    all_returns = [
        ret for bill in bills for ret in (bill.returned_items or [])
    ]
    if not all_returns:
        return {}

    snap_cat_by_id: dict[int, str | None] = {}
    snap_worker_id_by_id: dict[int, int | None] = {}
    snap_worker_name_by_id: dict[int, str | None] = {}
    needs_orig_lookup: list[BillReturnItem] = []

    for ret in all_returns:
        s_cat = (
            ret.category.strip()
            if ret.category and ret.category.strip()
            else None
        )
        s_wid = ret.original_worker_id
        s_wname = (
            ret.original_worker_name.strip()
            if ret.original_worker_name and ret.original_worker_name.strip()
            else None
        )
        snap_cat_by_id[ret.id] = s_cat
        snap_worker_id_by_id[ret.id] = s_wid
        snap_worker_name_by_id[ret.id] = s_wname
        if s_cat is None or s_wid is None or s_wname is None:
            needs_orig_lookup.append(ret)

    # 1. Batch-load matching original BillItem rows scoped to shop_id only when snapshots are missing
    orig_item_ids = {
        ret.original_bill_item_id
        for ret in needs_orig_lookup
        if ret.original_bill_item_id is not None
    }
    orig_bill_ids = {
        ret.original_bill_id
        for ret in needs_orig_lookup
        if ret.original_bill_id is not None
    }
    orig_by_id: dict[int, BillItem] = {}
    orig_by_bill_and_code: dict[tuple[int, str], BillItem] = {}
    if orig_item_ids or orig_bill_ids:
        filters = []
        if orig_item_ids:
            filters.append(BillItem.id.in_(orig_item_ids))
        if orig_bill_ids:
            filters.append(BillItem.bill_id.in_(orig_bill_ids))
        matched_orig_items = (
            db.query(BillItem)
            .join(Bill, Bill.id == BillItem.bill_id)
            .filter(Bill.shop_id == shop_id, or_(*filters))
            .order_by(BillItem.id)
            .all()
        )
        for item in matched_orig_items:
            orig_by_id[item.id] = item
            key = (item.bill_id, normalize_item_code(item.item_code))
            orig_by_bill_and_code.setdefault(key, item)

    # Resolve original BillItem per return row and collect stock fallback keys
    resolved_orig: dict[int, BillItem | None] = {}
    fallback_stock_ids: set[int] = set()
    fallback_stock_codes: set[str] = set()
    for ret in all_returns:
        norm_code = normalize_item_code(ret.item_code)
        orig_item: BillItem | None = None
        if (
            snap_cat_by_id[ret.id] is None
            or snap_worker_id_by_id[ret.id] is None
            or snap_worker_name_by_id[ret.id] is None
        ):
            orig_item = (
                orig_by_id.get(ret.original_bill_item_id)
                if ret.original_bill_item_id is not None
                else None
            )
            if (
                orig_item is not None
                and ret.original_bill_id is not None
                and orig_item.bill_id != ret.original_bill_id
            ):
                orig_item = None
            if orig_item is None and ret.original_bill_id is not None:
                orig_item = orig_by_bill_and_code.get((ret.original_bill_id, norm_code))
        resolved_orig[ret.id] = orig_item
        if snap_cat_by_id[ret.id] is None and not (
            orig_item and orig_item.category and orig_item.category.strip()
        ):
            if ret.stock_item_id is not None:
                fallback_stock_ids.add(ret.stock_item_id)
            if norm_code:
                fallback_stock_codes.add(norm_code.lower())

    # 2. Batch-load StockItem rows (shop-scoped) only if any category is still missing
    stock_by_id: dict[int, StockItem] = {}
    stock_by_code: dict[str, StockItem] = {}
    if fallback_stock_ids or fallback_stock_codes:
        stock_filters = []
        if fallback_stock_ids:
            stock_filters.append(StockItem.id.in_(fallback_stock_ids))
        if fallback_stock_codes:
            stock_filters.append(func.lower(StockItem.code).in_(fallback_stock_codes))
        matched_stock = (
            db.query(StockItem)
            .filter(StockItem.shop_id == shop_id, or_(*stock_filters))
            .all()
        )
        for item in matched_stock:
            stock_by_id[item.id] = item
            stock_by_code.setdefault(normalize_item_code(item.code), item)

    # 3. Batch-load ShopCategory rows (shop-scoped) for 2-letter prefix fallback
    need_prefix_fallback = False
    for ret in all_returns:
        if snap_cat_by_id[ret.id] is not None:
            continue
        norm_code = normalize_item_code(ret.item_code)
        orig_item = resolved_orig.get(ret.id)
        stock_item = (
            stock_by_id.get(ret.stock_item_id)
            if ret.stock_item_id is not None
            else None
        ) or stock_by_code.get(norm_code)
        has_cat = bool(
            (orig_item and orig_item.category and orig_item.category.strip())
            or (stock_item and stock_item.category and stock_item.category.strip())
        )
        if not has_cat:
            need_prefix_fallback = True
            break

    category_by_prefix: dict[str, str] = {}
    if need_prefix_fallback:
        for cat in (
            db.query(ShopCategory)
            .filter(ShopCategory.shop_id == shop_id)
            .all()
        ):
            prefix = (cat.code_prefix or "").strip().lower()
            if prefix:
                category_by_prefix[prefix] = cat.name

    enrichment: dict[int, dict[str, object]] = {}
    for ret in all_returns:
        norm_code = normalize_item_code(ret.item_code)
        orig_item = resolved_orig.get(ret.id)
        snap_cat = snap_cat_by_id[ret.id]
        if snap_cat is not None:
            final_category = snap_cat
        else:
            stock_item = (
                stock_by_id.get(ret.stock_item_id)
                if ret.stock_item_id is not None
                else None
            ) or stock_by_code.get(norm_code)
            orig_cat = (
                orig_item.category.strip()
                if orig_item and orig_item.category and orig_item.category.strip()
                else None
            )
            stock_cat = (
                stock_item.category.strip()
                if stock_item and stock_item.category and stock_item.category.strip()
                else None
            )
            prefix_cat = (
                category_by_prefix.get(norm_code[:2].lower())
                if len(norm_code) >= 2
                else None
            )
            final_category = orig_cat or stock_cat or prefix_cat or "Uncategorized"

        snap_wid = snap_worker_id_by_id[ret.id]
        if snap_wid is not None:
            final_worker_id = snap_wid
        else:
            final_worker_id = (
                orig_item.worker_id
                if orig_item and orig_item.worker_id is not None
                else None
            )

        snap_wname = snap_worker_name_by_id[ret.id]
        if snap_wname is not None:
            final_worker_name = snap_wname
        else:
            final_worker_name = (
                orig_item.worker_name.strip()
                if orig_item and orig_item.worker_name and orig_item.worker_name.strip()
                else "Unassigned"
            )

        enrichment[ret.id] = {
            "category": final_category,
            "original_worker_id": final_worker_id,
            "original_worker_name": final_worker_name,
        }
    return enrichment


def serialize_bill(
    bill: Bill,
    return_enrichment: dict[int, dict[str, object]] | None = None,
) -> BillResponse:
    enrichment = return_enrichment or {}
    return BillResponse(
        id=bill.id,
        bill_number=bill.bill_number,
        customer_name=bill.customer_name,
        customer_phone=bill.customer_phone,
        payment_method=bill.payment_method,
        card_commission_rate=bill.card_commission_rate,
        card_commission_amount=bill.card_commission_amount,
        created_at=bill.created_at,
        grand_total=bill.grand_total,
        is_exchange=bool(bill.is_exchange),
        original_bill_id=bill.original_bill_id,
        original_bill_number=bill.original_bill_number,
        return_credit_amount=float(bill.return_credit_amount or 0.0),
        new_items_total=float(bill.new_items_total or 0.0),
        items=[
            BillItemResponse(
                id=item.id,
                stock_item_id=item.stock_item_id,
                item_code=item.item_code,
                item_name=item.item_name,
                category=item.category,
                quantity=item.quantity,
                buying_price=item.buying_price,
                selling_price=item.selling_price,
                worker_id=item.worker_id,
                worker_name=item.worker_name,
                row_total=round(item.quantity * item.selling_price, 2),
            )
            for item in bill.items
        ],
        returned_items=[
            BillReturnItemResponse(
                id=ret.id,
                item_code=ret.item_code,
                item_name=ret.item_name,
                quantity=ret.quantity,
                unit_price=ret.unit_price,
                buying_price=ret.buying_price,
                line_total=ret.line_total,
                original_bill_id=ret.original_bill_id,
                original_bill_item_id=ret.original_bill_item_id,
                category=enrichment.get(ret.id, {}).get("category"),
                original_worker_id=enrichment.get(ret.id, {}).get("original_worker_id"),
                original_worker_name=enrichment.get(ret.id, {}).get("original_worker_name"),
            )
            for ret in (bill.returned_items or [])
        ],
    )


def allocate_next_bill_number(db: Session, shop_id: int) -> str:
    shop = (
        db.query(ShopAccount)
        .populate_existing()
        .filter(ShopAccount.id == shop_id)
        .with_for_update()
        .first()
    )
    if shop is None:
        raise HTTPException(status_code=404, detail="Shop account not found.")
    seq = max(int(shop.next_bill_seq or 10001), 10001)
    shop.next_bill_seq = seq + 1
    return f"BILL-{seq}"


@app.get("/api/stock", response_model=List[StockResponse])
def list_stock(
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    return (
        db.query(StockItem)
        .filter(StockItem.shop_id == current_shop.id)
        .order_by(func.lower(StockItem.code))
        .all()
    )


@app.get("/api/stock/next-code/{category}")
def get_next_code(
    category: str,
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    return {"code": next_item_code(db, current_shop.id, category)}


@app.post("/api/stock", response_model=StockResponse, status_code=status.HTTP_201_CREATED)
def create_stock_item(
    payload: StockCreate,
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    category = (
        db.query(ShopCategory)
        .filter(
            ShopCategory.shop_id == current_shop.id,
            func.lower(ShopCategory.name) == payload.category.strip().lower(),
        )
        .first()
    )
    if category is None:
        raise HTTPException(status_code=400, detail="Unknown stock category.")
    name = payload.name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="Item name cannot be empty.")
    item_code = normalize_item_code(next_item_code(db, current_shop.id, category.name))
    duplicate_code = (
        db.query(StockItem.id)
        .filter(
            StockItem.shop_id == current_shop.id,
            func.lower(StockItem.code) == item_code,
        )
        .first()
    )
    if duplicate_code is not None:
        raise HTTPException(status_code=409, detail="Could not allocate a unique item code.")
    item = StockItem(
        shop_id=current_shop.id,
        code=item_code,
        category=category.name,
        name=name,
        buying_price=payload.buying_price,
        quantity=payload.quantity,
    )
    db.add(item)
    try:
        db.commit()
        db.refresh(item)
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail="Could not allocate a unique item code.")
    return item


@app.patch("/api/stock/{item_id}/restock", response_model=StockResponse)
def restock_item(
    item_id: int,
    payload: RestockRequest,
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    item = (
        db.query(StockItem)
        .filter(StockItem.id == item_id, StockItem.shop_id == current_shop.id)
        .first()
    )
    if item is None:
        raise HTTPException(status_code=404, detail="Stock item not found.")
    item.quantity += payload.quantity
    db.commit()
    db.refresh(item)
    return item


@app.patch("/api/stock/{item_id}", response_model=StockResponse)
def update_stock_item(
    item_id: int,
    payload: StockUpdate,
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    item = (
        db.query(StockItem)
        .filter(StockItem.id == item_id, StockItem.shop_id == current_shop.id)
        .first()
    )
    if item is None:
        raise HTTPException(status_code=404, detail="Stock item not found.")
    updates = payload.model_dump(exclude_unset=True)
    if "name" in updates:
        updates["name"] = updates["name"].strip()
        if not updates["name"]:
            raise HTTPException(status_code=422, detail="Item name cannot be empty.")
    for key, value in updates.items():
        setattr(item, key, value)
    db.commit()
    db.refresh(item)
    return item


@app.delete("/api/stock/{item_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_stock_item(
    item_id: int,
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    item = (
        db.query(StockItem)
        .filter(StockItem.id == item_id, StockItem.shop_id == current_shop.id)
        .first()
    )
    if item is None:
        raise HTTPException(status_code=404, detail="Stock item not found.")
    db.delete(item)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@app.get("/api/workers", response_model=List[WorkerResponse])
def list_workers(
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    return (
        db.query(Worker)
        .filter(Worker.shop_id == current_shop.id, Worker.is_active.is_(True))
        .order_by(Worker.id)
        .all()
    )


@app.post("/api/workers", response_model=WorkerResponse, status_code=status.HTTP_201_CREATED)
def create_worker(
    payload: WorkerCreate,
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    name = payload.name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="Worker name cannot be empty.")
    duplicate = (
        db.query(Worker)
        .filter(
            Worker.shop_id == current_shop.id,
            Worker.is_active.is_(True),
            func.lower(Worker.name) == name.lower(),
        )
        .first()
    )
    if duplicate:
        raise HTTPException(status_code=409, detail="An active worker with this name already exists.")
    worker = Worker(shop_id=current_shop.id, name=name, is_active=True)
    db.add(worker)
    db.commit()
    db.refresh(worker)
    return worker


@app.put("/api/workers/{worker_id}", response_model=WorkerResponse)
def update_worker(
    worker_id: int,
    payload: WorkerUpdate,
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    worker = (
        db.query(Worker)
        .filter(
            Worker.id == worker_id,
            Worker.shop_id == current_shop.id,
            Worker.is_active.is_(True),
        )
        .first()
    )
    if worker is None:
        raise HTTPException(status_code=404, detail="Active worker not found.")
    name = payload.name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="Worker name cannot be empty.")
    duplicate = (
        db.query(Worker)
        .filter(
            Worker.id != worker_id,
            Worker.shop_id == current_shop.id,
            Worker.is_active.is_(True),
            func.lower(Worker.name) == name.lower(),
        )
        .first()
    )
    if duplicate:
        raise HTTPException(status_code=409, detail="An active worker with this name already exists.")
    worker.name = name
    db.commit()
    db.refresh(worker)
    return worker


@app.delete("/api/workers/{worker_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_worker(
    worker_id: int,
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    worker = (
        db.query(Worker)
        .filter(
            Worker.id == worker_id,
            Worker.shop_id == current_shop.id,
            Worker.is_active.is_(True),
        )
        .first()
    )
    if worker is None:
        raise HTTPException(status_code=404, detail="Active worker not found.")
    worker.is_active = False
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@app.get("/api/bills", response_model=List[BillResponse])
def list_bills(
    days: int | None = Query(default=None, ge=1, le=3650),
    start_date: str | None = Query(default=None),
    end_date: str | None = Query(default=None),
    limit: int = Query(default=500, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    if days is not None and (start_date is not None or end_date is not None):
        raise HTTPException(
            status_code=422,
            detail="Use either days or a start_date/end_date range, not both.",
        )
    if (start_date is None) != (end_date is None):
        raise HTTPException(
            status_code=422,
            detail="start_date and end_date must be provided together.",
        )

    query = db.query(Bill).filter(Bill.shop_id == current_shop.id)
    if days is not None:
        cutoff = datetime.now(timezone.utc) - timedelta(days=days)
        query = query.filter(Bill.created_at >= cutoff.isoformat())
    elif start_date is not None and end_date is not None:
        start_bound = parse_bill_date_bound(start_date, is_end=False)
        end_bound = parse_bill_date_bound(end_date, is_end=True)
        if start_bound >= end_bound:
            raise HTTPException(status_code=422, detail="end_date must be later than start_date.")
        query = query.filter(
            Bill.created_at >= start_bound.isoformat(),
            Bill.created_at < end_bound.isoformat(),
        )

    bills = (
        query.options(selectinload(Bill.items), selectinload(Bill.returned_items))
        .order_by(Bill.created_at.desc(), Bill.id.desc())
        .offset(offset)
        .limit(limit)
        .all()
    )
    enrichment = enrich_bill_return_items(db, current_shop.id, bills)
    return [serialize_bill(bill, enrichment) for bill in bills]


@app.get("/api/bills/return-lookup/{bill_number_input}", response_model=ReturnLookupResponse)
def lookup_bill_for_return(
    bill_number_input: str,
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    digits = parse_bill_number_digits(bill_number_input)
    target = f"BILL-{digits}"
    bill = (
        db.query(Bill)
        .options(selectinload(Bill.items))
        .filter(
            Bill.shop_id == current_shop.id,
            func.upper(Bill.bill_number) == target,
        )
        .first()
    )
    if bill is None:
        raise HTTPException(
            status_code=404,
            detail=f"Bill {target} was not found in your shop.",
        )

    days_ago = calculate_bill_days_ago(bill.created_at)
    if days_ago > RETURN_WINDOW_DAYS:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Return period expired. {bill.bill_number} is {days_ago} days old "
                f"({RETURN_WINDOW_DAYS}-day limit)."
            ),
        )

    line_states = compute_original_bill_return_state(db, current_shop.id, bill)
    grouped: dict[tuple[str, float], ReturnLookupItem] = {}
    for entry in line_states:
        item = entry["bill_item"]
        key = (entry["norm_code"], round(float(item.selling_price), 2))
        existing = grouped.get(key)
        if existing is None:
            grouped[key] = ReturnLookupItem(
                item_code=entry["norm_code"],
                item_name=item.item_name,
                sold_qty=entry["sold_qty"],
                already_returned_qty=entry["already_returned_qty"],
                remaining_returnable_qty=entry["remaining_qty"],
                sold_unit_price=float(item.selling_price),
            )
        else:
            existing.sold_qty += entry["sold_qty"]
            existing.already_returned_qty += entry["already_returned_qty"]
            existing.remaining_returnable_qty += entry["remaining_qty"]

    worker_names = list(
        dict.fromkeys(
            item.worker_name.strip()
            for item in bill.items
            if item.worker_name and item.worker_name.strip()
        )
    )
    return ReturnLookupResponse(
        bill_id=bill.id,
        bill_number=bill.bill_number,
        created_at=bill.created_at,
        days_ago=max(0, days_ago),
        grand_total=float(bill.grand_total),
        payment_method=bill.payment_method,
        customer_phone=bill.customer_phone,
        worker_name=", ".join(worker_names) if worker_names else "Unassigned",
        items=list(grouped.values()),
    )


@app.post("/api/bills/exchange", response_model=BillResponse, status_code=status.HTTP_201_CREATED)
def create_exchange_bill(
    payload: ExchangeBillCreate,
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    if not payload.returned_items:
        raise HTTPException(
            status_code=400,
            detail="Add at least one returned item from the original bill.",
        )
    if not payload.new_items:
        raise HTTPException(
            status_code=400,
            detail="Add at least one replacement item to complete the exchange.",
        )

    try:
        original_bill = (
            db.query(Bill)
            .options(selectinload(Bill.items))
            .filter(
                Bill.id == payload.original_bill_id,
                Bill.shop_id == current_shop.id,
            )
            .with_for_update()
            .first()
        )
        if original_bill is None:
            raise HTTPException(
                status_code=404,
                detail="Original bill was not found in your shop.",
            )

        days_ago = calculate_bill_days_ago(original_bill.created_at)
        if days_ago > RETURN_WINDOW_DAYS:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"Return period expired. {original_bill.bill_number} is {days_ago} days old "
                    f"({RETURN_WINDOW_DAYS}-day limit)."
                ),
            )

        # 1. Aggregate returned items by normalized code
        requested_returns_by_code: dict[str, int] = {}
        for ret_line in payload.returned_items:
            norm_code = normalize_item_code(ret_line.item_code)
            requested_returns_by_code[norm_code] = (
                requested_returns_by_code.get(norm_code, 0) + ret_line.quantity
            )

        # 2. Match returned items against original bill remaining returnable quantities
        line_states = compute_original_bill_return_state(
            db, current_shop.id, original_bill
        )
        states_by_code: dict[str, list[dict]] = {}
        for entry in line_states:
            states_by_code.setdefault(entry["norm_code"], []).append(entry)

        return_rows_to_create: list[dict] = []
        for norm_code, qty_needed in requested_returns_by_code.items():
            candidates = states_by_code.get(norm_code)
            if not candidates:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"Item {norm_code} was not found on "
                        f"{original_bill.bill_number}."
                    ),
                )
            total_remaining = sum(entry["remaining_qty"] for entry in candidates)
            if qty_needed > total_remaining:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"Cannot return {qty_needed} of {norm_code}. "
                        f"Remaining returnable quantity: {total_remaining}."
                    ),
                )
            remaining_to_allocate = qty_needed
            for entry in candidates:
                if remaining_to_allocate <= 0:
                    break
                take = min(entry["remaining_qty"], remaining_to_allocate)
                if take <= 0:
                    continue
                orig_item = entry["bill_item"]
                unit_price = float(orig_item.selling_price)
                buying_price = float(orig_item.buying_price)
                orig_cat = (
                    orig_item.category.strip()
                    if orig_item.category and orig_item.category.strip()
                    else None
                )
                orig_worker_id = (
                    orig_item.worker_id
                    if orig_item.worker_id is not None
                    else None
                )
                orig_worker_name = (
                    orig_item.worker_name.strip()[:120]
                    if orig_item.worker_name and orig_item.worker_name.strip()
                    else "Unassigned"
                )
                return_rows_to_create.append(
                    {
                        "original_bill_item_id": orig_item.id,
                        "stock_item_id": orig_item.stock_item_id,
                        "item_code": norm_code,
                        "item_name": orig_item.item_name,
                        "quantity": take,
                        "unit_price": unit_price,
                        "buying_price": buying_price,
                        "line_total": round(unit_price * take, 2),
                        "orig_category": orig_cat,
                        "original_worker_id": orig_worker_id,
                        "original_worker_name": orig_worker_name,
                    }
                )
                entry["remaining_qty"] -= take
                remaining_to_allocate -= take

        # 3. Load and lock all involved StockItem rows for this shop
        new_codes = {
            normalize_item_code(line.item_code) for line in payload.new_items
        }
        all_involved_codes = set(requested_returns_by_code.keys()) | new_codes
        all_involved_stock_ids = {
            row["stock_item_id"]
            for row in return_rows_to_create
            if row["stock_item_id"] is not None
        }
        stock_query = db.query(StockItem).filter(
            StockItem.shop_id == current_shop.id
        )
        if all_involved_stock_ids:
            stock_query = stock_query.filter(
                func.lower(StockItem.code).in_(all_involved_codes)
                | StockItem.id.in_(all_involved_stock_ids)
            )
        else:
            stock_query = stock_query.filter(
                func.lower(StockItem.code).in_(all_involved_codes)
            )
        locked_stock = (
            stock_query.order_by(StockItem.id).with_for_update().all()
        )
        stock_by_code: dict[str, StockItem] = {
            normalize_item_code(item.code): item for item in locked_stock
        }
        stock_by_id: dict[int, StockItem] = {
            item.id: item for item in locked_stock
        }

        # 4. FIRST add returned quantities back to matching StockItem rows
        for row in return_rows_to_create:
            stock_item = (
                stock_by_id.get(row["stock_item_id"])
                if row["stock_item_id"] is not None
                else None
            )
            if stock_item is None:
                stock_item = stock_by_code.get(row["item_code"])
            if stock_item is not None:
                stock_item.quantity += row["quantity"]
                row["stock_item_id"] = stock_item.id
            stock_cat = (
                stock_item.category.strip()
                if stock_item is not None
                and stock_item.category
                and stock_item.category.strip()
                else None
            )
            row["resolved_category"] = row["orig_category"] or stock_cat

        if any(row["resolved_category"] is None for row in return_rows_to_create):
            category_by_prefix = {
                (cat.code_prefix or "").strip().lower(): cat.name.strip()
                for cat in db.query(ShopCategory)
                .filter(ShopCategory.shop_id == current_shop.id)
                .all()
                if (cat.code_prefix or "").strip() and (cat.name or "").strip()
            }
            for row in return_rows_to_create:
                if row["resolved_category"] is None:
                    code_norm = row["item_code"]
                    prefix_cat = (
                        category_by_prefix.get(code_norm[:2].lower())
                        if len(code_norm) >= 2
                        else None
                    )
                    row["resolved_category"] = prefix_cat or "Uncategorized"
        for row in return_rows_to_create:
            row["category"] = (row["resolved_category"] or "Uncategorized")[:60]

        # 5. NEXT validate workers and new items stock (after returns added back)
        worker_by_id: dict[int, Worker] = {}
        requested_new_by_stock: dict[int, int] = {}
        resolved_new = []
        for line in payload.new_items:
            norm_code = normalize_item_code(line.item_code)
            stock_item = stock_by_code.get(norm_code)
            if stock_item is None:
                raise HTTPException(
                    status_code=404,
                    detail=f"Stock item {line.item_code} was not found.",
                )
            worker = worker_by_id.get(line.worker_id)
            if worker is None:
                worker = (
                    db.query(Worker)
                    .filter(
                        Worker.id == line.worker_id,
                        Worker.shop_id == current_shop.id,
                        Worker.is_active.is_(True),
                    )
                    .first()
                )
                if worker is None:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Worker {line.worker_id} is not active.",
                    )
                worker_by_id[worker.id] = worker
            requested_new_by_stock[stock_item.id] = (
                requested_new_by_stock.get(stock_item.id, 0) + line.quantity
            )
            resolved_new.append((line, stock_item, worker))

        for _, stock_item, _ in resolved_new:
            if requested_new_by_stock[stock_item.id] > stock_item.quantity:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"Insufficient stock for {stock_item.code}. "
                        f"Available: {stock_item.quantity}."
                    ),
                )

        # Deduct new item quantities
        for line, stock_item, _ in resolved_new:
            stock_item.quantity -= line.quantity

        # 6. Compute exchange financials (no cash refund!)
        return_credit_amount = round(
            sum(row["line_total"] for row in return_rows_to_create), 2
        )
        new_items_total = round(
            sum(line.quantity * line.selling_price for line, _, _ in resolved_new), 2
        )
        extra_to_pay = round(max(0.0, new_items_total - return_credit_amount), 2)

        if extra_to_pay == 0.0:
            payment_method = "cash"
            card_commission_rate = 0.0
            card_commission_amount = 0.0
        elif payload.payment_method == "card":
            payment_method = "card"
            card_commission_rate = float(current_shop.card_commission_rate)
            card_commission_amount = round(
                extra_to_pay * (card_commission_rate / 100.0), 2
            )
        else:
            payment_method = "cash"
            card_commission_rate = 0.0
            card_commission_amount = 0.0

        # 7. Create the new exchange Bill
        customer_name = payload.customer_name.strip() or original_bill.customer_name
        if "customer_phone" in payload.model_fields_set:
            customer_phone = (payload.customer_phone or "").strip() or None
        else:
            customer_phone = original_bill.customer_phone

        exchange_bill = Bill(
            shop_id=current_shop.id,
            bill_number=allocate_next_bill_number(db, current_shop.id),
            customer_name=customer_name,
            customer_phone=customer_phone,
            payment_method=payment_method,
            card_commission_rate=card_commission_rate,
            card_commission_amount=card_commission_amount,
            created_at=datetime.now(timezone.utc).isoformat(),
            grand_total=extra_to_pay,
            is_exchange=True,
            original_bill_id=original_bill.id,
            original_bill_number=original_bill.bill_number,
            return_credit_amount=return_credit_amount,
            new_items_total=new_items_total,
        )
        db.add(exchange_bill)
        db.flush()

        # 8. Insert new BillItem rows & BillReturnItem rows
        for line, stock_item, worker in resolved_new:
            exchange_bill.items.append(
                BillItem(
                    stock_item_id=stock_item.id,
                    item_code=normalize_item_code(stock_item.code),
                    item_name=stock_item.name,
                    category=stock_item.category,
                    quantity=line.quantity,
                    buying_price=stock_item.buying_price,
                    selling_price=line.selling_price,
                    worker_id=worker.id,
                    worker_name=worker.name,
                )
            )
        for row in return_rows_to_create:
            exchange_bill.returned_items.append(
                BillReturnItem(
                    shop_id=current_shop.id,
                    exchange_bill_id=exchange_bill.id,
                    original_bill_id=original_bill.id,
                    original_bill_item_id=row["original_bill_item_id"],
                    stock_item_id=row["stock_item_id"],
                    item_code=row["item_code"],
                    item_name=row["item_name"],
                    quantity=row["quantity"],
                    unit_price=row["unit_price"],
                    buying_price=row["buying_price"],
                    line_total=row["line_total"],
                    category=row["category"],
                    original_worker_id=row["original_worker_id"],
                    original_worker_name=row["original_worker_name"],
                )
            )

        db.commit()
        saved_bill = (
            db.query(Bill)
            .options(selectinload(Bill.items), selectinload(Bill.returned_items))
            .filter(
                Bill.id == exchange_bill.id,
                Bill.shop_id == current_shop.id,
            )
            .first()
        )
        enrichment = enrich_bill_return_items(db, current_shop.id, [saved_bill])
        return serialize_bill(saved_bill, enrichment)
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise


def parse_bill_date_bound(value: str, *, is_end: bool) -> datetime:
    try:
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
            parsed_date = date.fromisoformat(value)
            bound = datetime.combine(parsed_date, datetime_time.min, tzinfo=timezone.utc)
            return bound + timedelta(days=1) if is_end else bound
        normalized = value[:-1] + "+00:00" if value.endswith("Z") else value
        bound = datetime.fromisoformat(normalized)
        if bound.tzinfo is None:
            return bound.replace(tzinfo=timezone.utc)
        return bound.astimezone(timezone.utc)
    except (OverflowError, ValueError) as error:
        raise HTTPException(
            status_code=422,
            detail="Dates must be ISO dates or ISO timestamps.",
        ) from error


@app.post("/api/bills", response_model=BillResponse, status_code=status.HTTP_201_CREATED)
def create_bill(
    payload: BillCreate,
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    try:
        requested: dict[int, int] = {}
        stock_by_code: dict[str, StockItem] = {}
        resolved = []
        for line in payload.items:
            normalized_code = normalize_item_code(line.item_code)
            item = stock_by_code.get(normalized_code)
            if item is None:
                item = (
                    db.query(StockItem)
                    .filter(
                        func.lower(StockItem.code) == normalized_code,
                        StockItem.shop_id == current_shop.id,
                    )
                    .first()
                )
                if item is None:
                    raise HTTPException(
                        status_code=404,
                        detail=f"Stock item {line.item_code} was not found.",
                    )
                stock_by_code[normalized_code] = item
            worker = (
                db.query(Worker)
                .filter(
                    Worker.id == line.worker_id,
                    Worker.shop_id == current_shop.id,
                    Worker.is_active.is_(True),
                )
                .first()
            )
            if worker is None:
                raise HTTPException(status_code=400, detail=f"Worker {line.worker_id} is not active.")
            requested[item.id] = requested.get(item.id, 0) + line.quantity
            resolved.append((line, item, worker))

        for _, item, _ in resolved:
            if requested[item.id] > item.quantity:
                raise HTTPException(
                    status_code=409,
                    detail=f"Insufficient stock for {item.code}. Available: {item.quantity}.",
                )

        total_amount = round(
            sum(line.quantity * line.selling_price for line, _, _ in resolved), 2
        )
        card_commission_rate = (
            float(current_shop.card_commission_rate)
            if payload.payment_method == "card"
            else 0.0
        )
        card_commission_amount = (
            round(total_amount * (card_commission_rate / 100.0), 2)
            if payload.payment_method == "card"
            else 0.0
        )
        bill = Bill(
            shop_id=current_shop.id,
            bill_number=allocate_next_bill_number(db, current_shop.id),
            customer_name=payload.customer_name.strip(),
            customer_phone=(payload.customer_phone or "").strip() or None,
            payment_method=payload.payment_method,
            card_commission_rate=card_commission_rate,
            card_commission_amount=card_commission_amount,
            created_at=datetime.now(timezone.utc).isoformat(),
            grand_total=total_amount,
            is_exchange=False,
            return_credit_amount=0.0,
            new_items_total=total_amount,
        )
        db.add(bill)
        db.flush()
        for line, item, worker in resolved:
            item.quantity -= line.quantity
            bill.items.append(
                BillItem(
                    stock_item_id=item.id,
                    item_code=normalize_item_code(item.code),
                    item_name=item.name,
                    category=item.category,
                    quantity=line.quantity,
                    buying_price=item.buying_price,
                    selling_price=line.selling_price,
                    worker_id=worker.id,
                    worker_name=worker.name,
                )
            )
        db.commit()
        db.refresh(bill)
        return serialize_bill(bill)
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise


@app.put("/api/bills/{bill_id}", response_model=BillResponse)
def update_bill(
    bill_id: int,
    payload: BillUpdate,
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    try:
        bill = (
            db.query(Bill)
            .options(selectinload(Bill.items))
            .filter(
                Bill.id == bill_id,
                Bill.shop_id == current_shop.id,
            )
            .with_for_update()
            .first()
        )
        if bill is None:
            raise HTTPException(status_code=404, detail="Bill not found.")
        if bill.is_exchange:
            raise HTTPException(
                status_code=400,
                detail="Exchange bills cannot be edited.",
            )
        has_returns = (
            db.query(BillReturnItem.id)
            .filter(
                BillReturnItem.shop_id == current_shop.id,
                BillReturnItem.original_bill_id == bill.id,
            )
            .first()
        )
        if has_returns is not None:
            raise HTTPException(
                status_code=400,
                detail="Cannot edit a bill that already has returned items.",
            )
        if not payload.items:
            raise HTTPException(status_code=400, detail="A bill must contain at least one item.")
        if any(line.quantity < 1 for line in payload.items):
            raise HTTPException(status_code=400, detail="Every item quantity must be at least 1.")

        old_stock_ids = {item.stock_item_id for item in bill.items}
        stock_by_id: dict[int, StockItem] = {}
        if old_stock_ids:
            old_stock_items = (
                db.query(StockItem)
                .filter(
                    StockItem.id.in_(old_stock_ids),
                    StockItem.shop_id == current_shop.id,
                )
                .order_by(StockItem.id)
                .with_for_update()
                .all()
            )
            stock_by_id = {item.id: item for item in old_stock_items}
            for old_item in bill.items:
                stock_item = stock_by_id.get(old_item.stock_item_id)
                if stock_item is not None:
                    stock_item.quantity += old_item.quantity

        stock_by_code: dict[str, StockItem] = {
            normalize_item_code(item.code): item for item in stock_by_id.values()
        }
        original_workers_by_code: dict[str, list[int]] = {}
        for old_item in bill.items:
            original_workers_by_code.setdefault(
                normalize_item_code(old_item.item_code), []
            ).append(old_item.worker_id)
        default_original_worker_id = bill.items[0].worker_id if bill.items else None
        worker_by_id: dict[int, Worker] = {}
        requested_by_stock: dict[int, int] = {}
        resolved = []

        for line in payload.items:
            normalized_code = normalize_item_code(line.item_code)
            stock_item = stock_by_code.get(normalized_code)
            if stock_item is None:
                stock_item = (
                    db.query(StockItem)
                    .filter(
                        func.lower(StockItem.code) == normalized_code,
                        StockItem.shop_id == current_shop.id,
                    )
                    .with_for_update()
                    .first()
                )
                if stock_item is None:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Stock item {line.item_code} was not found in this shop.",
                    )
                stock_by_code[normalized_code] = stock_item
                stock_by_id[stock_item.id] = stock_item

            original_workers = original_workers_by_code.get(normalized_code, [])
            worker_id = line.worker_id
            if worker_id is None:
                worker_id = (
                    original_workers.pop(0)
                    if original_workers
                    else default_original_worker_id
                )
            if worker_id is None:
                raise HTTPException(
                    status_code=400,
                    detail=f"Select a worker for {stock_item.name}.",
                )

            worker = worker_by_id.get(worker_id)
            if worker is None:
                worker = (
                    db.query(Worker)
                    .filter(
                        Worker.id == worker_id,
                        Worker.shop_id == current_shop.id,
                        Worker.is_active.is_(True),
                    )
                    .first()
                )
                if worker is None:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Worker {worker_id} is not active.",
                    )
                worker_by_id[worker.id] = worker

            requested_by_stock[stock_item.id] = (
                requested_by_stock.get(stock_item.id, 0) + line.quantity
            )
            resolved.append((line, stock_item, worker))

        for _, stock_item, _ in resolved:
            requested_quantity = requested_by_stock[stock_item.id]
            if requested_quantity > stock_item.quantity:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"Insufficient stock for {stock_item.name}. "
                        f"Available: {stock_item.quantity}."
                    ),
                )

        total_amount = round(
            sum(line.quantity * line.selling_price for line, _, _ in resolved), 2
        )
        if payload.payment_method == "card":
            card_commission_rate = (
                float(bill.card_commission_rate)
                if bill.payment_method == "card"
                else float(
                    current_shop.card_commission_rate
                    if current_shop.card_commission_rate is not None
                    else 3.0
                )
            )
            card_commission_amount = round(
                total_amount * (card_commission_rate / 100.0), 2
            )
        else:
            card_commission_rate = 0.0
            card_commission_amount = 0.0

        for line, stock_item, _ in resolved:
            stock_item.quantity -= line.quantity

        bill.customer_name = (
            payload.customer_name.strip()
            if payload.customer_name is not None
            else bill.customer_name
        )
        if "customer_phone" in payload.model_fields_set:
            bill.customer_phone = (payload.customer_phone or "").strip() or None
        bill.payment_method = payload.payment_method
        bill.card_commission_rate = card_commission_rate
        bill.card_commission_amount = card_commission_amount
        bill.grand_total = total_amount
        bill.new_items_total = total_amount
        bill.items.clear()
        for line, stock_item, worker in resolved:
            bill.items.append(
                BillItem(
                    stock_item_id=stock_item.id,
                    item_code=normalize_item_code(stock_item.code),
                    item_name=stock_item.name,
                    category=stock_item.category,
                    quantity=line.quantity,
                    buying_price=stock_item.buying_price,
                    selling_price=line.selling_price,
                    worker_id=worker.id,
                    worker_name=worker.name,
                )
            )

        db.commit()
        updated_bill = (
            db.query(Bill)
            .options(selectinload(Bill.items), selectinload(Bill.returned_items))
            .filter(
                Bill.id == bill_id,
                Bill.shop_id == current_shop.id,
            )
            .first()
        )
        enrichment = enrich_bill_return_items(db, current_shop.id, [updated_bill])
        return serialize_bill(updated_bill, enrichment)
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise


@app.post(
    "/api/backup/restore",
    response_model=BackupRestoreResponse,
)
async def restore_database_backup(
    request: Request,
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    content_length = request.headers.get("content-length")
    if content_length is not None:
        try:
            if int(content_length) > MAX_BACKUP_BYTES:
                raise HTTPException(
                    status_code=413,
                    detail="Backup file exceeds the 10 MB upload limit.",
                )
        except ValueError as error:
            raise HTTPException(status_code=400, detail="Invalid Content-Length header.") from error

    raw_body = bytearray()
    async for chunk in request.stream():
        if len(raw_body) + len(chunk) > MAX_BACKUP_BYTES:
            raise HTTPException(
                status_code=413,
                detail="Backup file exceeds the 10 MB upload limit.",
            )
        raw_body.extend(chunk)
    raw_bytes = bytes(raw_body)
    raw_body.clear()
    try:
        payload = BackupRestoreRequest.model_validate_json(raw_bytes)
        raw_data = json.loads(raw_bytes)
    except (ValidationError, ValueError) as error:
        raise HTTPException(
            status_code=422,
            detail="Backup payload must be valid JSON with the required data structure.",
        ) from error
    finally:
        del raw_bytes

    restored_workers = 0
    restored_stock_items = 0
    restored_bills = 0
    restored_bill_items = 0

    try:
        shop = (
            db.query(ShopAccount)
            .populate_existing()
            .filter(ShopAccount.id == current_shop.id)
            .with_for_update()
            .first()
        )
        if shop is None:
            raise HTTPException(status_code=404, detail="Shop account not found.")
        workers_by_name = {
            worker.name.strip().casefold(): worker
            for worker in db.query(Worker)
            .filter(Worker.shop_id == current_shop.id)
            .all()
        }
        worker_refs_by_source: dict[int, Worker] = {}
        for source_worker in payload.workers:
            name = source_worker.name.strip()
            if not name:
                raise HTTPException(status_code=422, detail="Backup contains an empty worker name.")
            worker = workers_by_name.get(name.casefold())
            if worker is None:
                worker = Worker(
                    shop_id=current_shop.id,
                    name=name,
                    is_active=source_worker.is_active,
                )
                db.add(worker)
                workers_by_name[name.casefold()] = worker
                restored_workers += 1
            worker_refs_by_source[source_worker.id] = worker
        db.flush()

        stock_by_code = {
            normalize_item_code(item.code): item
            for item in db.query(StockItem)
            .filter(StockItem.shop_id == current_shop.id)
            .all()
        }
        stock_refs_by_source: dict[int, StockItem] = {}
        for source_item in payload.stock_items:
            code = normalize_item_code(source_item.code)
            name = source_item.name.strip()
            if not code or not name:
                raise HTTPException(
                    status_code=422,
                    detail="Backup contains a stock item with an empty code or name.",
                )
            category = (
                db.query(ShopCategory)
                .filter(
                    ShopCategory.shop_id == current_shop.id,
                    func.lower(ShopCategory.name) == source_item.category.strip().lower(),
                )
                .first()
            )
            if category is None:
                code_prefix_match = re.match(r"^([a-z]{2})", code, re.IGNORECASE)
                if code_prefix_match is None:
                    raise HTTPException(
                        status_code=422,
                        detail=(
                            "Backup contains a custom category without a valid "
                            "2-letter item code prefix."
                        ),
                    )
                code_prefix = code_prefix_match.group(1).lower()
                prefix_conflict = (
                    db.query(ShopCategory)
                    .filter(
                        ShopCategory.shop_id == current_shop.id,
                        func.lower(ShopCategory.code_prefix) == code_prefix,
                    )
                    .first()
                )
                if prefix_conflict:
                    raise HTTPException(
                        status_code=422,
                        detail=(
                            "Backup category code initial conflicts with an existing "
                            "shop category."
                        ),
                    )
                category = ShopCategory(
                    shop_id=current_shop.id,
                    name=source_item.category.strip(),
                    code_prefix=code_prefix,
                    is_default=False,
                    created_at=datetime.now(timezone.utc).isoformat(),
                )
                db.add(category)
                db.flush()
            item = stock_by_code.get(code)
            if item is None:
                created_at = source_item.created_at
                if created_at is not None and created_at.tzinfo is not None:
                    created_at = created_at.astimezone(timezone.utc).replace(tzinfo=None)
                item = StockItem(
                    shop_id=current_shop.id,
                    code=code,
                    name=name,
                    category=source_item.category,
                    buying_price=source_item.buying_price,
                    quantity=source_item.quantity,
                    created_at=created_at or datetime.utcnow(),
                )
                db.add(item)
                stock_by_code[code] = item
                restored_stock_items += 1
            stock_refs_by_source[source_item.id] = item
        db.flush()

        existing_bill_numbers = {
            bill_number
            for (bill_number,) in db.query(Bill.bill_number)
            .filter(Bill.shop_id == current_shop.id)
            .all()
        }
        raw_bills_by_id: dict[int, dict] = {}
        raw_bills_list = (
            raw_data.get("bills") if isinstance(raw_data, dict) else None
        )
        if isinstance(raw_bills_list, list):
            for entry in raw_bills_list:
                if (
                    isinstance(entry, dict)
                    and isinstance(entry.get("id"), int)
                    and not isinstance(entry.get("id"), bool)
                ):
                    raw_bills_by_id[entry["id"]] = entry

        max_restored_bill_num = 0
        bill_refs_by_source: dict[int, Bill] = {}
        pending_orig_bill_links: list[tuple[Bill, int]] = []
        source_bill_ids = {source_bill.id for source_bill in payload.bills}
        for source_bill in payload.bills:
            bill_number = source_bill.bill_number.strip()
            if not bill_number:
                raise HTTPException(status_code=422, detail="Backup contains an empty bill number.")
            bill_num_match = re.fullmatch(
                r"BILL-(\d{1,18})", bill_number, re.IGNORECASE
            )
            if bill_num_match:
                max_restored_bill_num = max(
                    max_restored_bill_num, int(bill_num_match.group(1))
                )
            if bill_number in existing_bill_numbers:
                continue
            raw_bill = raw_bills_by_id.get(source_bill.id, {})
            is_exchange = bool(raw_bill.get("is_exchange", False))
            raw_orig_num = raw_bill.get("original_bill_number")
            original_bill_number = (
                raw_orig_num.strip()[:40]
                if isinstance(raw_orig_num, str) and raw_orig_num.strip()
                else None
            )
            raw_ret_credit = raw_bill.get("return_credit_amount")
            return_credit_amount = (
                float(raw_ret_credit)
                if isinstance(raw_ret_credit, (int, float))
                and not isinstance(raw_ret_credit, bool)
                and math.isfinite(float(raw_ret_credit))
                and float(raw_ret_credit) >= 0.0
                else 0.0
            )
            raw_new_total = raw_bill.get("new_items_total")
            new_items_total = (
                float(raw_new_total)
                if isinstance(raw_new_total, (int, float))
                and not isinstance(raw_new_total, bool)
                and math.isfinite(float(raw_new_total))
                and float(raw_new_total) >= 0.0
                else source_bill.grand_total
            )
            bill = Bill(
                shop_id=current_shop.id,
                bill_number=bill_number,
                customer_name=source_bill.customer_name.strip(),
                customer_phone=(source_bill.customer_phone or "").strip() or None,
                payment_method=source_bill.payment_method,
                card_commission_rate=source_bill.card_commission_rate,
                card_commission_amount=source_bill.card_commission_amount,
                created_at=source_bill.created_at,
                grand_total=source_bill.grand_total,
                is_exchange=is_exchange,
                original_bill_number=original_bill_number,
                return_credit_amount=return_credit_amount,
                new_items_total=new_items_total,
            )
            db.add(bill)
            existing_bill_numbers.add(bill_number)
            bill_refs_by_source[source_bill.id] = bill
            raw_orig_bill_id = raw_bill.get("original_bill_id")
            if (
                isinstance(raw_orig_bill_id, int)
                and not isinstance(raw_orig_bill_id, bool)
                and raw_orig_bill_id > 0
            ):
                pending_orig_bill_links.append((bill, raw_orig_bill_id))
            restored_bills += 1
        db.flush()

        for restored_bill, src_orig_bill_id in pending_orig_bill_links:
            mapped_orig_bill = bill_refs_by_source.get(src_orig_bill_id)
            if mapped_orig_bill is not None:
                restored_bill.original_bill_id = mapped_orig_bill.id

        bill_item_refs_by_source: dict[int, BillItem] = {}
        for source_item in payload.bill_items:
            if source_item.bill_id not in source_bill_ids:
                raise HTTPException(
                    status_code=422,
                    detail="Backup contains a bill item with no matching bill.",
                )
            bill = bill_refs_by_source.get(source_item.bill_id)
            if bill is None:
                continue
            stock_item = stock_refs_by_source.get(source_item.stock_item_id)
            if stock_item is None:
                stock_item = stock_by_code.get(normalize_item_code(source_item.item_code))
            worker = worker_refs_by_source.get(source_item.worker_id)
            if worker is None:
                worker = workers_by_name.get(source_item.worker_name.strip().casefold())
            if stock_item is None or worker is None:
                raise HTTPException(
                    status_code=422,
                    detail="Backup contains a bill item with no matching stock item or worker.",
                )
            created_bill_item = BillItem(
                stock_item_id=stock_item.id,
                item_code=normalize_item_code(source_item.item_code),
                item_name=source_item.item_name,
                category=source_item.category,
                quantity=source_item.quantity,
                buying_price=source_item.buying_price,
                selling_price=source_item.selling_price,
                worker_id=worker.id,
                worker_name=source_item.worker_name,
            )
            bill.items.append(created_bill_item)
            bill_item_refs_by_source[source_item.id] = created_bill_item
            restored_bill_items += 1
        db.flush()

        return_entries: list[tuple[int, dict]] = []
        bills_with_nested_returns: set[int] = set()
        for source_bill in payload.bills:
            raw_bill = raw_bills_by_id.get(source_bill.id)
            if not isinstance(raw_bill, dict):
                continue
            nested_returns = raw_bill.get("returned_items")
            if isinstance(nested_returns, list) and nested_returns:
                bills_with_nested_returns.add(source_bill.id)
                for entry in nested_returns:
                    if isinstance(entry, dict):
                        return_entries.append((source_bill.id, entry))

        if isinstance(raw_data, dict):
            top_returns = raw_data.get("bill_return_items")
            if not isinstance(top_returns, list):
                top_returns = raw_data.get("returned_items")
            if isinstance(top_returns, list):
                for entry in top_returns:
                    if not isinstance(entry, dict):
                        continue
                    ex_src_id = entry.get("exchange_bill_id")
                    if not isinstance(ex_src_id, int) or isinstance(ex_src_id, bool):
                        ex_src_id = entry.get("bill_id")
                    if (
                        isinstance(ex_src_id, int)
                        and not isinstance(ex_src_id, bool)
                        and ex_src_id not in bills_with_nested_returns
                    ):
                        return_entries.append((ex_src_id, entry))

        for ex_src_id, entry in return_entries:
            exchange_bill = bill_refs_by_source.get(ex_src_id)
            if exchange_bill is None:
                continue
            raw_code = entry.get("item_code")
            raw_name = entry.get("item_name")
            raw_qty = entry.get("quantity")
            raw_unit_price = entry.get("unit_price")
            raw_buying_price = entry.get("buying_price", 0.0)
            if (
                not isinstance(raw_code, str)
                or not normalize_item_code(raw_code)
                or not isinstance(raw_name, str)
                or not raw_name.strip()
                or not isinstance(raw_qty, int)
                or isinstance(raw_qty, bool)
                or raw_qty < 1
                or not isinstance(raw_unit_price, (int, float))
                or isinstance(raw_unit_price, bool)
                or not math.isfinite(float(raw_unit_price))
                or float(raw_unit_price) < 0.0
                or not isinstance(raw_buying_price, (int, float))
                or isinstance(raw_buying_price, bool)
                or not math.isfinite(float(raw_buying_price))
                or float(raw_buying_price) < 0.0
            ):
                raise HTTPException(
                    status_code=422,
                    detail="Backup contains an invalid returned item record.",
                )
            norm_ret_code = normalize_item_code(raw_code)[:40]
            unit_price = float(raw_unit_price)
            buying_price = float(raw_buying_price)
            raw_line_total = entry.get("line_total")
            if (
                isinstance(raw_line_total, (int, float))
                and not isinstance(raw_line_total, bool)
                and math.isfinite(float(raw_line_total))
                and float(raw_line_total) >= 0.0
            ):
                line_total = float(raw_line_total)
            else:
                line_total = round(unit_price * raw_qty, 2)

            raw_orig_bid = entry.get("original_bill_id")
            mapped_orig_bill = (
                bill_refs_by_source.get(raw_orig_bid)
                if isinstance(raw_orig_bid, int) and not isinstance(raw_orig_bid, bool)
                else None
            )
            raw_orig_biid = entry.get("original_bill_item_id")
            mapped_orig_bi = (
                bill_item_refs_by_source.get(raw_orig_biid)
                if isinstance(raw_orig_biid, int) and not isinstance(raw_orig_biid, bool)
                else None
            )
            raw_stock_id = entry.get("stock_item_id")
            mapped_stock = (
                stock_refs_by_source.get(raw_stock_id)
                if isinstance(raw_stock_id, int) and not isinstance(raw_stock_id, bool)
                else None
            ) or stock_by_code.get(norm_ret_code)

            raw_cat = entry.get("category")
            snap_category = (
                raw_cat.strip()[:60]
                if isinstance(raw_cat, str) and raw_cat.strip()
                else None
            )
            raw_orig_wid = entry.get("original_worker_id")
            if (
                isinstance(raw_orig_wid, int)
                and not isinstance(raw_orig_wid, bool)
                and raw_orig_wid > 0
            ):
                mapped_worker = worker_refs_by_source.get(raw_orig_wid)
                snap_worker_id = (
                    mapped_worker.id if mapped_worker is not None else raw_orig_wid
                )
            else:
                snap_worker_id = None
            raw_orig_wname = entry.get("original_worker_name")
            snap_worker_name = (
                raw_orig_wname.strip()[:120]
                if isinstance(raw_orig_wname, str) and raw_orig_wname.strip()
                else None
            )

            exchange_bill.returned_items.append(
                BillReturnItem(
                    shop_id=current_shop.id,
                    exchange_bill_id=exchange_bill.id,
                    original_bill_id=(
                        mapped_orig_bill.id if mapped_orig_bill is not None else None
                    ),
                    original_bill_item_id=(
                        mapped_orig_bi.id if mapped_orig_bi is not None else None
                    ),
                    stock_item_id=(
                        mapped_stock.id if mapped_stock is not None else None
                    ),
                    item_code=norm_ret_code,
                    item_name=raw_name.strip()[:160],
                    quantity=raw_qty,
                    unit_price=unit_price,
                    buying_price=buying_price,
                    line_total=line_total,
                    category=snap_category,
                    original_worker_id=snap_worker_id,
                    original_worker_name=snap_worker_name,
                )
            )

        current_seq = int(shop.next_bill_seq or 10001)
        shop.next_bill_seq = max(current_seq, max_restored_bill_num + 1, 10001)
        shop.last_rollover_check_date = None

        db.commit()
        del payload
        del raw_data
    except HTTPException:
        db.rollback()
        raise
    except IntegrityError as error:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail="Backup restore conflicted with existing shop data. Please retry.",
        ) from error
    except Exception:
        db.rollback()
        raise

    return BackupRestoreResponse(
        restored_workers=restored_workers,
        restored_stock_items=restored_stock_items,
        restored_bills=restored_bills,
        restored_bill_items=restored_bill_items,
    )


STATIC_DIR = Path(
    os.getenv("STATIC_DIR", str(Path(__file__).resolve().parent / "static"))
)

if STATIC_DIR.is_dir() and (STATIC_DIR / "index.html").is_file():
    static_root = STATIC_DIR.resolve()
    assets_dir = static_root / "assets"
    if assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    @app.get("/{full_path:path}", include_in_schema=False)
    def serve_frontend(request: Request, full_path: str, db: Session = Depends(get_db)):
        if full_path == "api" or full_path.startswith("api/") or full_path == "health":
            raise HTTPException(status_code=404, detail="Not found.")
        if full_path == "" and "text/html" not in request.headers.get("accept", "").lower():
            return JSONResponse(content=build_health_payload(db))
        candidate = (static_root / full_path).resolve()
        if full_path and candidate.is_file() and candidate.is_relative_to(static_root):
            return FileResponse(candidate)
        return FileResponse(static_root / "index.html")
else:
    @app.get("/")
    def root_status(db: Session = Depends(get_db)):
        return build_health_payload(db)
