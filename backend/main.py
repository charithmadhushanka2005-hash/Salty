import math
import os
import re
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import List

from fastapi import Depends, FastAPI, HTTPException, Request, Response, status
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import func, text
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session, joinedload

from database import Base, engine, get_database_type, get_db, run_safe_migrations
from models import Bill, BillItem, StockItem, Worker
from schemas import (
    CATEGORIES,
    BillCreate,
    BillItemResponse,
    BillResponse,
    RestockRequest,
    StockCreate,
    StockResponse,
    StockUpdate,
    WorkerCreate,
    WorkerResponse,
    WorkerUpdate,
)


CATEGORY_PREFIXES = {
    "Shirts": "sh",
    "Denims": "de",
    "Trousers": "tr",
    "Shorts": "so",
    "Sarongs": "sa",
    "Underwear": "un",
    "Others": "ot",
}


def initialize_database():
    Base.metadata.create_all(bind=engine)
    run_safe_migrations(engine)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    initialize_database()
    yield


app = FastAPI(title="Salty Retail API", lifespan=lifespan)


@app.exception_handler(RequestValidationError)
async def validation_error_handler(_request: Request, exc: RequestValidationError):
    errors = exc.errors()
    for error in errors:
        value = error.get("input")
        if isinstance(value, float) and not math.isfinite(value):
            error["input"] = repr(value)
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
    try:
        db.execute(text("SELECT 1"))
    except SQLAlchemyError as error:
        raise HTTPException(status_code=503, detail="Database is unavailable.") from error
    return {
        "status": "ok",
        "database_type": get_database_type(engine),
        "counts": {
            "stock_items": db.query(StockItem).count(),
            "workers": db.query(Worker).count(),
            "bills": db.query(Bill).count(),
        },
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


def next_item_code(db: Session, category: str) -> str:
    prefix = CATEGORY_PREFIXES.get(category)
    if prefix is None:
        raise HTTPException(status_code=400, detail="Unknown stock category.")
    pattern = re.compile(rf"^{prefix}(\d+)$", re.IGNORECASE)
    highest = 0
    codes = db.query(StockItem.code).filter(StockItem.category == category).all()
    for (code,) in codes:
        match = pattern.match(code)
        if match:
            highest = max(highest, int(match.group(1)))
    return f"{prefix}{highest + 1:03d}"


def serialize_bill(bill: Bill) -> BillResponse:
    return BillResponse(
        id=bill.id,
        bill_number=bill.bill_number,
        customer_name=bill.customer_name,
        created_at=bill.created_at,
        grand_total=bill.grand_total,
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
    )


def next_bill_number(db: Session) -> str:
    highest = 1000
    for (bill_number,) in db.query(Bill.bill_number).all():
        match = re.fullmatch(r"BILL-(\d+)", bill_number)
        if match:
            highest = max(highest, int(match.group(1)))
    return f"BILL-{highest + 1}"


def bill_timestamp(bill: Bill) -> float:
    created_at = datetime.fromisoformat(bill.created_at)
    if created_at.tzinfo is None:
        created_at = created_at.replace(tzinfo=timezone.utc)
    return created_at.timestamp()


@app.get("/api/stock", response_model=List[StockResponse])
def list_stock(db: Session = Depends(get_db)):
    return db.query(StockItem).order_by(StockItem.code).all()


@app.get("/api/stock/next-code/{category}")
def get_next_code(category: str, db: Session = Depends(get_db)):
    if category not in CATEGORIES:
        raise HTTPException(status_code=400, detail="Unknown stock category.")
    return {"code": next_item_code(db, category)}


@app.post("/api/stock", response_model=StockResponse, status_code=status.HTTP_201_CREATED)
def create_stock_item(payload: StockCreate, db: Session = Depends(get_db)):
    if payload.category not in CATEGORIES:
        raise HTTPException(status_code=400, detail="Unknown stock category.")
    name = payload.name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="Item name cannot be empty.")
    item = StockItem(
        code=next_item_code(db, payload.category),
        category=payload.category,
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
def restock_item(item_id: int, payload: RestockRequest, db: Session = Depends(get_db)):
    item = db.query(StockItem).filter(StockItem.id == item_id).first()
    if item is None:
        raise HTTPException(status_code=404, detail="Stock item not found.")
    item.quantity += payload.quantity
    db.commit()
    db.refresh(item)
    return item


@app.patch("/api/stock/{item_id}", response_model=StockResponse)
def update_stock_item(item_id: int, payload: StockUpdate, db: Session = Depends(get_db)):
    item = db.query(StockItem).filter(StockItem.id == item_id).first()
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
def delete_stock_item(item_id: int, db: Session = Depends(get_db)):
    item = db.query(StockItem).filter(StockItem.id == item_id).first()
    if item is None:
        raise HTTPException(status_code=404, detail="Stock item not found.")
    db.delete(item)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@app.get("/api/workers", response_model=List[WorkerResponse])
def list_workers(db: Session = Depends(get_db)):
    return db.query(Worker).filter(Worker.is_active.is_(True)).order_by(Worker.id).all()


@app.post("/api/workers", response_model=WorkerResponse, status_code=status.HTTP_201_CREATED)
def create_worker(payload: WorkerCreate, db: Session = Depends(get_db)):
    name = payload.name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="Worker name cannot be empty.")
    duplicate = db.query(Worker).filter(
        Worker.is_active.is_(True), func.lower(Worker.name) == name.lower()
    ).first()
    if duplicate:
        raise HTTPException(status_code=409, detail="An active worker with this name already exists.")
    worker = Worker(name=name, is_active=True)
    db.add(worker)
    db.commit()
    db.refresh(worker)
    return worker


