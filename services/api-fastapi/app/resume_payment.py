"""Phase 4: a one-time ₹10 payment that unlocks resume-rebuild downloads for 24 hours.

The rebuild itself (resume_rebuild.py) is free to run and shows a teaser of the result — paying
once reveals the full rewritten text and lets the user download the formatted PDF/DOCX for *any*
version they own (regenerate as many times as they like) for a 24-hour window from the moment
payment is verified, reusing the same Razorpay/UPI helpers and verification pattern as
subscriptions.py.
"""
import hashlib
import hmac
import os
import re
import sqlite3
import time
import secrets

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field

from . import resume_rebuild, resume_renderer, users
from .auth import require_auth
from .subscriptions import (
    is_admin,
    razorpay_credentials,
    razorpay_request,
)

router = APIRouter(prefix="/api/v1/resume-builder")

RESUME_REBUILD_PRICE = int(os.getenv("RESUME_REBUILD_PRICE", "10"))
ENTITLEMENT_WINDOW_SECONDS = 24 * 3600
RECHARGE_PRICE = int(os.getenv("RESUME_RECHARGE_PRICE", "100"))
RECHARGE_REBUILD_COUNT = int(os.getenv("RESUME_RECHARGE_REBUILD_COUNT", "10"))
RECHARGE_DOWNLOAD_COUNT = int(os.getenv("RESUME_RECHARGE_DOWNLOAD_COUNT", "10"))

RESUME_PLANS = {
    "unlock_24h": {
        "id": "unlock_24h",
        "name": "Full Resume Unlock (24 hours)",
        "amount": RESUME_REBUILD_PRICE,
        "entitlement_hours": ENTITLEMENT_WINDOW_SECONDS // 3600,
        "rebuild_credits": 0,
        "download_credits": 0,
    },
    "recharge_100": {
        "id": "recharge_100",
        "name": "Resume Recharge Pack",
        "amount": RECHARGE_PRICE,
        "entitlement_hours": 0,
        "rebuild_credits": RECHARGE_REBUILD_COUNT,
        "download_credits": RECHARGE_DOWNLOAD_COUNT,
    },
}


def _schema(conn) -> None:
    conn.execute(
        """CREATE TABLE IF NOT EXISTS resume_plan_settings (
            plan_id TEXT PRIMARY KEY,
            amount INTEGER NOT NULL,
            entitlement_hours INTEGER NOT NULL DEFAULT 0,
            rebuild_credits INTEGER NOT NULL DEFAULT 0,
            download_credits INTEGER NOT NULL DEFAULT 0
        )"""
    )
    conn.execute(
        """CREATE TABLE IF NOT EXISTS resume_payment_orders (
            order_id TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            amount INTEGER NOT NULL,
            upi_uri TEXT NOT NULL DEFAULT '',
            provider_order_id TEXT,
            provider_payment_id TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            created_at INTEGER NOT NULL,
            verified_at INTEGER,
            entitlement_expires_at INTEGER
        )"""
    )
    existing = {column[1] for column in conn.execute("PRAGMA table_info(resume_payment_orders)")}
    for column, definition in (
        ("plan_id", "TEXT"),
        ("order_hours", "INTEGER NOT NULL DEFAULT 24"),
        ("rebuild_credits_total", "INTEGER"),
        ("download_credits_total", "INTEGER"),
        ("rebuild_credits_remaining", "INTEGER"),
        ("download_credits_remaining", "INTEGER"),
    ):
        if column not in existing:
            conn.execute(f"ALTER TABLE resume_payment_orders ADD COLUMN {column} {definition}")
    conn.execute(
        "UPDATE resume_payment_orders SET plan_id = 'unlock_24h' WHERE plan_id IS NULL OR plan_id = ''"
    )
    conn.execute(
        "UPDATE resume_payment_orders SET rebuild_credits_total = COALESCE(rebuild_credits_total, 0), "
        "download_credits_total = COALESCE(download_credits_total, 0), "
        "rebuild_credits_remaining = COALESCE(rebuild_credits_remaining, 0), "
        "download_credits_remaining = COALESCE(download_credits_remaining, 0)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_resume_payment_orders_user "
        "ON resume_payment_orders (username, entitlement_expires_at)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_resume_payment_orders_credits "
        "ON resume_payment_orders (username, status, rebuild_credits_remaining, download_credits_remaining)"
    )


