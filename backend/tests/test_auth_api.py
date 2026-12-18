"""
End-to-end tests for the login handshake.

Real base64 decoding and the real liveness analyser run here; only MTCNN, the
embedding network and the mesh detector are stubbed, so the route's own logic —
challenge gating, replay rejection, the identity margin, lockout — is exercised
for real.

Each test frame carries its intended Eye Aspect Ratio in its top-left pixel, and
the stubbed mesh detector reads it back. That lets a test say "this frame has
the eyes shut" without running MediaPipe, while everything downstream of the
detector behaves exactly as it does in production.
"""
import base64
from datetime import datetime, timedelta, timezone

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

import test_liveness as T
from core import face, liveness, mesh, pad
from core.config import settings

# Optics for the simulated skin response, matching tests/test_pad.py.
SKIN_ALBEDO_RGB = np.array([0.65, 0.42, 0.35])
AMBIENT = np.array([0.32, 0.32, 0.32])
FLASH_STRENGTH = 0.45

PHONE = "5550001111"


def _unit(v: np.ndarray) -> list:
    return (v / np.linalg.norm(v)).tolist()


# Stand-in embeddings. Cosine similarity ignores magnitude, so these have to
# differ in *direction* — a constant vector like [0.9]*512 scores 1.0 against
# any other constant vector and would silently pass as a match.
_rng = np.random.default_rng(7)
_base = _rng.normal(size=512)
GENUINE = _unit(_base)                                     # the enrolled template
SAME_PERSON = _unit(_base + 0.20 * _rng.normal(size=512))  # same face, later frame
IMPOSTOR = _unit(_rng.normal(size=512))                    # a stranger


def _frame(ear: float, seed: int = 0, flash_rgb=(0.0, 0.0, 0.0)) -> str:
    """
    A PNG tagged with what the stubbed detectors should report for it:
    pixel (0,0) carries the Eye Aspect Ratio, pixel (0,1) the colour the screen
    was showing when it was captured. PNG because it is lossless, so the tags
    survive the round trip through the real base64 + decode path.
    """
    rng = np.random.default_rng(seed)
    img = rng.integers(0, 255, size=(64, 64, 3), dtype=np.uint8)
    img[0, 0] = (int(round(ear * 250)), 0, 0)                # BGR; blue channel
    r, g, b = flash_rgb
    img[0, 1] = (int(b * 255), int(g * 255), int(r * 255))   # BGR
    ok, buf = cv2.imencode(".png", img)                      # lossless
    assert ok
    return "data:image/png;base64," + base64.b64encode(buf.tobytes()).decode()


def _ear_of(img_bgr: np.ndarray) -> float:
    return float(img_bgr[0, 0, 0]) / 250.0


def _flash_of(img_bgr: np.ndarray) -> np.ndarray:
    b, g, r = img_bgr[0, 1]
    return np.array([r, g, b], dtype=np.float64) / 255.0


def _simulated_skin(img_bgr: np.ndarray) -> np.ndarray:
    """Lambertian skin under ambient light plus whatever the screen was showing."""
    light = AMBIENT + FLASH_STRENGTH * _flash_of(img_bgr)
    return np.clip(SKIN_ALBEDO_RGB * light, 0, 1)[::-1]      # RGB -> BGR


@pytest.fixture
def client(fake_db, monkeypatch):
    """TestClient with the face and mesh models stubbed, plus one enrolled user."""
    import main

    async def fake_detect_and_embed(img):
        # Only the embedding is used on this path; liveness comes from the mesh.
        return None, client.live_embedding

    def fake_mesh(img_bgr):
        return T._mesh(_ear_of(img_bgr), n_faces=client.face_count)

    def fake_skin_color(img_bgr, _mesh):
        return None if client.skin_unreadable else _simulated_skin(img_bgr)

    monkeypatch.setattr(face, "detect_and_embed", fake_detect_and_embed)
    monkeypatch.setattr(mesh, "detect_mesh_sync", fake_mesh)
    monkeypatch.setattr(mesh, "skin_color", fake_skin_color)

    users = fake_db[settings.COLLECTION_NAME]
    users.insert_one({
        "name": "Test User", "phone": PHONE, "masked_id": "XXXX-1234",
        "role": "user", "embeddings": [GENUINE], "template": GENUINE,
        "engine": face.ENGINE,
        "failed_attempts": 0, "first_failed_at": None, "locked_until": None,
        "created_at": datetime.now(timezone.utc), "updated_at": datetime.now(timezone.utc),
    })

    with TestClient(main.app) as c:
        c.live_embedding = SAME_PERSON      # matching face by default
        c.face_count = 1
        c.skin_unreadable = False
        c.users = users
        client = c
        yield c


