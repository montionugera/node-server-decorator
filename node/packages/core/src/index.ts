// Contract version — mirrors `contracts/VERSION`.
export { CONTRACT_VERSION } from './_contract';

// Decorators
export { tracking } from './decorators/tracking';
export { cache, CACHE_MISS, type CacheAdapter, type CacheMiss } from './decorators/cache';
export { buildCacheKey, MAX_KEY_BYTES } from './decorators/_cache_key';
export { EmitOnSuccess } from './decorators/emit-on-success';

// Global utilities
export { setGlobalLogger, globalLogger } from './logger';
export { setGlobalTracker, globalTracker } from './tracker';
export { globalEmitter, setGlobalEmitter } from './decorators/global-emitter';

// Queue system
export { 
  globalQueue, 
  setGlobalQueue, 
  hasGlobalQueue, 
  QueueAdapter, 
  QueueMessage 
} from './decorators/global-queue';

export { 
  QueueRegistry,
  QueueConfig,
  globalQueueRegistry 
} from './decorators/queue-registry';

// Queue adapters
export { 
  BullMQAdapter, 
  RabbitMQAdapter, 
  KafkaAdapter,
  InMemoryQueueAdapter 
} from './decorators/queue-adapters';

// NoOp adapter for fallback
export { NoOpQueueAdapter } from './decorators/global-queue';

// Config
export { configure, getService } from './config';

// Consumer system
export {
  ConsumerRegistry,
  InMemoryConsumer,
  globalConsumerRegistry,
  type ConsumerAdapter,
  type EventHandler,
} from './decorators/consumer-registry';
export { RedisStreamConsumer, KafkaConsumer, RabbitMQConsumer, BullMQConsumer } from './decorators/consumer-adapters';
export { OnEvent, registerHandlers } from './decorators/on-event';

// SSE Transport
export {
  SSEBroadcaster,
  formatSSEMessage,
  type SSEEvent,
  type SSEBroadcasterOptions,
  type SSEClientResponse,
} from './sse/broadcaster';

// Scoped Auth Middleware
export {
  scopeAuthMiddleware,
  checkScopes,
  type ProblemDetails,
  type ScopeExtractor,
  type ScopeAuthOptions,
} from './middleware/scope-auth';

// JWT Verification & #1229 Startup Secret Guard
export {
  PUBLIC_JWT_SECRET_DIGESTS,
  isRefusedJwtSecret,
  assertJwtSecret,
  extractBearerToken,
  verifyHs256Jwt,
  JwtVerificationError,
  type VerifyJwtOptions,
  type JwtErrorCode,
} from './auth/jwt';

// Resilience Suite
export { retry, type RetryOptions } from './decorators/retry';


// GraphQL DataLoader Adapter
export {
  graphqlLoader,
  createGraphQLLoaderContext,
  GraphQLLoaderRegistry,
  graphQLLoaderStorage,
  type GraphQLLoaderOptions,
} from './adapters/graphql';

export {
  circuitBreaker,
  CircuitBreaker,
  CircuitBreakerOpenError,
  CircuitState,
  getCircuitBreaker,
  clearCircuitBreakerRegistry,
  type CircuitBreakerOptions,
} from './decorators/circuit-breaker';
export {
  rateLimit,
  TokenBucket,
  RateLimitExceededError,
  clearRateLimitRegistry,
  type RateLimitOptions,
} from './decorators/rate-limit';

// Reactive Call Coalescing
export { batchLoad, type BatchLoadOptions, type PrefetchRule } from './decorators/batch-load';

// Concurrency helpers
export { createLimiter, type Limiter } from './decorators/limiter';
export { createKeyedSerializer, type KeyedSerializer } from './decorators/keyed-serializer';

// Distributed Mutual Exclusion
export {
  distributedLock,
  configureDistributedLock,
  getGlobalDistributedLockAdapter,
  clearGlobalDistributedLockAdapter,
  LockAcquisitionError,
  LockLostError,
  RELEASE_LOCK_LUA,
  RENEW_LOCK_LUA,
  type DistributedLockOptions,
  type RedisLockAdapter,
} from './decorators/distributed-lock';

// OpenTelemetry Tracing & W3C Context Propagation
export {
  trace,
  getActiveTraceContext,
  runWithTraceContext,
  parseTraceparent,
  formatTraceparent,
  generateTraceId,
  generateSpanId,
  setSpanExporter,
  type TraceContext,
  type TraceSpan,
  type TraceOptions,
  type SpanExporterCallback,
} from './decorators/trace';

// Functional Utility Wrappers
export {
  withRetry,
  withCache,
  withCircuitBreaker,
  withRateLimit,
  withDistributedLock,
  withTrace,
  withTracking,
  type WithCacheOptions,
  type WithRateLimitOptions,
} from './utils/functional';

