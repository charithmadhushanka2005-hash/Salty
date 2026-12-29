import base64
import binascii
import json
import math
import os
import re
from contextlib import asynccontextmanager
from datetime import date, datetime, time as datetime_time, timedelta, timezone
from pathlib import Path
from typing import List, Optional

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
    OWNER_UNLOCK_EXPIRE_SECONDS,
    create_access_token,
    create_owner_unlock_token,
    get_current_shop,
    hash_password,
    require_host,
    require_owner,
    require_owner_unlock_write,
    require_read_access,
    require_write_access,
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
from plan_config import (
    TRIAL_DAYS,
    CodedHTTPException,
    aggregate_category_counts,
    assert_not_suspended,
    build_subscription_payload,
    count_stock_items_by_prefix,
    extract_item_code_prefix,
    get_effective_features,
    get_effective_limits,
    get_effective_status,
    get_shop_receipt_settings_payload,
    get_shop_subscription_payload,
    normalize_utc_datetime,
    require_feature,
    utc_now,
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
    HostShopSubscriptionResponse,
    HostShopSummary,
    HostStorageResponse,
    HostSubscriptionUpdate,
    OwnerChangeSudoPasswordRequest,
    OwnerLogoResponse,
    OwnerLogoUpdateRequest,
    OwnerOkResponse,
    OwnerReceiptSettingsUpdateRequest,
    OwnerVerifySudoRequest,
    OwnerVerifySudoResponse,
    ReceiptSettingsResponse,
    RestockRequest,
    ReturnLookupItem,
    ReturnLookupResponse,
    ShopLoginRequest,
    ShopRegisterRequest,
    ShopSettingsUpdate,
    ShopSubscriptionResponse,
    ShopUserResponse,
    StockCreate,
    StockResponse,
    StockUpdate,
    WorkerCreate,
    WorkerResponse,
    WorkerUpdate,
    YearlyReportDetailResponse,
    YearlyReportListItem,
    normalize_item_code,
)


HOST_ADMIN_PASSWORD = os.getenv("HOST_ADMIN_PASSWORD")
MAX_BACKUP_BYTES = 10 * 1024 * 1024
MAX_LOGO_BYTES = 250_000
MAX_LOGO_DATA_URL_CHARS = 400_000
PNG_DATA_URL_PREFIX = "data:image/png;base64,"
JPEG_DATA_URL_PREFIX = "data:image/jpeg;base64,"
PNG_MAGIC_BYTES = b"\x89PNG\r\n\x1a\n"
JPEG_MAGIC_BYTES = b"\xff\xd8\xff"
NEON_FREE_QUOTA_BYTES = 1024 * 1024 * 1024
SRI_LANKA_TZ = timezone(timedelta(hours=5, minutes=30))
RETURN_WINDOW_DAYS = 10
MONTH_NAMES = (
    (1, "January", "Jan"),
    (2, "February", "Feb"),
    (3, "March", "Mar"),
    (4, "April", "Apr"),
    (5, "May", "May"),
    (6, "June", "Jun"),
    (7, "July", "Jul"),
    (8, "August", "Aug"),
    (9, "September", "Sep"),
    (10, "October", "Oct"),
    (11, "November", "Nov"),
    (12, "December", "Dec"),
)
WEEKDAY_NAMES = (
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
    "Sunday",
)


def get_sri_lanka_now() -> datetime:
    """Return the current timezone-aware datetime in Sri Lanka time (UTC+05:30)."""
    return datetime.now(SRI_LANKA_TZ)


def parse_bill_datetime_sl(created_at: str) -> datetime:
    """Safely parse an ISO timestamp (UTC, Z, +05:30, or naive) into UTC+05:30."""
    raw = (created_at or "").strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", raw):
        return datetime.combine(
            date.fromisoformat(raw), datetime_time.min, tzinfo=SRI_LANKA_TZ
        )
    normalized = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
    bill_dt = datetime.fromisoformat(normalized)
    if bill_dt.tzinfo is None:
        bill_dt = bill_dt.replace(tzinfo=timezone.utc)
    return bill_dt.astimezone(SRI_LANKA_TZ)


def round_currency(value: float) -> float:
    rounded = round(float(value) + 1e-12, 2)
    return 0.0 if rounded == 0.0 else rounded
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
                plan="large",
                is_trial=False,
                access_status="active",
                plan_expires_at=None,
            )
            db.add(host_account)

        def configure_account(account: ShopAccount) -> None:
            account.shop_name = "Salty Hosting Admin"
            account.owner_name = "Charith Madhushanka"
            account.role = "host"
            account.is_active = True
            account.plan = "large"
            account.is_trial = False
            account.access_status = "active"
            account.plan_expires_at = None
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


@app.exception_handler(CodedHTTPException)
async def coded_http_exception_handler(_request: Request, exc: CodedHTTPException):
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": exc.detail, "code": exc.code},
    )


def serialize_shop_user(db: Session, shop: ShopAccount) -> ShopUserResponse:
    """Serialize ShopAccount with its subscription and receipt settings payloads."""
    subscription_data = get_shop_subscription_payload(
        db, shop, include_admin_note=False
    )
    receipt_settings_data = get_shop_receipt_settings_payload(shop)
    return ShopUserResponse(
        id=shop.id,
        shop_name=shop.shop_name,
        owner_name=shop.owner_name,
        phone_number=shop.phone_number,
        role=shop.role,
        card_commission_rate=shop.card_commission_rate,
        brand_logo_data_url=shop.brand_logo_data_url,
        subscription=ShopSubscriptionResponse.model_validate(subscription_data),
        receipt_settings=ReceiptSettingsResponse.model_validate(receipt_settings_data),
    )


def build_host_shop_summary(
    db: Session,
    shop: ShopAccount,
) -> HostShopSummary:
    """Build a single HostShopSummary with full subscription info including admin_note."""
    stock_codes = (
        db.query(StockItem.code)
        .filter(StockItem.shop_id == shop.id)
        .all()
    )
    category_counts = aggregate_category_counts(code for (code,) in stock_codes)
    total_worker_count = int(
        db.query(func.count(Worker.id))
        .filter(Worker.shop_id == shop.id)
        .scalar()
        or 0
    )
    active_worker_count = int(
        db.query(func.count(Worker.id))
        .filter(Worker.shop_id == shop.id, Worker.is_active.is_(True))
        .scalar()
        or 0
    )
    bill_count = int(
        db.query(func.count(Bill.id))
        .filter(Bill.shop_id == shop.id)
        .scalar()
        or 0
    )
    sub_payload = build_subscription_payload(
        shop,
        workers_count=active_worker_count,
        category_counts=category_counts,
        include_admin_note=True,
    )
    return HostShopSummary(
        id=shop.id,
        shop_name=shop.shop_name,
        owner_name=shop.owner_name,
        phone_number=shop.phone_number,
        created_at=shop.created_at,
        stock_count=len(stock_codes),
        worker_count=total_worker_count,
        bill_count=bill_count,
        subscription=HostShopSubscriptionResponse.model_validate(sub_payload),
    )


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
    if (
        not shop_name
        or not owner_name
        or not phone_number
        or not payload.password.strip()
        or not payload.owner_sudo_password.strip()
    ):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Shop name, owner name, phone number, password, and owner sudo password are required.",
        )
    if len(payload.owner_sudo_password.strip()) < 6:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Owner sudo password must be at least 6 characters.",
        )
    if len(payload.password.encode("utf-8")) > 72:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Password must not exceed bcrypt's 72-byte limit.",
        )
    if len(payload.owner_sudo_password.encode("utf-8")) > 72:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Owner sudo password must not exceed bcrypt's 72-byte limit.",
        )
    if (
        payload.owner_sudo_password == payload.password
        or payload.owner_sudo_password.strip() == payload.password.strip()
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Owner sudo password must be different from your normal account password.",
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
        owner_sudo_password_hash=hash_password(payload.owner_sudo_password),
        role="owner",
        is_active=True,
        plan="medium",
        is_trial=True,
        access_status="active",
        plan_expires_at=utc_now() + timedelta(days=TRIAL_DAYS),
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
        user=serialize_shop_user(db, shop),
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
    if get_effective_status(shop) != "suspended":
        ensure_year_rollover(db, shop.id)
    return AuthResponse(
        access_token=create_access_token(shop),
        user=serialize_shop_user(db, shop),
    )


@app.get("/api/auth/me", response_model=ShopUserResponse)
def get_me(
    current_shop: ShopAccount = Depends(get_current_shop),
    db: Session = Depends(get_db),
):
    if get_effective_status(current_shop) != "suspended":
        ensure_year_rollover(db, current_shop.id)
    return serialize_shop_user(db, current_shop)


def validate_brand_logo_data_url(raw_data_url: str) -> str:
    cleaned = raw_data_url.strip()
    if cleaned.startswith(PNG_DATA_URL_PREFIX):
        prefix = PNG_DATA_URL_PREFIX
        expected_magic = PNG_MAGIC_BYTES
    elif cleaned.startswith(JPEG_DATA_URL_PREFIX):
        prefix = JPEG_DATA_URL_PREFIX
        expected_magic = JPEG_MAGIC_BYTES
    else:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Logo must be a valid PNG or JPEG base64 data URL.",
        )

    if len(cleaned) > MAX_LOGO_DATA_URL_CHARS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Logo image must not exceed 250 KB.",
        )

    encoded_part = cleaned[len(prefix) :]
    if not encoded_part:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Logo image data cannot be empty.",
        )

    try:
        decoded_bytes = base64.b64decode(encoded_part, validate=True)
    except (binascii.Error, ValueError) as error:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Logo contains invalid base64 image data.",
        ) from error

    if len(decoded_bytes) == 0 or len(decoded_bytes) > MAX_LOGO_BYTES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Logo image must not exceed 250 KB.",
        )

    if not decoded_bytes.startswith(expected_magic):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Logo file signature does not match PNG or JPEG format.",
        )

    return cleaned


