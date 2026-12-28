from datetime import datetime, timezone

from sqlalchemy import (
    BigInteger,
    Boolean,
    Column,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import relationship

from database import Base


DEFAULT_CATEGORIES = (
    ("Shirts", "sh"),
    ("Denims", "de"),
    ("Trousers", "tr"),
    ("Shorts", "so"),
    ("Sarongs", "sa"),
    ("Underwear", "un"),
    ("Others", "ot"),
)


class ShopAccount(Base):
    __tablename__ = "shops"

    id = Column(Integer, primary_key=True)
    shop_name = Column(String(150), nullable=False)
    owner_name = Column(String(150), nullable=False)
    phone_number = Column(String(30), unique=True, nullable=False, index=True)
    password_hash = Column(String(255), nullable=False)
    owner_sudo_password_hash = Column(String(255), nullable=True)
    brand_logo_data_url = Column(Text, nullable=True)
    bill_footer_text = Column(Text, nullable=True)
    bill_footer_align = Column(String(10), nullable=False, default="center")
    barcode_label_note = Column(String(40), nullable=True)
    barcode_label_note_bold = Column(Boolean, nullable=False, default=False)
    barcode_label_note_uppercase = Column(Boolean, nullable=False, default=False)
    role = Column(String(20), nullable=False, default="owner")
    is_active = Column(Boolean, nullable=False, default=True)
    card_commission_rate = Column(Float, nullable=False, default=3.0)
    next_bill_seq = Column(BigInteger, nullable=False, default=10001)
    last_archived_year = Column(Integer, nullable=False, default=0)
    last_rollover_check_date = Column(String(10), nullable=True)
    plan = Column(String(20), nullable=False, default="large")
    is_trial = Column(Boolean, nullable=False, default=False)
    access_status = Column(String(20), nullable=False, default="active")
    plan_expires_at = Column(DateTime(timezone=True), nullable=True)
    max_workers_override = Column(Integer, nullable=True)
    max_items_per_category_override = Column(Integer, nullable=True)
    admin_note = Column(Text, nullable=True)
    created_at = Column(
        String(50),
        nullable=False,
        default=lambda: datetime.now(timezone.utc).isoformat(),
    )

    stock_items = relationship("StockItem", back_populates="shop", cascade="all, delete-orphan")
    categories = relationship("ShopCategory", back_populates="shop", cascade="all, delete-orphan")
    workers = relationship("Worker", back_populates="shop", cascade="all, delete-orphan")
    bills = relationship("Bill", back_populates="shop", cascade="all, delete-orphan")
    yearly_reports = relationship("YearlyReport", back_populates="shop", cascade="all, delete-orphan")


class ShopCategory(Base):
    __tablename__ = "shop_categories"
    __table_args__ = (
        UniqueConstraint("shop_id", "code_prefix", name="uq_shop_category_prefix"),
        UniqueConstraint("shop_id", "name", name="uq_shop_category_name"),
    )

    id = Column(Integer, primary_key=True)
    shop_id = Column(
        Integer,
        ForeignKey("shops.id", ondelete="CASCADE"),
        nullable=False,
    )
    name = Column(String(60), nullable=False)
    code_prefix = Column(String(2), nullable=False)
    is_default = Column(Boolean, nullable=False, default=False)
    created_at = Column(
        String(50),
        nullable=False,
        default=lambda: datetime.now(timezone.utc).isoformat(),
    )

    shop = relationship("ShopAccount", back_populates="categories")


class StockItem(Base):
    __tablename__ = "stock_items"
    __table_args__ = (
        UniqueConstraint("shop_id", "code", name="uq_shop_item_code"),
        Index("ix_stock_items_shop_id_category", "shop_id", "category"),
    )

    id = Column(Integer, primary_key=True)
    shop_id = Column(
        Integer,
        ForeignKey("shops.id", ondelete="CASCADE"),
        nullable=False,
    )
    code = Column(String(50), nullable=False)
    name = Column(String(255), nullable=False)
    category = Column(String(100), nullable=False)
    buying_price = Column(Float, nullable=False)
    quantity = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)

    shop = relationship("ShopAccount", back_populates="stock_items")


