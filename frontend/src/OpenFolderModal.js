import React, { useState, useEffect, useCallback, useRef } from 'react';
import './ConfirmModal.css';
import './OpenFolderModal.css';

const API_URL = process.env.REACT_APP_API_URL || 'http://localhost:5001';

// Picks a folder on the machine the server runs on. A browser's own picker
// never gives out a path, so the backend lists the folders: click through them
// or type the path, then open the one in the field.
function OpenFolderModal({ isOpen, onClose, onOpen, isBusy, error }) {
    const [path, setPath] = useState('');
    const [listing, setListing] = useState(null);
    const [browseError, setBrowseError] = useState('');
    // The latest listing asked for; a slower answer to an earlier click is dropped.
    const requestRef = useRef(0);

    const browse = useCallback((target) => {
        const request = ++requestRef.current;
        fetch(`${API_URL}/api/browse-folders?path=${encodeURIComponent(target)}`)
            .then(res => res.json())
            .catch(() => ({ error: 'Could not reach the server.' }))
            .then(data => {
                if (request !== requestRef.current) return;
                if (!data || data.error || !Array.isArray(data.folders)) {
                    setBrowseError((data && data.error) || 'Could not list the folders.');
                    return;
                }
                setBrowseError('');
                setListing(data);
                setPath(data.path);
            });
    }, []);

    // Reopening carries on from the folder last looked at.
    const lastPathRef = useRef('');
    // The folder clicked is gone from the new listing, and the focus with it.
    // Keep it in the dialog, or Escape and the review shortcuts go to the page.
    const listRef = useRef(null);
    useEffect(() => {
        if (!listing) return;
        lastPathRef.current = listing.path;
        if (listRef.current && document.activeElement === document.body) listRef.current.focus();
    }, [listing]);
    useEffect(() => {
        if (isOpen) browse(lastPathRef.current);
    }, [isOpen, browse]);

    if (!isOpen) return null;

    const submit = () => {
        if (!isBusy && path.trim()) onOpen(path.trim());
    };
    const listed = listing && listing.path === path.trim();
    const message = error || browseError;

    return (
        <div
            className="modal-overlay"
            onClick={onClose}
            onKeyDown={(e) => {
                e.stopPropagation(); // the review shortcuts stay out of it
                if (e.key === 'Escape') onClose();
            }}
        >
            <div className="modal-content" role="dialog" aria-label="Open Folder" onClick={(e) => e.stopPropagation()}>
                <h2 className="modal-title open-folder-title">Open Folder</h2>
                <p className="modal-hint open-folder-hint">
                    Review, select and edit the photos in any folder, right where they are. Nothing is imported.
                </p>
                <label className="modal-field-label" htmlFor="open-folder-path">Folder path</label>
                <input
                    id="open-folder-path"
                    type="text"
                    className="modal-input modal-input-stacked"
                    value={path}
                    onChange={(e) => setPath(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
                    placeholder="~/Pictures/calendar"
                    spellCheck={false}
                    autoFocus
                />
                {message && <p className="open-folder-error" role="alert">{message}</p>}
                {listing && (
                    <ul className="open-folder-list" ref={listRef} tabIndex={-1} aria-label="Folders">
                        {listing.parent && (
                            <li><button type="button" onClick={() => browse(listing.parent)}>↑ Up one folder</button></li>
                        )}
                        {listing.folders.map(folder => (
                            <li key={folder.path}>
                                <button type="button" onClick={() => browse(folder.path)}>{folder.name}</button>
                            </li>
                        ))}
                        {listing.folders.length === 0 && <li className="open-folder-none">No folders inside this one</li>}
                    </ul>
                )}
                <p className="modal-hint open-folder-count">
                    {listed ? `${listing.photo_count} photo${listing.photo_count === 1 ? '' : 's'} in this folder` : '\u00a0'}
                </p>
                <div className="modal-buttons">
                    <button className="modal-button modal-button-cancel" onClick={onClose}>Cancel</button>
                    <button
                        className="modal-button modal-button-upload"
                        onClick={submit}
                        disabled={isBusy || !path.trim()}
                    >
                        {isBusy ? 'Opening...' : 'Open This Folder'}
                    </button>
                </div>
            </div>
        </div>
    );
}

export default OpenFolderModal;