@app.post("/api/owner/verify-sudo", response_model=OwnerVerifySudoResponse)
def verify_owner_sudo(
    payload: OwnerVerifySudoRequest,
    current_shop: ShopAccount = Depends(require_owner),
):
    assert_not_suspended(current_shop)
    if not current_shop.owner_sudo_password_hash or not verify_password(
        payload.sudo_password, current_shop.owner_sudo_password_hash
    ):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid owner sudo password.",
        )
    return OwnerVerifySudoResponse(
        owner_token=create_owner_unlock_token(current_shop.id),
        expires_in_seconds=OWNER_UNLOCK_EXPIRE_SECONDS,
    )


@app.put("/api/owner/sudo-password", response_model=OwnerOkResponse)
def update_owner_sudo_password(
    payload: OwnerChangeSudoPasswordRequest,
    current_shop: ShopAccount = Depends(require_owner_unlock_write),
    db: Session = Depends(get_db),
):
    if not current_shop.owner_sudo_password_hash or not verify_password(
        payload.current_sudo_password, current_shop.owner_sudo_password_hash
    ):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Current owner sudo password is incorrect.",
        )
    if len(payload.new_sudo_password.strip()) < 6:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="New owner sudo password must be at least 6 characters.",
        )
    if len(payload.new_sudo_password.encode("utf-8")) > 72:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="New owner sudo password must not exceed bcrypt's 72-byte limit.",
        )
    if verify_password(payload.new_sudo_password, current_shop.password_hash) or (
        payload.new_sudo_password.strip() != payload.new_sudo_password
        and verify_password(
            payload.new_sudo_password.strip(), current_shop.password_hash
        )
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Owner sudo password must be different from your normal account password.",
        )

    current_shop.owner_sudo_password_hash = hash_password(payload.new_sudo_password)
    db.commit()
    return OwnerOkResponse(ok=True)


@app.put("/api/owner/logo", response_model=OwnerLogoResponse)
def update_owner_logo(
    payload: OwnerLogoUpdateRequest,
    current_shop: ShopAccount = Depends(require_owner_unlock_write),
    db: Session = Depends(get_db),
):
    validated_data_url = validate_brand_logo_data_url(payload.brand_logo_data_url)
    current_shop.brand_logo_data_url = validated_data_url
    db.commit()
    db.refresh(current_shop)
    return OwnerLogoResponse(brand_logo_data_url=current_shop.brand_logo_data_url)


@app.delete("/api/owner/logo", response_model=OwnerLogoResponse)
def delete_owner_logo(
    current_shop: ShopAccount = Depends(require_owner_unlock_write),
    db: Session = Depends(get_db),
):
    current_shop.brand_logo_data_url = None
    db.commit()
    db.refresh(current_shop)
    return OwnerLogoResponse(brand_logo_data_url=None)


@app.get("/api/owner/receipt-settings", response_model=ReceiptSettingsResponse)
def get_owner_receipt_settings(
    current_shop: ShopAccount = Depends(require_read_access),
):
    return ReceiptSettingsResponse.model_validate(
        get_shop_receipt_settings_payload(current_shop)
    )


@app.put("/api/owner/receipt-settings", response_model=ReceiptSettingsResponse)
def update_owner_receipt_settings(
    payload: OwnerReceiptSettingsUpdateRequest,
    current_shop: ShopAccount = Depends(require_owner_unlock_write),
    db: Session = Depends(get_db),
):
    require_feature(current_shop, "custom_bill_footer")
    current_shop.bill_footer_text = payload.bill_footer_text or None
    current_shop.bill_footer_align = payload.bill_footer_align
    current_shop.barcode_label_note = payload.barcode_label_note or None
    current_shop.barcode_label_note_bold = payload.barcode_label_note_bold
    current_shop.barcode_label_note_uppercase = payload.barcode_label_note_uppercase
    db.commit()
    db.refresh(current_shop)
    return ReceiptSettingsResponse.model_validate(
        get_shop_receipt_settings_payload(current_shop)
    )


@app.get("/api/categories", response_model=List[CategoryResponse])
def list_categories(
    current_shop: ShopAccount = Depends(require_read_access),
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
    current_shop: ShopAccount = Depends(require_write_access),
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
    current_shop: ShopAccount = Depends(require_write_access),
    db: Session = Depends(get_db),
):
    require_feature(current_shop, "bank_commission")
    current_shop.card_commission_rate = payload.card_commission_rate
    db.commit()
    db.refresh(current_shop)
    return serialize_shop_user(db, current_shop)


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
    owner_shop_ids = [shop.id for shop in owner_shops]
    stock_counts: dict[int, int] = {}
    category_codes_by_shop: dict[int, list[str]] = {}
    worker_counts: dict[int, int] = {}
    active_worker_counts: dict[int, int] = {}
    bill_counts: dict[int, int] = {}
    if owner_shop_ids:
        for shop_id, code in (
            db.query(StockItem.shop_id, StockItem.code)
            .filter(StockItem.shop_id.in_(owner_shop_ids))
            .all()
        ):
            stock_counts[shop_id] = stock_counts.get(shop_id, 0) + 1
            category_codes_by_shop.setdefault(shop_id, []).append(code)
        worker_counts = dict(
            db.query(Worker.shop_id, func.count(Worker.id))
            .filter(Worker.shop_id.in_(owner_shop_ids))
            .group_by(Worker.shop_id)
            .all()
        )
        active_worker_counts = dict(
            db.query(Worker.shop_id, func.count(Worker.id))
            .filter(Worker.shop_id.in_(owner_shop_ids), Worker.is_active.is_(True))
            .group_by(Worker.shop_id)
            .all()
        )
        bill_counts = dict(
            db.query(Bill.shop_id, func.count(Bill.id))
            .filter(Bill.shop_id.in_(owner_shop_ids))
            .group_by(Bill.shop_id)
            .all()
        )
    now = utc_now()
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
            subscription=HostShopSubscriptionResponse.model_validate(
                build_subscription_payload(
                    shop,
                    workers_count=int(active_worker_counts.get(shop.id, 0)),
                    category_counts=aggregate_category_counts(
                        category_codes_by_shop.get(shop.id, ())
                    ),
                    include_admin_note=True,
                    now=now,
                )
            ),
        )
        for shop in owner_shops
    ]
    return HostOverviewResponse(
        total_shops=len(owner_shops),
        total_stock_items=sum(stock_counts.values()),
        total_bills=sum(bill_counts.values()),
        shops=summaries,
    )


@app.patch("/api/host/shops/{shop_id}/subscription", response_model=HostShopSummary)
def update_shop_subscription_as_host(
    shop_id: int,
    payload: HostSubscriptionUpdate,
    _host: ShopAccount = Depends(require_host),
    db: Session = Depends(get_db),
):
    shop = db.query(ShopAccount).filter(ShopAccount.id == shop_id).first()
    if shop is None:
        raise HTTPException(status_code=404, detail="Shop account not found.")
    if shop.role == "host":
        raise HTTPException(
            status_code=400,
            detail="Host account subscription cannot be modified.",
        )

    fields_set = payload.model_fields_set
    if payload.clear_expiry and payload.extend_days is not None:
        raise HTTPException(
            status_code=400,
            detail="Cannot combine clear_expiry with extend_days in the same request.",
        )

    if "plan" in fields_set and payload.plan is not None:
        shop.plan = payload.plan
    if "is_trial" in fields_set and payload.is_trial is not None:
        shop.is_trial = payload.is_trial

    if payload.clear_expiry:
        shop.plan_expires_at = None
    elif "plan_expires_at" in fields_set:
        shop.plan_expires_at = normalize_utc_datetime(payload.plan_expires_at)

    if payload.extend_days is not None:
        now = utc_now()
        current_expiry = normalize_utc_datetime(shop.plan_expires_at)
        base = current_expiry if (current_expiry is not None and current_expiry > now) else now
        shop.plan_expires_at = base + timedelta(days=payload.extend_days)

    if "max_workers_override" in fields_set:
        shop.max_workers_override = payload.max_workers_override
    if "max_items_per_category_override" in fields_set:
        shop.max_items_per_category_override = payload.max_items_per_category_override
    if "admin_note" in fields_set:
        shop.admin_note = payload.admin_note

    db.commit()
    db.refresh(shop)
    return build_host_shop_summary(db, shop)