def _blink_frames(seeds=(1, 2, 3), ears=(0.30, 0.08, 0.29)):
    phases = (liveness.PHASE_OPEN_BEFORE, liveness.PHASE_CLOSED, liveness.PHASE_OPEN_AFTER)
    times = (0.0, 130.0, 290.0)
    return [
        {"phase": p, "t_ms": t, "image": _frame(e, s), "ear": e}
        for p, t, e, s in zip(phases, times, ears, seeds)
    ]


def _illumination_frames(challenge, seed=100, respond_to=None):
    """
    Frames for the colour sequence the server just issued.

    `respond_to` overrides which colours the face appears to respond to, which
    is how an attacker who guessed the wrong order is simulated.
    """
    colours = [c["name"] for c in challenge.get("illumination", [])]
    if not colours:
        return []
    shown = respond_to if respond_to is not None else colours
    frames = [{
        "phase": pad.BASELINE_PHASE, "t_ms": 400.0,
        "image": _frame(0.30, seed, flash_rgb=(0.0, 0.0, 0.0)), "ear": 0.30,
    }]
    for i, name in enumerate(shown):
        frames.append({
            "phase": pad.illumination_phase(i),
            "t_ms": 500.0 + i * 100,
            "image": _frame(0.30, seed + i + 1, flash_rgb=pad.PALETTE[name]),
            "ear": 0.30,
        })
    return frames


def _login(client, frames=None, seeds=(1, 2, 3), respond_to=None, illum=True):
    ch = client.post("/auth/challenge", json={"phone": PHONE})
    assert ch.status_code == 200, ch.text
    challenge = ch.json()
    body = frames if frames is not None else _blink_frames(seeds)
    if illum:
        body = body + _illumination_frames(challenge, seed=seeds[0] * 7 + 100,
                                           respond_to=respond_to)
    return client.post("/auth/verify-face", json={
        "phone": PHONE,
        "challenge_id": challenge["challenge_id"],
        "frames": body,
    })


# ---------------------------------------------------------------------------
# Happy path
# ---------------------------------------------------------------------------
def test_genuine_blink_issues_tokens(client):
    res = _login(client)
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["verified"] is True
    assert body["access_token"] and body["refresh_token"]
    assert body["confidence_score"] >= settings.match_threshold


def test_success_clears_previous_failures(client):
    client.users.update_one({"phone": PHONE}, {"$set": {"failed_attempts": 3}})
    assert _login(client).json()["verified"] is True
    assert client.users.find_one({"phone": PHONE})["failed_attempts"] == 0


# ---------------------------------------------------------------------------
# The attack the old endpoint allowed
# ---------------------------------------------------------------------------
def test_a_still_photo_cannot_log_in(client):
    """
    The same photograph in all three slots. The face matches perfectly, so
    identity alone would let this through — liveness is what stops it.
    """
    still = _frame(0.30, 9)
    frames = _blink_frames()
    for f in frames:
        f["image"] = still
    res = _login(client, frames=frames)
    assert res.status_code == 400
    assert "identical" in res.json()["detail"].lower()


def test_open_eyes_throughout_is_rejected(client):
    """Three genuinely distinct frames, but the eyes never close."""
    res = _login(client, frames=_blink_frames(ears=(0.30, 0.29, 0.30)))
    assert res.status_code == 400
    assert res.headers.get("X-Liveness-Failed") == "1"


def test_a_bystander_in_frame_is_rejected(client):
    client.face_count = 2
    res = _login(client)
    assert res.status_code == 400
    assert "more than one face" in res.json()["detail"].lower()


def test_verify_without_a_challenge_is_rejected(client):
    res = client.post("/auth/verify-face", json={"phone": PHONE, "frames": _blink_frames()})
    assert res.status_code == 400
    assert "expired" in res.json()["detail"].lower()


def test_bare_image_is_rejected_while_liveness_is_required(client):
    res = client.post("/auth/verify-face", json={"phone": PHONE, "image": _frame(0.30, 5)})
    assert res.status_code == 400


def test_a_challenge_cannot_be_used_twice(client):
    ch = client.post("/auth/challenge", json={"phone": PHONE}).json()
    payload = {
        "phone": PHONE,
        "challenge_id": ch["challenge_id"],
        "frames": _blink_frames() + _illumination_frames(ch),
    }
    assert client.post("/auth/verify-face", json=payload).json()["verified"] is True
    assert client.post("/auth/verify-face", json=payload).status_code == 400


