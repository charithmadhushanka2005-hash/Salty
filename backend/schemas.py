from datetime import datetime
import re
from typing import List, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator


def normalize_item_code(code: str) -> str:
    return code.strip().lower()


class StockCreate(BaseModel):
    category: str
    name: str = Field(min_length=1, max_length=200)
    buying_price: float = Field(gt=0, allow_inf_nan=False)
    quantity: int = Field(ge=0)


class CategoryCreate(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    code_prefix: str

    @field_validator("name", mode="before")
    @classmethod
    def normalize_name(cls, value: str) -> str:
        return value.strip() if isinstance(value, str) else value

    @field_validator("code_prefix", mode="before")
    @classmethod
    def normalize_code_prefix(cls, value: str) -> str:
        normalized = value.strip().lower() if isinstance(value, str) else value
        if not isinstance(normalized, str) or re.fullmatch(r"[a-z]{2}", normalized) is None:
            raise ValueError(
                "Code initial must be exactly 2 English letters (e.g., ja)."
            )
        return normalized


class CategoryResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    code_prefix: str
    is_default: bool
    created_at: str


class StockUpdate(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=200)
    buying_price: Optional[float] = Field(default=None, allow_inf_nan=False)
    added_quantity: Optional[int] = Field(default=None, ge=0)
    add_quantity: Optional[int] = Field(default=None)
    quantity: Optional[int] = Field(default=None, ge=0)


class RestockRequest(BaseModel):
    quantity: int = Field(gt=0)


class StockResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    code: str
    name: str
    category: str
    buying_price: float
    quantity: int
    created_at: datetime
    batch_action: Optional[str] = None
    source_item_code: Optional[str] = None

class WorkerCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)


class WorkerUpdate(BaseModel):
    name: str = Field(min_length=1, max_length=120)


class WorkerResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    is_active: bool


class SaleItemCreate(BaseModel):
    item_code: str = Field(min_length=1)
    quantity: int = Field(gt=0)
    selling_price: float = Field(gt=0, allow_inf_nan=False)
    worker_id: int = Field(gt=0)

    @field_validator("item_code", mode="before")
    @classmethod
    def validate_item_code(cls, value: str) -> str:
        return normalize_item_code(value) if isinstance(value, str) else value


class BillCreate(BaseModel):
    customer_name: str = Field(default="", max_length=200)
    customer_phone: Optional[str] = Field(default=None, max_length=30)
    payment_method: Literal["cash", "card"] = "cash"
    items: List[SaleItemCreate] = Field(min_length=1)


class SaleItemUpdate(BaseModel):
    item_code: str = Field(min_length=1)
    quantity: int
    selling_price: float = Field(gt=0, allow_inf_nan=False)
    worker_id: Optional[int] = Field(default=None, gt=0)

    @field_validator("item_code", mode="before")
    @classmethod
    def validate_item_code(cls, value: str) -> str:
        return normalize_item_code(value) if isinstance(value, str) else value


class BillUpdate(BaseModel):
    customer_name: Optional[str] = Field(default=None, max_length=200)
    customer_phone: Optional[str] = Field(default=None, max_length=30)
    payment_method: Literal["cash", "card"]
    items: List[SaleItemUpdate] = Field(default_factory=list)


class BillItemResponse(BaseModel):
    id: int
    stock_item_id: int
    item_code: str
    item_name: str
    category: str
    quantity: int
    buying_price: float
    selling_price: float
    worker_id: int
    worker_name: str
    row_total: float


class BillReturnItemInput(BaseModel):
    item_code: str = Field(min_length=1)
    quantity: int = Field(ge=1)

    @field_validator("item_code", mode="before")
    @classmethod
    def validate_item_code(cls, value: str) -> str:
        return normalize_item_code(value) if isinstance(value, str) else value


class BillReturnItemResponse(BaseModel):
    id: int
    item_code: str
    item_name: str
    quantity: int
    unit_price: float
    buying_price: float
    line_total: float
    original_bill_id: Optional[int] = None
    original_bill_item_id: Optional[int] = None
    category: Optional[str] = None
    original_worker_id: Optional[int] = None
    original_worker_name: Optional[str] = None


class ReturnLookupItem(BaseModel):
    item_code: str
    item_name: str
    sold_qty: int
    already_returned_qty: int
    remaining_returnable_qty: int
    sold_unit_price: float


class ReturnLookupResponse(BaseModel):
    bill_id: int
    bill_number: str
    created_at: str
    days_ago: int
    grand_total: float
    payment_method: Literal["cash", "card"]
    customer_phone: Optional[str] = None
    worker_name: str
    items: List[ReturnLookupItem]