@app.post("/api/host/shops/{shop_id}/suspend", response_model=HostShopSummary)
def suspend_shop_as_host(
    shop_id: int,
    _host: ShopAccount = Depends(require_host),
    db: Session = Depends(get_db),
):
    shop = db.query(ShopAccount).filter(ShopAccount.id == shop_id).first()
    if shop is None:
        raise HTTPException(status_code=404, detail="Shop account not found.")
    if shop.role == "host":
        raise HTTPException(
            status_code=400,
            detail="Host accounts cannot be suspended.",
        )
    shop.access_status = "suspended"
    db.commit()
    db.refresh(shop)
    return build_host_shop_summary(db, shop)


@app.post("/api/host/shops/{shop_id}/unsuspend", response_model=HostShopSummary)
def unsuspend_shop_as_host(
    shop_id: int,
    _host: ShopAccount = Depends(require_host),
    db: Session = Depends(get_db),
):
    shop = db.query(ShopAccount).filter(ShopAccount.id == shop_id).first()
    if shop is None:
        raise HTTPException(status_code=404, detail="Shop account not found.")
    if shop.role == "host":
        raise HTTPException(
            status_code=400,
            detail="Host accounts cannot be modified.",
        )
    shop.access_status = "active"
    db.commit()
    db.refresh(shop)
    return build_host_shop_summary(db, shop)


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


ITEM_CODE_PATTERN = re.compile(r"^([a-zA-Z]+)(\d+)([a-zA-Z]*)$")


def parse_item_code(code: str) -> Optional[dict]:
    normalized = normalize_item_code(code)
    match = ITEM_CODE_PATTERN.match(normalized)
    if not match:
        return None
    prefix, number_str, suffix = match.group(1), match.group(2), match.group(3)
    return {
        "prefix": prefix,
        "number_str": number_str,
        "number_int": int(number_str),
        "base_code": f"{prefix}{number_str}",
        "suffix": suffix,
    }


def _bijective_base26_suffix(index: int) -> str:
    n = index + 1
    chars: list[str] = []
    while n > 0:
        n, rem = divmod(n - 1, 26)
        chars.append(chr(ord("a") + rem))
    return "".join(reversed(chars))


def next_batch_code(base_code: str, existing_codes) -> str:
    parsed = parse_item_code(base_code)
    canonical_base = parsed["base_code"] if parsed is not None else normalize_item_code(base_code)
    taken = {normalize_item_code(code) for code in existing_codes if code}
    idx = 0
    while True:
        candidate = f"{canonical_base}{_bijective_base26_suffix(idx)}"
        if candidate not in taken:
            return candidate
        idx += 1


def item_code_sort_key(code: str) -> tuple[int, str, int, int, str]:
    parsed = parse_item_code(code)
    if parsed is not None:
        suffix = parsed["suffix"]
        return (0, parsed["prefix"], parsed["number_int"], len(suffix), suffix)
    normalized = normalize_item_code(code)
    return (1, normalized, 0, 0, normalized)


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
        parsed = parse_item_code(code)
        if parsed is not None and parsed["prefix"] == prefix:
            highest = max(highest, parsed["number_int"])
    next_num = highest + 1
    return normalize_item_code(f"{prefix}{next_num:03d}")


def calculate_bill_days_ago(created_at_str: str) -> int:
    bill_dt_sl = parse_bill_datetime_sl(created_at_str)
    now_sl = get_sri_lanka_now()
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


def _allocate_bill_item_commissions(bill: Bill) -> list[float]:
    items = list(bill.items or [])
    total_comm = float(bill.card_commission_amount or 0.0)
    if bill.payment_method != "card" or total_comm <= 0.0 or not items:
        return [0.0 for _ in items]
    revenues = [float(item.selling_price) * int(item.quantity) for item in items]
    total_rev = sum(revenues)
    if total_rev <= 0.0:
        return [0.0 for _ in items]
    allocated = 0.0
    allocations: list[float] = []
    for idx, rev in enumerate(revenues):
        if idx == len(revenues) - 1:
            allocations.append(round_currency(total_comm - allocated))
        else:
            share = round_currency(total_comm * rev / total_rev)
            allocated += share
            allocations.append(share)
    return allocations


def _is_zero_breakdown_row(qty: int, revenue: float, cogs: float) -> bool:
    return qty == 0 and abs(revenue) < 0.005 and abs(cogs) < 0.005


def _backfill_return_snapshots_for_original_bills(
    db: Session, shop_id: int, original_bill_ids: set[int]
) -> None:
    """Populate missing snapshot columns on surviving BillReturnItem rows before bill deletion."""
    if not original_bill_ids:
        return
    pending_returns = (
        db.query(BillReturnItem)
        .filter(
            BillReturnItem.shop_id == shop_id,
            BillReturnItem.original_bill_id.in_(original_bill_ids),
            or_(
                BillReturnItem.category.is_(None),
                BillReturnItem.category == "",
                BillReturnItem.original_worker_id.is_(None),
                BillReturnItem.original_worker_name.is_(None),
                BillReturnItem.original_worker_name == "",
            ),
        )
        .all()
    )
    if not pending_returns:
        return

    class _ReturnHolder:
        def __init__(self, items: list[BillReturnItem]):
            self.returned_items = items

    enrichment = enrich_bill_return_items(
        db, shop_id, [_ReturnHolder(pending_returns)]  # type: ignore[list-item]
    )
    for ret in pending_returns:
        info = enrichment.get(ret.id, {})
        if not (ret.category and ret.category.strip()):
            cat_val = str(info.get("category") or "Uncategorized").strip()
            ret.category = (cat_val or "Uncategorized")[:60]
        if ret.original_worker_id is None and info.get("original_worker_id") is not None:
            ret.original_worker_id = int(info["original_worker_id"])  # type: ignore[arg-type]
        if not (ret.original_worker_name and ret.original_worker_name.strip()):
            wname_val = str(info.get("original_worker_name") or "Unassigned").strip()
            ret.original_worker_name = (wname_val or "Unassigned")[:120]
    db.flush()


