class TimeoutError extends Error {
    constructor(label, ms) {
        super(`${label} timed out after ${ms}ms`);
        this.name = "TimeoutError";
        this.code = "TIMEOUT";
    }
}

/**
 * Race a promise against a timer. The timer is always cleared.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} [label]
 * @returns {Promise<T>}
 */
const withTimeout = (promise, ms, label = "operation") => {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(label, ms)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

module.exports = { withTimeout, TimeoutError };
