import { errorMessage } from './errors';
import { isLockContention } from '../submission/db-write-retry';
import { NODE_TRANSPORT_RE } from './node-rejects';

// The node provider's own timeout of a request.
const PROVIDER_TIMEOUT_RE = /\bRPC timeout\b/i;

const TRANSIENT_PATTERNS = [
  'timeout', 'network',
  // The node returned empty data for a block it should know.
  // Pruned nodes and lagging replicas do this, so a retry can succeed.
  'no block body',
  'no block at height',
  'no timestamp for',
  'no runtime metadata for',
  // Retried, never decoded with another runtime's type map.
  'no runtime version for',
  'no system.events for'
];

/** The connection to the node failed, closed, or a request on it timed out. */
export function isNodeTransportError(err: unknown): boolean {
  const message = errorMessage(err);
  return NODE_TRANSPORT_RE.test(message) || PROVIDER_TIMEOUT_RE.test(message);
}

// The database dropped the connection or is not accepting one right now.
const DATABASE_CONNECTION_PATTERNS = ['connection terminated', 'terminating connection', 'the database system is', 'too many clients'];

/** A database error that says nothing about the data being written: a lost lock, an exhausted pool, a lost connection. */
function isDatabaseTransientError(err: unknown): boolean {
  const message = errorMessage(err).toLowerCase();
  return isLockContention(err) || DATABASE_CONNECTION_PATTERNS.some(pattern => message.includes(pattern));
}

/** An error that a retry can fix: a transport failure, a timeout, data a lagging node has not served yet, or a database that is busy or away. */
export function isTransientError(err: unknown): boolean {
  const message = errorMessage(err).toLowerCase();
  return isNodeTransportError(err) || isDatabaseTransientError(err) || TRANSIENT_PATTERNS.some(pattern => message.includes(pattern));
}

/** Exponential backoff with some random jitter, capped at `maxDelay`. */
export function calcBackoff(attempt: number, baseDelay: number, maxDelay: number = 30000): number {
  const exponentialDelay = baseDelay * Math.pow(2, attempt - 1);
  const jitter = Math.random() * baseDelay * 0.5;
  return Math.min(exponentialDelay + jitter, maxDelay);
}
