"""Small compatibility helpers for Python 3.8."""


def shutdown(pool, futures=(), wait=True):
    """Close an executor without the Python 3.9-only `cancel_futures` argument."""
    for future in futures:
        future.cancel()
    pool.shutdown(wait=wait)


def without_prefix(words, prefix):
    return words[len(prefix):] if words.startswith(prefix) else words
