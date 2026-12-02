/** Cooperative cancellation for operations using ByteSource. */
export function throwIfAborted(signal) {
    if (signal?.aborted) {
        const error = new Error('SWMM read aborted');
        error.name = 'AbortError';
        throw error;
    }
}
function checkBounds(size, offset, length) {
    if (!Number.isSafeInteger(size) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
        offset < 0 || length < 0 || offset > size || length > size - offset) {
        throw new RangeError(`Invalid read range [${offset}, ${offset + length}) for ${size} bytes`);
    }
}
export class MemorySource {
    size;
    view;
    constructor(data) {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        this.size = bytes.byteLength;
        this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        this.bytes = bytes;
    }
    bytes;
    async read(offset, length, options = {}) {
        throwIfAborted(options.signal);
        checkBounds(this.size, offset, length);
        return this.bytes.subarray(offset, offset + length);
    }
}
/** Uses Blob.slice to load only requested ranges, no whole-file read. */
export class BlobSource {
    blob;
    size;
    constructor(blob) {
        this.blob = blob;
        this.size = blob.size;
    }
    async read(offset, length, options = {}) {
        throwIfAborted(options.signal);
        checkBounds(this.size, offset, length);
        const bytes = new Uint8Array(await this.blob.slice(offset, offset + length).arrayBuffer());
        throwIfAborted(options.signal);
        if (bytes.length !== length)
            throw new Error('Unexpected end of Blob');
        return bytes;
    }
}
export class FileHandleSource {
    size;
    handle;
    constructor(size, handle) {
        this.size = size;
        this.handle = handle;
        if (!Number.isSafeInteger(size) || size < 0)
            throw new RangeError('Invalid file size');
    }
    async read(offset, length, options = {}) {
        throwIfAborted(options.signal);
        checkBounds(this.size, offset, length);
        const buf = new Uint8Array(length);
        let n = 0;
        while (n < length) {
            throwIfAborted(options.signal);
            const r = await this.handle.read(buf, n, length - n, offset + n);
            if (r.bytesRead === 0)
                throw new Error('Unexpected end of file');
            n += r.bytesRead;
        }
        throwIfAborted(options.signal);
        return buf;
    }
    async close() { await this.handle.close(); }
}