users.register_schema(_schema)


class CreateResumePaymentOrderRequest(BaseModel):
    plan_id: str = Field(default="unlock_24h", pattern=r"^(unlock_24h|recharge_100)$")


class VerifyResumePaymentRequest(BaseModel):
    order_id: str
    razorpay_payment_id: str | None = None
    razorpay_signature: str | None = None


class ResumePlanUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    amount: int = Field(strict=True, ge=1, le=1000000)
    entitlement_hours: int = Field(default=0, strict=True, ge=0, le=720)
    rebuild_credits: int = Field(default=0, strict=True, ge=0, le=1000)
    download_credits: int = Field(default=0, strict=True, ge=0, le=1000)


def _get_plan(conn: sqlite3.Connection, plan_id: str) -> dict:
    if plan_id not in RESUME_PLANS:
        raise HTTPException(404, "Resume payment plan not found")
    plan = dict(RESUME_PLANS[plan_id])
    row = conn.execute(
        """SELECT amount, entitlement_hours, rebuild_credits, download_credits
           FROM resume_plan_settings WHERE plan_id = ?""",
        (plan_id,),
    ).fetchone()
    if row:
        plan["amount"], plan["entitlement_hours"], plan["rebuild_credits"], plan["download_credits"] = row
    return plan


def _list_plans(conn: sqlite3.Connection) -> list[dict]:
    return [_get_plan(conn, plan_id) for plan_id in RESUME_PLANS]


@router.get("/payment/plans")
def list_resume_payment_plans(user: str = Depends(require_auth)) -> dict:
    with users.connect() as conn:
        return {"plans": _list_plans(conn)}


@router.put("/payment/plans/{plan_id}")
def update_resume_payment_plan(plan_id: str, req: ResumePlanUpdate, user: str = Depends(require_auth)) -> dict:
    if not is_admin(user):
        raise HTTPException(403, "Only administrator can edit resume payment plans")
    if plan_id not in RESUME_PLANS:
        raise HTTPException(404, "Resume payment plan not found")
    with users.connect() as conn:
        if plan_id == "recharge_100" and (req.entitlement_hours or min(req.download_credits, req.rebuild_credits) < 1):
            raise HTTPException(422, "Recharge packs require positive build and download counts and no timed unlock.")
        if plan_id == "unlock_24h" and (req.entitlement_hours < 1 or req.download_credits or req.rebuild_credits):
            raise HTTPException(422, "Timed unlocks require a positive duration and no credits.")
        conn.execute(
            """INSERT INTO resume_plan_settings (plan_id, amount, entitlement_hours, rebuild_credits, download_credits)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(plan_id) DO UPDATE SET amount = excluded.amount,
                 entitlement_hours = excluded.entitlement_hours,
                 rebuild_credits = excluded.rebuild_credits,
                 download_credits = excluded.download_credits""",
            (plan_id, req.amount, req.entitlement_hours, req.rebuild_credits, req.download_credits),
        )
        return _get_plan(conn, plan_id)


