"""
Shared fixtures: an in-memory stand-in for MongoDB and a stubbed face pipeline.

The point of these tests is the *policy* layer — challenge single-use, replay
rejection, lockout, the liveness gate — so the face models are stubbed out and
no image ever reaches PyTorch. That keeps the suite in the low seconds and lets
it run with no MongoDB and no camera.
"""
from typing import Dict, List, Optional

import pytest


# ---------------------------------------------------------------------------
# Minimal in-memory MongoDB
# ---------------------------------------------------------------------------
def _matches(doc: dict, query: dict) -> bool:
    for key, cond in query.items():
        value = doc.get(key)
        if isinstance(cond, dict):
            for op, operand in cond.items():
                if op == "$gt":
                    if value is None or not value > operand:
                        return False
                elif op == "$lt":
                    if value is None or not value < operand:
                        return False
                elif op == "$ne":
                    if value == operand:
                        return False
                else:
                    raise NotImplementedError(f"fake mongo: operator {op}")
        elif value != cond:
            return False
    return True


class FakeCursor:
    def __init__(self, docs):
        self._docs = docs

    def sort(self, key, direction=1):
        self._docs.sort(key=lambda d: (d.get(key) is None, d.get(key)), reverse=direction < 0)
        return self

    def __iter__(self):
        return iter(self._docs)


class DuplicateKeyError(Exception):
    pass


class FakeCollection:
    def __init__(self, name: str):
        self.name = name
        self.docs: List[dict] = []
        self.unique_keys: Optional[tuple] = None

    # -- writes ------------------------------------------------------------
    def insert_one(self, doc: dict):
        if self.unique_keys:
            key = tuple(doc.get(k) for k in self.unique_keys)
            for existing in self.docs:
                if tuple(existing.get(k) for k in self.unique_keys) == key:
                    raise DuplicateKeyError(f"duplicate {self.unique_keys}")
        self.docs.append(dict(doc))
        return type("R", (), {"inserted_id": doc.get("_id")})()

    def update_one(self, query: dict, update: dict):
        matched = modified = 0
        for doc in self.docs:
            if _matches(doc, query):
                doc.update(update.get("$set", {}))
                matched = modified = 1
                break
        return type("R", (), {"matched_count": matched, "modified_count": modified})()

    def find_one_and_update(self, query: dict, update: dict):
        for doc in self.docs:
            if _matches(doc, query):
                before = dict(doc)
                doc.update(update.get("$set", {}))
                return before
        return None

    def delete_one(self, query: dict):
        for i, doc in enumerate(self.docs):
            if _matches(doc, query):
                del self.docs[i]
                return type("R", (), {"deleted_count": 1})()
        return type("R", (), {"deleted_count": 0})()

    def delete_many(self, query: dict):
        keep = [d for d in self.docs if not _matches(d, query)]
        removed = len(self.docs) - len(keep)
        self.docs = keep
        return type("R", (), {"deleted_count": removed})()

    # -- reads -------------------------------------------------------------
    def find_one(self, query: dict, projection: Optional[dict] = None):
        for doc in self.docs:
            if _matches(doc, query):
                return dict(doc)
        return None

    def find(self, query: dict, projection: Optional[dict] = None):
        return FakeCursor([dict(d) for d in self.docs if _matches(d, query)])

    def count_documents(self, query: dict):
        return sum(1 for d in self.docs if _matches(d, query))

    def create_index(self, *args, **kwargs):
        return None


class FakeDB:
    def __init__(self):
        self.collections: Dict[str, FakeCollection] = {}

    def __getitem__(self, name: str) -> FakeCollection:
        if name not in self.collections:
            col = FakeCollection(name)
            if name == "seen_frames":
                col.unique_keys = ("phone", "fingerprint")
            self.collections[name] = col
        return self.collections[name]


@pytest.fixture(autouse=True)
def secure_defaults(monkeypatch):
    """
    Pin the security-relevant flags ON for every test.

    A developer's local .env may disable the lockout and rate limiting while
    testing against a live camera. The suite must still assert the production
    behaviour, so it never inherits those settings. The two tests that cover the
    development flags opt out explicitly.
    """
    from core.config import settings
    from core.limiter import limiter

    monkeypatch.setattr(settings, "LOCKOUT_ENABLED", True)
    monkeypatch.setattr(settings, "RATE_LIMIT_ENABLED", True)
    monkeypatch.setattr(limiter, "enabled", True)


@pytest.fixture(autouse=True)
def isolate_rate_limiter():
    """
    slowapi's in-memory store is process-wide, so without this the 5/minute cap
    on /auth/verify-face leaks between tests and later ones get 429s for
    requests earlier tests made. Rate limiting itself is covered separately in
    test_rate_limit.py.
    """
    from core.limiter import limiter

    limiter.reset()
    yield
    limiter.reset()


@pytest.fixture(autouse=True)
def no_real_database(monkeypatch):
    """
    TestClient runs the lifespan, which would otherwise dial the real Atlas
    cluster from .env — slow, and it would touch production data.
    """
    from core import database

    monkeypatch.setattr(database.db, "connect", lambda: None)
    monkeypatch.setattr(database.db, "close", lambda: None)


@pytest.fixture
def fake_db(monkeypatch):
    """Swap the real Mongo handle for the in-memory one, everywhere it is read."""
    from core import challenges as challenges_mod
    from core import database

    fake = FakeDB()
    monkeypatch.setattr(database.db, "get_db", lambda: fake)
    monkeypatch.setattr(challenges_mod, "DuplicateKeyError", DuplicateKeyError)
    return fake