@app.put("/api/workers/{worker_id}", response_model=WorkerResponse)
def update_worker(worker_id: int, payload: WorkerUpdate, db: Session = Depends(get_db)):
    worker = db.query(Worker).filter(Worker.id == worker_id, Worker.is_active.is_(True)).first()
    if worker is None:
        raise HTTPException(status_code=404, detail="Active worker not found.")
    name = payload.name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="Worker name cannot be empty.")
    duplicate = db.query(Worker).filter(
        Worker.id != worker_id,
        Worker.is_active.is_(True),
        func.lower(Worker.name) == name.lower(),
    ).first()
    if duplicate:
        raise HTTPException(status_code=409, detail="An active worker with this name already exists.")
    worker.name = name
    db.commit()
    db.refresh(worker)
    return worker


@app.delete("/api/workers/{worker_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_worker(worker_id: int, db: Session = Depends(get_db)):
    worker = db.query(Worker).filter(Worker.id == worker_id, Worker.is_active.is_(True)).first()
    if worker is None:
        raise HTTPException(status_code=404, detail="Active worker not found.")
    worker.is_active = False
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@app.get("/api/bills", response_model=List[BillResponse])
def list_bills(db: Session = Depends(get_db)):
    bills = (
        db.query(Bill)
        .options(joinedload(Bill.items))
        .all()
    )
    bills.sort(key=bill_timestamp, reverse=True)
    return [serialize_bill(bill) for bill in bills]


@app.post("/api/bills", response_model=BillResponse, status_code=status.HTTP_201_CREATED)
def create_bill(payload: BillCreate, db: Session = Depends(get_db)):
    try:
        requested: dict[int, int] = {}
        resolved = []
        for line in payload.items:
            item = db.query(StockItem).filter(StockItem.code == line.item_code).first()
            if item is None:
                raise HTTPException(status_code=404, detail=f"Stock item {line.item_code} was not found.")
            worker = db.query(Worker).filter(
                Worker.id == line.worker_id, Worker.is_active.is_(True)
            ).first()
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

        bill = Bill(
            bill_number=next_bill_number(db),
            customer_name=payload.customer_name.strip(),
            created_at=datetime.now(timezone.utc).isoformat(),
            grand_total=round(
                sum(line.quantity * line.selling_price for line, _, _ in resolved), 2
            ),
        )
        db.add(bill)
        db.flush()
        for line, item, worker in resolved:
            item.quantity -= line.quantity
            bill.items.append(
                BillItem(
                    stock_item_id=item.id,
                    item_code=item.code,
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


@app.get("/api/backup/export")
def export_database_backup(db: Session = Depends(get_db)):
    now = datetime.now(timezone.utc)
    filename = f"salty-store-backup-{now.strftime('%Y-%m-%d')}.json"
    stock_items = db.query(StockItem).order_by(StockItem.id).all()
    workers = db.query(Worker).order_by(Worker.id).all()
    bills = db.query(Bill).order_by(Bill.id).all()
    bill_items = db.query(BillItem).order_by(BillItem.id).all()

    payload = {
        "exported_at": now.isoformat(),
        "database_type": get_database_type(engine),
        "stock_items": [
            {
                "id": item.id,
                "code": item.code,
                "name": item.name,
                "category": item.category,
                "buying_price": item.buying_price,
                "quantity": item.quantity,
                "created_at": item.created_at.isoformat() if item.created_at else None,
            }
            for item in stock_items
        ],
        "workers": [
            {
                "id": worker.id,
                "name": worker.name,
                "is_active": worker.is_active,
            }
            for worker in workers
        ],
        "bills": [
            {
                "id": bill.id,
                "bill_number": bill.bill_number,
                "customer_name": bill.customer_name,
                "created_at": bill.created_at,
                "grand_total": bill.grand_total,
            }
            for bill in bills
        ],
        "bill_items": [
            {
                "id": line.id,
                "bill_id": line.bill_id,
                "stock_item_id": line.stock_item_id,
                "item_code": line.item_code,
                "item_name": line.item_name,
                "category": line.category,
                "quantity": line.quantity,
                "buying_price": line.buying_price,
                "selling_price": line.selling_price,
                "worker_id": line.worker_id,
                "worker_name": line.worker_name,
            }
            for line in bill_items
        ],
    }
    return JSONResponse(
        content=payload,
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-store",
        },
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
