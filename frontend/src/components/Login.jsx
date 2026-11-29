import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
// The capture components pull in MediaPipe FaceMesh, which is the bulk of the
// JavaScript on this page and is useless until the camera step. Loading them
// lazily keeps it out of the initial bundle, so the phone-number form paints
// without waiting for a face-tracking library.
const BlinkGate = lazy(() => import('./BlinkGate'));
import PhotosensitivityNotice from './PhotosensitivityNotice';
import { AuthCard, AuthHeader, Hero, Narrow, Split } from './AuthLayout';
import {
    checkUser,
    getChallenge,
    verifyUser,
    getErrorMessage,
    isLivenessFailure,
    storeTokens,
} from '../services/api';
import { useAuth } from '../context/AuthContext';
import { useNavigate } from 'react-router-dom';

/**
 * Login — phone lookup, then blink verification.
 *
 * The camera is mounted once and stays up across failed attempts. Previously a
 * failure unmounted the detector and remounted it, which restarted the camera
 * and re-downloaded the FaceMesh bundle before the user could try again; now a
 * retry is instant and the preview never goes black.
 */
const PAD_NOTICE_KEY = 'blinkauth.pad-notice-ack';

/** Placeholder while the face-tracking chunk downloads. */
const CameraLoading = () => (
    <div className="stage-loading" role="status" aria-live="polite">
        <span className="spinner" style={{ width: 28, height: 28, borderWidth: 3 }} />
        <span>Loading camera…</span>
    </div>
);

