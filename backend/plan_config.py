"""Central subscription plan configuration, status computation, and enforcement helpers."""

import math
import re
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, Optional

from fastapi import HTTPException, status
from sqlalchemy import func
from sqlalchemy.orm import Session


TRIAL_DAYS = 30
DEFAULT_BILL_FOOTER_TEXT = "Thank you for shopping with us!"
VALID_PLANS = ("mini", "medium", "large")
VALID_ACCESS_STATUSES = ("active", "suspended")
FEATURE_KEYS = (
    "returns_exchange",
    "dashboard_extended_periods",
    "bank_commission",
    "pdf_full_suite",
    "backup_restore",
    "custom_bill_footer",
)

PLAN_CONFIG: Dict[str, Dict[str, Any]] = {
    "mini": {
        "label": "Mini Scale",
        "limits": {
            "max_workers": 5,
            "max_items_per_category": 1000,
        },
        "features": {
            "returns_exchange": False,
            "dashboard_extended_periods": False,
            "bank_commission": False,
            "pdf_full_suite": False,
            "backup_restore": False,
            "custom_bill_footer": False,
        },
    },
    "medium": {
        "label": "Medium Scale",
        "limits": {
            "max_workers": 10,
            "max_items_per_category": 5000,
        },
        "features": {
            "returns_exchange": True,
            "dashboard_extended_periods": True,
            "bank_commission": True,
            "pdf_full_suite": True,
            "backup_restore": True,
            "custom_bill_footer": True,
        },
    },
    "large": {
        "label": "Large Scale",
        "limits": {
            "max_workers": None,
            "max_items_per_category": None,
        },
        "features": {
            "returns_exchange": True,
            "dashboard_extended_periods": True,
            "bank_commission": True,
            "pdf_full_suite": True,
            "backup_restore": True,
            "custom_bill_footer": True,
        },
    },
}

FEATURE_LOCKED_MESSAGES: Dict[str, str] = {
    "returns_exchange": "Returns & Exchange requires the Medium Scale plan or higher.",
    "dashboard_extended_periods": (
        "Monthly and yearly dashboard periods require the Medium Scale plan or higher."
    ),
    "bank_commission": "Bank commission settings require the Medium Scale plan or higher.",
    "pdf_full_suite": "Full PDF report suite requires the Medium Scale plan or higher.",
    "backup_restore": "Backup restore requires the Medium Scale plan or higher.",
    "custom_bill_footer": (
        "Custom bill footer and barcode sticker note require the Medium Scale plan or higher."
    ),
}

SUSPENDED_MESSAGE = (
    "Your account has been suspended. Please contact support to reactivate."
)
EXPIRED_MESSAGE = (
    "Your plan has expired. Your account is in read-only mode — contact us to renew."
)


class CodedHTTPException(HTTPException):
    """HTTPException carrying a machine-readable error code alongside detail."""

    def __init__(self, status_code: int, detail: str, code: str) -> None:
        super().__init__(status_code=status_code, detail=detail)
        self.code = code


def utc_now() -> datetime:
    """Return the current timezone-aware UTC datetime."""
    return datetime.now(timezone.utc)


def normalize_utc_datetime(value: Optional[datetime]) -> Optional[datetime]:
    """Normalize naive or aware datetimes to timezone-aware UTC."""
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def extract_item_code_prefix(code: str) -> str:
    """Extract uppercase letter prefix from an item code (e.g., 'sh1001' -> 'SH')."""
    cleaned = (code or "").strip()
    match = re.match(r"^([A-Za-z]+)", cleaned)
    return match.group(1).upper() if match else cleaned.upper()


def get_shop_plan_key(shop: Any) -> str:
    """Return normalized plan key; host accounts always operate on 'large'."""
    if getattr(shop, "role", None) == "host":
        return "large"
    raw = (getattr(shop, "plan", None) or "large").strip().lower()
    return raw if raw in PLAN_CONFIG else "large"


def get_shop_access_status(shop: Any) -> str:
    """Return normalized stored access_status; host accounts are always 'active'."""
    if getattr(shop, "role", None) == "host":
        return "active"
    raw = (getattr(shop, "access_status", None) or "active").strip().lower()
    return raw if raw in VALID_ACCESS_STATUSES else "active"


