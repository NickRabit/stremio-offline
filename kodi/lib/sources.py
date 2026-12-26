"""Looking for sources: everyone is asked at once, and answers count as they come."""

import threading
import time

from .api import ApiError

# Seconds after which a source known to be good starts without waiting for the slow ones,
# and how long an answer is used again.
PATIENCE, LONG_PATIENCE, FRESH = 5, 12, 600


class Search:
    """`parts` are calls that answer with sources, or with more calls to make."""

    def __init__(self, parts):
        self.raws = []
        self.at = time.time()
        self._failure = None
        self._left = 0
        self._news = threading.Condition()
        self._ask(parts)

    def _ask(self, parts):
        with self._news:
            self._left += len(parts)
        for part in parts:
            threading.Thread(target=self._answer, args=(part,), daemon=True).start()

    def _answer(self, part):
        found, failure = [], None
        try:
            found = part() or []
            self._ask([one for one in found if callable(one)])
        except ApiError as error:
            failure = error
        except Exception:  # An answer nobody can read is like no answer.
            failure = ApiError(0, "not-the-app")
        with self._news:
            self.raws = self.raws + [one for one in found if not callable(one)]
            if failure and (not self._failure or failure.status == 401):
                self._failure = failure
            self._left -= 1
            self._news.notify_all()

    @property
    def done(self):
        return not self._left

    @property
    def usable(self):
        """Whether a later question can take this answer."""
        return time.time() - self.at < FRESH and (not self.done or bool(self.raws) and not self._failure)

    def wait(self, known, seconds=0.25):
        """Waits a moment for more than `known` sources; answers with what there is. Raises when
        the sign-in ended, or when nothing was found and somebody failed."""
        with self._news:
            if len(self.raws) == known and self._left:
                self._news.wait(seconds)
            if self._failure and (self._failure.status == 401 or not self._left and not self.raws):
                raise self._failure
            return self.raws


def enough(search, sources, stable_key, awaited=False):
    """Whether Play can start now: the source played last is here, or one that meets the rule is
    and the others had their time. `awaited` says the version the title was opened from is missing."""
    if stable_key and any(one["stableKey"] == stable_key for one in sources):
        return True
    return time.time() - search.at > (LONG_PATIENCE if awaited else PATIENCE) and any(one["fits"] == "meets" for one in sources)
