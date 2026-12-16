import tempfile
import unittest
from datetime import datetime
from pathlib import Path

from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

import main
import database
from database import get_db
from models import Bill, BillItem, StockItem, Worker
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
        cls.startup_stock_count = len(cls.client.get("/api/stock").json())
        cls.startup_worker_count = len(cls.client.get("/api/workers").json())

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
            db.commit()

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

    def test_startup_seeds_all_categories_and_workers(self):
        self.assertEqual(self.startup_stock_count, 7)
        self.assertEqual(self.startup_worker_count, 3)
        self.assertEqual(self.client.get("/health").json(), {"status": "ok"})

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

    def test_sample_bills_and_stock_delete_endpoint(self):
        self.create_worker()
        item = self.create_stock()
        sample_result = self.client.post("/api/bills/seed-sample")
        self.assertEqual(sample_result.status_code, 200, sample_result.text)
        self.assertGreater(sample_result.json()["bills_added"], 0)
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
                        bill_number="BILL-1001",
                        customer_name="Earlier absolute time",
                        created_at="2026-01-01T10:00:00+05:30",
                        grand_total=1,
                    ),
                    Bill(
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
        self.assertEqual(self.client.post("/api/bills/seed-sample").status_code, 400)
        with self.test_sessions() as db:
            db.query(Worker).delete(synchronize_session=False)
            db.commit()
        main.initialize_database()
        self.assertEqual(self.client.get("/api/stock").json(), [])
        self.assertEqual(self.client.get("/api/workers").json(), [])

    def test_api_health_and_backup_export_report_counts_and_data(self):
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
        self.assertEqual(health_data["database_type"], "sqlite_temporary")
        self.assertEqual(
            health_data["counts"],
            {"stock_items": 1, "workers": 1, "bills": 1},
        )

        root = self.client.get("/", headers={"Accept": "application/json"})
        self.assertEqual(root.status_code, 200)
        self.assertEqual(root.json()["database_type"], "sqlite_temporary")

        backup = self.client.get("/api/backup/export")
        self.assertEqual(backup.status_code, 200, backup.text)
        self.assertIn("salty-store-backup-", backup.headers.get("content-disposition", ""))
        backup_data = backup.json()
        self.assertEqual(len(backup_data["stock_items"]), 1)
        self.assertEqual(len(backup_data["workers"]), 1)
        self.assertEqual(len(backup_data["bills"]), 1)
        self.assertEqual(len(backup_data["bill_items"]), 1)
        self.assertEqual(backup_data["stock_items"][0]["code"], item["code"])

    def test_disable_auto_seed_and_safe_migrations_preserve_data(self):
        import os
        from sqlalchemy import inspect

        with self.test_sessions() as db:
            db.query(main.AppSetting).delete(synchronize_session=False)
            db.commit()

        prev_env = os.environ.get("DISABLE_AUTO_SEED")
        os.environ["DISABLE_AUTO_SEED"] = "true"
        try:
            main.initialize_database()
            self.assertEqual(self.client.get("/api/stock").json(), [])
            self.assertEqual(self.client.get("/api/workers").json(), [])
        finally:
            if prev_env is None:
                os.environ.pop("DISABLE_AUTO_SEED", None)
            else:
                os.environ["DISABLE_AUTO_SEED"] = prev_env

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


if __name__ == "__main__":
    unittest.main(verbosity=2)