def get_effective_limits(shop: Any) -> Dict[str, Optional[int]]:
    """Resolve effective worker and per-category stock limits honoring host overrides."""
    max_workers_override = getattr(shop, "max_workers_override", None)
    max_items_override = getattr(shop, "max_items_per_category_override", None)
    if getattr(shop, "role", None) == "host":
        return {
            "max_workers": None,
            "max_items_per_category": None,
            "max_workers_override": max_workers_override,
            "max_items_per_category_override": max_items_override,
        }

    plan_limits = PLAN_CONFIG[get_shop_plan_key(shop)]["limits"]
    return {
        "max_workers": (
            max_workers_override
            if max_workers_override is not None
            else plan_limits["max_workers"]
        ),
        "max_items_per_category": (
            max_items_override
            if max_items_override is not None
            else plan_limits["max_items_per_category"]
        ),
        "max_workers_override": max_workers_override,
        "max_items_per_category_override": max_items_override,
    }


def get_effective_features(shop: Any) -> Dict[str, bool]:
    """Return feature flag mapping for the shop's plan (host gets all True)."""
    if getattr(shop, "role", None) == "host":
        return {key: True for key in FEATURE_KEYS}
    return dict(PLAN_CONFIG[get_shop_plan_key(shop)]["features"])


def get_shop_receipt_settings_payload(shop: Any) -> Dict[str, Any]:
    """Resolve raw and effective receipt footer / barcode sticker note settings for a shop."""
    can_customize = bool(get_effective_features(shop).get("custom_bill_footer", False))
    raw_footer = getattr(shop, "bill_footer_text", None) or ""
    trimmed_footer = raw_footer.strip()
    raw_align = (getattr(shop, "bill_footer_align", None) or "center").strip().lower()
    normalized_align = raw_align if raw_align in ("left", "center") else "center"
    raw_note = getattr(shop, "barcode_label_note", None) or ""
    trimmed_note = raw_note.strip()
    note_bold = bool(getattr(shop, "barcode_label_note_bold", False))
    note_uppercase = bool(getattr(shop, "barcode_label_note_uppercase", False))

    return {
        "bill_footer_text": raw_footer,
        "effective_bill_footer_text": (
            trimmed_footer
            if can_customize and trimmed_footer
            else DEFAULT_BILL_FOOTER_TEXT
        ),
        "bill_footer_align": normalized_align if can_customize else "center",
        "barcode_label_note": raw_note,
        "effective_barcode_label_note": trimmed_note if can_customize else "",
        "barcode_label_note_bold": note_bold if can_customize else False,
        "barcode_label_note_uppercase": note_uppercase if can_customize else False,
        "default_bill_footer_text": DEFAULT_BILL_FOOTER_TEXT,
    }


def get_effective_status(shop: Any, now: Optional[datetime] = None) -> str:
    """Dynamically compute effective subscription status without cron jobs."""
    if getattr(shop, "role", None) == "host":
        return "active"
    if get_shop_access_status(shop) == "suspended":
        return "suspended"
    current = normalize_utc_datetime(now) or utc_now()
    expires_at = normalize_utc_datetime(getattr(shop, "plan_expires_at", None))
    if expires_at is not None and current > expires_at:
        return "expired"
    if bool(getattr(shop, "is_trial", False)):
        return "trial"
    return "active"


def compute_days_remaining(
    expires_at: Optional[datetime],
    now: Optional[datetime] = None,
) -> Optional[int]:
    """Return integer ceiling days remaining (0 or negative if expired), or None."""
    normalized_expiry = normalize_utc_datetime(expires_at)
    if normalized_expiry is None:
        return None
    current = normalize_utc_datetime(now) or utc_now()
    delta_seconds = (normalized_expiry - current).total_seconds()
    return int(math.ceil(delta_seconds / 86400.0))


