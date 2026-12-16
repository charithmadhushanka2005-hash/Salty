import os

from sqlalchemy import create_engine
from sqlalchemy.orm import declarative_base, sessionmaker


DEFAULT_DATABASE_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "store.db"
)
DATABASE_PATH = os.getenv("DATABASE_PATH", DEFAULT_DATABASE_PATH)


def normalize_database_url(url: str) -> str:
    """Normalize PostgreSQL URLs to SQLAlchemy's postgresql+psycopg:// scheme."""
    trimmed = url.strip()
    if trimmed.startswith("postgres://"):
        return trimmed.replace("postgres://", "postgresql+psycopg://", 1)
    if trimmed.startswith("postgresql://"):
        return trimmed.replace("postgresql://", "postgresql+psycopg://", 1)
    return trimmed


def resolve_database_url() -> str:
    env_url = os.getenv("DATABASE_URL")
    if env_url and env_url.strip():
        return normalize_database_url(env_url)
    db_dir = os.path.dirname(os.path.abspath(DATABASE_PATH))
    if db_dir:
        os.makedirs(db_dir, exist_ok=True)
    return f"sqlite:///{DATABASE_PATH}"


def create_db_engine(database_url: str):
    """Create a SQLAlchemy engine configured for PostgreSQL or local SQLite."""
    normalized_url = normalize_database_url(database_url)
    if normalized_url.startswith("sqlite"):
        return create_engine(
            normalized_url,
            connect_args={"check_same_thread": False},
        )
    return create_engine(
        normalized_url,
        pool_pre_ping=True,
        pool_recycle=300,
    )


DATABASE_URL = resolve_database_url()
engine = create_db_engine(DATABASE_URL)
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
