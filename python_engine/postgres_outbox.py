"""PostgreSQL Atomic Transaction + Redis Distributed Lock + Transactional Outbox Module."""

from __future__ import annotations

import json
import uuid
from contextlib import contextmanager
from typing import Any, Iterator

import psycopg
from psycopg.rows import dict_row
import redis

UNLOCK_LUA_SCRIPT = """
if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
else
    return 0
end
"""


class DistributedLockError(RuntimeError):
    """Raised when a Redis distributed lock cannot be acquired."""


class PaymentInterruptedError(RuntimeError):
    """Raised when a mid-transaction crash occurs during payment gateway processing."""


class ResilientTransactionStore:
    """Handles pessimistic PostgreSQL locks, Redis SET NX PX leases, and Outbox writes."""

    def __init__(self, pg_dsn: str, redis_url: str) -> None:
        self.pg_dsn = pg_dsn
        self.redis = redis.Redis.from_url(redis_url, decode_responses=True)
        self._unlock_script = self.redis.register_script(UNLOCK_LUA_SCRIPT)

    @contextmanager
    def distributed_lock(self, resource_key: str, ttl_ms: int = 30000) -> Iterator[tuple[str, int]]:
        """Acquire a fenced Redis SET NX PX lock and release safely on exit."""
        token = str(uuid.uuid4())
        lock_key = f"lock:{resource_key}"
        acquired = self.redis.set(lock_key, token, nx=True, px=ttl_ms)
        if not acquired:
            raise DistributedLockError(f"Resource {lock_key} is currently locked.")
        fencing_token = int(self.redis.incr(f"fencing:{resource_key}"))
        try:
            yield token, fencing_token
        finally:
            self._unlock_script(keys=[lock_key], args=[token])

    def execute_idempotent_reservation(
        self,
        *,
        user_id: str,
        ticket_id: str,
        thread_id: str,
        tx_id: str,
        idempotency_key: str,
        tx_type: str,
        amount_cents: int,
        fencing_token: int,
    ) -> dict[str, Any]:
        """Atomically verify idempotency, lock wallet row FOR UPDATE, reserve funds, and insert outbox event."""
        with psycopg.connect(self.pg_dsn, row_factory=dict_row) as conn:
            with conn.transaction():
                with conn.cursor() as cur:
                    # 1. Check idempotency key with row lock to serialize concurrent retries
                    cur.execute(
                        """
                        SELECT tx_id, status, response_payload
                        FROM idempotency_keys
                        WHERE user_id = %s AND idempotency_key = %s
                        FOR UPDATE
                        """,
                        (user_id, idempotency_key),
                    )
                    existing = cur.fetchone()
                    if existing and existing["status"] in ("completed", "compensated"):
                        return {"idempotent_hit": True, **existing}

                    # 2. Pessimistic lock on wallet row
                    cur.execute(
                        "SELECT balance_cents, reserved_cents, version FROM wallets WHERE user_id = %s FOR UPDATE",
                        (user_id,),
                    )
                    wallet = cur.fetchone()
                    if not wallet:
                        raise ValueError(f"Wallet {user_id} not found")
                    if tx_type == "debit" and wallet["balance_cents"] < amount_cents:
                        raise ValueError("Insufficient wallet balance")

                    # 3. Reserve funds atomically for debit transactions
                    if tx_type == "debit":
                        cur.execute(
                            """
                            UPDATE wallets
                            SET balance_cents = balance_cents - %s,
                                reserved_cents = reserved_cents + %s,
                                version = version + 1,
                                updated_at = NOW()
                            WHERE user_id = %s
                            """,
                            (amount_cents, amount_cents, user_id),
                        )

                    # 4. Upsert transaction + idempotency key
                    cur.execute(
                        """
                        INSERT INTO transactions (
                            tx_id, user_id, ticket_id, thread_id, idempotency_key,
                            tx_type, amount_cents, status, current_node, lock_fencing_token
                        ) VALUES (%s, %s, %s, %s, %s, %s, %s, 'debit_reserved', 'debit_reserved', %s)
                        ON CONFLICT (user_id, idempotency_key) DO UPDATE
                        SET lock_fencing_token = GREATEST(transactions.lock_fencing_token, EXCLUDED.lock_fencing_token),
                            updated_at = NOW()
                        """,
                        (tx_id, user_id, ticket_id, thread_id, idempotency_key, tx_type, amount_cents, fencing_token),
                    )

                    cur.execute(
                        """
                        INSERT INTO idempotency_keys (user_id, idempotency_key, tx_id, status)
                        VALUES (%s, %s, %s, 'debit_reserved')
                        ON CONFLICT (user_id, idempotency_key) DO NOTHING
                        """,
                        (user_id, idempotency_key, tx_id),
                    )

                    # 5. Transactional Outbox write inside the exact same DB commit
                    cur.execute(
                        """
                        INSERT INTO outbox_events (aggregate_type, aggregate_id, event_type, payload, status)
                        VALUES ('transaction', %s, 'PAYMENT_INITIATED', %s::jsonb, 'pending')
                        """,
                        (tx_id, json.dumps({"tx_id": tx_id, "ticket_id": ticket_id, "amount_cents": amount_cents})),
                    )
                    return {"idempotent_hit": False, "tx_id": tx_id, "status": "debit_reserved"}

    def finalize_or_compensate(self, *, tx_id: str, action: str) -> dict[str, Any]:
        """Recover an interrupted transaction atomically: settle or roll back reserved funds + outbox."""
        with psycopg.connect(self.pg_dsn, row_factory=dict_row) as conn:
            with conn.transaction():
                with conn.cursor() as cur:
                    cur.execute("SELECT * FROM transactions WHERE tx_id = %s FOR UPDATE", (tx_id,))
                    tx = cur.fetchone()
                    if not tx:
                        raise ValueError(f"Transaction {tx_id} not found")
                    if tx["status"] in ("completed", "compensated"):
                        return {"already_terminal": True, "status": tx["status"]}

                    cur.execute("SELECT * FROM wallets WHERE user_id = %s FOR UPDATE", (tx["user_id"],))
                    if action == "complete":
                        if tx["tx_type"] == "debit":
                            cur.execute(
                                "UPDATE wallets SET reserved_cents = GREATEST(0, reserved_cents - %s), version = version + 1 WHERE user_id = %s",
                                (tx["amount_cents"], tx["user_id"]),
                            )
                        else:
                            cur.execute(
                                "UPDATE wallets SET balance_cents = balance_cents + %s, version = version + 1 WHERE user_id = %s",
                                (tx["amount_cents"], tx["user_id"]),
                            )
                        final_status = "completed"
                        event_type = "PAYMENT_COMPLETED"
                    else:
                        if tx["tx_type"] == "debit":
                            cur.execute(
                                "UPDATE wallets SET balance_cents = balance_cents + %s, reserved_cents = GREATEST(0, reserved_cents - %s), version = version + 1 WHERE user_id = %s",
                                (tx["amount_cents"], tx["amount_cents"], tx["user_id"]),
                            )
                        final_status = "compensated"
                        event_type = "PAYMENT_COMPENSATED"

                    cur.execute(
                        "UPDATE transactions SET status = %s, current_node = 'recovered', updated_at = NOW() WHERE tx_id = %s",
                        (final_status, tx_id),
                    )
                    cur.execute(
                        "UPDATE tickets SET status = 'resolved', updated_at = NOW() WHERE ticket_id = %s",
                        (tx["ticket_id"],),
                    )
                    cur.execute(
                        "UPDATE idempotency_keys SET status = %s WHERE user_id = %s AND idempotency_key = %s",
                        (final_status, tx["user_id"], tx["idempotency_key"]),
                    )
                    cur.execute(
                        """
                        INSERT INTO outbox_events (aggregate_type, aggregate_id, event_type, payload, status)
                        VALUES ('transaction', %s, %s, %s::jsonb, 'pending')
                        """,
                        (tx_id, event_type, json.dumps({"tx_id": tx_id, "resolution": final_status})),
                    )
                    return {"already_terminal": False, "status": final_status}

    def relay_outbox_batch(self, batch_size: int = 50) -> int:
        """Outbox Relay Worker using FOR UPDATE SKIP LOCKED for safe concurrent polling."""
        dispatched = 0
        with psycopg.connect(self.pg_dsn, row_factory=dict_row) as conn:
            with conn.transaction():
                with conn.cursor() as cur:
                    cur.execute(
                        """
                        SELECT event_id, aggregate_id, event_type, payload
                        FROM outbox_events
                        WHERE status = 'pending'
                        ORDER BY created_at ASC
                        FOR UPDATE SKIP LOCKED
                        LIMIT %s
                        """,
                        (batch_size,),
                    )
                    rows = cur.fetchall()
                    for row in rows:
                        # Publish to message broker / webhook here, then mark dispatched atomically
                        cur.execute(
                            "UPDATE outbox_events SET status = 'dispatched', attempts = attempts + 1, dispatched_at = NOW() WHERE event_id = %s",
                            (row["event_id"],),
                        )
                        dispatched += 1
        return dispatched