def _build_yearly_report_summary(
    db: Session,
    shop: ShopAccount,
    report_year: int,
    year_bills: list[Bill],
    generated_at_iso: str,
) -> tuple[dict, Optional[str], Optional[str]]:
    sorted_bills = sorted(
        year_bills,
        key=lambda b: (parse_bill_datetime_sl(b.created_at), b.id),
    )
    bill_number_from = (
        sorted_bills[0].bill_number[:40] if sorted_bills else None
    )
    bill_number_to = (
        sorted_bills[-1].bill_number[:40] if sorted_bills else None
    )

    enrichment = enrich_bill_return_items(db, shop.id, sorted_bills)
    stock_items = (
        db.query(StockItem)
        .filter(StockItem.shop_id == shop.id)
        .order_by(func.lower(StockItem.code))
        .all()
    )
    shop_categories = (
        db.query(ShopCategory)
        .filter(ShopCategory.shop_id == shop.id)
        .all()
    )
    known_workers = (
        db.query(Worker)
        .filter(Worker.shop_id == shop.id)
        .all()
    )

    canonical_cat_by_lower: dict[str, str] = {}
    cat_by_prefix: dict[str, str] = {}
    for cat in shop_categories:
        clean_cat = (cat.name or "").strip()
        if not clean_cat:
            continue
        canonical_cat_by_lower[clean_cat.lower()] = clean_cat
        prefix = (cat.code_prefix or "").strip().lower()
        if prefix:
            cat_by_prefix[prefix] = clean_cat

    stock_by_code: dict[str, StockItem] = {
        normalize_item_code(item.code): item for item in stock_items
    }

    def canonical_cat(raw_name: Optional[str], item_code: str = "") -> str:
        cleaned = (raw_name or "").strip()
        if cleaned and cleaned.lower() != "uncategorized":
            return canonical_cat_by_lower.get(cleaned.lower(), cleaned)
        norm_code = normalize_item_code(item_code)
        if norm_code:
            st = stock_by_code.get(norm_code)
            if st and st.category and st.category.strip():
                st_clean = st.category.strip()
                return canonical_cat_by_lower.get(st_clean.lower(), st_clean)
            if len(norm_code) >= 2 and norm_code[:2] in cat_by_prefix:
                return cat_by_prefix[norm_code[:2]]
        if cleaned:
            return canonical_cat_by_lower.get(cleaned.lower(), cleaned)
        return "Uncategorized"

    # 1. Executive Summary & 2. Payment Breakdown
    total_bills = len(sorted_bills)
    regular_bills = sum(1 for b in sorted_bills if not b.is_exchange)
    exchange_bills = total_bills - regular_bills

    sold_units = 0
    returned_units = 0
    gross_income_raw = 0.0
    cogs_raw = 0.0
    card_commission_raw = 0.0
    unused_credit_raw = 0.0

    cash_bills_count = 0
    cash_total_raw = 0.0
    card_bills_count = 0
    card_gross_raw = 0.0
    card_comm_deducted_raw = 0.0
    card_rates: list[float] = []
    zero_pay_exchanges_count = 0

    month_buckets = {
        m_num: {
            "month": m_num,
            "month_name": m_name,
            "month_short": m_short,
            "bills": 0,
            "regular_bills": 0,
            "exchange_bills": 0,
            "sold_units": 0,
            "returned_units": 0,
            "gross_income": 0.0,
            "net_cogs": 0.0,
            "card_commission": 0.0,
        }
        for m_num, m_name, m_short in MONTH_NAMES
    }
    dow_buckets = {
        idx: {
            "day_index": idx,
            "day": day_name,
            "bills": 0,
            "net_units": 0,
            "gross_income": 0.0,
            "net_cogs": 0.0,
            "card_commission": 0.0,
        }
        for idx, day_name in enumerate(WEEKDAY_NAMES)
    }

    category_buckets: dict[str, dict] = {}
    product_buckets: dict[str, dict] = {}
    worker_buckets: dict[str, dict] = {}
    worker_key_by_name: dict[str, str] = {}
    for w in known_workers:
        w_clean = (w.name or "").strip()
        if w_clean:
            worker_key_by_name[w_clean.lower()] = f"id:{w.id}"

    def get_worker_bucket(w_id: Optional[int], w_name: Optional[str]) -> dict:
        clean_name = (w_name or "").strip() or "Unassigned"
        norm_name = clean_name.lower()
        if w_id is not None:
            key = f"id:{w_id}"
        else:
            key = worker_key_by_name.get(norm_name, f"name:{norm_name}")
        bucket = worker_buckets.get(key)
        if bucket is None:
            bucket = {
                "key": key,
                "worker_id": w_id,
                "worker_name": clean_name,
                "bills_handled": 0,
                "net_units": 0,
                "revenue": 0.0,
                "cogs": 0.0,
                "profit": 0.0,
            }
            worker_buckets[key] = bucket
            if w_id is not None and norm_name not in worker_key_by_name:
                worker_key_by_name[norm_name] = key
        return bucket

    return_credit_total_raw = 0.0
    exchange_new_items_total_raw = 0.0
    exchange_extra_paid_raw = 0.0
    returned_product_buckets: dict[str, dict] = {}

    for bill in sorted_bills:
        bill_dt_sl = parse_bill_datetime_sl(bill.created_at)
        bill_grand = float(bill.grand_total or 0.0)
        bill_comm = (
            float(bill.card_commission_amount or 0.0)
            if bill.payment_method == "card"
            else 0.0
        )

        gross_income_raw += bill_grand
        card_commission_raw += bill_comm

        is_zero_pay_exchange = bool(
            bill.is_exchange and round_currency(bill_grand) == 0.0
        )
        if is_zero_pay_exchange:
            zero_pay_exchanges_count += 1
        elif bill.payment_method == "card":
            card_bills_count += 1
            card_gross_raw += bill_grand
            card_comm_deducted_raw += bill_comm
            card_rates.append(float(bill.card_commission_rate or 0.0))
        else:
            cash_bills_count += 1
            cash_total_raw += bill_grand

        if bill.is_exchange:
            b_ret_credit = float(bill.return_credit_amount or 0.0)
            b_new_total = float(bill.new_items_total or 0.0)
            b_unused = max(0.0, b_ret_credit - b_new_total)
            unused_credit_raw += b_unused
            return_credit_total_raw += b_ret_credit
            exchange_new_items_total_raw += b_new_total
            exchange_extra_paid_raw += bill_grand

        m_bucket = month_buckets[bill_dt_sl.month]
        m_bucket["bills"] += 1
        if bill.is_exchange:
            m_bucket["exchange_bills"] += 1
        else:
            m_bucket["regular_bills"] += 1
        m_bucket["gross_income"] += bill_grand
        m_bucket["card_commission"] += bill_comm

        d_bucket = dow_buckets[bill_dt_sl.weekday()]
        d_bucket["bills"] += 1
        d_bucket["gross_income"] += bill_grand
        d_bucket["card_commission"] += bill_comm

        item_commissions = _allocate_bill_item_commissions(bill)
        bill_worker_keys: set[str] = set()

        for idx, item in enumerate(bill.items or []):
            qty = int(item.quantity)
            line_rev = float(item.selling_price) * qty
            line_cost = float(item.buying_price) * qty
            line_comm = item_commissions[idx]
            code_key = normalize_item_code(item.item_code)
            cat_name = canonical_cat(item.category, code_key)

            sold_units += qty
            cogs_raw += line_cost
            m_bucket["sold_units"] += qty
            m_bucket["net_cogs"] += line_cost
            d_bucket["net_units"] += qty
            d_bucket["net_cogs"] += line_cost

            cat_key = cat_name.lower()
            c_bucket = category_buckets.get(cat_key)
            if c_bucket is None:
                c_bucket = {
                    "category": cat_name,
                    "net_qty": 0,
                    "revenue": 0.0,
                    "cogs": 0.0,
                    "profit": 0.0,
                }
                category_buckets[cat_key] = c_bucket
            c_bucket["net_qty"] += qty
            c_bucket["revenue"] += line_rev
            c_bucket["cogs"] += line_cost
            c_bucket["profit"] += line_rev - line_cost - line_comm

            p_bucket = product_buckets.get(code_key)
            if p_bucket is None:
                p_bucket = {
                    "item_code": code_key or item.item_code,
                    "item_name": item.item_name,
                    "category": cat_name,
                    "sold_qty": 0,
                    "returned_qty": 0,
                    "net_qty": 0,
                    "revenue": 0.0,
                    "cogs": 0.0,
                    "profit": 0.0,
                }
                product_buckets[code_key] = p_bucket
            p_bucket["sold_qty"] += qty
            p_bucket["net_qty"] += qty
            p_bucket["revenue"] += line_rev
            p_bucket["cogs"] += line_cost
            p_bucket["profit"] += line_rev - line_cost - line_comm

            w_bucket = get_worker_bucket(item.worker_id, item.worker_name)
            w_bucket["net_units"] += qty
            w_bucket["revenue"] += line_rev
            w_bucket["cogs"] += line_cost
            w_bucket["profit"] += line_rev - line_cost - line_comm
            bill_worker_keys.add(w_bucket["key"])

        for ret in bill.returned_items or []:
            r_qty = int(ret.quantity)
            r_credit = (
                float(ret.line_total)
                if ret.line_total is not None
                else float(ret.unit_price) * r_qty
            )
            r_cost = float(ret.buying_price) * r_qty
            code_key = normalize_item_code(ret.item_code)
            ret_info = enrichment.get(ret.id, {})
            cat_name = canonical_cat(
                str(ret_info.get("category") or ret.category or ""),
                code_key,
            )

            returned_units += r_qty
            cogs_raw -= r_cost
            m_bucket["returned_units"] += r_qty
            m_bucket["net_cogs"] -= r_cost
            d_bucket["net_units"] -= r_qty
            d_bucket["net_cogs"] -= r_cost

            cat_key = cat_name.lower()
            c_bucket = category_buckets.get(cat_key)
            if c_bucket is None:
                c_bucket = {
                    "category": cat_name,
                    "net_qty": 0,
                    "revenue": 0.0,
                    "cogs": 0.0,
                    "profit": 0.0,
                }
                category_buckets[cat_key] = c_bucket
            c_bucket["net_qty"] -= r_qty
            c_bucket["revenue"] -= r_credit
            c_bucket["cogs"] -= r_cost
            c_bucket["profit"] -= r_credit - r_cost

            p_bucket = product_buckets.get(code_key)
            if p_bucket is None:
                p_bucket = {
                    "item_code": code_key or ret.item_code,
                    "item_name": ret.item_name,
                    "category": cat_name,
                    "sold_qty": 0,
                    "returned_qty": 0,
                    "net_qty": 0,
                    "revenue": 0.0,
                    "cogs": 0.0,
                    "profit": 0.0,
                }
                product_buckets[code_key] = p_bucket
            elif (
                p_bucket["category"] == "Uncategorized"
                and cat_name != "Uncategorized"
            ):
                p_bucket["category"] = cat_name
            p_bucket["returned_qty"] += r_qty
            p_bucket["net_qty"] -= r_qty
            p_bucket["revenue"] -= r_credit
            p_bucket["cogs"] -= r_cost
            p_bucket["profit"] -= r_credit - r_cost

            orig_wid = ret_info.get("original_worker_id")
            orig_wname = str(ret_info.get("original_worker_name") or "Unassigned")
            w_bucket = get_worker_bucket(
                int(orig_wid) if orig_wid is not None else None,
                orig_wname,
            )
            w_bucket["net_units"] -= r_qty
            w_bucket["revenue"] -= r_credit
            w_bucket["cogs"] -= r_cost
            w_bucket["profit"] -= r_credit - r_cost
            bill_worker_keys.add(w_bucket["key"])

            rp_bucket = returned_product_buckets.get(code_key)
            if rp_bucket is None:
                rp_bucket = {
                    "item_code": code_key or ret.item_code,
                    "item_name": ret.item_name,
                    "category": cat_name,
                    "returned_qty": 0,
                    "return_credit": 0.0,
                }
                returned_product_buckets[code_key] = rp_bucket
            rp_bucket["returned_qty"] += r_qty
            rp_bucket["return_credit"] += r_credit

        for w_key in bill_worker_keys:
            worker_buckets[w_key]["bills_handled"] += 1

    net_units_sold = sold_units - returned_units
    gross_income = round_currency(gross_income_raw)
    net_cogs = round_currency(cogs_raw)
    card_commission = round_currency(card_commission_raw)
    net_profit = round_currency(gross_income - net_cogs - card_commission)
    profit_margin_pct = (
        round_currency((net_profit / gross_income) * 100.0)
        if gross_income > 0.0
        else 0.0
    )
    avg_bill_value = (
        round_currency(gross_income / total_bills) if total_bills > 0 else 0.0
    )
    unused_exchange_credit = round_currency(unused_credit_raw)

    card_gross_total = round_currency(card_gross_raw)
    card_comm_deducted = round_currency(card_comm_deducted_raw)
    if card_gross_total > 0.0:
        avg_card_rate = round_currency(
            (card_comm_deducted / card_gross_total) * 100.0
        )
    elif card_rates:
        avg_card_rate = round_currency(sum(card_rates) / len(card_rates))
    else:
        avg_card_rate = 0.0

    # 3. Monthly Breakdown
    months_rows: list[dict] = []
    for m_num, _, _ in MONTH_NAMES:
        mb = month_buckets[m_num]
        m_gross = round_currency(mb["gross_income"])
        m_cogs = round_currency(mb["net_cogs"])
        m_comm = round_currency(mb["card_commission"])
        m_profit = round_currency(m_gross - m_cogs - m_comm)
        m_margin = (
            round_currency((m_profit / m_gross) * 100.0)
            if m_gross > 0.0
            else 0.0
        )
        months_rows.append(
            {
                "month": mb["month"],
                "month_name": mb["month_name"],
                "month_short": mb["month_short"],
                "bills": mb["bills"],
                "regular_bills": mb["regular_bills"],
                "exchange_bills": mb["exchange_bills"],
                "net_units": mb["sold_units"] - mb["returned_units"],
                "returned_units": mb["returned_units"],
                "gross_income": m_gross,
                "net_cogs": m_cogs,
                "card_commission": m_comm,
                "net_profit": m_profit,
                "profit_margin_pct": m_margin,
            }
        )
    active_months = [m for m in months_rows if m["bills"] > 0]
    best_pool = active_months if active_months else months_rows
    best_m = max(
        best_pool,
        key=lambda m: (m["gross_income"], m["net_profit"], m["bills"]),
    )
    slow_pool = active_months if len(active_months) >= 2 else months_rows
    slow_m = min(
        slow_pool,
        key=lambda m: (m["gross_income"], m["net_profit"], m["bills"]),
    )

    # 4. Day-of-week Pattern (Monday-Sunday)
    dow_rows: list[dict] = []
    for idx in range(7):
        dbk = dow_buckets[idx]
        d_gross = round_currency(dbk["gross_income"])
        d_cogs = round_currency(dbk["net_cogs"])
        d_comm = round_currency(dbk["card_commission"])
        d_profit = round_currency(d_gross - d_cogs - d_comm)
        dow_rows.append(
            {
                "day_index": idx,
                "day": dbk["day"],
                "bills": dbk["bills"],
                "net_units": dbk["net_units"],
                "gross_income": d_gross,
                "net_profit": d_profit,
            }
        )

    # 5. Category Breakdown
    filtered_cats = []
    for entry in category_buckets.values():
        rev = round_currency(entry["revenue"])
        cgs = round_currency(entry["cogs"])
        prf = round_currency(entry["profit"])
        if _is_zero_breakdown_row(entry["net_qty"], rev, cgs):
            continue
        filtered_cats.append(
            {
                "category": entry["category"],
                "net_qty": entry["net_qty"],
                "revenue": rev,
                "cogs": cgs,
                "profit": prf,
            }
        )
    cat_rev_denom = sum(c["revenue"] for c in filtered_cats)
    category_rows = [
        {
            "category": c["category"],
            "net_qty": c["net_qty"],
            "revenue": c["revenue"],
            "share_pct": (
                round_currency((c["revenue"] / cat_rev_denom) * 100.0)
                if cat_rev_denom > 0.0
                else 0.0
            ),
            "cogs": c["cogs"],
            "profit": c["profit"],
            "margin_pct": (
                round_currency((c["profit"] / c["revenue"]) * 100.0)
                if c["revenue"] > 0.0
                else 0.0
            ),
        }
        for c in sorted(
            filtered_cats,
            key=lambda x: (-x["net_qty"], -x["revenue"], x["category"].lower()),
        )
    ]

    # 6. Product Breakdown (ranked best-selling first; omit exact-zero rows; keep cross-year negatives)
    product_rows = []
    for entry in product_buckets.values():
        rev = round_currency(entry["revenue"])
        cgs = round_currency(entry["cogs"])
        prf = round_currency(entry["profit"])
        if _is_zero_breakdown_row(entry["net_qty"], rev, cgs):
            continue
        product_rows.append(
            {
                "item_code": entry["item_code"],
                "item_name": entry["item_name"],
                "category": entry["category"],
                "sold_qty": entry["sold_qty"],
                "returned_qty": entry["returned_qty"],
                "net_qty": entry["net_qty"],
                "revenue": rev,
                "cogs": cgs,
                "profit": prf,
                "margin_pct": (
                    round_currency((prf / rev) * 100.0) if rev > 0.0 else 0.0
                ),
            }
        )
    product_rows.sort(
        key=lambda x: (-x["net_qty"], -x["revenue"], x["item_code"])
    )

    # 7. Worker Breakdown (net of returns credited/debited to original seller)
    filtered_workers = []
    for entry in worker_buckets.values():
        rev = round_currency(entry["revenue"])
        cgs = round_currency(entry["cogs"])
        prf = round_currency(entry["profit"])
        if _is_zero_breakdown_row(entry["net_units"], rev, cgs):
            continue
        filtered_workers.append(
            {
                "worker_id": entry["worker_id"],
                "worker_name": entry["worker_name"],
                "bills_handled": entry["bills_handled"],
                "net_units": entry["net_units"],
                "revenue": rev,
                "cogs": cgs,
                "profit": prf,
            }
        )
    worker_rows = [
        {
            **w,
            "share_pct": (
                round_currency((w["revenue"] / gross_income) * 100.0)
                if gross_income > 0.0
                else 0.0
            ),
        }
        for w in sorted(
            filtered_workers,
            key=lambda x: (-x["revenue"], -x["net_units"], x["worker_name"].lower()),
        )
    ]

    # 8. Returns Summary
    top_returned = [
        {
            "item_code": rp["item_code"],
            "item_name": rp["item_name"],
            "category": rp["category"],
            "returned_qty": rp["returned_qty"],
            "return_credit": round_currency(rp["return_credit"]),
        }
        for rp in sorted(
            returned_product_buckets.values(),
            key=lambda x: (-x["returned_qty"], -x["return_credit"], x["item_code"]),
        )[:10]
    ]

    # 9. Stock Snapshot (buying_price * quantity only; StockItem has no catalog selling price)
    stock_cat_buckets: dict[str, dict] = {}
    for st in stock_items:
        st_cat = canonical_cat(st.category, st.code)
        st_key = st_cat.lower()
        sb = stock_cat_buckets.get(st_key)
        if sb is None:
            sb = {
                "category": st_cat,
                "skus": 0,
                "units": 0,
                "inventory_cost": 0.0,
                "out_of_stock_count": 0,
            }
            stock_cat_buckets[st_key] = sb
        qty = int(st.quantity)
        sb["skus"] += 1
        sb["units"] += qty
        sb["inventory_cost"] += float(st.buying_price) * qty
        if qty <= 0:
            sb["out_of_stock_count"] += 1

    stock_by_cat_rows = [
        {
            "category": sb["category"],
            "skus": sb["skus"],
            "units": sb["units"],
            "inventory_cost": round_currency(sb["inventory_cost"]),
            "out_of_stock_count": sb["out_of_stock_count"],
        }
        for sb in sorted(
            stock_cat_buckets.values(),
            key=lambda x: (-x["inventory_cost"], -x["units"], x["category"].lower()),
        )
    ]

    summary = {
        "meta": {
            "shop_name": shop.shop_name,
            "owner_name": shop.owner_name,
            "report_year": report_year,
            "date_range": f"{report_year}-01-01 to {report_year}-12-31",
            "generated_at": generated_at_iso,
            "bill_number_from": bill_number_from,
            "bill_number_to": bill_number_to,
            "total_archived_bills": total_bills,
        },
        "executive_summary": {
            "total_bills": total_bills,
            "regular_bills": regular_bills,
            "exchange_bills": exchange_bills,
            "net_units_sold": net_units_sold,
            "returned_units": returned_units,
            "gross_income": gross_income,
            "net_cogs": net_cogs,
            "card_commission": card_commission,
            "net_profit": net_profit,
            "profit_margin_pct": profit_margin_pct,
            "avg_bill_value": avg_bill_value,
            "unused_exchange_credit": unused_exchange_credit,
        },
        "payment_breakdown": {
            "cash_bills": cash_bills_count,
            "cash_total": round_currency(cash_total_raw),
            "card_bills": card_bills_count,
            "card_gross_total": card_gross_total,
            "card_commission_deducted": card_comm_deducted,
            "card_net_total": round_currency(card_gross_total - card_comm_deducted),
            "avg_card_commission_rate_pct": avg_card_rate,
            "zero_pay_exchange_bills": zero_pay_exchanges_count,
        },
        "monthly_breakdown": {
            "months": months_rows,
            "best_month": {
                "month": best_m["month"],
                "month_name": best_m["month_name"],
                "bills": best_m["bills"],
                "gross_income": best_m["gross_income"],
                "net_profit": best_m["net_profit"],
            },
            "slowest_month": {
                "month": slow_m["month"],
                "month_name": slow_m["month_name"],
                "bills": slow_m["bills"],
                "gross_income": slow_m["gross_income"],
                "net_profit": slow_m["net_profit"],
            },
        },
        "day_of_week_pattern": dow_rows,
        "category_breakdown": category_rows,
        "product_breakdown": product_rows,
        "worker_breakdown": worker_rows,
        "returns_summary": {
            "exchange_count": exchange_bills,
            "returned_units": returned_units,
            "return_credit_total": round_currency(return_credit_total_raw),
            "new_items_total": round_currency(exchange_new_items_total_raw),
            "extra_paid_total": round_currency(exchange_extra_paid_raw),
            "unused_credit_total": unused_exchange_credit,
            "top_returned_products": top_returned,
        },
        "stock_snapshot": {
            "total_skus": len(stock_items),
            "total_units": sum(int(st.quantity) for st in stock_items),
            "total_inventory_cost": round_currency(
                sum(float(st.buying_price) * int(st.quantity) for st in stock_items)
            ),
            "out_of_stock_count": sum(
                1 for st in stock_items if int(st.quantity) <= 0
            ),
            "by_category": stock_by_cat_rows,
        },
    }
    return summary, bill_number_from, bill_number_to