class Worker(Base):
    __tablename__ = "workers"

    id = Column(Integer, primary_key=True)
    shop_id = Column(
        Integer,
        ForeignKey("shops.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    name = Column(String(150), nullable=False)
    is_active = Column(Boolean, nullable=False, default=True)

    shop = relationship("ShopAccount", back_populates="workers")


class Bill(Base):
    __tablename__ = "bills"
    __table_args__ = (
        UniqueConstraint("shop_id", "bill_number", name="uq_shop_bill_number"),
        Index("ix_bills_shop_id_created_at", "shop_id", "created_at"),
    )

    id = Column(Integer, primary_key=True)
    shop_id = Column(
        Integer,
        ForeignKey("shops.id", ondelete="CASCADE"),
        nullable=False,
    )
    bill_number = Column(String(100), nullable=False)
    customer_name = Column(String(255), nullable=False, default="")
    customer_phone = Column(String(30), nullable=True)
    payment_method = Column(String(20), nullable=False, default="cash")
    card_commission_rate = Column(Float, nullable=False, default=0.0)
    card_commission_amount = Column(Float, nullable=False, default=0.0)
    created_at = Column(String(100), nullable=False)
    grand_total = Column(Float, nullable=False)
    is_exchange = Column(Boolean, nullable=False, default=False)
    original_bill_id = Column(Integer, nullable=True, index=True)
    original_bill_number = Column(String(40), nullable=True)
    return_credit_amount = Column(Float, nullable=False, default=0.0)
    new_items_total = Column(Float, nullable=False, default=0.0)

    shop = relationship("ShopAccount", back_populates="bills")
    items = relationship(
        "BillItem",
        back_populates="bill",
        cascade="all, delete-orphan",
        order_by="BillItem.id",
    )
    returned_items = relationship(
        "BillReturnItem",
        foreign_keys="BillReturnItem.exchange_bill_id",
        back_populates="exchange_bill",
        cascade="all, delete-orphan",
        order_by="BillReturnItem.id",
    )


class BillItem(Base):
    __tablename__ = "bill_items"

    id = Column(Integer, primary_key=True)
    bill_id = Column(
        Integer,
        ForeignKey("bills.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    stock_item_id = Column(Integer, nullable=False)
    item_code = Column(String(50), nullable=False)
    item_name = Column(String(255), nullable=False)
    category = Column(String(100), nullable=False)
    quantity = Column(Integer, nullable=False)
    buying_price = Column(Float, nullable=False)
    selling_price = Column(Float, nullable=False)
    worker_id = Column(Integer, nullable=False)
    worker_name = Column(String(150), nullable=False)

    bill = relationship("Bill", back_populates="items")


class BillReturnItem(Base):
    __tablename__ = "bill_return_items"
    __table_args__ = (
        Index(
            "ix_bill_return_items_shop_id_original_bill_id",
            "shop_id",
            "original_bill_id",
        ),
    )

    id = Column(Integer, primary_key=True, index=True)
    shop_id = Column(
        Integer,
        ForeignKey("shops.id", ondelete="CASCADE"),
        nullable=False,
    )
    exchange_bill_id = Column(
        Integer,
        ForeignKey("bills.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    original_bill_id = Column(
        Integer,
        ForeignKey("bills.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    original_bill_item_id = Column(Integer, nullable=True)
    stock_item_id = Column(Integer, nullable=True)
    item_code = Column(String(40), nullable=False)
    item_name = Column(String(160), nullable=False)
    quantity = Column(Integer, nullable=False)
    unit_price = Column(Float, nullable=False)
    buying_price = Column(Float, nullable=False)
    line_total = Column(Float, nullable=False)
    category = Column(String(60), nullable=True)
    original_worker_id = Column(Integer, nullable=True)
    original_worker_name = Column(String(120), nullable=True)

    exchange_bill = relationship(
        "Bill",
        foreign_keys=[exchange_bill_id],
        back_populates="returned_items",
    )


class YearlyReport(Base):
    __tablename__ = "yearly_reports"
    __table_args__ = (
        UniqueConstraint("shop_id", "report_year", name="uq_shop_yearly_report"),
    )

    id = Column(Integer, primary_key=True)
    shop_id = Column(
        Integer,
        ForeignKey("shops.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    report_year = Column(Integer, nullable=False)
    summary_json = Column(Text, nullable=False)
    generated_at = Column(String(100), nullable=False)
    bill_number_from = Column(String(40), nullable=True)
    bill_number_to = Column(String(40), nullable=True)

    shop = relationship("ShopAccount", back_populates="yearly_reports")


class AppSetting(Base):
    __tablename__ = "app_settings"

    key = Column(String(100), primary_key=True)
    value = Column(String(255), nullable=False)