class ExchangeBillCreate(BaseModel):
    original_bill_id: int = Field(gt=0)
    returned_items: List[BillReturnItemInput] = Field(default_factory=list)
    new_items: List[SaleItemCreate] = Field(default_factory=list)
    payment_method: Literal["cash", "card"] = "cash"
    customer_name: str = Field(default="", max_length=200)
    customer_phone: Optional[str] = Field(default=None, max_length=30)


class BillResponse(BaseModel):
    id: int
    bill_number: str
    customer_name: str
    customer_phone: Optional[str] = None
    payment_method: Literal["cash", "card"]
    card_commission_rate: float
    card_commission_amount: float
    created_at: str
    grand_total: float
    is_exchange: bool = False
    original_bill_id: Optional[int] = None
    original_bill_number: Optional[str] = None
    return_credit_amount: float = 0.0
    new_items_total: float = 0.0
    items: List[BillItemResponse]
    returned_items: List[BillReturnItemResponse] = Field(default_factory=list)


class ShopRegisterRequest(BaseModel):
    shop_name: str = Field(min_length=1, max_length=150)
    owner_name: str = Field(min_length=1, max_length=150)
    phone_number: str = Field(min_length=1, max_length=30)
    password: str = Field(min_length=4, max_length=128)
    owner_sudo_password: str = Field(min_length=6, max_length=128)


class ShopLoginRequest(BaseModel):
    phone_number: str = Field(min_length=1, max_length=30)
    password: str = Field(min_length=1, max_length=128)


class SubscriptionLimitsResponse(BaseModel):
    max_workers: Optional[int] = None
    max_items_per_category: Optional[int] = None
    max_workers_override: Optional[int] = None
    max_items_per_category_override: Optional[int] = None


class SubscriptionFeaturesResponse(BaseModel):
    returns_exchange: bool
    dashboard_extended_periods: bool
    bank_commission: bool
    pdf_full_suite: bool
    backup_restore: bool
    custom_bill_footer: bool


class ReceiptSettingsResponse(BaseModel):
    bill_footer_text: str = ""
    effective_bill_footer_text: str
    bill_footer_align: Literal["left", "center"] = "center"
    barcode_label_note: str = ""
    effective_barcode_label_note: str = ""
    barcode_label_note_bold: bool = False
    barcode_label_note_uppercase: bool = False
    default_bill_footer_text: str


class SubscriptionUsageResponse(BaseModel):
    workers_count: int
    total_stock_items: int
    category_counts: dict[str, int] = Field(default_factory=dict)


class ShopSubscriptionResponse(BaseModel):
    plan: Literal["mini", "medium", "large"]
    is_trial: bool
    access_status: Literal["active", "suspended"]
    effective_status: Literal["active", "trial", "expired", "suspended"]
    plan_expires_at: Optional[datetime] = None
    days_remaining: Optional[int] = None
    limits: SubscriptionLimitsResponse
    features: SubscriptionFeaturesResponse
    usage: SubscriptionUsageResponse


class HostShopSubscriptionResponse(ShopSubscriptionResponse):
    admin_note: Optional[str] = None


class ShopUserResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    shop_name: str
    owner_name: str
    phone_number: str
    role: str
    card_commission_rate: float
    brand_logo_data_url: Optional[str] = None
    subscription: Optional[ShopSubscriptionResponse] = None
    receipt_settings: Optional[ReceiptSettingsResponse] = None


class OwnerVerifySudoRequest(BaseModel):
    sudo_password: str = Field(min_length=1, max_length=128)


class OwnerVerifySudoResponse(BaseModel):
    owner_token: str
    expires_in_seconds: int = 1800


class OwnerChangeSudoPasswordRequest(BaseModel):
    current_sudo_password: str = Field(min_length=1, max_length=128)
    new_sudo_password: str = Field(min_length=6, max_length=128)


class OwnerOkResponse(BaseModel):
    ok: bool = True


class OwnerLogoUpdateRequest(BaseModel):
    brand_logo_data_url: str = Field(min_length=1)


class OwnerLogoResponse(BaseModel):
    brand_logo_data_url: Optional[str] = None


