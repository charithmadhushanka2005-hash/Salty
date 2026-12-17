import os
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import sessionmaker

import main
import database
from database import get_db
from models import Bill, BillItem, ShopAccount, ShopCategory, StockItem, Worker
from reset_for_launch import reset_database


class BackendApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp_dir = tempfile.TemporaryDirectory(prefix="salty-api-test-")
        cls.database_path = Path(cls.temp_dir.name) / "test.db"
        cls.test_engine = create_engine(
            f"sqlite:///{cls.database_path.as_posix()}",
            connect_args={"check_same_thread": False},
        )
        cls.test_sessions = sessionmaker(
            autocommit=False,
            autoflush=False,
            bind=cls.test_engine,
        )
        cls.original_engine = main.engine
        cls.original_session_local = database.SessionLocal
        main.engine = cls.test_engine
        database.SessionLocal = cls.test_sessions

        def override_get_db():
            db = cls.test_sessions()
            try:
                yield db
            finally:
                db.close()

        main.app.dependency_overrides[get_db] = override_get_db
        cls.client_context = TestClient(main.app)
        cls.client = cls.client_context.__enter__()
        cls.startup_health = cls.client.get("/api/health").json()

    @classmethod
    def tearDownClass(cls):
        cls.client_context.__exit__(None, None, None)
        main.app.dependency_overrides.clear()
        main.engine = cls.original_engine
        database.SessionLocal = cls.original_session_local
        cls.test_engine.dispose()
        cls.temp_dir.cleanup()

    def setUp(self):
        with self.test_sessions() as db:
            db.query(BillItem).delete(synchronize_session=False)
            db.query(Bill).delete(synchronize_session=False)
            db.query(StockItem).delete(synchronize_session=False)
            db.query(Worker).delete(synchronize_session=False)
            db.query(ShopCategory).delete(synchronize_session=False)
            db.query(ShopAccount).filter(ShopAccount.role != "host").delete(synchronize_session=False)
            db.commit()
        self.client.headers.clear()
        reg = self.client.post(
            "/api/auth/register",
            json={
                "shop_name": "Test Shop",
                "owner_name": "Test Owner",
                "phone_number": "0770000001",
                "password": "testpassword",
            },
        )
        self.assertEqual(reg.status_code, 201, reg.text)
        self.shop_user = reg.json()["user"]
        self.shop_id = self.shop_user["id"]
        self.client.headers["Authorization"] = f"Bearer {reg.json()['access_token']}"

    def create_stock(self, category="Shirts", name="Test garment", price=1000, quantity=10):
        response = self.client.post(
            "/api/stock",
            json={
                "category": category,
                "name": name,
                "buying_price": price,
                "quantity": quantity,
            },
        )
        self.assertEqual(response.status_code, 201, response.text)
        return response.json()

    def create_worker(self, name="Test worker"):
        response = self.client.post("/api/workers", json={"name": name})
        self.assertEqual(response.status_code, 201, response.text)
        return response.json()

    def test_startup_starts_with_empty_database(self):
        self.assertNotIn("counts", self.startup_health)
        self.assertEqual(self.client.get("/api/stock").json(), [])
        self.assertEqual(self.client.get("/api/workers").json(), [])
        self.assertEqual(self.client.get("/health").json(), {"status": "ok"})
        self.assertEqual(self.client.post("/api/bills/seed-sample").status_code, 404)

    def test_sequential_codes_cover_categories_and_survive_earlier_deletion(self):
        cases = (
            ("Shirts", "sh"),
            ("Denims", "de"),
            ("Trousers", "tr"),
            ("Shorts", "so"),
            ("Sarongs", "sa"),
            ("Underwear", "un"),
            ("Others", "ot"),
        )
        first_shirt_id = None
        for category, prefix in cases:
            item = self.create_stock(category=category)
            self.assertEqual(item["code"], f"{prefix}001")
            if category == "Shirts":
                first_shirt_id = item["id"]
                self.assertEqual(
                    self.create_stock(category=category)["code"],
                    "sh002",
                )
            else:
                next_code = self.client.get(f"/api/stock/next-code/{category}")
                self.assertEqual(next_code.json()["code"], f"{prefix}002")

        self.assertEqual(self.client.delete(f"/api/stock/{first_shirt_id}").status_code, 204)
        self.assertEqual(
            self.client.get("/api/stock/next-code/Shirts").json()["code"],
            "sh003",
        )
        self.assertEqual(self.client.get("/api/stock/next-code/Unknown").status_code, 400)
        codes = [item["code"] for item in self.client.get("/api/stock").json()]
        self.assertEqual(len(codes), len(set(codes)))

    def test_custom_categories_are_shop_scoped_and_generate_codes(self):
        categories = self.client.get("/api/categories").json()
        defaults = {
            category["name"]: category["code_prefix"]
            for category in categories
            if category["is_default"]
        }
        self.assertEqual(
            defaults,
            {
                "Shirts": "sh",
                "Denims": "de",
                "Trousers": "tr",
                "Shorts": "so",
                "Sarongs": "sa",
                "Underwear": "un",
                "Others": "ot",
            },
        )

        created = self.client.post(
            "/api/categories",
            json={"name": " Jacket ", "code_prefix": " JA "},
        )
        self.assertEqual(created.status_code, 201, created.text)
        self.assertEqual(created.json()["name"], "Jacket")
        self.assertEqual(created.json()["code_prefix"], "ja")
        self.assertEqual(self.create_stock(category="Jacket")["code"], "ja001")
        self.assertEqual(self.create_stock(category="Jacket")["code"], "ja002")

        for invalid_initial in ("j", "jac", "j1", ""):
            response = self.client.post(
                "/api/categories",
                json={
                    "name": f"Invalid {invalid_initial!r}",
                    "code_prefix": invalid_initial,
                },
            )
            self.assertEqual(response.status_code, 422, response.text)
            self.assertIn("exactly 2 English letters", response.text)

        duplicate_name = self.client.post(
            "/api/categories",
            json={"name": "jacket", "code_prefix": "jk"},
        )
        self.assertEqual(duplicate_name.status_code, 400, duplicate_name.text)
        duplicate_prefix = self.client.post(
            "/api/categories",
            json={"name": "Vest", "code_prefix": "ja"},
        )
        self.assertEqual(duplicate_prefix.status_code, 400, duplicate_prefix.text)

        second_shop = self.client.post(
            "/api/auth/register",
            json={
                "shop_name": "Second Shop",
                "owner_name": "Second Owner",
                "phone_number": "0770000002",
                "password": "testpassword",
            },
        )
        self.assertEqual(second_shop.status_code, 201, second_shop.text)
        second_headers = {
            "Authorization": f"Bearer {second_shop.json()['access_token']}"
        }
        independent_category = self.client.post(
            "/api/categories",
            json={"name": "Jacket", "code_prefix": "ja"},
            headers=second_headers,
        )
        self.assertEqual(independent_category.status_code, 201, independent_category.text)

        host_admin_password = os.getenv("HOST_ADMIN_PASSWORD")
        host_login = self.client.post(
            "/api/auth/login",
            json={
                "phone_number": "0768295010",
                "password": host_admin_password,
            },
        )
        self.assertEqual(host_login.status_code, 200, host_login.text)
        host_headers = {
            "Authorization": f"Bearer {host_login.json()['access_token']}"
        }
        deleted = self.client.delete(
            f"/api/host/shops/{second_shop.json()['user']['id']}",
            headers=host_headers,
        )
        self.assertEqual(deleted.status_code, 204, deleted.text)
        with self.test_sessions() as db:
            self.assertEqual(
                db.query(ShopCategory)
                .filter(ShopCategory.shop_id == second_shop.json()["user"]["id"])
                .count(),
                0,
            )
            self.assertEqual(
                db.query(ShopCategory)
                .filter(ShopCategory.shop_id == self.shop_id)
                .count(),
                8,
            )

    def test_restock_update_and_invalid_stock_values(self):
        item = self.create_stock(quantity=3)
        restocked = self.client.patch(
            f"/api/stock/{item['id']}/restock",
            json={"quantity": 4},
        )
        self.assertEqual(restocked.status_code, 200, restocked.text)
        self.assertEqual(restocked.json()["quantity"], 7)

        invalid_restock = self.client.patch(
            f"/api/stock/{item['id']}/restock",
            json={"quantity": -1},
        )
        self.assertEqual(invalid_restock.status_code, 422)
        self.assertIn("greater than 0", invalid_restock.text)

        invalid_price = self.client.post(
            "/api/stock",
            json={
                "category": "Shirts",
                "name": "Invalid price",
                "buying_price": 0,
                "quantity": 1,
            },
        )
        self.assertEqual(invalid_price.status_code, 422)
        self.assertIn("greater than 0", invalid_price.text)
        invalid_category = self.client.post(
            "/api/stock",
            json={
                "category": "Not a category",
                "name": "Invalid category",
                "buying_price": 100,
                "quantity": 1,
            },
        )
        self.assertEqual(invalid_category.status_code, 400)

        invalid_update = self.client.patch(
            f"/api/stock/{item['id']}",
            json={"buying_price": -10},
        )
        self.assertEqual(invalid_update.status_code, 422)
        updated = self.client.patch(
            f"/api/stock/{item['id']}",
            json={"name": "Renamed garment", "buying_price": 1200},
        )
        self.assertEqual(updated.status_code, 200, updated.text)
        self.assertEqual(updated.json()["name"], "Renamed garment")
        self.assertEqual(updated.json()["buying_price"], 1200)
        self.assertEqual(self.client.patch("/api/stock/99999/restock", json={"quantity": 1}).status_code, 404)
        self.assertEqual(self.client.patch("/api/stock/99999", json={"name": "Missing"}).status_code, 404)

    def test_non_finite_stock_and_sale_prices_are_rejected(self):
        create_response = self.client.post(
            "/api/stock",
            content=(
                b'{"category":"Shirts","name":"Infinite price",'
                b'"buying_price":1e309,"quantity":1}'
            ),
            headers={"content-type": "application/json"},
        )
        self.assertEqual(create_response.status_code, 422, create_response.text)

        item = self.create_stock()
        update_response = self.client.patch(
            f"/api/stock/{item['id']}",
            content=b'{"buying_price":1e309}',
            headers={"content-type": "application/json"},
        )
        self.assertEqual(update_response.status_code, 422, update_response.text)

        worker = self.create_worker()
        sale_payload = (
            b'{"items":[{"item_code":"'
            + item["code"].encode()
            + b'","quantity":1,"selling_price":1e309,"worker_id":'
            + str(worker["id"]).encode()
            + b"}]}"
        )
        sale_response = self.client.post(
            "/api/bills",
            content=sale_payload,
            headers={"content-type": "application/json"},
        )
        self.assertEqual(sale_response.status_code, 422, sale_response.text)

    def test_multiline_sale_deducts_stock_and_preserves_profit_inputs(self):
        worker = self.create_worker()
        shirt = self.create_stock(category="Shirts", price=1000, quantity=6)
        denim = self.create_stock(category="Denims", price=2500, quantity=8)
        response = self.client.post(
            "/api/bills",
            json={
                "customer_name": "Test customer",
                "customer_phone": " 077 123 4567 ",
                "items": [
                    {
                        "item_code": shirt["code"],
                        "quantity": 2,
                        "selling_price": 1500,
                        "worker_id": worker["id"],
                    },
                    {
                        "item_code": denim["code"],
                        "quantity": 3,
                        "selling_price": 3200,
                        "worker_id": worker["id"],
                    },
                ],
            },
        )
        self.assertEqual(response.status_code, 201, response.text)
        bill = response.json()
        self.assertEqual(bill["customer_phone"], "077 123 4567")
        self.assertEqual(bill["grand_total"], 12600)
        profit = sum(
            (line["selling_price"] - line["buying_price"]) * line["quantity"]
            for line in bill["items"]
        )
        self.assertEqual(profit, 3100)
        with self.test_sessions() as db:
            saved_items = (
                db.query(BillItem)
                .filter(BillItem.bill_id == bill["id"])
                .order_by(BillItem.id)
                .all()
            )
            self.assertEqual(
                [line.buying_price for line in saved_items],
                [1000, 2500],
            )

        listed_stock = {item["id"]: item for item in self.client.get("/api/stock").json()}
        self.assertEqual(listed_stock[shirt["id"]]["quantity"], 4)
        self.assertEqual(listed_stock[denim["id"]]["quantity"], 5)

    def test_card_commission_settings_and_historical_profit_snapshot(self):
        self.assertEqual(self.shop_user["card_commission_rate"], 3.0)
        profile = self.client.get("/api/auth/me")
        self.assertEqual(profile.status_code, 200, profile.text)
        self.assertEqual(profile.json()["card_commission_rate"], 3.0)

        worker = self.create_worker()
        item = self.create_stock(price=1000, quantity=5)
        first_card_bill = self.client.post(
            "/api/bills",
            json={
                "payment_method": "card",
                "items": [
                    {
                        "item_code": item["code"],
                        "quantity": 1,
                        "selling_price": 2000,
                        "worker_id": worker["id"],
                    }
                ],
            },
        )
        self.assertEqual(first_card_bill.status_code, 201, first_card_bill.text)
        first = first_card_bill.json()
        self.assertEqual(first["payment_method"], "card")
        self.assertEqual(first["grand_total"], 2000)
        self.assertEqual(first["card_commission_rate"], 3.0)
        self.assertEqual(first["card_commission_amount"], 60.0)

        gross_income = first["grand_total"]
        buying_cost = sum(
            line["buying_price"] * line["quantity"] for line in first["items"]
        )
        bank_commission = first["card_commission_amount"]
        self.assertEqual(gross_income, 2000)
        self.assertEqual(bank_commission, 60)
        self.assertEqual(gross_income - buying_cost - bank_commission, 940)

        updated_settings = self.client.patch(
            "/api/shop/settings",
            json={"card_commission_rate": 5.0},
        )
        self.assertEqual(updated_settings.status_code, 200, updated_settings.text)
        self.assertEqual(updated_settings.json()["card_commission_rate"], 5.0)
        self.assertEqual(
            self.client.patch(
                "/api/shop/settings",
                json={"card_commission_rate": 100.1},
            ).status_code,
            422,
        )

        second_card_bill = self.client.post(
            "/api/bills",
            json={
                "payment_method": "card",
                "items": [
                    {
                        "item_code": item["code"],
                        "quantity": 1,
                        "selling_price": 2000,
                        "worker_id": worker["id"],
                    }
                ],
            },
        )
        self.assertEqual(second_card_bill.status_code, 201, second_card_bill.text)
        second = second_card_bill.json()
        self.assertEqual(second["card_commission_rate"], 5.0)
        self.assertEqual(second["card_commission_amount"], 100.0)

        bills_by_number = {
            bill["bill_number"]: bill for bill in self.client.get("/api/bills").json()
        }
        self.assertEqual(
            bills_by_number[first["bill_number"]]["card_commission_rate"],
            3.0,
        )
        self.assertEqual(
            bills_by_number[first["bill_number"]]["card_commission_amount"],
            60.0,
        )

        cash_bill = self.client.post(
            "/api/bills",
            json={
                "items": [
                    {
                        "item_code": item["code"],
                        "quantity": 1,
                        "selling_price": 2000,
                        "worker_id": worker["id"],
                    }
                ],
            },
        )
        self.assertEqual(cash_bill.status_code, 201, cash_bill.text)
        self.assertEqual(cash_bill.json()["payment_method"], "cash")
        self.assertEqual(cash_bill.json()["card_commission_rate"], 0.0)
        self.assertEqual(cash_bill.json()["card_commission_amount"], 0.0)

    def test_oversell_rolls_back_duplicate_item_rows_as_one_transaction(self):
        worker = self.create_worker()
        item = self.create_stock(quantity=5)
        response = self.client.post(
            "/api/bills",
            json={
                "items": [
                    {
                        "item_code": item["code"],
                        "quantity": 3,
                        "selling_price": 1400,
                        "worker_id": worker["id"],
                    },
                    {
                        "item_code": item["code"],
                        "quantity": 3,
                        "selling_price": 1400,
                        "worker_id": worker["id"],
                    },
                ],
            },
        )
        self.assertEqual(response.status_code, 409, response.text)
        self.assertIn("Insufficient stock", response.text)
        remaining = self.client.get("/api/stock").json()[0]["quantity"]
        self.assertEqual(remaining, 5)
        self.assertEqual(self.client.get("/api/bills").json(), [])

    def test_bill_payload_validation_unknown_items_and_sequential_numbers(self):
        worker = self.create_worker()
        item = self.create_stock()
        self.assertEqual(self.client.post("/api/bills", json={"items": []}).status_code, 422)
        self.assertEqual(
            self.client.post(
                "/api/bills",
                json={
                    "items": [
                        {
                            "item_code": item["code"],
                            "quantity": -1,
                            "selling_price": 1200,
                            "worker_id": worker["id"],
                        }
                    ]
                },
            ).status_code,
            422,
        )
        self.assertEqual(
            self.client.post(
                "/api/bills",
                json={
                    "items": [
                        {
                            "item_code": "missing",
                            "quantity": 1,
                            "selling_price": 1200,
                            "worker_id": worker["id"],
                        }
                    ]
                },
            ).status_code,
            404,
        )
        first = self.client.post(
            "/api/bills",
            json={
                "items": [
                    {
                        "item_code": item["code"],
                        "quantity": 1,
                        "selling_price": 1200,
                        "worker_id": worker["id"],
                    }
                ]
            },
        )
        second = self.client.post(
            "/api/bills",
            json={
                "items": [
                    {
                        "item_code": item["code"],
                        "quantity": 1,
                        "selling_price": 1200,
                        "worker_id": worker["id"],
                    }
                ]
            },
        )
        self.assertEqual(first.status_code, 201, first.text)
        self.assertEqual(second.status_code, 201, second.text)
        self.assertEqual(first.json()["bill_number"], "BILL-1001")
        self.assertEqual(second.json()["bill_number"], "BILL-1002")

    def test_active_worker_names_are_unique_and_soft_delete_keeps_bill_history(self):
        worker = self.create_worker("Kasun Test")
        duplicate = self.client.post("/api/workers", json={"name": " kasun test "})
        self.assertEqual(duplicate.status_code, 409)

        renamed = self.client.put(
            f"/api/workers/{worker['id']}",
            json={"name": "Kasun Renamed"},
        )
        self.assertEqual(renamed.status_code, 200, renamed.text)
        self.assertEqual(renamed.json()["name"], "Kasun Renamed")

        item = self.create_stock()
        saved_bill = self.client.post(
            "/api/bills",
            json={
                "items": [
                    {
                        "item_code": item["code"],
                        "quantity": 1,
                        "selling_price": 1300,
                        "worker_id": worker["id"],
                    }
                ],
            },
        )
        self.assertEqual(saved_bill.status_code, 201, saved_bill.text)

        deleted = self.client.delete(f"/api/workers/{worker['id']}")
        self.assertEqual(deleted.status_code, 204)
        active_workers = self.client.get("/api/workers").json()
        self.assertNotIn(worker["id"], [entry["id"] for entry in active_workers])
        history = self.client.get("/api/bills").json()
        self.assertEqual(history[0]["items"][0]["worker_name"], "Kasun Renamed")
        inactive_worker_sale = self.client.post(
            "/api/bills",
            json={
                "items": [
                    {
                        "item_code": item["code"],
                        "quantity": 1,
                        "selling_price": 1300,
                        "worker_id": worker["id"],
                    }
                ],
            },
        )
        self.assertEqual(inactive_worker_sale.status_code, 400)
        self.assertEqual(self.client.delete(f"/api/workers/{worker['id']}").status_code, 404)

    def test_bills_order_and_stock_delete_endpoint(self):
        worker = self.create_worker()
        item = self.create_stock(quantity=5)
        for price in (1400, 1600):
            sale = self.client.post(
                "/api/bills",
                json={
                    "items": [
                        {
                            "item_code": item["code"],
                            "quantity": 1,
                            "selling_price": price,
                            "worker_id": worker["id"],
                        }
                    ]
                },
            )
            self.assertEqual(sale.status_code, 201, sale.text)
        bills = self.client.get("/api/bills").json()
        timestamps = [bill["created_at"] for bill in bills]
        self.assertEqual(
            timestamps,
            sorted(
                timestamps,
                key=lambda value: datetime.fromisoformat(value).timestamp(),
                reverse=True,
            ),
        )
        deleted = self.client.delete(f"/api/stock/{item['id']}")
        self.assertEqual(deleted.status_code, 204)
        self.assertEqual(self.client.get("/api/stock").json(), [])

    def test_bill_history_orders_timestamps_by_absolute_time(self):
        with self.test_sessions() as db:
            db.add_all(
                [
                    Bill(
                        shop_id=self.shop_id,
                        bill_number="BILL-1001",
                        customer_name="Earlier absolute time",
                        created_at="2026-01-01T10:00:00+05:30",
                        grand_total=1,
                    ),
                    Bill(
                        shop_id=self.shop_id,
                        bill_number="BILL-1002",
                        customer_name="Later absolute time",
                        created_at="2026-01-01T05:00:00+00:00",
                        grand_total=1,
                    ),
                ]
            )
            db.commit()
        history = self.client.get("/api/bills").json()
        self.assertEqual(
            [bill["bill_number"] for bill in history],
            ["BILL-1002", "BILL-1001"],
        )

    def test_launch_reset_removes_bills_and_stock_but_keeps_workers(self):
        worker = self.create_worker()
        item = self.create_stock()
        bill = self.client.post(
            "/api/bills",
            json={
                "items": [
                    {
                        "item_code": item["code"],
                        "quantity": 1,
                        "selling_price": 1400,
                        "worker_id": worker["id"],
                    }
                ],
            },
        )
        self.assertEqual(bill.status_code, 201, bill.text)
        self.assertEqual(len(self.client.get("/api/bills").json()), 1)

        reset_database(f"sqlite:///{self.database_path.as_posix()}")
        main.initialize_database()
        self.assertEqual(self.client.get("/api/stock").json(), [])
        self.assertEqual(self.client.get("/api/bills").json(), [])
        workers = self.client.get("/api/workers").json()
        self.assertEqual([entry["id"] for entry in workers], [worker["id"]])
        with self.test_sessions() as db:
            db.query(Worker).delete(synchronize_session=False)
            db.commit()
        main.initialize_database()
        self.assertEqual(self.client.get("/api/stock").json(), [])
        self.assertEqual(self.client.get("/api/workers").json(), [])

    def test_api_health_and_json_backup_export_is_removed(self):
        worker = self.create_worker("Backup Worker")
        item = self.create_stock(category="Shirts", name="Backup Shirt", price=1200, quantity=5)
        bill_res = self.client.post(
            "/api/bills",
            json={
                "customer_name": "Backup Customer",
                "items": [
                    {
                        "item_code": item["code"],
                        "quantity": 2,
                        "selling_price": 1800,
                        "worker_id": worker["id"],
                    }
                ],
            },
        )
        self.assertEqual(bill_res.status_code, 201, bill_res.text)

        health = self.client.get("/api/health")
        self.assertEqual(health.status_code, 200, health.text)
        health_data = health.json()
        self.assertEqual(health_data["status"], "ok")
        self.assertEqual(health_data["database"], "sqlite")
        self.assertNotIn("counts", health_data)

        root = self.client.get("/", headers={"Accept": "application/json"})
        self.assertEqual(root.status_code, 200)
        self.assertEqual(root.json()["database"], "sqlite")

        backup_export = self.client.get("/api/backup/export")
        self.assertEqual(backup_export.status_code, 404)

        restore = self.client.post(
            "/api/backup/restore",
            json={
                "stock_items": [],
                "workers": [],
                "bills": [
                    {
                        "id": 9001,
                        "bill_number": "BILL-RESTORED",
                        "customer_name": "Restored Customer",
                        "customer_phone": " 071 234 5678 ",
                        "payment_method": "card",
                        "card_commission_rate": 3.0,
                        "card_commission_amount": 60.0,
                        "created_at": "2025-01-01T10:00:00+00:00",
                        "grand_total": 2000,
                    }
                ],
                "bill_items": [],
            },
        )
        self.assertEqual(restore.status_code, 200, restore.text)
        self.assertEqual(restore.json()["restored_bills"], 1)
        restored_bill = next(
            bill
            for bill in self.client.get("/api/bills").json()
            if bill["bill_number"] == "BILL-RESTORED"
        )
        self.assertEqual(restored_bill["customer_phone"], "071 234 5678")
        self.assertEqual(restored_bill["payment_method"], "card")
        self.assertEqual(restored_bill["card_commission_rate"], 3.0)
        self.assertEqual(restored_bill["card_commission_amount"], 60.0)

    def test_api_health_retries_operational_error_once(self):
        class RecoveringSession:
            def __init__(self, fail_on_attempt):
                self.fail_on_attempt = fail_on_attempt
                self.attempts = 0
                self.rollbacks = 0

            def execute(self, _statement):
                self.attempts += 1
                if self.attempts <= self.fail_on_attempt:
                    raise OperationalError(
                        "SELECT 1",
                        {},
                        RuntimeError("idle database socket closed"),
                    )

            def rollback(self):
                self.rollbacks += 1

        original_override = self.client.app.dependency_overrides.get(get_db)
        try:
            session = RecoveringSession(fail_on_attempt=1)

            def provide_recovering_session():
                yield session

            self.client.app.dependency_overrides[get_db] = provide_recovering_session
            response = self.client.get("/api/health")
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json(), {"status": "ok", "database": "sqlite"})
            self.assertEqual(session.attempts, 2)
            self.assertEqual(session.rollbacks, 1)

            session = RecoveringSession(fail_on_attempt=2)

            def provide_failing_session():
                yield session

            self.client.app.dependency_overrides[get_db] = provide_failing_session
            response = self.client.get("/api/health")
            self.assertEqual(response.status_code, 503)
            self.assertEqual(session.attempts, 2)
            self.assertEqual(session.rollbacks, 2)
        finally:
            if original_override is None:
                self.client.app.dependency_overrides.pop(get_db, None)
            else:
                self.client.app.dependency_overrides[get_db] = original_override

    def test_autocommit_migrations_retry_transient_lock_errors(self):
        calls = {"count": 0}

        def fail_first_attempt(_connection, _cursor, statement, parameters, _context, _many):
            if statement == "SELECT 42" and calls["count"] == 0:
                calls["count"] += 1
                raise OperationalError(
                    statement,
                    parameters,
                    Exception("database is locked"),
                )
            calls["count"] += 1

        event.listen(self.test_engine, "before_cursor_execute", fail_first_attempt)
        try:
            with patch.object(database.time, "sleep") as sleep:
                result = database._execute_autocommit_with_retry(
                    self.test_engine,
                    "SELECT 42",
                    fetch_scalar=True,
                )
            self.assertEqual(result, 42)
            self.assertEqual(calls["count"], 2)
            sleep.assert_called_once_with(1)
        finally:
            event.remove(self.test_engine, "before_cursor_execute", fail_first_attempt)

    def test_safe_migrations_and_api_no_cache_headers(self):
        from sqlalchemy import inspect

        health = self.client.get("/api/health")
        self.assertEqual(
            health.headers.get("cache-control"),
            "no-store, no-cache, must-revalidate",
        )
        self.assertEqual(health.headers.get("pragma"), "no-cache")

        prev_migrations = database.SAFE_COLUMN_MIGRATIONS
        database.SAFE_COLUMN_MIGRATIONS = (
            ("stock_items", "audit_note_test", "VARCHAR(100) NOT NULL DEFAULT ''", "VARCHAR(100) NOT NULL DEFAULT ''"),
        )
        try:
            database.run_safe_migrations(self.test_engine)
            database.run_safe_migrations(self.test_engine)
            columns = {col["name"] for col in inspect(self.test_engine).get_columns("stock_items")}
            self.assertIn("audit_note_test", columns)
        finally:
            database.SAFE_COLUMN_MIGRATIONS = prev_migrations

        with self.test_engine.begin() as connection:
            for column in (
                "customer_phone",
                "payment_method",
                "card_commission_rate",
                "card_commission_amount",
            ):
                connection.exec_driver_sql(f'ALTER TABLE bills DROP COLUMN "{column}"')
            connection.exec_driver_sql(
                'ALTER TABLE shops DROP COLUMN "card_commission_rate"'
            )
            connection.exec_driver_sql(
                "INSERT INTO bills "
                "(shop_id, bill_number, customer_name, created_at, grand_total) "
                "VALUES (?, ?, ?, ?, ?)",
                (
                    self.shop_id,
                    "BILL-MIGRATION",
                    "Legacy customer",
                    "2025-01-01T10:00:00+00:00",
                    2000,
                ),
            )
        main.initialize_database()
        with self.test_engine.begin() as connection:
            connection.exec_driver_sql(
                'UPDATE shops SET card_commission_rate = NULL WHERE id = ?',
                (self.shop_id,),
            )
            connection.exec_driver_sql(
                "UPDATE bills SET payment_method = NULL, card_commission_rate = NULL, "
                "card_commission_amount = NULL WHERE bill_number = ?",
                ("BILL-MIGRATION",),
            )
        database.run_safe_migrations(self.test_engine)
        with self.test_engine.connect() as connection:
            migrated_shop_rate = connection.exec_driver_sql(
                "SELECT card_commission_rate FROM shops WHERE id = ?",
                (self.shop_id,),
            ).scalar_one()
            migrated_bill_values = connection.exec_driver_sql(
                "SELECT payment_method, card_commission_rate, card_commission_amount "
                "FROM bills WHERE bill_number = ?",
                ("BILL-MIGRATION",),
            ).one()
        self.assertEqual(migrated_shop_rate, 3.0)
        self.assertEqual(tuple(migrated_bill_values), ("cash", 0.0, 0.0))
        migrated_bill_columns = {
            col["name"] for col in inspect(self.test_engine).get_columns("bills")
        }
        self.assertIn("customer_phone", migrated_bill_columns)

        with self.test_engine.begin() as connection:
            connection.exec_driver_sql("DROP INDEX IF EXISTS ix_stock_items_shop_id_category")
            connection.exec_driver_sql("DROP INDEX IF EXISTS ix_bills_shop_id_created_at")
        database.run_safe_migrations(self.test_engine)

        stock_indexes = {
            index["name"]: tuple(index["column_names"])
            for index in inspect(self.test_engine).get_indexes("stock_items")
        }
        bill_indexes = {
            index["name"]: tuple(index["column_names"])
            for index in inspect(self.test_engine).get_indexes("bills")
        }
        self.assertEqual(
            stock_indexes.get("ix_stock_items_shop_id_category"),
            ("shop_id", "category"),
        )
        self.assertEqual(
            bill_indexes.get("ix_bills_shop_id_created_at"),
            ("shop_id", "created_at"),
        )

    def test_large_api_responses_are_gzip_compressed(self):
        for index in range(5):
            self.create_stock(name=f"Compression test item {index} {'x' * 100}")

        response = self.client.get(
            "/api/stock",
            headers={"Accept-Encoding": "gzip"},
        )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers.get("content-encoding"), "gzip")

    def test_multi_tenant_isolation_and_host_overview(self):
        # Unauthenticated requests to protected endpoints must return 401
        unauth_res = self.client.get("/api/stock", headers={"Authorization": ""})
        self.assertEqual(unauth_res.status_code, 401)

        # Shop A (from setUp) cannot access host overview
        self.assertEqual(self.client.get("/api/host/overview").status_code, 403)

        # Shop A creates sh001, worker, and BILL-1001
        shop_a_worker = self.create_worker("Shop A Worker")
        shop_a_item = self.create_stock(category="Shirts", name="Shop A Shirt", price=1200, quantity=10)
        self.assertEqual(shop_a_item["code"], "sh001")
        shop_a_bill = self.client.post(
            "/api/bills",
            json={
                "items": [
                    {
                        "item_code": "sh001",
                        "quantity": 1,
                        "selling_price": 1800,
                        "worker_id": shop_a_worker["id"],
                    }
                ]
            },
        )
        self.assertEqual(shop_a_bill.status_code, 201, shop_a_bill.text)
        self.assertEqual(shop_a_bill.json()["bill_number"], "BILL-1001")

        # Duplicate phone registration returns 400
        dup_reg = self.client.post(
            "/api/auth/register",
            json={
                "shop_name": "Duplicate Phone Shop",
                "owner_name": "Dup Owner",
                "phone_number": "0770000001",
                "password": "password123",
            },
        )
        self.assertEqual(dup_reg.status_code, 400)
        self.assertIn("Phone number is already registered", dup_reg.text)

        # Register Shop B
        reg_b = self.client.post(
            "/api/auth/register",
            json={
                "shop_name": "Shop B Boutique",
                "owner_name": "Owner B",
                "phone_number": "0770000002",
                "password": "passwordB",
            },
        )
        self.assertEqual(reg_b.status_code, 201, reg_b.text)
        headers_b = {"Authorization": f"Bearer {reg_b.json()['access_token']}"}

        # Shop B starts completely clean and cannot see Shop A's data
        self.assertEqual(self.client.get("/api/stock", headers=headers_b).json(), [])
        self.assertEqual(self.client.get("/api/workers", headers=headers_b).json(), [])
        self.assertEqual(self.client.get("/api/bills", headers=headers_b).json(), [])

        # Shop B cannot modify or delete Shop A's records
        self.assertEqual(
            self.client.patch(f"/api/stock/{shop_a_item['id']}/restock", json={"quantity": 5}, headers=headers_b).status_code,
            404,
        )
        self.assertEqual(
            self.client.delete(f"/api/stock/{shop_a_item['id']}", headers=headers_b).status_code,
            404,
        )
        self.assertEqual(
            self.client.put(f"/api/workers/{shop_a_worker['id']}", json={"name": "Hijacked"}, headers=headers_b).status_code,
            404,
        )

        # Shop B independently creates sh001, its own worker, and BILL-1001
        worker_b = self.client.post("/api/workers", json={"name": "Shop B Worker"}, headers=headers_b)
        self.assertEqual(worker_b.status_code, 201)
        item_b = self.client.post(
            "/api/stock",
            json={"category": "Shirts", "name": "Shop B Shirt", "buying_price": 900, "quantity": 4},
            headers=headers_b,
        )
        self.assertEqual(item_b.status_code, 201)
        self.assertEqual(item_b.json()["code"], "sh001")
        bill_b = self.client.post(
            "/api/bills",
            json={
                "items": [
                    {
                        "item_code": "sh001",
                        "quantity": 1,
                        "selling_price": 1500,
                        "worker_id": worker_b.json()["id"],
                    }
                ]
            },
            headers=headers_b,
        )
        self.assertEqual(bill_b.status_code, 201)
        self.assertEqual(bill_b.json()["bill_number"], "BILL-1001")

        # The configured host account can log in and view /api/host/overview.
        host_admin_password = os.getenv("HOST_ADMIN_PASSWORD")
        self.assertTrue(host_admin_password, "Set HOST_ADMIN_PASSWORD to run the host login test.")
        host_login = self.client.post(
            "/api/auth/login",
            json={"phone_number": "0768295010", "password": host_admin_password},
        )
        self.assertEqual(host_login.status_code, 200, host_login.text)
        self.assertEqual(host_login.json()["user"]["role"], "host")
        host_headers = {"Authorization": f"Bearer {host_login.json()['access_token']}"}
        overview = self.client.get("/api/host/overview", headers=host_headers)
        self.assertEqual(overview.status_code, 200, overview.text)
        overview_data = overview.json()
        self.assertEqual(overview_data["total_shops"], 2)
        self.assertEqual(overview_data["total_stock_items"], 2)
        self.assertEqual(overview_data["total_bills"], 2)
        self.assertEqual(len(overview_data["shops"]), 2)
        self.assertTrue(all(shop["worker_count"] == 1 for shop in overview_data["shops"]))
        self.assertNotIn("password_hash", overview_data)
        self.assertNotIn("password_hash", overview_data["shops"][0])

        self.assertEqual(self.client.get("/api/backup/export").status_code, 404)
        self.assertEqual(
            self.client.get("/api/backup/export", headers=headers_b).status_code,
            404,
        )

        self.assertEqual(
            self.client.delete(
                f"/api/host/shops/{host_login.json()['user']['id']}",
                headers=host_headers,
            ).status_code,
            400,
        )
        deletion = self.client.delete(
            f"/api/host/shops/{reg_b.json()['user']['id']}",
            headers=host_headers,
        )
        self.assertEqual(deletion.status_code, 204, deletion.text)
        with self.test_sessions() as db:
            self.assertEqual(db.query(ShopAccount).filter(ShopAccount.id == reg_b.json()["user"]["id"]).count(), 0)
            self.assertEqual(db.query(StockItem).filter(StockItem.id == item_b.json()["id"]).count(), 0)
            self.assertEqual(db.query(Worker).filter(Worker.id == worker_b.json()["id"]).count(), 0)
            self.assertEqual(db.query(Bill).filter(Bill.id == bill_b.json()["id"]).count(), 0)
            self.assertEqual(db.query(BillItem).filter(BillItem.bill_id == bill_b.json()["id"]).count(), 0)
            self.assertEqual(db.query(ShopAccount).filter(ShopAccount.id == self.shop_id).count(), 1)
            self.assertEqual(db.query(StockItem).filter(StockItem.id == shop_a_item["id"]).count(), 1)
            self.assertEqual(db.query(Worker).filter(Worker.id == shop_a_worker["id"]).count(), 1)
            self.assertEqual(db.query(Bill).filter(Bill.id == shop_a_bill.json()["id"]).count(), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
