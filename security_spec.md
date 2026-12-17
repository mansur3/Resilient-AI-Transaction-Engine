# Security Specification (Payload-First TDD)

## 1. Data Invariants
1. **Owner Isolation & PII Protection**: Only the authenticated, email-verified user (`request.auth.uid == userId`) can read or mutate their `users/{userId}`, `tickets`, `transactions`, `checkpoints`, `outbox`, and `chatMessages` documents.
2. **Idempotency & Concurrency Integrity**: Every `TransactionRecord` must belong to a valid, existing `Ticket` owned by the same user (`existsAfter` / `getAfter` or `exists` check on `tickets/{ticketId}`) and carry a bounded alphanumeric `idempotencyKey`.
3. **Terminal State Locking**: Once a `Ticket` reaches `resolved`, a `TransactionRecord` reaches `completed` or `compensated`, or an `OutboxEvent` reaches `dispatched`, no further client-side updates are permitted.
4. **Temporal & Balance Integrity**: `createdAt` is immutable and must equal `request.time` on creation; `updatedAt` must equal `request.time` on creation and update; `walletBalanceCents` and `reservedCents` are strictly non-negative integers.

## 2. The "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)
1. **Unauthenticated Ticket Create**: Write to `/tickets/t1` with `request.auth == null`.
2. **Unverified Email Write**: Write to `/users/u1` where `request.auth.token.email_verified == false`.
3. **Identity Spoofing on Transaction**: Authenticated as `userA`, create `/transactions/tx1` with `userId: "userB"`.
4. **PII Cross-User Read**: Authenticated as `userA`, `get` `/users/userB`.
5. **Blanket List Scraping**: Authenticated as `userA`, `list` `/tickets` without `where('userId', '==', 'userA')`.
6. **Shadow Ghost Field Injection**: Create `/tickets/t2` including an undocumented extra key `isAdminApproved: true`.
7. **ID Poisoning**: Create `/tickets/bad..id!!` violating `^[a-zA-Z0-9_-]+$` or exceeding 128 chars.
8. **Negative Balance Poisoning**: Update `/users/userA` setting `walletBalanceCents: -500`.
9. **Terminal State Mutation**: Update `/transactions/tx_completed` after `status == 'completed'`.
10. **Immutable Field Tampering**: Update `/transactions/tx1` attempting to mutate `idempotencyKey` or `createdAt`.
11. **Timestamp Forgery**: Create `/outbox/evt1` with a backdated `createdAt` not equal to `request.time`.
12. **Orphan Transaction Creation**: Create `/transactions/tx_orphan` referencing a non-existent `ticketId`.
