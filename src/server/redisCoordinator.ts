import crypto from 'crypto';

export interface RedisLockEntry {
  key: string;
  owner: string;
  fencingToken: number;
  acquiredAt: number;
  expiresAt: number;
  txId: string;
  userId: string;
}

export interface IdempotencyRecord {
  key: string;
  userId: string;
  txId: string;
  ticketId: string;
  status: 'in_progress' | 'interrupted' | 'completed' | 'compensated';
  amountCents: number;
  txType: 'debit' | 'refund' | 'credit';
  responseSummary: string;
  updatedAt: number;
  expiresAt: number;
}

class RedisCoordinator {
  private locks = new Map<string, RedisLockEntry>();
  private idempotency = new Map<string, IdempotencyRecord>();
  private fencingCounter = 100;

  private sweepExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.locks.entries()) {
      if (entry.expiresAt <= now) {
        this.locks.delete(key);
      }
    }
    for (const [key, record] of this.idempotency.entries()) {
      if (record.expiresAt <= now) {
        this.idempotency.delete(key);
      }
    }
  }

  public acquireLock(
    resourceKey: string,
    userId: string,
    txId: string,
    ttlMs = 30000,
  ): { acquired: boolean; lock?: RedisLockEntry; reason?: string } {
    this.sweepExpired();
    const lockKey = `lock:${userId}:${resourceKey}`;
    const existing = this.locks.get(lockKey);
    if (existing && existing.expiresAt > Date.now()) {
      return {
        acquired: false,
        lock: existing,
        reason: `Lock held by ${existing.owner} (token #${existing.fencingToken})`,
      };
    }

    this.fencingCounter += 1;
    const owner = `worker-${crypto.randomBytes(3).toString('hex')}`;
    const now = Date.now();
    const entry: RedisLockEntry = {
      key: lockKey,
      owner,
      fencingToken: this.fencingCounter,
      acquiredAt: now,
      expiresAt: now + ttlMs,
      txId,
      userId,
    };
    this.locks.set(lockKey, entry);
    return { acquired: true, lock: entry };
  }

  public releaseLock(resourceKey: string, userId: string, owner?: string): boolean {
    const lockKey = `lock:${userId}:${resourceKey}`;
    const existing = this.locks.get(lockKey);
    if (!existing) return false;
    if (owner && existing.owner !== owner) return false;
    this.locks.delete(lockKey);
    return true;
  }

  public forceReleaseUserLocks(userId: string): number {
    let released = 0;
    for (const [key, entry] of this.locks.entries()) {
      if (entry.userId === userId) {
        this.locks.delete(key);
        released += 1;
      }
    }
    return released;
  }

  public getIdempotency(userId: string, idempotencyKey: string): IdempotencyRecord | null {
    this.sweepExpired();
    const composite = `idem:${userId}:${idempotencyKey}`;
    return this.idempotency.get(composite) ?? null;
  }

  public setIdempotency(record: Omit<IdempotencyRecord, 'updatedAt' | 'expiresAt'>): IdempotencyRecord {
    this.sweepExpired();
    const composite = `idem:${record.userId}:${record.key}`;
    const now = Date.now();
    const full: IdempotencyRecord = {
      ...record,
      updatedAt: now,
      expiresAt: now + 24 * 60 * 60 * 1000,
    };
    this.idempotency.set(composite, full);
    return full;
  }

  public getSnapshotForUser(userId: string): {
    locks: RedisLockEntry[];
    idempotencyKeys: IdempotencyRecord[];
    serverTime: number;
  } {
    this.sweepExpired();
    const locks = Array.from(this.locks.values()).filter((l) => l.userId === userId);
    const idempotencyKeys = Array.from(this.idempotency.values()).filter((r) => r.userId === userId);
    return {
      locks,
      idempotencyKeys,
      serverTime: Date.now(),
    };
  }
}

export const redisCoordinator = new RedisCoordinator();