const Login = () => {
    const { handleLoginSuccess } = useAuth();
    const navigate = useNavigate();

    const [step, setStep] = useState(1);
    const [phone, setPhone] = useState('');
    const [userName, setUserName] = useState('');
    const [loading, setLoading] = useState(false);
    const [verifying, setVerifying] = useState(false);
    const [alert, setAlert] = useState(null);
    const [attempts, setAttempts] = useState(0);
    const [lastConfidence, setLastConfidence] = useState(null);
    const [lockedFor, setLockedFor] = useState(0);
    const [resetToken, setResetToken] = useState(0);
    const [succeeded, setSucceeded] = useState(false);
    // The challenge must be in hand *before* capture now: it carries the colour
    // sequence the screen has to display for the presentation-attack check.
    const [challenge, setChallenge] = useState(null);
    const [preparing, setPreparing] = useState(false);
    // Consent for the flashing-colour liveness check. Asked before the first
    // one runs, not after it has already started.
    const [padAcknowledged, setPadAcknowledged] = useState(() => {
        try { return localStorage.getItem(PAD_NOTICE_KEY) === 'yes'; } catch { return false; }
    });
    const [rememberNotice, setRememberNotice] = useState(false);
    const [padDeclined, setPadDeclined] = useState(false);
    const [needsReenrollment, setNeedsReenrollment] = useState(false);

    // Guards against a second bundle landing while the first is in flight.
    const inFlightRef = useRef(false);

    const setError = (text) => setAlert({ type: 'error', text });

    // ── Lockout countdown ─────────────────────────────────────────────────
    useEffect(() => {
        if (lockedFor <= 0) return undefined;
        const id = setInterval(() => setLockedFor((s) => Math.max(0, s - 1)), 1000);
        return () => clearInterval(id);
    }, [lockedFor]);

    /**
     * Fetch a fresh challenge. Each one is single-use and short-lived, so this
     * runs before every attempt rather than once per session.
     */
    const prepareChallenge = useCallback(async (forPhone) => {
        setPreparing(true);
        try {
            const data = await getChallenge(forPhone);
            setChallenge(data);
            return data;
        } catch (err) {
            setError(getErrorMessage(err));
            setChallenge(null);
            return null;
        } finally {
            setPreparing(false);
        }
    }, []);

    const handleNext = async (e) => {
        e.preventDefault();
        setAlert(null);
        const cleaned = phone.trim();
        if (!/^\+?\d{7,15}$/.test(cleaned)) {
            setError('Enter a valid phone number (7–15 digits).');
            return;
        }
        setLoading(true);
        try {
            const data = await checkUser(cleaned);
            setUserName(data.name);
            setStep(2);
            await prepareChallenge(cleaned);
        } catch (err) {
            setError(getErrorMessage(err));
        } finally {
            setLoading(false);
        }
    };

    /**
     * Let the user try again without tearing the camera down. A spent challenge
     * cannot be reused, so a fresh one is fetched as part of re-arming.
     */
    const rearm = useCallback(
        async (message, type = 'error') => {
            setAlert(message ? { type, text: message } : null);
            setVerifying(false);
            inFlightRef.current = false;
            setResetToken((t) => t + 1);
            await prepareChallenge(phone.trim());
        },
        [phone, prepareChallenge]
    );

    const handleBlinkCaptured = useCallback(
        async (frames) => {
            if (inFlightRef.current || lockedFor > 0) return;
            inFlightRef.current = true;
            setVerifying(true);
            setAlert(null);

            try {
                const active = challenge ?? (await prepareChallenge(phone.trim()));
                if (!active) {
                    await rearm('Could not start verification. Please try again.');
                    return;
                }
                const data = await verifyUser({
                    phone: phone.trim(),
                    challenge_id: active.challenge_id,
                    frames,
                });

                if (data.verified) {
                    setSucceeded(true);
                    setLastConfidence(data.confidence_score);
                    storeTokens({
                        access_token: data.access_token,
                        refresh_token: data.refresh_token,
                        role: data.role,
                    });
                    setAlert({
                        type: 'success',
                        text: `Welcome back, ${data.user.name}!${data.role === 'admin' ? ' 🛡 Admin access granted.' : ''}`,
                    });
                    setTimeout(() => handleLoginSuccess(data.role), 1100);
                    return;
                }

                setAttempts((a) => a + 1);
                setLastConfidence(data.confidence_score ?? null);
                if (data.locked_for_seconds) setLockedFor(data.locked_for_seconds);
                await rearm(data.message || 'Face did not match. Please try again.');
            } catch (err) {
                setAttempts((a) => a + 1);
                const status = err?.response?.status;
                if (status === 409) {
                    // The stored template came from the previous face engine and
                    // cannot be scored; the only way forward is to enrol again.
                    setNeedsReenrollment(true);
                }
                if (status === 429) {
                    const seconds = err?.response?.data?.detail?.match?.(/(\d+)\s*minute/);
                    if (seconds) setLockedFor(Number(seconds[1]) * 60);
                }
                // A liveness rejection is a coaching moment, not an accusation —
                // most of the time the user simply did not blink clearly.
                await rearm(getErrorMessage(err), isLivenessFailure(err) ? 'warning' : 'error');
            }
        },
        [phone, lockedFor, handleLoginSuccess, rearm, challenge, prepareChallenge]
    );

    const reset = () => {
        setStep(1);
        setPhone('');
        setUserName('');
        setAlert(null);
        setLoading(false);
        setVerifying(false);
        setAttempts(0);
        setLastConfidence(null);
        setLockedFor(0);
        setSucceeded(false);
        setChallenge(null);
        setPadDeclined(false);
        setNeedsReenrollment(false);
        inFlightRef.current = false;
    };

    const acceptNotice = () => {
        if (rememberNotice) {
            try { localStorage.setItem(PAD_NOTICE_KEY, 'yes'); } catch { /* private mode */ }
        }
        setPadAcknowledged(true);
    };

    const inputCls =
        'w-full bg-slate-700/50 border border-slate-600/50 rounded-xl px-4 py-3 text-white placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-primary-500/50 focus:border-primary-500/50 transition-all';

    const alertBlock = alert && (
        <div className={`alert alert-${alert.type}`} role="alert">
            <span aria-hidden="true">
                {alert.type === 'success' ? '✓' : alert.type === 'warning' ? '!' : '✕'}
            </span>
            <span>{alert.text}</span>
        </div>
    );

    // ── Step 1: phone number ────────────────────────────────────────────
    if (step === 1) {
        return (
            <Hero
                title="Sign in with a glance."
                tagline="No password to remember and none to steal. Your face is verified live, and the server checks that a real person is present — not a photo, not a recording."
                points={[
                    'Blink liveness verified on the server, never trusted from the browser',
                    'A randomised colour flash confirms a real face, defeating video replay',
                    'Face data stays as a mathematical template — no images are stored',
                ]}
            >
                <AuthCard>
                    <AuthHeader
                        icon="👁"
                        title="Face Authentication"
                        subtitle="Enter your phone number to begin"
                    />
                    {alertBlock}
                    <form onSubmit={handleNext} className="space-y-4">
                        <div>
                            <label htmlFor="login-phone" className="block text-sm font-medium text-slate-300 mb-1.5">
                                Phone Number
                            </label>
                            <input
                                id="login-phone"
                                type="tel"
                                inputMode="tel"
                                autoComplete="tel"
                                value={phone}
                                onChange={(e) => setPhone(e.target.value)}
                                placeholder="e.g. 9876543210"
                                autoFocus
                                className={inputCls}
                            />
                        </div>
                        <button
                            type="submit"
                            disabled={loading}
                            className="w-full py-3 rounded-xl bg-gradient-to-r from-primary-600 to-purple-600 hover:from-primary-500 hover:to-purple-500 text-white font-semibold transition-all duration-200 disabled:opacity-60 flex items-center justify-center gap-2"
                        >
                            {loading ? (
                                <>
                                    <span className="spinner" style={{ width: 18, height: 18, borderWidth: 2 }} /> Checking…
                                </>
                            ) : (
                                'Proceed to Face Auth →'
                            )}
                        </button>
                        <div className="relative my-2">
                            <div className="border-t border-slate-700" />
                            <span className="absolute left-1/2 -translate-x-1/2 -top-2.5 bg-slate-800 px-2 text-xs text-slate-400">
                                or
                            </span>
                        </div>
                        <p className="text-center text-sm text-slate-400">
                            Don&apos;t have an account?{' '}
                            <button
                                type="button"
                                onClick={() => navigate('/register')}
                                className="text-primary-300 hover:text-primary-200 font-medium transition-colors"
                            >
                                Register here
                            </button>
                        </p>
                    </form>
                </AuthCard>
            </Hero>
        );
    }

    const needsNotice =
        !padAcknowledged && (challenge?.illumination?.length ?? 0) > 0 && !padDeclined;

    // ── Blocking states get the narrow card; there is no camera to show ──
    if (padDeclined || needsReenrollment || lockedFor > 0 || needsNotice) {
        return (
            <Narrow>
                <AuthCard>
                    <AuthHeader
                        icon="👁"
                        title="Face Authentication"
                        subtitle={`Hi ${userName}`}
                        compact
                    />
                    {alertBlock}

                    {needsNotice && (
                        <PhotosensitivityNotice
                            onAccept={acceptNotice}
                            onDecline={() => setPadDeclined(true)}
                            remembered={rememberNotice}
                            onRememberChange={setRememberNotice}
                            steps={challenge?.illumination?.length ?? 5}
                            flashMs={challenge?.flash_ms ?? 400}
                        />
                    )}

                    {padDeclined && (
                        <div className="notice" role="alert">
                            <div className="notice__icon" aria-hidden="true">🤝</div>
                            <h2 className="notice__title">We&rsquo;ll find another way</h2>
                            <p className="notice__body">
                                The light check cannot be skipped without removing the protection it
                                provides, so we won&rsquo;t quietly turn it off. Please contact your
                                administrator to have your account verified another way.
                            </p>
                            <button type="button" className="btn btn-secondary w-full" onClick={reset}>
                                ← Back
                            </button>
                        </div>
                    )}

                    {needsReenrollment && !padDeclined && (
                        <div className="notice" role="alert">
                            <div className="notice__icon" aria-hidden="true">🔄</div>
                            <h2 className="notice__title">Face ID needs setting up again</h2>
                            <p className="notice__body">
                                Your Face ID was created with an older recognition model. The new one
                                is considerably more accurate, but it cannot read the old data, so
                                your face has to be captured once more.
                            </p>
                            <div className="btn-group">
                                <button type="button" className="btn btn-secondary flex-1" onClick={reset}>
                                    Back
                                </button>
                                <button
                                    type="button"
                                    className="btn btn-primary flex-1"
                                    onClick={() => navigate('/register')}
                                >
                                    Set up Face ID
                                </button>
                            </div>
                        </div>
                    )}

                    {lockedFor > 0 && !padDeclined && !needsReenrollment && (
                        <div className="lockout" role="alert">
                            <span className="lockout__icon" aria-hidden="true">🔒</span>
                            <p className="lockout__title">Account temporarily locked</p>
                            <p className="lockout__detail">
                                Too many failed attempts. Try again in{' '}
                                <strong>
                                    {Math.floor(lockedFor / 60)}:{String(lockedFor % 60).padStart(2, '0')}
                                </strong>
                            </p>
                        </div>
                    )}
                </AuthCard>
            </Narrow>
        );
    }

    // ── Step 2: capture. Camera and guidance side by side on desktop. ───
    return (
        <Split
            main={
                <AuthCard className="lg:p-5">
                    <Suspense fallback={<CameraLoading />}>
                        <BlinkGate
                            onBlinkCaptured={handleBlinkCaptured}
                            busy={verifying || preparing}
                            disabled={succeeded}
                            resetToken={resetToken}
                            illumination={challenge?.illumination ?? []}
                            flashMs={challenge?.flash_ms ?? 400}
                        />
                    </Suspense>
                </AuthCard>
            }
            aside={
                <AuthCard>
                    <AuthHeader
                        icon="👁"
                        title="Face Authentication"
                        subtitle={`Hi ${userName} — blink to verify`}
                        compact
                    />
                    {alertBlock}

                    <p className="instruction">Look at the camera and blink once, naturally.</p>
                    {(challenge?.illumination?.length ?? 0) > 0 && (
                        <p className="instruction instruction--muted">
                            The screen will then flash a few colours to confirm a real face is
                            present. Keep looking at it and hold still.
                        </p>
                    )}

                    {(attempts > 0 || lastConfidence !== null) && (
                        <div className="attempt-meta">
                            {attempts > 0 && (
                                <span>
                                    Attempt {attempts + (succeeded ? 0 : 1)}
                                    {attempts >= 3 ? ' — try better lighting' : ''}
                                </span>
                            )}
                            {lastConfidence !== null && (
                                <span title="How closely the captured face matched your enrolled template">
                                    Match {Math.round(lastConfidence * 100)}%
                                </span>
                            )}
                        </div>
                    )}

                    {!verifying && !succeeded && (
                        <button
                            type="button"
                            onClick={reset}
                            className="mt-4 w-full text-center text-sm text-slate-400 hover:text-slate-300 transition-colors py-2"
                        >
                            ← Use a different number
                        </button>
                    )}
                </AuthCard>
            }
        />
    );
};

export default Login;
