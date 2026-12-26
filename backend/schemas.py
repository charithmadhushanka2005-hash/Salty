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
    buying_price: Optional[float] = Field(default=None, gt=0, allow_inf_nan=False)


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


class ShopLoginRequest(BaseModel):
    phone_number: str = Field(min_length=1, max_length=30)
    password: str = Field(min_length=1, max_length=128)


class ShopUserResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    shop_name: str
    owner_name: str
    phone_number: str
    role: str
    card_commission_rate: float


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