@router.post("/payment/create-order")
def create_resume_payment_order(req: CreateResumePaymentOrderRequest | None = None, user: str = Depends(require_auth)) -> dict:
    req = req or CreateResumePaymentOrderRequest()
    order_id = f"TPR_{int(time.time())}_{secrets.token_hex(4)}"
    now = int(time.time())
    with users.connect() as conn:
        plan = _get_plan(conn, req.plan_id)
    amount = plan["amount"]
    provider_order = razorpay_request(
        "POST", "/orders",
        json={"amount": amount * 100, "currency": "INR", "receipt": order_id,
              "notes": {"feature": "resume_builder", "resume_plan_id": plan["id"]}},
    )
    if (not isinstance(provider_order, dict)
            or not isinstance(provider_order.get("id"), str)
            or provider_order.get("amount") != amount * 100
            or provider_order.get("currency") != "INR"):
        raise HTTPException(502, "Payment provider returned an invalid order")
    provider_order_id = provider_order["id"]

    with users.connect() as conn:
        conn.execute(
            """INSERT INTO resume_payment_orders
               (order_id, username, plan_id, amount, upi_uri, provider_order_id, status, created_at,
                rebuild_credits_total, download_credits_total, rebuild_credits_remaining, download_credits_remaining, order_hours)
               VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)""",
            (
                order_id, user, plan["id"], amount, "", provider_order_id, now,
                plan["rebuild_credits"], plan["download_credits"], plan["rebuild_credits"], plan["download_credits"], plan["entitlement_hours"],
            ),
        )

    return {
        "order_id": order_id,
        "plan_id": plan["id"],
        "plan_name": plan["name"],
        "amount": amount,
        "entitlement_hours": plan["entitlement_hours"],
        "rebuild_credits": plan["rebuild_credits"],
        "download_credits": plan["download_credits"],
        "payment_mode": "razorpay",
        "razorpay_order_id": provider_order_id,
        "razorpay_key_id": razorpay_credentials()[0],
    }


@router.post("/payment/verify")
def verify_resume_payment(req: VerifyResumePaymentRequest, user: str = Depends(require_auth)) -> dict:
    now = int(time.time())
    with users.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT order_id, plan_id, amount, status, provider_order_id, entitlement_expires_at, "
            "order_hours, rebuild_credits_total, download_credits_total "
            "FROM resume_payment_orders WHERE order_id = ? AND username = ?",
            (req.order_id, user),
        ).fetchone()
        if not row:
            raise HTTPException(404, "Payment order not found")
        order_id, plan_id, amount, status, provider_order_id, entitlement_expires_at, hours, builds, downloads = row
        if status == "verified":
            return {
                "status": "success", "message": "Payment already verified", "order_id": order_id,
                "entitlement_expires_at": entitlement_expires_at,
            }

        if (not provider_order_id or not req.razorpay_payment_id or not req.razorpay_signature
                or not re.fullmatch(r"pay_[A-Za-z0-9]+", req.razorpay_payment_id)):
            raise HTTPException(422, "Razorpay payment details are required")
        _, secret = razorpay_credentials()
        signed = f"{provider_order_id}|{req.razorpay_payment_id}".encode()
        expected = hmac.new(secret.encode(), signed, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected, req.razorpay_signature):
            raise HTTPException(400, "Invalid payment signature")
        payment = razorpay_request("GET", f"/payments/{req.razorpay_payment_id}")
        if (not isinstance(payment, dict)
                or payment.get("id") != req.razorpay_payment_id
                or payment.get("order_id") != provider_order_id
                or payment.get("status") != "captured"
                or payment.get("currency") != "INR"
                or type(payment.get("amount")) is not int
                or payment["amount"] != amount * 100):
            raise HTTPException(402, "Payment not captured for the full amount")
        payment_id = req.razorpay_payment_id

        if payment_id and conn.execute(
            "SELECT 1 FROM resume_payment_orders WHERE provider_payment_id = ?", (payment_id,)
        ).fetchone():
            raise HTTPException(409, "Payment has already been used for another order")

        expires_at = now + hours * 3600 if hours else None
        conn.execute(
            """UPDATE resume_payment_orders SET status = 'verified', verified_at = ?,
               provider_payment_id = ?, entitlement_expires_at = ?,
               rebuild_credits_total = ?, download_credits_total = ?,
               rebuild_credits_remaining = ?, download_credits_remaining = ?
               WHERE order_id = ?""",
            (
                now, payment_id, expires_at,
                builds, downloads, builds, downloads,
                order_id,
            ),
        )

    return {
        "status": "success",
        "order_id": order_id,
        "plan_id": plan_id,
        "entitlement_expires_at": expires_at,
        "rebuild_credits_remaining": builds,
        "download_credits_remaining": downloads,
    }


