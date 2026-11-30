import React from 'react';

/**
 * PhotosensitivityNotice — shown before the screen-illumination liveness check.
 *
 * The check fills the screen with saturated colours in sequence. That is a
 * genuine seizure risk for people with photosensitive epilepsy, and telling
 * them *after* the flashing starts is no use. The sequence is held to 2.5
 * flashes per second (PAD_FLASH_MS = 400), below the 3 Hz threshold in
 * WCAG 2.3.1, but staying under a guideline is not the same as informed
 * consent — so this asks first.
 *
 * Declining is a real option rather than a dead end: the check cannot be
 * skipped without removing the protection it provides, so the honest answer is
 * to say so and send the person to a contact route instead of silently
 * degrading their security.
 */
const PhotosensitivityNotice = ({
    onAccept,
    onDecline,
    remembered,
    onRememberChange,
    steps = 5,
    flashMs = 400,
}) => (
    <div className="notice" role="dialog" aria-labelledby="pad-notice-title" aria-modal="false">
        <div className="notice__icon" aria-hidden="true">⚠️</div>

        <h2 id="pad-notice-title" className="notice__title">Before you continue</h2>

        <p className="notice__body">
            To confirm a real person is present — and not a photo or a recorded video — the
            screen will briefly flash a few <strong>bright colours</strong> while the camera
            watches how the light falls on your face.
        </p>

        <ul className="notice__facts">
            <li>
                {steps} colours, about{' '}
                <strong>{((steps + 1) * flashMs / 1000).toFixed(1)} seconds</strong> in total
            </li>
            <li>
                Around <strong>{(1000 / flashMs).toFixed(1)} flashes per second</strong>, below the
                3&nbsp;Hz accessibility limit
            </li>
            <li>Your face is never stored from this step — only the colour reading is used</li>
        </ul>

        <p className="notice__warning">
            If you have <strong>photosensitive epilepsy</strong>, or flashing light has ever
            triggered a seizure, migraine or dizziness for you, do not continue. Choose
            &ldquo;I can&rsquo;t do this&rdquo; below and we will help you sign in another way.
        </p>

        <label className="notice__remember">
            <input
                type="checkbox"
                checked={remembered}
                onChange={(e) => onRememberChange(e.target.checked)}
            />
            <span>Don&rsquo;t show this again on this device</span>
        </label>

        <div className="btn-group">
            <button type="button" className="btn btn-secondary flex-1" onClick={onDecline}>
                I can&rsquo;t do this
            </button>
            <button type="button" className="btn btn-primary flex-1" onClick={onAccept} autoFocus>
                I understand — continue
            </button>
        </div>
    </div>
);

export default PhotosensitivityNotice;
