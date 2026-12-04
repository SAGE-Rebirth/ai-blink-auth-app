import React, { Suspense, lazy, useCallback, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
// The capture components pull in MediaPipe FaceMesh, which is the bulk of the
// JavaScript on this page and is useless until the camera step. Loading them
// lazily keeps it out of the initial bundle, so the phone-number form paints
// without waiting for a face-tracking library.
const FaceEnroll = lazy(() => import('./FaceEnroll'));

/** Placeholder while the face-tracking chunk downloads. */
const CaptureLoading = () => (
    <div className="stage-loading" role="status" aria-live="polite">
        <span className="spinner" style={{ width: 28, height: 28, borderWidth: 3 }} />
        <span>Loading camera…</span>
    </div>
);
import { ENROLL_STEPS } from '../utils/enrollSteps';
import { registerUser, getErrorMessage } from '../services/api';
import { AuthCard, AuthHeader, Hero, Split } from './AuthLayout';

/**
 * RegistrationForm — details, then three guided face captures.
 *
 * Each pose is captured under a live quality gate (see FaceEnroll) and can be
 * retaken on its own, so a single bad shot no longer costs the user all three.
 */
const RegistrationForm = () => {
    const navigate = useNavigate();
    const [step, setStep] = useState(1);
    const [formData, setFormData] = useState({ name: '', phone: '', masked_id: '' });
    const [loading, setLoading] = useState(false);
    const [alert, setAlert] = useState(null);

    // One slot per pose; null until captured. Indexing by pose rather than
    // pushing onto a list is what makes a single-shot retake possible.
    const [shots, setShots] = useState(() => ENROLL_STEPS.map(() => null));
    const [activeIndex, setActiveIndex] = useState(0);

    const capturedCount = shots.filter(Boolean).length;
    const allCaptured = capturedCount === ENROLL_STEPS.length;
    const activeStep = ENROLL_STEPS[activeIndex];

    const setError = (text) => setAlert({ type: 'error', text });

    const handleInputChange = (e) => {
        const { name, value } = e.target;
        setFormData((prev) => ({ ...prev, [name]: value }));
    };

    const handleNext = (e) => {
        e.preventDefault();
        setAlert(null);
        const { name, phone, masked_id } = formData;
        if (name.trim().length < 2) { setError('Name must be at least 2 characters.'); return; }
        if (!/^\+?\d{7,15}$/.test(phone.trim())) { setError('Enter a valid phone number (7–15 digits).'); return; }
        if (!masked_id.trim()) { setError('Masked ID is required.'); return; }
        setStep(2);
    };

    const handleCaptured = useCallback((image) => {
        // Computed outside the updater: a state setter must stay a pure
        // function of previous state, and React may run it twice in StrictMode.
        const next = [...shots];
        next[activeIndex] = image;
        const nextEmpty = next.findIndex((s) => s === null);

        setShots(next);
        // Move to the first slot still empty, so a mid-sequence retake returns
        // to wherever the gap is rather than always marching forward.
        setActiveIndex(nextEmpty === -1 ? activeIndex : nextEmpty);
        setAlert(null);
    }, [shots, activeIndex]);

    const retakeOne = (index) => {
        setShots((prev) => {
            const next = [...prev];
            next[index] = null;
            return next;
        });
        setActiveIndex(index);
        setAlert(null);
    };

    const retakeAll = () => {
        setShots(ENROLL_STEPS.map(() => null));
        setActiveIndex(0);
        setAlert(null);
    };

    const handleSubmit = async () => {
        setAlert(null);
        setLoading(true);
        try {
            const res = await registerUser({
                name: formData.name.trim(),
                phone: formData.phone.trim(),
                masked_id: formData.masked_id.trim(),
                images: shots,
            });
            setAlert({
                type: 'success',
                text: `Registration successful!${res.role === 'admin' ? ' 🛡 You are the admin.' : ''} Redirecting to login…`,
            });
            setTimeout(() => navigate('/'), 1800);
        } catch (err) {
            // The server runs its own quality gates; if one trips, the user
            // needs to retake rather than just see a dead end.
            setError(getErrorMessage(err));
        } finally {
            setLoading(false);
        }
    };

    const inputCls =
        'w-full bg-slate-700/50 border border-slate-600/50 rounded-xl px-4 py-3 text-white placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-primary-500/50 focus:border-primary-500/50 transition-all';

    const subtitle = useMemo(() => {
        if (step === 1) return 'Enter your details to get started';
        return `Capture your face — ${capturedCount} of ${ENROLL_STEPS.length}`;
    }, [step, capturedCount]);

    const alertBlock = alert && (
        <div className={`alert alert-${alert.type}`} role="alert">
            <span aria-hidden="true">{alert.type === 'success' ? '✓' : '✕'}</span>
            <span>{alert.text}</span>
        </div>
    );

    const progressDots = (
        <div className="capture-dots" role="list" aria-label="Capture progress">
            {ENROLL_STEPS.map((pose, i) => (
                <div
                    key={pose.id}
                    role="listitem"
                    aria-label={`${pose.label}: ${shots[i] ? 'captured' : 'pending'}`}
                    className={`capture-dot ${shots[i] ? 'capture-dot--filled' : ''} ${!shots[i] && i === activeIndex ? 'capture-dot--active' : ''}`}
                />
            ))}
        </div>
    );

    const thumbnails = capturedCount > 0 && (
        <div className="preview-thumbs" aria-label="Captured poses">
            {ENROLL_STEPS.map((pose, i) => (
                <figure key={pose.id} className="preview-slot">
                    {shots[i] ? (
                        <>
                            <img src={shots[i]} alt={`${pose.label} capture`} className="preview-thumb" />
                            <button
                                type="button"
                                className="preview-slot__retake"
                                onClick={() => retakeOne(i)}
                                disabled={loading}
                                aria-label={`Retake: ${pose.label}`}
                            >
                                Retake
                            </button>
                        </>
                    ) : (
                        <div className="preview-thumb preview-thumb--empty" aria-hidden="true" />
                    )}
                    <figcaption className="preview-slot__caption">{pose.id}</figcaption>
                </figure>
            ))}
        </div>
    );

    // ── Step 1: details ─────────────────────────────────────────────────
    if (step === 1) {
        return (
            <Hero
                title="Set up Face ID once."
                tagline="Three guided captures build your template. Each one is checked live for focus, lighting and head angle, so a bad frame never becomes a bad template."
                points={[
                    'Three angles captured, so recognition holds up as you move',
                    'Every shot quality-gated before it counts',
                    'Retake any single pose without starting over',
                ]}
            >
                <AuthCard>
                    <AuthHeader icon="✦" title="Create Account" subtitle={subtitle} />
                    {alertBlock}
                    <form onSubmit={handleNext} className="space-y-4">
                        <div>
                            <label htmlFor="reg-name" className="block text-sm font-medium text-slate-300 mb-1.5">Full Name</label>
                            <input id="reg-name" className={inputCls} type="text" name="name" autoComplete="name"
                                value={formData.name} onChange={handleInputChange} placeholder="e.g. Priya Sharma" required autoFocus />
                        </div>
                        <div>
                            <label htmlFor="reg-phone" className="block text-sm font-medium text-slate-300 mb-1.5">Phone Number</label>
                            <input id="reg-phone" className={inputCls} type="tel" name="phone" inputMode="tel" autoComplete="tel"
                                value={formData.phone} onChange={handleInputChange} placeholder="e.g. 9876543210" required />
                        </div>
                        <div>
                            <label htmlFor="reg-masked" className="block text-sm font-medium text-slate-300 mb-1.5">Masked ID</label>
                            <input id="reg-masked" className={inputCls} type="text" name="masked_id"
                                value={formData.masked_id} onChange={handleInputChange} placeholder="e.g. XXXX-XXXX-4321" required />
                        </div>
                        <button type="submit" className="w-full py-3 rounded-xl bg-gradient-to-r from-primary-600 to-purple-600 hover:from-primary-500 hover:to-purple-500 text-white font-semibold transition-all duration-200">
                            Next: Capture Face →
                        </button>
                        <div className="relative my-2">
                            <div className="border-t border-slate-700" />
                            <span className="absolute left-1/2 -translate-x-1/2 -top-2.5 bg-slate-800 px-2 text-xs text-slate-400">or</span>
                        </div>
                        <p className="text-center text-sm text-slate-400">
                            Already registered?{' '}
                            <button type="button" onClick={() => navigate('/')} className="text-primary-300 hover:text-primary-200 font-medium transition-colors">Login</button>
                        </p>
                    </form>
                </AuthCard>
            </Hero>
        );
    }

    // ── Step 2: capture. Camera beside the guidance on desktop. ─────────
    return (
        <Split
            main={
                <AuthCard className="lg:p-5">
                    {!allCaptured ? (
                        <Suspense fallback={<CaptureLoading />}>
                            <FaceEnroll
                                step={activeStep}
                                stepIndex={activeIndex}
                                totalSteps={ENROLL_STEPS.length}
                                onCaptured={handleCaptured}
                            />
                        </Suspense>
                    ) : (
                        <div className="capture-done">
                            <p className="capture-done__icon" aria-hidden="true">✓</p>
                            <p className="capture-done__text">All {ENROLL_STEPS.length} poses captured</p>
                            {thumbnails}
                        </div>
                    )}
                </AuthCard>
            }
            aside={
                <AuthCard>
                    <AuthHeader icon="✦" title="Create Account" subtitle={subtitle} compact />
                    {alertBlock}
                    {progressDots}

                    {!allCaptured && thumbnails}

                    {allCaptured && (
                        <div className="btn-group mt-4">
                            <button onClick={retakeAll} disabled={loading} className="btn btn-secondary flex-1">
                                Retake all
                            </button>
                            <button onClick={handleSubmit} disabled={loading} className="btn btn-primary flex-1">
                                {loading ? (
                                    <>
                                        <span className="spinner" style={{ width: 16, height: 16, borderWidth: 2 }} /> Registering…
                                    </>
                                ) : (
                                    'Complete Registration'
                                )}
                            </button>
                        </div>
                    )}

                    {!allCaptured && (
                        <button
                            type="button"
                            onClick={() => { retakeAll(); setStep(1); }}
                            className="mt-3 w-full text-center text-sm text-slate-400 hover:text-slate-300 transition-colors py-2"
                        >
                            ← Back to Details
                        </button>
                    )}
                </AuthCard>
            }
        />
    );
};

export default RegistrationForm;
