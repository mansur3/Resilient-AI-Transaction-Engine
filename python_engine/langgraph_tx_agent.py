"""LangGraph Checkpointed Transaction & Crash-Recovery Agent (Python Module)."""

from __future__ import annotations

import os
from typing import Literal, TypedDict

from langgraph.checkpoint.postgres import PostgresSaver
from langgraph.graph import END, START, StateGraph
from psycopg_pool import ConnectionPool

from postgres_outbox import PaymentInterruptedError, ResilientTransactionStore


class TransactionGraphState(TypedDict):
    user_id: str
    thread_id: str
    ticket_id: str
    tx_id: str
    idempotency_key: str
    tx_type: Literal["debit", "refund", "credit"]
    amount_cents: int
    crash_point: Literal["none", "after_lock", "after_debit_reserve", "mid_gateway", "before_outbox"]
    fencing_token: int
    status: str
    recovery_action: Literal["complete", "compensate"]


def build_transaction_graph(store: ResilientTransactionStore, checkpointer: PostgresSaver):
    """Build a LangGraph StateGraph with PostgreSQL checkpointing at every node."""

    def raise_ticket_node(state: TransactionGraphState) -> dict:
        return {"status": "ticket_raised"}

    def acquire_lock_and_reserve_node(state: TransactionGraphState) -> dict:
        resource = f"wallet:{state['user_id']}"
        with store.distributed_lock(resource) as (_token, fencing_token):
            result = store.execute_idempotent_reservation(
                user_id=state["user_id"],
                ticket_id=state["ticket_id"],
                thread_id=state["thread_id"],
                tx_id=state["tx_id"],
                idempotency_key=state["idempotency_key"],
                tx_type=state["tx_type"],
                amount_cents=state["amount_cents"],
                fencing_token=fencing_token,
            )
            if state["crash_point"] == "after_debit_reserve":
                raise PaymentInterruptedError("Simulated server crash right after debit reservation.")
            return {"fencing_token": fencing_token, "status": result["status"]}

    def payment_gateway_node(state: TransactionGraphState) -> dict:
        if state["crash_point"] == "mid_gateway":
            raise PaymentInterruptedError("Simulated process termination mid-payment gateway call.")
        return {"status": "gateway_authorized"}

    def commit_outbox_node(state: TransactionGraphState) -> dict:
        action = state.get("recovery_action", "complete")
        final = store.finalize_or_compensate(tx_id=state["tx_id"], action=action)
        store.relay_outbox_batch()
        return {"status": final["status"]}

    builder = StateGraph(TransactionGraphState)
    builder.add_node("raise_ticket", raise_ticket_node)
    builder.add_node("lock_and_reserve", acquire_lock_and_reserve_node)
    builder.add_node("payment_gateway", payment_gateway_node)
    builder.add_node("commit_outbox", commit_outbox_node)

    builder.add_edge(START, "raise_ticket")
    builder.add_edge("raise_ticket", "lock_and_reserve")
    builder.add_edge("lock_and_reserve", "payment_gateway")
    builder.add_edge("payment_gateway", "commit_outbox")
    builder.add_edge("commit_outbox", END)

    return builder.compile(checkpointer=checkpointer)


def run_or_resume_from_postgres_checkpoint(
    thread_id: str,
    initial_state: TransactionGraphState | None = None,
) -> dict:
    """Execute a transaction thread or resume an interrupted thread from its last PostgresSaver checkpoint."""
    pg_dsn = os.environ["DATABASE_URL"]
    redis_url = os.environ.get("REDIS_URL", "redis://localhost:6379/0")
    store = ResilientTransactionStore(pg_dsn=pg_dsn, redis_url=redis_url)

    with ConnectionPool(conninfo=pg_dsn, max_size=5) as pool:
        checkpointer = PostgresSaver(pool)
        checkpointer.setup()
        graph = build_transaction_graph(store, checkpointer)
        config = {"configurable": {"thread_id": thread_id}}

        # Passing None resumes directly from the latest saved LangGraph checkpoint
        return graph.invoke(initial_state, config=config)