def ensure_year_rollover(db: Session, shop_id: int) -> None:
    """Lazy per-shop year-end archival and rolling 10-day prior-year bill purge."""
    now_sl = get_sri_lanka_now()
    today_sl = now_sl.date()
    today_sl_str = today_sl.isoformat()
    current_year = today_sl.year

    # O(1) Fast-Exit: zero bill scans once today's check has completed
    shop_cached = db.get(ShopAccount, shop_id)
    if shop_cached is None:
        return
    if shop_cached.last_rollover_check_date == today_sl_str:
        return

    try:
        shop = (
            db.query(ShopAccount)
            .populate_existing()
            .filter(ShopAccount.id == shop_id)
            .with_for_update()
            .first()
        )
        if shop is None:
            return
        if shop.last_rollover_check_date == today_sl_str:
            return

        last_archived = int(shop.last_archived_year or 0)
        bill_timestamps = (
            db.query(Bill.id, Bill.created_at)
            .filter(Bill.shop_id == shop_id)
            .all()
        )

        prior_bill_ids_by_year: dict[int, list[int]] = {}
        purge_bill_ids: list[int] = []
        all_prior_bill_ids: set[int] = set()

        for bill_id, created_at_str in bill_timestamps:
            bill_date_sl = parse_bill_datetime_sl(created_at_str).date()
            if bill_date_sl.year < current_year:
                all_prior_bill_ids.add(bill_id)
                if bill_date_sl.year > last_archived:
                    prior_bill_ids_by_year.setdefault(bill_date_sl.year, []).append(
                        bill_id
                    )
                if (today_sl - bill_date_sl).days > RETURN_WINDOW_DAYS:
                    purge_bill_ids.append(bill_id)

        # Backfill snapshots on any surviving BillReturnItem referencing prior-year bills before deletion
        if all_prior_bill_ids:
            _backfill_return_snapshots_for_original_bills(
                db, shop_id, all_prior_bill_ids
            )

        # Step A — Archive completed prior calendar year(s)
        if not all_prior_bill_ids and last_archived < current_year - 1:
            shop.last_archived_year = current_year - 1
        elif prior_bill_ids_by_year:
            generated_at_iso = now_sl.isoformat()
            for year_y in sorted(prior_bill_ids_by_year.keys()):
                y_ids = prior_bill_ids_by_year[year_y]
                year_bills = (
                    db.query(Bill)
                    .options(
                        selectinload(Bill.items),
                        selectinload(Bill.returned_items),
                    )
                    .filter(Bill.shop_id == shop_id, Bill.id.in_(y_ids))
                    .all()
                )
                if not year_bills:
                    continue
                existing_report = (
                    db.query(YearlyReport.id)
                    .filter(
                        YearlyReport.shop_id == shop_id,
                        YearlyReport.report_year == year_y,
                    )
                    .first()
                )
                if existing_report is None:
                    summary_dict, bill_from, bill_to = _build_yearly_report_summary(
                        db, shop, year_y, year_bills, generated_at_iso
                    )
                    try:
                        with db.begin_nested():
                            db.add(
                                YearlyReport(
                                    shop_id=shop_id,
                                    report_year=year_y,
                                    summary_json=json.dumps(
                                        summary_dict, ensure_ascii=False
                                    ),
                                    generated_at=generated_at_iso,
                                    bill_number_from=bill_from,
                                    bill_number_to=bill_to,
                                )
                            )
                            db.flush()
                    except IntegrityError:
                        pass
                shop.last_archived_year = max(
                    int(shop.last_archived_year or 0), year_y
                )
            if int(shop.last_archived_year or 0) < current_year - 1:
                shop.last_archived_year = current_year - 1

        # Step B — Rolling 10-day purge (prior-year bills ONLY)
        if purge_bill_ids:
            _backfill_return_snapshots_for_original_bills(
                db, shop_id, set(purge_bill_ids)
            )
            db.query(BillReturnItem).filter(
                BillReturnItem.shop_id == shop_id,
                BillReturnItem.exchange_bill_id.in_(purge_bill_ids),
            ).delete(synchronize_session=False)
            db.query(BillReturnItem).filter(
                BillReturnItem.shop_id == shop_id,
                BillReturnItem.original_bill_id.in_(purge_bill_ids),
            ).update(
                {BillReturnItem.original_bill_id: None},
                synchronize_session=False,
            )
            db.query(Bill).filter(
                Bill.shop_id == shop_id,
                Bill.original_bill_id.in_(purge_bill_ids),
            ).update(
                {Bill.original_bill_id: None},
                synchronize_session=False,
            )
            db.query(BillItem).filter(
                BillItem.bill_id.in_(purge_bill_ids)
            ).delete(synchronize_session=False)
            db.query(Bill).filter(
                Bill.shop_id == shop_id,
                Bill.id.in_(purge_bill_ids),
            ).delete(synchronize_session=False)

        shop.last_rollover_check_date = today_sl_str
        db.commit()
    except Exception:
        db.rollback()
        raise


