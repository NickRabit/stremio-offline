"""Behaviour that must also work on Python 3.8."""

import tempfile
import unittest
from unittest import mock

from . import fake_kodi

fake_kodi.install()

from lib.art import Artwork  # noqa: E402


class Future:
    def __init__(self):
        self.cancelled = False

    def cancel(self):
        self.cancelled = True
        return True

    def add_done_callback(self, callback):
        self.callback = callback


class Pool:
    def __init__(self):
        self.futures = []
        self.waited = None

    def submit(self, job, *args):
        future = Future()
        self.futures.append(future)
        return future

    def shutdown(self, wait=True, **more):
        if more:
            raise TypeError("cancel_futures is not available")
        self.waited = wait


class UrlClient:
    def url(self, address):
        return address


class Python38Test(unittest.TestCase):
    def test_artwork_cancels_pending_work_without_cancel_futures(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch("lib.art.ART", folder):
            art = Artwork(UrlClient())
            art.pool.shutdown(wait=True)
            art.pool = pool = Pool()
            art.put(object(), "card", "/picture")
            art.close()
        self.assertTrue(pool.futures[0].cancelled)
        self.assertEqual(pool.waited, False)

    def test_prefix_removal_has_no_python_39_method(self):
        from lib import compat
        self.assertEqual(compat.without_prefix("home.recent", "home."), "recent")
        self.assertEqual(compat.without_prefix("other", "home."), "other")


if __name__ == "__main__":
    unittest.main()