class OwnerReceiptSettingsUpdateRequest(BaseModel):
    bill_footer_text: Optional[str] = ""
    bill_footer_align: Literal["left", "center"] = "center"
    barcode_label_note: Optional[str] = ""
    barcode_label_note_bold: bool = False
    barcode_label_note_uppercase: bool = False

    @field_validator("bill_footer_text", mode="before")
    @classmethod
    def normalize_bill_footer_text(cls, value: Optional[str]) -> str:
        if value is None:
            return ""
        if not isinstance(value, str):
            raise ValueError("Bill footer text must be a string.")
        normalized = value.replace("\r\n", "\n").replace("\r", "\n")
        cleaned = "\n".join(line.rstrip() for line in normalized.split("\n")).strip()
        if len(cleaned) > 400:
            raise ValueError("Bill footer text must not exceed 400 characters.")
        return cleaned

    @field_validator("bill_footer_align", mode="before")
    @classmethod
    def normalize_bill_footer_align(cls, value: object) -> object:
        if isinstance(value, str):
            return value.strip().lower()
        return value

    @field_validator("barcode_label_note", mode="before")
    @classmethod
    def normalize_barcode_label_note(cls, value: Optional[str]) -> str:
        if value is None:
            return ""
        if not isinstance(value, str):
            raise ValueError("Barcode label note must be a string.")
        cleaned = re.sub(r"\s+", " ", value).strip()
        if len(cleaned) > 32:
            raise ValueError("Barcode label note must not exceed 32 characters.")
        return cleaned


class ShopSettingsUpdate(BaseModel):
    card_commission_rate: float = Field(ge=0, le=100, allow_inf_nan=False)


class AuthResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    user: ShopUserResponse


class HostShopSummary(BaseModel):
    id: int
    shop_name: str
    owner_name: str
    phone_number: str
    created_at: str
    stock_count: int
    worker_count: int
    bill_count: int
    subscription: HostShopSubscriptionResponse


class HostSubscriptionUpdate(BaseModel):
    plan: Optional[Literal["mini", "medium", "large"]] = None
    is_trial: Optional[bool] = None
    plan_expires_at: Optional[datetime] = None
    extend_days: Optional[int] = Field(default=None, gt=0)
    clear_expiry: Optional[bool] = None
    max_workers_override: Optional[int] = Field(default=None, ge=0)
    max_items_per_category_override: Optional[int] = Field(default=None, ge=0)
    admin_note: Optional[str] = None


class HostOverviewResponse(BaseModel):
    total_shops: int
    total_stock_items: int
    total_bills: int
    shops: List[HostShopSummary]


class HostStorageTableResponse(BaseModel):
    table_name: str
    row_count: int
    size_bytes: Optional[int] = None
    dead_tuples: int = 0


class HostStorageResponse(BaseModel):
    database: Literal["postgresql", "sqlite"]
    database_size_bytes: int
    database_size_mb: float
    quota_bytes: int
    quota_percent: float
    tables: List[HostStorageTableResponse]


class BackupStockItem(BaseModel):
    id: int = Field(gt=0)
    code: str = Field(min_length=1, max_length=50)
    name: str = Field(min_length=1, max_length=255)
    category: str = Field(min_length=1, max_length=100)
    buying_price: float = Field(ge=0, allow_inf_nan=False)
    quantity: int = Field(ge=0)
    created_at: Optional[datetime] = None

    @field_validator("code", mode="before")
    @classmethod
    def validate_code(cls, value: str) -> str:
        return normalize_item_code(value) if isinstance(value, str) else value


class BackupWorker(BaseModel):
    id: int = Field(gt=0)
    name: str = Field(min_length=1, max_length=150)
    is_active: bool = True


class BackupBill(BaseModel):
    id: int = Field(gt=0)
    bill_number: str = Field(min_length=1, max_length=100)
    customer_name: str = Field(default="", max_length=255)
    customer_phone: Optional[str] = Field(default=None, max_length=30)
    payment_method: Literal["cash", "card"] = "cash"
    card_commission_rate: float = Field(default=0.0, ge=0, le=100, allow_inf_nan=False)
    card_commission_amount: float = Field(default=0.0, ge=0, allow_inf_nan=False)
    created_at: str = Field(min_length=1, max_length=100)
    grand_total: float = Field(ge=0, allow_inf_nan=False)


class BackupBillItem(BaseModel):
    id: int = Field(gt=0)
    bill_id: int = Field(gt=0)
    stock_item_id: int = Field(gt=0)
    item_code: str = Field(min_length=1, max_length=50)
    item_name: str = Field(min_length=1, max_length=255)
    category: str = Field(min_length=1, max_length=100)
    quantity: int = Field(gt=0)
    buying_price: float = Field(ge=0, allow_inf_nan=False)
    selling_price: float = Field(ge=0, allow_inf_nan=False)
    worker_id: int = Field(gt=0)
    worker_name: str = Field(min_length=1, max_length=150)

    @field_validator("item_code", mode="before")
    @classmethod
    def validate_item_code(cls, value: str) -> str:
        return normalize_item_code(value) if isinstance(value, str) else value