@app.get("/api/stock", response_model=List[StockResponse])
def list_stock(
    current_shop: ShopAccount = Depends(require_read_access),
    db: Session = Depends(get_db),
):
    ensure_year_rollover(db, current_shop.id)
    items = (
        db.query(StockItem)
        .filter(StockItem.shop_id == current_shop.id)
        .all()
    )
    items.sort(key=lambda item: item_code_sort_key(item.code))
    return items


@app.get("/api/stock/next-code/{category}")
def get_next_code(
    category: str,
    current_shop: ShopAccount = Depends(require_read_access),
    db: Session = Depends(get_db),
):
    return {"code": next_item_code(db, current_shop.id, category)}


@app.post("/api/stock", response_model=StockResponse, status_code=status.HTTP_201_CREATED)
def create_stock_item(
    payload: StockCreate,
    current_shop: ShopAccount = Depends(require_write_access),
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
    limits = get_effective_limits(current_shop)
    max_items_per_category = limits["max_items_per_category"]
    if max_items_per_category is not None:
        category_prefix = extract_item_code_prefix(category.code_prefix)
        current_count = count_stock_items_by_prefix(db, current_shop.id, category_prefix)
        if current_count >= max_items_per_category:
            raise CodedHTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=(
                    f"Category '{category.name}' ({category_prefix}) has reached the "
                    f"limit of {max_items_per_category} items for your current plan. "
                    "Upgrade to add more items."
                ),
                code="LIMIT_STOCK_CATEGORY",
            )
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
    current_shop: ShopAccount = Depends(require_owner_unlock_write),
    db: Session = Depends(get_db),
):
    item = (
        db.query(StockItem)
        .filter(StockItem.id == item_id, StockItem.shop_id == current_shop.id)
        .with_for_update()
        .first()
    )
    if item is None:
        raise HTTPException(status_code=404, detail="Stock item not found.")
    item.quantity += payload.quantity
    db.commit()
    db.refresh(item)
    return item


