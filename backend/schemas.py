from datetime import datetime
from typing import List, Optional

from pydantic import BaseModel, ConfigDict, Field


CATEGORIES = (
    "Shirts",
    "Denims",
    "Trousers",
    "Shorts",
    "Sarongs",
    "Underwear",
    "Others",
)


class StockCreate(BaseModel):
    category: str
    name: str = Field(min_length=1, max_length=200)
    buying_price: float = Field(gt=0, allow_inf_nan=False)
    quantity: int = Field(ge=0)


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


class BillCreate(BaseModel):
    customer_name: str = Field(default="", max_length=200)
    items: List[SaleItemCreate] = Field(min_length=1)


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


class BillResponse(BaseModel):
    id: int
    bill_number: str
    customer_name: str
    created_at: str
    grand_total: float
    items: List[BillItemResponse]