def _entitlement_expiry(username: str) -> int | None:
    """Returns the latest active (non-expired) timed entitlement's expiry timestamp, or None."""
    now = int(time.time())
    with users.connect() as conn:
        row = conn.execute(
            "SELECT MAX(entitlement_expires_at) FROM resume_payment_orders "
            "WHERE username = ? AND status = 'verified' AND entitlement_expires_at > ?",
            (username, now),
        ).fetchone()
    return row[0] if row and row[0] else None


def _remaining_credits(username: str) -> tuple[int, int]:
    with users.connect() as conn:
        row = conn.execute(
            """SELECT COALESCE(SUM(rebuild_credits_remaining), 0), COALESCE(SUM(download_credits_remaining), 0)
               FROM resume_payment_orders WHERE username = ? AND status = 'verified'""",
            (username,),
        ).fetchone()
    return (int(row[0] or 0), int(row[1] or 0))


def _consume_credit(username: str, column: str, version_id: int) -> bool:
    now = int(time.time())
    with users.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        version = conn.execute("SELECT credit_unlocked FROM resume_versions WHERE id=? AND username=?",
                               (version_id, username)).fetchone()
        if not version:
            raise HTTPException(404, "Resume version not found.")
        # A paid 24h unlock overrides per-credit deduction while active.
        has_window = conn.execute(
            "SELECT 1 FROM resume_payment_orders WHERE username = ? AND status = 'verified' AND entitlement_expires_at > ?",
            (username, now),
        ).fetchone()
        if has_window:
            return True
        build = column == "rebuild_credits_remaining"
        if build and version[0]:
            return True
        if not build and not version[0]:
            return False
        row = conn.execute(
            f"""SELECT order_id FROM resume_payment_orders
                WHERE username = ? AND status = 'verified' AND {column} > 0
                ORDER BY verified_at ASC, created_at ASC LIMIT 1""",
            (username,),
        ).fetchone()
        if not row:
            return False
        conn.execute(
            f"UPDATE resume_payment_orders SET {column} = {column} - 1 WHERE order_id = ? AND {column} > 0",
            (row[0],),
        )
        if build:
            conn.execute("UPDATE resume_versions SET credit_unlocked=1 WHERE id=?", (version_id,))
        return True


def resume_access_status(username: str) -> dict:
    expires_at = _entitlement_expiry(username)
    rebuild_remaining, download_remaining = _remaining_credits(username)
    return {
        "active": bool(expires_at or rebuild_remaining > 0 or download_remaining > 0),
        "entitlement_expires_at": expires_at,
        "rebuild_credits_remaining": rebuild_remaining,
        "download_credits_remaining": download_remaining,
    }


def consume_rebuild_credit(username: str, version_id: int) -> bool:
    return _consume_credit(username, "rebuild_credits_remaining", version_id)


@router.post("/version/{version_id}/unlock")
def unlock_version(version_id: int, user: str = Depends(require_auth)) -> dict:
    if not consume_rebuild_credit(user, version_id):
        raise HTTPException(402, "A build credit is required.")
    return resume_access_status(user)


@router.get("/payment/entitlement")
def get_entitlement(user: str = Depends(require_auth)) -> dict:
    return resume_access_status(user)


@router.get("/version/{version_id}/download")
def download_resume_version(
    version_id: int, fmt: str = Query(..., pattern=r"^(pdf|docx|rtf|doc)$"), user: str = Depends(require_auth)
) -> Response:
    if fmt in ("pdf", "docx"):
        data = resume_rebuild.get_version_file(version_id, user, fmt)
    else:
        version = resume_rebuild.get_version(version_id, user)
        if not version:
            raise HTTPException(404, "Resume version not found.")
        preview = version["preview"]
        data = resume_renderer.render_rtf(preview) if fmt == "rtf" else resume_renderer.render_doc(preview)
    if data is None:
        raise HTTPException(404, "Resume version not found.")
    if not _consume_credit(user, "download_credits_remaining", version_id):
        raise HTTPException(402, "Unlock this build and recharge download credits to download.")
    media_type = {
        "pdf": "application/pdf",
        "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "rtf": "application/rtf",
        "doc": "application/msword",
    }[fmt]
    filename = f"resume-rebuilt-{version_id}.{fmt}"
    return Response(
        content=data, media_type=media_type,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