@app.put("/api/stock/{item_id}", response_model=StockResponse)
@app.patch("/api/stock/{item_id}", response_model=StockResponse)
def update_stock_item(
    item_id: int,
    payload: StockUpdate,
    current_shop: ShopAccount = Depends(require_owner_unlock_write),
    db: Session = Depends(get_db),
):
    item = (
        db.query(StockItem)
        .filter(StockItem.id == item_id, StockItem.shop_id == current_shop.id)
        .with_for_update()
        .first()
    )
    if item is None:
        raise HTTPException(status_code=404, detail="Stock item not found.")

    updates = payload.model_dump(exclude_unset=True)
    if "name" in updates:
        raw_name = updates["name"]
        if raw_name is None:
            submitted_name = item.name
        else:
            submitted_name = raw_name.strip()
            if not submitted_name:
                raise HTTPException(status_code=422, detail="Item name cannot be empty.")
    else:
        submitted_name = item.name

    existing_price = round_currency(item.buying_price)
    if "buying_price" in updates and updates["buying_price"] is not None:
        if updates["buying_price"] <= 0:
            raise HTTPException(
                status_code=400,
                detail="Buying price must be greater than 0.",
            )
        new_price = round_currency(updates["buying_price"])
    else:
        new_price = existing_price

    added_quantity = updates.get("added_quantity")
    legacy_add_quantity = updates.get("add_quantity")
    has_direct_quantity = "quantity" in updates and updates["quantity"] is not None

    if added_quantity is not None:
        effective_added_qty = added_quantity
    elif legacy_add_quantity is not None:
        if legacy_add_quantity < 0:
            raise HTTPException(
                status_code=400,
                detail="Additional stock quantity cannot be negative.",
            )
        effective_added_qty = legacy_add_quantity
    else:
        effective_added_qty = 0

    # Mode 1: Price correction / name edit (no stock added)
    if effective_added_qty == 0:
        item.name = submitted_name
        item.buying_price = new_price
        if has_direct_quantity and added_quantity is None and legacy_add_quantity is None:
            item.quantity = updates["quantity"]
        db.commit()
        db.refresh(item)
        return StockResponse.model_validate(item).model_copy(
            update={"batch_action": "updated_in_place", "source_item_code": None}
        )

    # Mode 2: Restock at same price
    if new_price == existing_price:
        item.name = submitted_name
        item.buying_price = existing_price
        item.quantity += effective_added_qty
        db.commit()
        db.refresh(item)
        return StockResponse.model_validate(item).model_copy(
            update={"batch_action": "restocked_same_price", "source_item_code": None}
        )

    # Mode 3: Restock at different price (keep source row intact)
    source_code = normalize_item_code(item.code)
    parsed_source = parse_item_code(source_code)
    base_code = parsed_source["base_code"] if parsed_source is not None else source_code

    candidates = (
        db.query(StockItem)
        .filter(
            StockItem.shop_id == current_shop.id,
            func.lower(StockItem.code).like(f"{base_code}%"),
        )
        .order_by(StockItem.id)
        .with_for_update()
        .all()
    )
    family_items = []
    for cand in candidates:
        parsed_cand = parse_item_code(cand.code)
        if parsed_cand is not None and parsed_cand["base_code"] == base_code:
            family_items.append(cand)

    matching_sibling = next(
        (
            sib
            for sib in family_items
            if sib.id != item.id
            and sib.category.strip().lower() == item.category.strip().lower()
            and round_currency(sib.buying_price) == new_price
        ),
        None,
    )
    if matching_sibling is not None:
        matching_sibling.quantity += effective_added_qty
        db.commit()
        db.refresh(matching_sibling)
        return StockResponse.model_validate(matching_sibling).model_copy(
            update={
                "batch_action": "restocked_existing_batch",
                "source_item_code": source_code,
            }
        )

    limits = get_effective_limits(current_shop)
    max_items_per_category = limits["max_items_per_category"]
    if max_items_per_category is not None:
        category_prefix = extract_item_code_prefix(item.code)
        current_count = count_stock_items_by_prefix(db, current_shop.id, category_prefix)
        if current_count >= max_items_per_category:
            raise CodedHTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=(
                    f"Category '{item.category}' ({category_prefix}) has reached the "
                    f"limit of {max_items_per_category} items for your current plan. "
                    "Upgrade to add more items."
                ),
                code="LIMIT_STOCK_CATEGORY",
            )

    existing_shop_codes = [cand.code for cand in candidates]
    next_code = next_batch_code(base_code, existing_shop_codes)
    new_batch = StockItem(
        shop_id=current_shop.id,
        code=next_code,
        category=item.category,
        name=submitted_name or item.name,
        buying_price=new_price,
        quantity=effective_added_qty,
    )
    db.add(new_batch)
    try:
        db.commit()
        db.refresh(new_batch)
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail="Could not allocate a unique batch item code. Please retry.",
        )
    return StockResponse.model_validate(new_batch).model_copy(
        update={
            "batch_action": "created_price_batch",
            "source_item_code": source_code,
        }
    )


@app.delete("/api/stock/{item_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_stock_item(
    item_id: int,
    current_shop: ShopAccount = Depends(require_owner_unlock_write),
    db: Session = Depends(get_db),
):
    item = (
        db.query(StockItem)
        .filter(StockItem.id == item_id, StockItem.shop_id == current_shop.id)
        .with_for_update()
        .first()
    )
    if item is None:
        raise HTTPException(status_code=404, detail="Stock item not found.")
    db.delete(item)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@app.get("/api/workers", response_model=List[WorkerResponse])
def list_workers(
    current_shop: ShopAccount = Depends(require_read_access),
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
    current_shop: ShopAccount = Depends(require_write_access),
    db: Session = Depends(get_db),
):
    name = payload.name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="Worker name cannot be empty.")
    limits = get_effective_limits(current_shop)
    max_workers = limits["max_workers"]
    if max_workers is not None:
        active_worker_count = int(
            db.query(func.count(Worker.id))
            .filter(Worker.shop_id == current_shop.id, Worker.is_active.is_(True))
            .scalar()
            or 0
        )
        if active_worker_count >= max_workers:
            raise CodedHTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=(
                    f"Worker limit reached ({max_workers} active workers for your "
                    "current plan). Upgrade to add more workers."
                ),
                code="LIMIT_WORKERS",
            )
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
    current_shop: ShopAccount = Depends(require_write_access),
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
    current_shop: ShopAccount = Depends(require_write_access),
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
    year: Optional[int] = Query(default=None, ge=1970, le=9999),
    days: int | None = Query(default=None, ge=1, le=3650),
    start_date: str | None = Query(default=None),
    end_date: str | None = Query(default=None),
    limit: int = Query(default=500, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
    current_shop: ShopAccount = Depends(require_read_access),
    db: Session = Depends(get_db),
):
    if year is not None and (
        days is not None or start_date is not None or end_date is not None
    ):
        raise HTTPException(
            status_code=422,
            detail="Use only one of year, days, or a start_date/end_date range.",
        )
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

    ensure_year_rollover(db, current_shop.id)

    start_bound: Optional[datetime] = None
    end_bound: Optional[datetime] = None
    end_inclusive = False

    if year is not None:
        start_bound = datetime(year, 1, 1, 0, 0, 0, tzinfo=SRI_LANKA_TZ)
        end_bound = datetime(year, 12, 31, 23, 59, 59, 999999, tzinfo=SRI_LANKA_TZ)
        end_inclusive = True
    elif days is not None:
        cutoff_sl_date = get_sri_lanka_now().date() - timedelta(days=days)
        start_bound = datetime.combine(
            cutoff_sl_date, datetime_time.min, tzinfo=SRI_LANKA_TZ
        )
    elif start_date is not None and end_date is not None:
        start_bound = parse_bill_date_bound(start_date, is_end=False)
        end_bound = parse_bill_date_bound(end_date, is_end=True)
        if start_bound >= end_bound:
            raise HTTPException(status_code=422, detail="end_date must be later than start_date.")

    candidate_query = db.query(Bill.id, Bill.created_at).filter(
        Bill.shop_id == current_shop.id
    )
    if start_bound is not None:
        coarse_start = (start_bound - timedelta(days=2)).strftime("%Y-%m-%d")
        candidate_query = candidate_query.filter(Bill.created_at >= coarse_start)
    if end_bound is not None:
        coarse_end = (end_bound + timedelta(days=3)).strftime("%Y-%m-%d")
        candidate_query = candidate_query.filter(Bill.created_at < coarse_end)

    matched_pairs: list[tuple[datetime, int]] = []
    for bill_id, created_at_str in candidate_query.all():
        bill_dt_sl = parse_bill_datetime_sl(created_at_str)
        if start_bound is not None and bill_dt_sl < start_bound:
            continue
        if end_bound is not None:
            if end_inclusive and bill_dt_sl > end_bound:
                continue
            if not end_inclusive and bill_dt_sl >= end_bound:
                continue
        matched_pairs.append((bill_dt_sl, bill_id))

    matched_pairs.sort(key=lambda pair: (pair[0], pair[1]), reverse=True)
    paged_ids = [bill_id for _, bill_id in matched_pairs[offset : offset + limit]]
    if not paged_ids:
        return []

    loaded_bills = (
        db.query(Bill)
        .options(selectinload(Bill.items), selectinload(Bill.returned_items))
        .filter(Bill.shop_id == current_shop.id, Bill.id.in_(paged_ids))
        .all()
    )
    bill_by_id = {bill.id: bill for bill in loaded_bills}
    bills = [bill_by_id[bid] for bid in paged_ids if bid in bill_by_id]
    enrichment = enrich_bill_return_items(db, current_shop.id, bills)
    return [serialize_bill(bill, enrichment) for bill in bills]