class BackupRestoreRequest(BaseModel):
    stock_items: List[BackupStockItem]
    workers: List[BackupWorker]
    bills: List[BackupBill]
    bill_items: List[BackupBillItem] = Field(default_factory=list)


class BackupRestoreResponse(BaseModel):
    restored_workers: int
    restored_stock_items: int
    restored_bills: int
    restored_bill_items: int


class YearlyReportListItem(BaseModel):
    id: int
    report_year: int
    generated_at: str
    bill_number_from: Optional[str] = None
    bill_number_to: Optional[str] = None
    total_archived_bills: int
    net_profit: float
    gross_income: float


class YearlyReportMeta(BaseModel):
    shop_name: str
    owner_name: str
    report_year: int
    date_range: str
    generated_at: str
    bill_number_from: Optional[str] = None
    bill_number_to: Optional[str] = None
    total_archived_bills: int


class YearlyExecutiveSummary(BaseModel):
    total_bills: int
    regular_bills: int
    exchange_bills: int
    net_units_sold: int
    returned_units: int
    gross_income: float
    net_cogs: float
    card_commission: float
    net_profit: float
    profit_margin_pct: float
    avg_bill_value: float
    unused_exchange_credit: float


class YearlyPaymentBreakdown(BaseModel):
    cash_bills: int
    cash_total: float
    card_bills: int
    card_gross_total: float
    card_commission_deducted: float
    card_net_total: float
    avg_card_commission_rate_pct: float
    zero_pay_exchange_bills: int


class YearlyMonthRow(BaseModel):
    month: int
    month_name: str
    month_short: str
    bills: int
    regular_bills: int
    exchange_bills: int
    net_units: int
    returned_units: int
    gross_income: float
    net_cogs: float
    card_commission: float
    net_profit: float
    profit_margin_pct: float


class YearlyMonthHighlight(BaseModel):
    month: int
    month_name: str
    bills: int
    gross_income: float
    net_profit: float


class YearlyMonthlyBreakdown(BaseModel):
    months: List[YearlyMonthRow]
    best_month: YearlyMonthHighlight
    slowest_month: YearlyMonthHighlight


class YearlyDayOfWeekRow(BaseModel):
    day_index: int
    day: str
    bills: int
    net_units: int
    gross_income: float
    net_profit: float


class YearlyCategoryRow(BaseModel):
    category: str
    net_qty: int
    revenue: float
    share_pct: float
    cogs: float
    profit: float
    margin_pct: float


class YearlyProductRow(BaseModel):
    item_code: str
    item_name: str
    category: str
    sold_qty: int
    returned_qty: int
    net_qty: int
    revenue: float
    cogs: float
    profit: float
    margin_pct: float


class YearlyWorkerRow(BaseModel):
    worker_id: Optional[int] = None
    worker_name: str
    bills_handled: int
    net_units: int
    revenue: float
    cogs: float
    profit: float
    share_pct: float


class YearlyReturnedProductRow(BaseModel):
    item_code: str
    item_name: str
    category: str
    returned_qty: int
    return_credit: float


class YearlyReturnsSummary(BaseModel):
    exchange_count: int
    returned_units: int
    return_credit_total: float
    new_items_total: float
    extra_paid_total: float
    unused_credit_total: float
    top_returned_products: List[YearlyReturnedProductRow]


class YearlyStockCategoryRow(BaseModel):
    category: str
    skus: int
    units: int
    inventory_cost: float
    out_of_stock_count: int


class YearlyStockSnapshot(BaseModel):
    total_skus: int
    total_units: int
    total_inventory_cost: float
    out_of_stock_count: int
    by_category: List[YearlyStockCategoryRow]


class YearlyReportDetailResponse(BaseModel):
    model_config = ConfigDict(extra="allow")

    meta: YearlyReportMeta
    executive_summary: YearlyExecutiveSummary
    payment_breakdown: YearlyPaymentBreakdown
    monthly_breakdown: YearlyMonthlyBreakdown
    day_of_week_pattern: List[YearlyDayOfWeekRow]
    category_breakdown: List[YearlyCategoryRow]
    product_breakdown: List[YearlyProductRow]
    worker_breakdown: List[YearlyWorkerRow]
    returns_summary: YearlyReturnsSummary
    stock_snapshot: YearlyStockSnapshot
