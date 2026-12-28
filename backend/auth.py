import os
import secrets
from datetime import datetime, timedelta, timezone
from typing import Optional

import bcrypt
import jwt
from fastapi import Depends, Header, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.orm import Session

from database import get_db
from models import ShopAccount
from plan_config import assert_not_suspended, assert_write_allowed


APP_ENV = os.getenv("APP_ENV", "development").strip().lower()
JWT_SECRET_KEY = os.getenv("JWT_SECRET_KEY")
if not JWT_SECRET_KEY:
    if APP_ENV == "production":
        raise RuntimeError("JWT_SECRET_KEY must be configured in production.")
    JWT_SECRET_KEY = secrets.token_urlsafe(32)
JWT_ALGORITHM = "HS256"
ACCESS_TOKEN_EXPIRE_DAYS = 7
OWNER_SUDO_SCOPE = "owner_sudo"
OWNER_UNLOCK_EXPIRE_SECONDS = 30 * 60

bearer_scheme = HTTPBearer(auto_error=False)


def hash_password(password: str) -> str:
    """Hash a plain-text password using bcrypt."""
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")


def verify_password(plain_password: str, password_hash: Optional[str]) -> bool:
    """Verify a plain-text password against a stored bcrypt hash."""
    if not plain_password or not password_hash:
        return False
    try:
        return bcrypt.checkpw(
            plain_password.encode("utf-8"),
            password_hash.encode("utf-8"),
        )
    except (ValueError, TypeError, OverflowError):
        return False


def create_access_token(shop: ShopAccount) -> str:
    """Issue a signed JWT expiring in 7 days for the authenticated shop account."""
    expires_at = datetime.now(timezone.utc) + timedelta(days=ACCESS_TOKEN_EXPIRE_DAYS)
    payload = {
        "sub": str(shop.id),
        "role": shop.role,
        "exp": expires_at,
    }
    return jwt.encode(payload, JWT_SECRET_KEY, algorithm=JWT_ALGORITHM)


def create_owner_unlock_token(shop_id: int) -> str:
    """Issue a short-lived (30 min) signed JWT bound to shop_id and scope='owner_sudo'."""
    now = datetime.now(timezone.utc)
    payload = {
        "sub": str(shop_id),
        "scope": OWNER_SUDO_SCOPE,
        "iat": now,
        "exp": now + timedelta(seconds=OWNER_UNLOCK_EXPIRE_SECONDS),
    }
    return jwt.encode(payload, JWT_SECRET_KEY, algorithm=JWT_ALGORITHM)


def verify_owner_unlock_token(token: Optional[str], expected_shop_id: int) -> None:
    """Validate an X-Owner-Token header for scope='owner_sudo' and matching shop_id."""
    if not token or not token.strip():
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Owner sudo unlock token is required.",
        )
    try:
        payload = jwt.decode(
            token.strip(),
            JWT_SECRET_KEY,
            algorithms=[JWT_ALGORITHM],
        )
        if payload.get("scope") != OWNER_SUDO_SCOPE:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid owner unlock token scope.",
            )
        subject = payload.get("sub")
        if subject is None:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid owner unlock token.",
            )
        token_shop_id = int(subject)
    except HTTPException:
        raise
    except (jwt.PyJWTError, ValueError, TypeError) as error:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired owner unlock token.",
        ) from error

    if token_shop_id != expected_shop_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Owner unlock token does not belong to this shop.",
        )


def get_current_shop(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme),
    db: Session = Depends(get_db),
) -> ShopAccount:
    """Validate the Bearer JWT and return the active ShopAccount."""
    unauthorized = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Authentication required. Please log in.",
        headers={"WWW-Authenticate": "Bearer"},
    )
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise unauthorized

    try:
        payload = jwt.decode(
            credentials.credentials,
            JWT_SECRET_KEY,
            algorithms=[JWT_ALGORITHM],
        )
        if payload.get("scope") is not None:
            raise unauthorized
        subject = payload.get("sub")
        if subject is None:
            raise unauthorized
        shop_id = int(subject)
    except (jwt.PyJWTError, ValueError, TypeError):
        raise unauthorized

    shop = db.query(ShopAccount).filter(ShopAccount.id == shop_id).first()
    if shop is None or not shop.is_active:
        raise unauthorized
    return shop


def require_owner(
    current_shop: ShopAccount = Depends(get_current_shop),
) -> ShopAccount:
    """Ensure the authenticated user holds the Owner role (excludes host accounts)."""
    if current_shop.role != "owner":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Owner account access required.",
        )
    return current_shop


def require_owner_unlock(
    current_shop: ShopAccount = Depends(require_owner),
    x_owner_token: Optional[str] = Header(default=None, alias="X-Owner-Token"),
) -> ShopAccount:
    """Ensure an owner shop account also presents a valid X-Owner-Token unlock header."""
    verify_owner_unlock_token(x_owner_token, current_shop.id)
    return current_shop


def require_read_access(
    current_shop: ShopAccount = Depends(get_current_shop),
) -> ShopAccount:
    """Allow active/trial/expired shops (and host); block suspended shops."""
    assert_not_suspended(current_shop)
    return current_shop


def require_write_access(
    current_shop: ShopAccount = Depends(get_current_shop),
) -> ShopAccount:
    """Allow active/trial shops (and host); block suspended and expired shops."""
    assert_write_allowed(current_shop)
    return current_shop


def require_owner_unlock_write(
    current_shop: ShopAccount = Depends(require_owner),
    x_owner_token: Optional[str] = Header(default=None, alias="X-Owner-Token"),
) -> ShopAccount:
    """Require active/trial owner write access AND a valid X-Owner-Token header."""
    assert_write_allowed(current_shop)
    verify_owner_unlock_token(x_owner_token, current_shop.id)
    return current_shop


def require_host(
    current_shop: ShopAccount = Depends(get_current_shop),
) -> ShopAccount:
    """Ensure the authenticated user holds the Host (super-admin) role."""
    if current_shop.role != "host":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Host administrator access required.",
        )
    return current_shop