@app.get("/api/yearly-reports", response_model=List[YearlyReportListItem])
def list_yearly_reports(
    current_shop: ShopAccount = Depends(require_read_access),
    db: Session = Depends(get_db),
):
    ensure_year_rollover(db, current_shop.id)
    reports = (
        db.query(YearlyReport)
        .filter(YearlyReport.shop_id == current_shop.id)
        .order_by(YearlyReport.report_year.desc(), YearlyReport.id.desc())
        .all()
    )
    items: list[YearlyReportListItem] = []
    for report in reports:
        try:
            parsed = json.loads(report.summary_json)
        except (ValueError, TypeError):
            parsed = {}
        meta = parsed.get("meta") if isinstance(parsed, dict) else {}
        exec_sum = (
            parsed.get("executive_summary") if isinstance(parsed, dict) else {}
        )
        meta = meta if isinstance(meta, dict) else {}
        exec_sum = exec_sum if isinstance(exec_sum, dict) else {}
        items.append(
            YearlyReportListItem(
                id=report.id,
                report_year=report.report_year,
                generated_at=report.generated_at,
                bill_number_from=report.bill_number_from,
                bill_number_to=report.bill_number_to,
                total_archived_bills=int(
                    meta.get(
                        "total_archived_bills",
                        exec_sum.get("total_bills", 0),
                    )
                ),
                net_profit=float(exec_sum.get("net_profit", 0.0)),
                gross_income=float(exec_sum.get("gross_income", 0.0)),
            )
        )
    return items


@app.get(
    "/api/yearly-reports/{year}",
    response_model=YearlyReportDetailResponse,
)
def get_yearly_report(
    year: int,
    current_shop: ShopAccount = Depends(require_read_access),
    db: Session = Depends(get_db),
):
    ensure_year_rollover(db, current_shop.id)
    report = (
        db.query(YearlyReport)
        .filter(
            YearlyReport.shop_id == current_shop.id,
            YearlyReport.report_year == year,
        )
        .first()
    )
    if report is None:
        raise HTTPException(
            status_code=404,
            detail=f"Yearly report for {year} was not found.",
        )
    return YearlyReportDetailResponse.model_validate_json(report.summary_json)


@app.delete(
    "/api/yearly-reports/{year}",
    status_code=status.HTTP_204_NO_CONTENT,
)
def delete_yearly_report(
    year: int,
    current_shop: ShopAccount = Depends(require_owner_unlock_write),
    db: Session = Depends(get_db),
):
    ensure_year_rollover(db, current_shop.id)
    report = (
        db.query(YearlyReport)
        .filter(
            YearlyReport.shop_id == current_shop.id,
            YearlyReport.report_year == year,
        )
        .first()
    )
    if report is None:
        raise HTTPException(
            status_code=404,
            detail=f"Yearly report for {year} was not found.",
        )
    db.delete(report)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@app.get("/api/bills/return-lookup/{bill_number_input}", response_model=ReturnLookupResponse)
def lookup_bill_for_return(
    bill_number_input: str,
    current_shop: ShopAccount = Depends(require_read_access),
    db: Session = Depends(get_db),
):
    require_feature(current_shop, "returns_exchange")
    ensure_year_rollover(db, current_shop.id)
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
    current_shop: ShopAccount = Depends(require_write_access),
    db: Session = Depends(get_db),
):
    require_feature(current_shop, "returns_exchange")
    ensure_year_rollover(db, current_shop.id)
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
                        "line_total": round_currency(unit_price * take),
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
        return_credit_amount = round_currency(
            sum(row["line_total"] for row in return_rows_to_create)
        )
        new_items_total = round_currency(
            sum(line.quantity * line.selling_price for line, _, _ in resolved_new)
        )
        extra_to_pay = round_currency(max(0.0, new_items_total - return_credit_amount))

        if extra_to_pay == 0.0:
            payment_method = "cash"
            card_commission_rate = 0.0
            card_commission_amount = 0.0
        elif payload.payment_method == "card":
            payment_method = "card"
            can_apply_commission = bool(
                get_effective_features(current_shop).get("bank_commission", False)
            )
            card_commission_rate = (
                float(current_shop.card_commission_rate)
                if can_apply_commission
                else 0.0
            )
            card_commission_amount = (
                round_currency(extra_to_pay * (card_commission_rate / 100.0))
                if can_apply_commission
                else 0.0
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
            created_at=get_sri_lanka_now().astimezone(timezone.utc).isoformat(),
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
            bound = datetime.combine(parsed_date, datetime_time.min, tzinfo=SRI_LANKA_TZ)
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
    current_shop: ShopAccount = Depends(require_write_access),
    db: Session = Depends(get_db),
):
    ensure_year_rollover(db, current_shop.id)
    try:
        requested_codes = sorted(
            {normalize_item_code(line.item_code) for line in payload.items}
        )
        locked_stock = (
            db.query(StockItem)
            .filter(
                func.lower(StockItem.code).in_(requested_codes),
                StockItem.shop_id == current_shop.id,
            )
            .order_by(StockItem.id)
            .with_for_update()
            .all()
        )
        stock_by_code: dict[str, StockItem] = {
            normalize_item_code(item.code): item for item in locked_stock
        }
        requested: dict[int, int] = {}
        resolved = []
        for line in payload.items:
            normalized_code = normalize_item_code(line.item_code)
            item = stock_by_code.get(normalized_code)
            if item is None:
                raise HTTPException(
                    status_code=404,
                    detail=f"Stock item {line.item_code} was not found.",
                )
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

        total_amount = round_currency(
            sum(line.quantity * line.selling_price for line, _, _ in resolved)
        )
        can_apply_commission = bool(
            get_effective_features(current_shop).get("bank_commission", False)
        )
        card_commission_rate = (
            float(current_shop.card_commission_rate)
            if payload.payment_method == "card" and can_apply_commission
            else 0.0
        )
        card_commission_amount = (
            round_currency(total_amount * (card_commission_rate / 100.0))
            if payload.payment_method == "card" and can_apply_commission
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
            created_at=get_sri_lanka_now().astimezone(timezone.utc).isoformat(),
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
    current_shop: ShopAccount = Depends(require_write_access),
    db: Session = Depends(get_db),
):
    ensure_year_rollover(db, current_shop.id)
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
        if parse_bill_datetime_sl(bill.created_at).date().year < get_sri_lanka_now().date().year:
            raise HTTPException(
                status_code=400,
                detail="Cannot edit a bill from an archived previous year. Use the Return / Exchange flow instead.",
            )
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

        total_amount = round_currency(
            sum(line.quantity * line.selling_price for line, _, _ in resolved)
        )
        can_apply_commission = bool(
            get_effective_features(current_shop).get("bank_commission", False)
        )
        if payload.payment_method == "card" and can_apply_commission:
            card_commission_rate = (
                float(bill.card_commission_rate)
                if bill.payment_method == "card" and bill.card_commission_rate > 0
                else float(
                    current_shop.card_commission_rate
                    if current_shop.card_commission_rate is not None
                    else 3.0
                )
            )
            card_commission_amount = round_currency(
                total_amount * (card_commission_rate / 100.0)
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
    current_shop: ShopAccount = Depends(require_write_access),
    db: Session = Depends(get_db),
):
    require_feature(current_shop, "backup_restore")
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
