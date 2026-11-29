import React, { useState, useEffect } from 'react';
import './ConfirmModal.css';
import { formatClipTime } from './videoFrame';

// A stable empty list, so a modal rendered without albums does not look like a
// new list on every render.
const NO_ALBUMS = [];

export const formatSize = (bytes) => {
    if (bytes >= 1 << 30) return `${(bytes / (1 << 30)).toFixed(1)} GB`;
    if (bytes >= 10 * (1 << 20)) return `${Math.round(bytes / (1 << 20))} MB`;
    if (bytes >= 1 << 20) return `${parseFloat((bytes / (1 << 20)).toFixed(1))} MB`;
    return `${Math.round((bytes || 0) / 1024)} KB`;
};

// The size a clip goes up at when the form opens: as it is if the gallery
// takes it, otherwise the largest smaller copy that comfortably fits, and
// failing that the smallest one there is. Estimates are estimates, so "fits"
// leaves a tenth of the limit spare.
export const defaultResolution = (info) => {
    if (!info) return '';
    const limit = info.gallery_max_bytes || 0;
    const options = info.options || [];
    if (!limit || !(info.size > limit) || options.length === 0) return '';
    const fitting = options.filter(o => o.estimated_bytes <= limit * 0.9);
    if (fitting.length > 0) return fitting[0].name;
    return options[options.length - 1].name;
};

