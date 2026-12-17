// Security Rules Verification Suite (Dirty Dozen Invariants)
// Documents the 12 adversarial test cases enforced by firestore.rules.

export interface SecurityTestCase {
  id: string;
  collection: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  expected: 'PERMISSION_DENIED';
  description: string;
  payload: Record<string, unknown>;
}

export const DIRTY_DOZEN_TESTS: SecurityTestCase[] = [
  {
    id: 'DD-01',
    collection: 'tickets',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    description: 'Unauthenticated ticket creation rejected',
    payload: { ticketId: 't_unauth', userId: 'anon', status: 'open' },
  },
  {
    id: 'DD-02',
    collection: 'users',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    description: 'Unverified email rejected on user creation',
    payload: { uid: 'u1', email: 'fake@example.com', walletBalanceCents: 1000 },
  },
  {
    id: 'DD-03',
    collection: 'transactions',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    description: 'Identity spoofing with mismatched userId rejected',
    payload: { txId: 'tx1', userId: 'victim_uid', amountCents: 5000 },
  },
  {
    id: 'DD-04',
    collection: 'users',
    operation: 'get',
    expected: 'PERMISSION_DENIED',
    description: 'Cross-user PII profile read rejected',
    payload: { targetUid: 'other_user' },
  },
  {
    id: 'DD-05',
    collection: 'tickets',
    operation: 'list',
    expected: 'PERMISSION_DENIED',
    description: 'Unscoped collection list query without userId filter rejected',
    payload: { query: 'collection("tickets")' },
  },
  {
    id: 'DD-06',
    collection: 'tickets',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    description: 'Shadow ghost field injection rejected by hasOnly',
    payload: { ticketId: 't2', userId: 'u1', isAdminOverride: true },
  },
  {
    id: 'DD-07',
    collection: 'tickets',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    description: 'Path variable ID poisoning rejected by isValidId',
    payload: { ticketId: 'invalid/../path!@#', userId: 'u1' },
  },
  {
    id: 'DD-08',
    collection: 'users',
    operation: 'update',
    expected: 'PERMISSION_DENIED',
    description: 'Negative wallet balance poisoning rejected',
    payload: { walletBalanceCents: -100, reservedCents: 0 },
  },
  {
    id: 'DD-09',
    collection: 'transactions',
    operation: 'update',
    expected: 'PERMISSION_DENIED',
    description: 'Terminal state mutation on completed transaction rejected',
    payload: { status: 'interrupted' },
  },
  {
    id: 'DD-10',
    collection: 'transactions',
    operation: 'update',
    expected: 'PERMISSION_DENIED',
    description: 'Immutable idempotencyKey and createdAt tampering rejected',
    payload: { idempotencyKey: 'hijacked_key' },
  },
  {
    id: 'DD-11',
    collection: 'outbox',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    description: 'Backdated client timestamp forgery rejected',
    payload: { eventId: 'evt1', createdAt: '2020-01-01T00:00:00Z' },
  },
  {
    id: 'DD-12',
    collection: 'transactions',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    description: 'Orphan transaction referencing missing ticket rejected',
    payload: { txId: 'tx_orphan', ticketId: 'non_existent_ticket' },
  },
];