def aggregate_category_counts(codes: Iterable[str]) -> Dict[str, int]:
    """Count stock item rows grouped by uppercase item-code prefix."""
    counts: Dict[str, int] = {}
    for code in codes:
        prefix = extract_item_code_prefix(code)
        counts[prefix] = counts.get(prefix, 0) + 1
    return dict(sorted(counts.items()))


def build_subscription_payload(
    shop: Any,
    *,
    workers_count: int,
    category_counts: Dict[str, int],
    include_admin_note: bool = False,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    """Assemble the serialized subscription payload from pre-aggregated counts."""
    current = normalize_utc_datetime(now) or utc_now()
    is_host = getattr(shop, "role", None) == "host"
    expires_at = None if is_host else normalize_utc_datetime(getattr(shop, "plan_expires_at", None))
    plan_key = get_shop_plan_key(shop)
    access_status = get_shop_access_status(shop)
    effective_status = get_effective_status(shop, now=current)
    is_trial = False if is_host else bool(getattr(shop, "is_trial", False))

    payload: Dict[str, Any] = {
        "plan": plan_key,
        "is_trial": is_trial,
        "access_status": access_status,
        "effective_status": effective_status,
        "plan_expires_at": expires_at,
        "days_remaining": compute_days_remaining(expires_at, now=current),
        "limits": get_effective_limits(shop),
        "features": get_effective_features(shop),
        "usage": {
            "workers_count": int(workers_count),
            "total_stock_items": sum(category_counts.values()),
            "category_counts": dict(sorted(category_counts.items())),
        },
    }
    if include_admin_note:
        payload["admin_note"] = getattr(shop, "admin_note", None)
    return payload


def get_shop_subscription_payload(
    db: Session,
    shop: Any,
    *,
    include_admin_note: bool = False,
) -> Dict[str, Any]:
    """Query usage counts and build a shop's full subscription payload."""
    from models import StockItem, Worker

    workers_count = int(
        db.query(func.count(Worker.id))
        .filter(Worker.shop_id == shop.id, Worker.is_active.is_(True))
        .scalar()
        or 0
    )
    stock_codes = (
        db.query(StockItem.code)
        .filter(StockItem.shop_id == shop.id)
        .all()
    )
    category_counts = aggregate_category_counts(code for (code,) in stock_codes)
    return build_subscription_payload(
        shop,
        workers_count=workers_count,
        category_counts=category_counts,
        include_admin_note=include_admin_note,
    )


def count_stock_items_by_prefix(db: Session, shop_id: int, prefix: str) -> int:
    """Count StockItem rows in shop_id whose item code shares the given prefix."""
    from models import StockItem

    target_prefix = extract_item_code_prefix(prefix)
    codes = (
        db.query(StockItem.code)
        .filter(StockItem.shop_id == shop_id)
        .all()
    )
    return sum(1 for (code,) in codes if extract_item_code_prefix(code) == target_prefix)


def assert_not_suspended(shop: Any) -> None:
    """Block suspended non-host shops with 403 ACCOUNT_SUSPENDED."""
    if get_effective_status(shop) == "suspended":
        raise CodedHTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=SUSPENDED_MESSAGE,
            code="ACCOUNT_SUSPENDED",
        )


def assert_write_allowed(shop: Any) -> None:
    """Block suspended and expired non-host shops from mutating endpoints."""
    effective_status = get_effective_status(shop)
    if effective_status == "suspended":
        raise CodedHTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=SUSPENDED_MESSAGE,
            code="ACCOUNT_SUSPENDED",
        )
    if effective_status == "expired":
        raise CodedHTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=EXPIRED_MESSAGE,
            code="PLAN_EXPIRED",
        )


def require_feature(shop: Any, feature_key: str) -> None:
    """Ensure the shop's plan includes feature_key; otherwise raise 403 FEATURE_LOCKED."""
    if getattr(shop, "role", None) == "host":
        return
    features = get_effective_features(shop)
    if not features.get(feature_key, False):
        message = FEATURE_LOCKED_MESSAGES.get(
            feature_key,
            "This feature requires the Medium Scale plan or higher.",
        )
        raise CodedHTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=message,
            code="FEATURE_LOCKED",
        )