// Collects the title, hashtags and album for a photo before it is posted to the
// gallery. The gallery's address and password live in the backend's
// environment, so nothing secret passes through here. The albums are the ones
// the gallery itself reported, so the dropdown can only offer real ones.
//
// A video also shows the poster frame it will go up with (the frame the viewer
// was paused on), how large it is against the gallery's limit, and the smaller
// copies the backend can make of it with ffmpeg, each with an estimate of its
// size. Since a clip can take minutes to copy and send, the form follows the
// upload's progress, with a way to stop it.
function GalleryUploadModal({ isOpen, onClose, onConfirm, photoName, galleryUrl, albums = NO_ALBUMS, isBusy, isVideo = false, poster = null, videoInfo = null, playerInfo = null, progress = null, onCancelUpload }) {
    const [title, setTitle] = useState('');
    const [hashtags, setHashtags] = useState('');
    // The album is deliberately not cleared between uploads: a run of photos
    // off one shoot usually belongs in one album, and picking it once is the
    // whole point of the dropdown.
    const [album, setAlbum] = useState('');
    // The size the user picked for this clip: '' sends it as it is, a name
    // sends that smaller copy, and null means they have not picked, so the
    // default for the clip stands. The default is worked out while rendering
    // rather than stored, so the form never shows the wrong one first.
    const [pickedResolution, setResolution] = useState(null);
    const resolution = pickedResolution ?? defaultResolution(videoInfo);
    // The clip itself, over the gallery's limit, with no smaller copy picked:
    // the gallery would only refuse it after the whole file had gone up.
    const overLimit = isVideo && resolution === '' && Boolean(videoInfo) &&
        videoInfo.gallery_max_bytes > 0 && videoInfo.size > videoInfo.gallery_max_bytes;

    // Start each upload from empty fields so one photo's title cannot follow
    // the next one to the gallery.
    useEffect(() => {
        if (isOpen) {
            setTitle('');
            setHashtags('');
        }
    }, [isOpen, photoName]);

    // Each clip starts from its own default size.
    useEffect(() => {
        if (isOpen) setResolution(null);
    }, [isOpen, photoName]);

    // An album that has since been deleted in the gallery cannot be uploaded
    // into, so a remembered choice that is no longer on offer falls back to
    // none rather than being posted and rejected.
    useEffect(() => {
        setAlbum(prev => (prev && !albums.some(a => a.id === prev) ? '' : prev));
    }, [albums]);

    if (!isOpen) return null;

    const submit = () => {
        if (!isBusy && !overLimit) {
            onConfirm({ title: title.trim(), tags: hashtags.trim(), album, resolution: isVideo ? resolution : '' });
        }
    };

    // Stop the app's review shortcuts ('s', 'x', 'd', ...) from firing while
    // the fields have focus.
    const handleKeyDown = (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
            submit();
        } else if (e.key === 'Escape') {
            onClose();
        }
    };

    return (
        <div className="modal-overlay" onClick={isBusy ? undefined : onClose}>
            <div className="modal-content" onClick={(e) => e.stopPropagation()}>
                <h2 className="modal-title">{isVideo ? 'Upload Video to Gallery' : 'Upload to Gallery'}</h2>
                <p className="modal-message">
                    {photoName}
                    {galleryUrl ? <span className="modal-hint"> → {galleryUrl}</span> : null}
                </p>

                {isVideo && (
                    <VideoSizePicker
                        info={videoInfo}
                        playerInfo={playerInfo}
                        resolution={resolution}
                        onChange={setResolution}
                        onKeyDown={handleKeyDown}
                        disabled={isBusy}
                    />
                )}

                {isVideo && (
                    <div className="modal-poster">
                        {poster
                            ? <img src={poster.dataUrl} alt={`Poster frame at ${formatClipTime(poster.time)}`} />
                            : <div className="modal-poster-missing" aria-hidden="true">▶</div>}
                        <p className="modal-hint">
                            {poster
                                ? <>The gallery shows the frame at <strong>{formatClipTime(poster.time)}</strong> until the
                                    video plays. To use another, pause on it and open this again.</>
                                : <>No frame could be read from the player, so the gallery will show a placeholder until
                                    you choose a frame on the video&apos;s card there.</>}
                        </p>
                    </div>
                )}

                <label className="modal-field-label" htmlFor="gallery-title">Title</label>
                <input
                    id="gallery-title"
                    type="text"
                    className="modal-input modal-input-stacked"
                    placeholder="Sunrise over the estuary"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    onKeyDown={handleKeyDown}
                    disabled={isBusy}
                    autoFocus
                />

                <label className="modal-field-label" htmlFor="gallery-hashtags">Hashtags</label>
                <input
                    id="gallery-hashtags"
                    type="text"
                    className="modal-input modal-input-stacked"
                    placeholder="#film #goldenhour"
                    value={hashtags}
                    onChange={(e) => setHashtags(e.target.value)}
                    onKeyDown={handleKeyDown}
                    disabled={isBusy}
                />
                <p className="modal-hint">
                    Separate with spaces after a #, or with commas to keep multi-word tags
                    (<code>film, golden hour</code>). Every field is optional.
                </p>

                {albums.length > 0 && (
                    <>
                        <label className="modal-field-label" htmlFor="gallery-album">Album</label>
                        <select
                            id="gallery-album"
                            className="modal-input modal-input-stacked"
                            value={album}
                            onChange={(e) => setAlbum(e.target.value)}
                            onKeyDown={handleKeyDown}
                            disabled={isBusy}
                        >
                            <option value="">No album</option>
                            {albums.map(a => (
                                <option key={a.id} value={a.id}>
                                    {a.title}{a.count ? ` (${a.count})` : ''}
                                </option>
                            ))}
                        </select>
                        <p className="modal-hint">
                            The album stays picked for the next upload, so a whole shoot only
                            needs choosing once.
                        </p>
                    </>
                )}

                {isBusy && progress && (
                    <div className="modal-upload-progress">
                        <div
                            className="modal-progress"
                            role="progressbar"
                            aria-label="Upload progress"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={progressPercent(progress)}
                        >
                            <div className="modal-progress-fill" style={{ width: `${progressPercent(progress)}%` }} />
                        </div>
                        <p className="modal-hint">
                            {progress.phase === 'transcoding'
                                ? `Making the ${progress.size} copy… ${progressPercent(progress)}%`
                                : progress.phase === 'processing'
                                    ? 'All sent. The gallery is cleaning and storing it…'
                                    : `${formatSize(progress.sent)} of ${formatSize(progress.total)} sent`}
                        </p>
                    </div>
                )}

                <div className="modal-buttons">
                    {isBusy && onCancelUpload ? (
                        <button
                            className="modal-button modal-button-cancel"
                            onClick={onCancelUpload}
                        >
                            Cancel Upload
                        </button>
                    ) : (
                        <button
                            className="modal-button modal-button-cancel"
                            onClick={onClose}
                            disabled={isBusy}
                        >
                            Cancel
                        </button>
                    )}
                    <button
                        className="modal-button modal-button-confirm modal-button-upload"
                        onClick={submit}
                        disabled={isBusy || overLimit}
                        title={overLimit ? 'Too large for the gallery: pick a smaller copy' : undefined}
                    >
                        {isBusy ? 'Uploading...' : 'Upload'}
                    </button>
                </div>
            </div>
        </div>
    );
}