def test_replaying_frames_under_a_fresh_challenge_is_rejected(client):
    frames = _blink_frames()
    assert _login(client, frames=frames).json()["verified"] is True
    res = _login(client, frames=frames)      # new challenge, recycled pixels
    assert res.status_code == 400
    assert "already submitted" in res.json()["detail"].lower()


# ---------------------------------------------------------------------------
# Identity
# ---------------------------------------------------------------------------
def test_a_different_face_is_refused(client):
    client.live_embedding = IMPOSTOR
    res = _login(client)
    assert res.status_code == 200
    body = res.json()
    assert body["verified"] is False
    assert "access_token" not in body
    assert body["confidence_score"] < settings.match_threshold


def test_a_poisoned_legacy_template_does_not_admit_the_stranger(client):
    """
    The regression behind "unregistered faces are authenticating".

    A legacy account carries only `embeddings`, with no centroid — and if a
    bystander was caught during enrolment, one of those vectors is theirs.
    Scoring against the best-matching stored vector would hand that stranger a
    perfect score; the template is rebuilt from the agreeing vectors instead.
    """
    owner_variants = [GENUINE, SAME_PERSON, _unit(np.array(GENUINE) + 0.18 * _rng.normal(size=512))]
    client.users.update_one(
        {"phone": PHONE},
        {"$set": {"template": None, "embeddings": owner_variants + [IMPOSTOR],
                  "engine": face.ENGINE}},
    )
    client.live_embedding = IMPOSTOR

    # Scoring by best-stored-vector would return 1.0 here — a certain false accept.
    assert face.best_similarity(IMPOSTOR, owner_variants + [IMPOSTOR]) == pytest.approx(1.0)

    res = _login(client)
    assert res.status_code == 200
    assert res.json()["verified"] is False, "the poisoned vector let a stranger in"


def test_the_owner_of_a_poisoned_legacy_template_can_still_log_in(client):
    """Disarming the poison must not lock the rightful owner out."""
    owner_variants = [GENUINE, SAME_PERSON, _unit(np.array(GENUINE) + 0.18 * _rng.normal(size=512))]
    client.users.update_one(
        {"phone": PHONE},
        {"$set": {"template": None, "embeddings": owner_variants + [IMPOSTOR],
                  "engine": face.ENGINE}},
    )
    client.live_embedding = SAME_PERSON
    assert _login(client).json()["verified"] is True


# ---------------------------------------------------------------------------
# Lockout
# ---------------------------------------------------------------------------
def test_repeated_failures_lock_the_account(client):
    client.live_embedding = IMPOSTOR
    last = None
    # Fresh pixels each round, so every attempt fails on identity rather than
    # tripping the replay guard.
    for i in range(settings.MAX_FAILED_ATTEMPTS):
        last = _login(client, seeds=(10 * i + 1, 10 * i + 2, 10 * i + 3))
    assert last.json().get("locked_for_seconds"), "the final failure should lock the account"

    client.live_embedding = SAME_PERSON
    assert client.post("/auth/challenge", json={"phone": PHONE}).status_code == 429


def test_failed_liveness_also_counts_toward_lockout(client):
    """Otherwise the lockout could be sidestepped by always failing earlier."""
    _login(client, frames=_blink_frames(ears=(0.30, 0.29, 0.30)))
    assert client.users.find_one({"phone": PHONE})["failed_attempts"] == 1


def test_a_locked_account_cannot_get_a_challenge(client):
    client.users.update_one(
        {"phone": PHONE},
        {"$set": {"locked_until": datetime.now(timezone.utc) + timedelta(minutes=10)}},
    )
    res = client.post("/auth/challenge", json={"phone": PHONE})
    assert res.status_code == 429
    assert "minute" in res.json()["detail"].lower()


def _admin_token(client):
    client.users.insert_one({
        "name": "Boss", "phone": "5559999", "masked_id": "X", "role": "admin",
        "embeddings": [GENUINE], "template": GENUINE, "engine": face.ENGINE,
        "created_at": datetime.now(timezone.utc),
    })
    from core.security import create_access_token
    return create_access_token(subject="5559999")


