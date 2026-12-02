import { OutSeriesIndex } from './out-index.js';
import { throwIfAborted } from './source.js';
/** Await one shared operation without letting this caller cancel another's work. */
function awaitCaller(work, signal) {
    if (!signal)
        return work;
    throwIfAborted(signal);
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            signal.removeEventListener('abort', onAbort);
            const error = new Error('SWMM index wait aborted');
            error.name = 'AbortError';
            reject(error);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        void work.then(value => { signal.removeEventListener('abort', onAbort); resolve(value); }, error => { signal.removeEventListener('abort', onAbort); reject(error); });
    });
}
/**
 * Low-overhead resident LRU with single-flight index creation.
 *
 * Complexity: O(1) lookup, insertion and LRU eviction via insertion-ordered Map.
 * Only explicitly requested channels are built. A channel too large for the
 * whole budget is rejected BEFORE reading a single result value.
 *
 * Never use an arbitrary filename as sourceKey: an unchanging key must denote
 * the same immutable bytes. Content hashing or a verified immutable object ID
 * is recommended; fast file metadata fingerprints are a trust trade-off.
 */
export class OutIndexCache {
    entries = new Map();
    pending = new Map();
    usedBytes = 0;
    hits = 0;
    misses = 0;
    builds = 0;
    restores = 0;
    evictions = 0;
    generation = 0;
    maxBytes;
    maxEntries;
    store;
    constructor(options) {
        if (!Number.isSafeInteger(options?.maxBytes) || options.maxBytes < 0)
            throw new RangeError('Invalid index cache maxBytes');
        const maxEntries = options.maxEntries ?? Number.MAX_SAFE_INTEGER;
        if (!Number.isSafeInteger(maxEntries) || maxEntries < 0)
            throw new RangeError('Invalid index cache maxEntries');
        this.maxBytes = options.maxBytes;
        this.maxEntries = maxEntries;
        this.store = options.store;
    }
    /** The required resident bytes can be calculated from the .out header alone. */
    static requiredBytes(periods) {
        if (!Number.isSafeInteger(periods) || periods < 1 || periods > 0xfffffffe)
            throw new RangeError('Invalid number of periods');
        let capacity = 1;
        while (capacity < periods)
            capacity *= 2;
        const bytes = capacity * 32;
        if (!Number.isSafeInteger(bytes))
            throw new RangeError('Index too large');
        return bytes;
    }
    canFit(periods) {
        return this.maxEntries > 0 && OutIndexCache.requiredBytes(periods) <= this.maxBytes;
    }
    /** Stable JSON tuple, so channel IDs containing separators never collide. */
    key(out, request, sourceKey) {
        const i = out.info;
        return JSON.stringify([sourceKey, i.version, i.flowUnits, i.periods,
            i.reportStepSeconds, i.bytesPerPeriod, i.nSubcatch, i.nNodes,
            i.nLinks, i.nPollutants, i.startDateSerial, request.kind,
            request.object, request.attribute]);
    }
    get(out, request, sourceKey) {
        const key = this.key(out, request, sourceKey);
        const index = this.entries.get(key);
        if (!index) {
            this.misses++;
            return undefined;
        }
        this.hits++;
        this.entries.delete(key);
        this.entries.set(key, index);
        return index;
    }
    /**
     * Coalesces concurrent builds for a given source/channel. If the optional
     * persistent store contains an invalid sidecar, validation fails closed;
     * callers can remove the sidecar and retry, not silently use stale results.
     *
     * The originating caller controls cancellation of the shared build. A later
     * caller may abort its own wait without canceling work initiated by another.
     * To isolate each build's lifetime completely, construct separate caches.
     */
    async getOrBuild(out, request, sourceKey, options = {}) {
        throwIfAborted(options.readOptions?.signal);
        const key = this.key(out, request, sourceKey);
        const cached = this.entries.get(key);
        if (cached) {
            this.hits++;
            this.entries.delete(key);
            this.entries.set(key, cached);
            return cached;
        }
        const pending = this.pending.get(key);
        if (pending) {
            this.hits++;
            return awaitCaller(pending, options.readOptions?.signal);
        }
        this.misses++;
        if (!this.canFit(out.info.periods))
            throw new RangeError('Index exceeds cache maxBytes or maxEntries');
        const generation = this.generation;
        const execute = async () => {
            let index;
            const sidecar = await this.store?.load(key);
            if (sidecar) {
                index = OutSeriesIndex.restore(out, sidecar, { sourceKey, expectedRequest: request, maxIndexBytes: this.maxBytes });
                this.restores++;
            }
            else {
                index = await OutSeriesIndex.build(out, request, {
                    sourceKey, maxIndexBytes: this.maxBytes, chunkPeriods: options.chunkPeriods,
                    readOptions: options.readOptions
                });
                this.builds++;
                if (this.store?.save)
                    await this.store.save(key, index.serialize());
            }
            if (this.generation === generation)
                this.insert(key, index);
            return index;
        };
        const work = execute();
        this.pending.set(key, work);
        try {
            return await work;
        }
        finally {
            if (this.pending.get(key) === work)
                this.pending.delete(key);
        }
    }
    insert(key, index) {
        // An in-flight build can finish after an explicit clear/evict. The index
        // remains valid but the cache never exceeds its configured budget.
        const existing = this.entries.get(key);
        if (existing) {
            this.usedBytes -= existing.indexBytes;
            this.entries.delete(key);
        }
        while (this.entries.size >= this.maxEntries || this.usedBytes + index.indexBytes > this.maxBytes) {
            const oldest = this.entries.keys().next().value;
            if (oldest === undefined)
                throw new RangeError('Index exceeds cache budget');
            this.remove(oldest);
            this.evictions++;
        }
        this.entries.set(key, index);
        this.usedBytes += index.indexBytes;
    }
    remove(key) {
        const index = this.entries.get(key);
        if (!index)
            return false;
        this.entries.delete(key);
        this.usedBytes -= index.indexBytes;
        return true;
    }
    /** Drops resident indexes without deleting optional persisted sidecars. */
    evict(out, request, sourceKey) {
        return this.remove(this.key(out, request, sourceKey));
    }
    clear() { this.generation++; this.entries.clear(); this.usedBytes = 0; }
    stats() {
        return { entries: this.entries.size, bytes: this.usedBytes, maxBytes: this.maxBytes,
            hits: this.hits, misses: this.misses, builds: this.builds,
            restores: this.restores, evictions: this.evictions, inflight: this.pending.size };
    }
}
/**
 * A conservative per-session policy, NOT a guarantee of globally optimal
 * break-even: observed direct-query latency and query counts guide promotion.
 * Cache hit always wins; admission is restricted by OutIndexCache's hard budget.
 * Query accounting is per source + channel and does not use a network server.
 */