// VideoSizePicker shows what a clip is (its size, frame, length and codec)
// against the gallery's limit, and offers it as it is or as one of the
// smaller copies the backend can make with ffmpeg.
function VideoSizePicker({ info, playerInfo, resolution, onChange, onKeyDown, disabled }) {
    if (info === null) {
        return <p className="modal-hint modal-video-size">Reading the clip…</p>;
    }
    if (!info || typeof info.size !== 'number') {
        return <p className="modal-hint modal-video-size">The clip&apos;s size could not be read.</p>;
    }
    const probe = info.probe || playerInfo || {};
    const limit = info.gallery_max_bytes || 0;
    const options = info.options || [];
    const originalOver = limit > 0 && info.size > limit;
    const facts = [
        formatSize(info.size),
        probe.width && probe.height ? `${probe.width}×${probe.height}` : null,
        probe.duration ? formatClipTime(probe.duration) : null,
        probe.codec ? probe.codec.toUpperCase() : null,
    ].filter(Boolean);

    let hint;
    if (!info.transcode_available) {
        hint = `To send a smaller copy, install ffmpeg (${info.transcode_note || 'it was not found'}) and restart Camera Rip.`;
    } else if (options.length === 0) {
        hint = 'A smaller copy would not come out much smaller than this, so it goes as it is.';
    } else {
        hint = 'A smaller copy is made with ffmpeg as H.264 just before it is sent, and the clip on disk stays as it is. Its size is an estimate.';
    }

    return (
        <div className="modal-video-size">
            <p className="modal-field-label">Size</p>
            <p className="modal-video-facts">{facts.join(' · ')}</p>
            {limit > 0 && (
                <p className={`modal-hint modal-video-limit ${originalOver ? 'is-over' : ''}`}>
                    The gallery takes videos up to {formatSize(limit)}{originalOver ? ', so this one needs a smaller copy.' : '.'}
                </p>
            )}
            <div className="modal-size-options" role="radiogroup" aria-label="Upload size">
                <label className={`modal-size-option ${originalOver ? 'is-over' : ''}`}>
                    <input
                        type="radio"
                        name="gallery-size"
                        value=""
                        checked={resolution === ''}
                        disabled={disabled || originalOver}
                        onChange={() => onChange('')}
                        onKeyDown={onKeyDown}
                    />
                    <span className="modal-size-name">Original</span>
                    <span className="modal-size-detail">{formatSize(info.size)}{originalOver ? ', over the limit' : ''}</span>
                </label>
                {options.map(option => {
                    const over = limit > 0 && option.estimated_bytes > limit;
                    return (
                        <label key={option.name} className={`modal-size-option ${over ? 'is-over' : ''}`}>
                            <input
                                type="radio"
                                name="gallery-size"
                                value={option.name}
                                checked={resolution === option.name}
                                disabled={disabled}
                                onChange={() => onChange(option.name)}
                                onKeyDown={onKeyDown}
                            />
                            <span className="modal-size-name">{option.label}</span>
                            <span className="modal-size-detail">
                                about {formatSize(option.estimated_bytes)} · {option.width}×{option.height}{over ? ', likely over the limit' : ''}
                            </span>
                        </label>
                    );
                })}
            </div>
            <p className="modal-hint">{hint}</p>
        </div>
    );
}

function progressPercent(progress) {
    if (progress.phase === 'transcoding') {
        return progress.duration ? Math.min(100, Math.round((progress.done / progress.duration) * 100)) : 0;
    }
    if (progress.phase === 'processing') return 100;
    if (!progress.total) return 0;
    return Math.min(100, Math.round((progress.sent / progress.total) * 100));
}

export default GalleryUploadModal;