def test_admin_can_unlock_an_account(client):
    token = _admin_token(client)
    client.users.update_one(
        {"phone": PHONE},
        {"$set": {"locked_until": datetime.now(timezone.utc) + timedelta(minutes=10)}},
    )
    res = client.put(f"/auth/admin/unlock/{PHONE}", headers={"Authorization": f"Bearer {token}"})
    assert res.status_code == 200, res.text
    assert client.users.find_one({"phone": PHONE})["locked_until"] is None


def test_admin_listing_reports_who_is_locked(client):
    token = _admin_token(client)
    client.users.update_one(
        {"phone": PHONE},
        {"$set": {"locked_until": datetime.now(timezone.utc) + timedelta(minutes=10)}},
    )
    rows = client.get("/auth/admin/users", headers={"Authorization": f"Bearer {token}"}).json()
    by_phone = {r["phone"]: r for r in rows}
    assert by_phone[PHONE]["locked"] is True
    assert by_phone["5559999"]["locked"] is False
    # Templates must never leave the server.
    assert all("embeddings" not in r and "template" not in r for r in rows)


def test_expired_lock_is_not_reported_as_locked(client):
    token = _admin_token(client)
    client.users.update_one(
        {"phone": PHONE},
        {"$set": {"locked_until": datetime.now(timezone.utc) - timedelta(minutes=1)}},
    )
    rows = client.get("/auth/admin/users", headers={"Authorization": f"Bearer {token}"}).json()
    assert {r["phone"]: r["locked"] for r in rows}[PHONE] is False
    assert client.post("/auth/challenge", json={"phone": PHONE}).status_code == 200


def test_challenge_for_unknown_phone_is_404(client):
    assert client.post("/auth/challenge", json={"phone": "5550000000"}).status_code == 404


# ---------------------------------------------------------------------------
# Development flags
# ---------------------------------------------------------------------------
def test_lockout_can_be_disabled_for_development(client, monkeypatch):
    """With LOCKOUT_ENABLED off, repeated failures never lock the account."""
    monkeypatch.setattr(settings, "LOCKOUT_ENABLED", False)
    # This test is about the lockout, and it makes more attempts than the
    # per-IP limit allows; rate limiting has its own suite.
    from core.limiter import limiter
    monkeypatch.setattr(limiter, "enabled", False)
    client.live_embedding = IMPOSTOR
    for i in range(settings.MAX_FAILED_ATTEMPTS + 3):
        res = _login(client, seeds=(20 * i + 1, 20 * i + 2, 20 * i + 3))
        assert res.status_code == 200
        assert res.json()["verified"] is False
        assert not res.json().get("locked_for_seconds")
    assert client.post("/auth/challenge", json={"phone": PHONE}).status_code == 200


def test_disabling_lockout_frees_an_already_locked_account(client, monkeypatch):
    """Flipping the flag must not require clearing locked_until by hand."""
    client.users.update_one(
        {"phone": PHONE},
        {"$set": {"locked_until": datetime.now(timezone.utc) + timedelta(minutes=30)}},
    )
    assert client.post("/auth/challenge", json={"phone": PHONE}).status_code == 429
    monkeypatch.setattr(settings, "LOCKOUT_ENABLED", False)
    assert client.post("/auth/challenge", json={"phone": PHONE}).status_code == 200


# ---------------------------------------------------------------------------
# Presentation attack detection, end to end
# ---------------------------------------------------------------------------
def test_a_replayed_video_of_the_user_is_rejected(client):
    """
    The attack every earlier check passes.

    A phone held up playing a video of the real user blinking produces fresh
    frames, a genuine EAR drop and continuous geometry — identity matches too,
    because it really is their face. What it cannot do is respond to a colour
    sequence the server invented moments ago. The display emits its own light
    instead of diffusely reflecting ours, so the skin reading does not move.
    """
    ch = client.post("/auth/challenge", json={"phone": PHONE}).json()
    frames = _blink_frames()
    # A screen: every frame reads the same regardless of what we flash at it.
    frames.append({"phase": pad.BASELINE_PHASE, "t_ms": 400.0,
                   "image": _frame(0.30, 900), "ear": 0.30})
    for i in range(len(ch["illumination"])):
        frames.append({"phase": pad.illumination_phase(i), "t_ms": 500.0 + i * 100,
                       "image": _frame(0.30, 901 + i), "ear": 0.30})

    res = client.post("/auth/verify-face", json={
        "phone": PHONE, "challenge_id": ch["challenge_id"], "frames": frames})
    assert res.status_code == 400, res.text
    assert res.headers.get("X-Liveness-Failed") == "1"