export class AdaptiveOutIndex {
    cache;
    accesses = new Map();
    minPeriods;
    promoteAfterQueries;
    minAverageDirectMs;
    constructor(cache, options = {}) {
        this.cache = cache;
        this.minPeriods = options.minPeriods ?? 4096;
        this.promoteAfterQueries = options.promoteAfterQueries ?? 4;
        this.minAverageDirectMs = options.minAverageDirectMs ?? 1;
        if (!Number.isSafeInteger(this.minPeriods) || this.minPeriods < 1 ||
            !Number.isSafeInteger(this.promoteAfterQueries) || this.promoteAfterQueries < 1 ||
            !Number.isFinite(this.minAverageDirectMs) || this.minAverageDirectMs < 0)
            throw new RangeError('Invalid adaptive index policy');
    }
    async envelope(out, request, sourceKey, start = 0, end = out.info.periods, maxPoints = 1000, readOptions) {
        throwIfAborted(readOptions?.signal);
        const index = this.cache.get(out, request, sourceKey);
        if (index)
            return { mode: 'indexed', series: index.envelope(start, end, maxPoints, readOptions?.signal) };
        const info = out.info;
        const metricKey = JSON.stringify([sourceKey, info.version, info.periods, info.flowUnits,
            info.reportStepSeconds, info.bytesPerPeriod, info.nSubcatch, info.nNodes,
            info.nLinks, info.nPollutants, info.startDateSerial,
            request.kind, request.object, request.attribute]);
        const previous = this.accesses.get(metricKey);
        if (out.info.periods >= this.minPeriods && this.cache.canFit(out.info.periods) &&
            previous && previous.count >= this.promoteAfterQueries &&
            previous.totalMs / previous.count >= this.minAverageDirectMs) {
            const built = await this.cache.getOrBuild(out, request, sourceKey, { readOptions });
            return { mode: 'indexed', series: built.envelope(start, end, maxPoints, readOptions?.signal) };
        }
        const began = performance.now();
        const series = await out.seriesEnvelope(request.kind, request.object, request.attribute, start, end, maxPoints, 4096, readOptions);
        const elapsed = performance.now() - began;
        const stats = previous ?? { count: 0, totalMs: 0 };
        stats.count++;
        stats.totalMs += elapsed;
        this.accesses.set(metricKey, stats);
        return { mode: 'direct', series };
    }
    /** Reset observation history; does not evict resident indexes. */
    reset() { this.accesses.clear(); }
}