def test_responding_to_the_wrong_colour_order_is_rejected(client):
    """
    An attacker who knows colours will be flashed but not which order. With
    three colours they have a 1-in-6 chance; the ordering test is what they
    have to beat.
    """
    ch = client.post("/auth/challenge", json={"phone": PHONE}).json()
    issued = [c["name"] for c in ch["illumination"]]
    wrong = issued[1:] + issued[:1]          # rotated: same colours, wrong order
    frames = _blink_frames() + _illumination_frames(ch, seed=300, respond_to=wrong)
    res = client.post("/auth/verify-face", json={
        "phone": PHONE, "challenge_id": ch["challenge_id"], "frames": frames})
    assert res.status_code == 400
    assert res.headers.get("X-Liveness-Failed") == "1"


def test_a_genuine_face_passes_the_illumination_check(client):
    res = _login(client)
    assert res.status_code == 200, res.text
    assert res.json()["verified"] is True


def test_omitting_the_illumination_frames_is_rejected(client):
    """A client cannot opt out of the check by simply not sending those frames."""
    res = _login(client, illum=False)
    assert res.status_code == 400
    assert "lighting" in res.json()["detail"].lower()


def test_the_client_cannot_choose_its_own_colour_sequence(client):
    """
    The sequence is read from the stored challenge, never from the request, so
    submitting frames labelled with a convenient sequence changes nothing.
    """
    ch = client.post("/auth/challenge", json={"phone": PHONE}).json()
    issued = [c["name"] for c in ch["illumination"]]
    attacker_choice = [c for c in pad.PALETTE if c not in issued][:len(issued)]
    frames = _blink_frames() + _illumination_frames(ch, seed=400, respond_to=attacker_choice)
    res = client.post("/auth/verify-face", json={
        "phone": PHONE, "challenge_id": ch["challenge_id"], "frames": frames})
    assert res.status_code == 400


def test_a_bystander_during_the_light_check_is_rejected(client):
    client.face_count = 2
    res = _login(client)
    assert res.status_code == 400
    assert "more than one face" in res.json()["detail"].lower()


def test_each_challenge_issues_a_fresh_sequence(client):
    seen = set()
    for _ in range(12):
        ch = client.post("/auth/challenge", json={"phone": PHONE}).json()
        colours = tuple(c["name"] for c in ch["illumination"])
        assert len(colours) == settings.PAD_SEQUENCE_LENGTH
        seen.add(colours)
    assert len(seen) > 3, "the colour sequence looks predictable across challenges"


def test_pad_can_be_disabled(client, monkeypatch):
    """With PAD off the login still works, for staged rollout and debugging."""
    monkeypatch.setattr(settings, "PAD_ENABLED", False)
    ch = client.post("/auth/challenge", json={"phone": PHONE}).json()
    assert ch["illumination"] == []
    res = client.post("/auth/verify-face", json={
        "phone": PHONE, "challenge_id": ch["challenge_id"], "frames": _blink_frames()})
    assert res.json()["verified"] is True


# ---------------------------------------------------------------------------
# Face engine migration
# ---------------------------------------------------------------------------
def test_a_template_from_another_engine_is_refused(client):
    """
    ArcFace and facenet embed into unrelated spaces, so a similarity computed
    across them is noise, not a weaker signal. Refusing is the only safe answer
    — scoring anyway could admit anyone or lock out everyone, unpredictably.
    """
    other = "facenet" if face.ENGINE == "arcface" else "arcface"
    client.users.update_one({"phone": PHONE}, {"$set": {"engine": other}})
    res = _login(client)
    assert res.status_code == 409
    assert "re-register" in res.json()["detail"].lower()


def test_an_untagged_template_is_treated_as_facenet(client):
    """Templates predating engine tagging were all made by facenet."""
    client.users.update_one({"phone": PHONE}, {"$set": {"engine": None}})
    res = _login(client)
    if face.ENGINE == "arcface":
        assert res.status_code == 409          # must re-enrol
    else:
        assert res.json()["verified"] is True  # still the same engine


def test_admin_listing_flags_who_must_re_enrol(client):
    token = _admin_token(client)
    other = "facenet" if face.ENGINE == "arcface" else "arcface"
    client.users.update_one({"phone": PHONE}, {"$set": {"engine": other}})
    rows = client.get("/auth/admin/users", headers={"Authorization": f"Bearer {token}"}).json()
    by_phone = {r["phone"]: r for r in rows}
    assert by_phone[PHONE]["needs_reenrollment"] is True
    assert by_phone["5559999"]["needs_reenrollment"] is False
