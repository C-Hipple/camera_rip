import React, { useState, useEffect, useCallback, useRef } from 'react';
import { ToastContainer, toast } from 'react-toastify';
import 'react-toastify/dist/ReactToastify.css';
import './App.css';
import PhotoViewer from './PhotoViewer';
import ConfirmModal from './ConfirmModal';
import RenameModal from './RenameModal';
import OpenFolderModal from './OpenFolderModal';
import GalleryUploadModal from './GalleryUploadModal';
import { captureVideoFrame, findViewerVideo } from './videoFrame';
import EditModal from './EditModal';
import GifModal from './GifModal';
import { readNDJSON } from './ndjson';

const API_URL = process.env.REACT_APP_API_URL || 'http://localhost:5001';

const formatBytes = (bytes) => {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let i = 0;
    while (value >= 1024 && i < units.length - 1) {
        value /= 1024;
        i++;
    }
    return `${i === 0 || value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
};

// Mirrors the backend's editable-format check: RAW files only carry an
// embedded preview, so there is nothing meaningful to crop or expose.
const isVideo = (filename) => /\.mp4$/i.test(filename || '');

const isEditableImage = (filename) => /\.(jpe?g|png)$/i.test(filename || '');

// Matches the backend's default new-import folder name (2006-01-02_15-04-05).
const formatFolderTimestamp = (d) => {
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
};

// Unsaved selections and deletion marks are stashed in localStorage per
// directory so closing the tab mid-review doesn't lose progress. Saved
// selections live on disk (the selected/ folder) and are never stashed.
// All storage access is best-effort: a blocked or full store degrades to
// the old no-persistence behavior rather than breaking review.
const PENDING_KEY_PREFIX = 'camera-rip.pending.';

// Phone-sized screens get a touch-first layout: the sidebar becomes a
// slide-in drawer and a fixed action bar replaces the desktop button row.
// Guarded because jsdom (unit tests) doesn't implement matchMedia.
const MOBILE_MEDIA_QUERY = '(max-width: 768px)';

const matchesMobile = () =>
    typeof window.matchMedia === 'function' && window.matchMedia(MOBILE_MEDIA_QUERY).matches;

const pendingStorageKey = (directory) => `${PENDING_KEY_PREFIX}${directory}`;

// Editing rewrites a photo under its existing name, so thumbnails carry a
// version token that changes when the file does.
const thumbnailUrl = (directory, photoName, version) =>
    `${API_URL}/thumbnail/${encodeURIComponent(directory)}/${encodeURIComponent(photoName)}${version ? `?v=${version}` : ''}`;

const readPendingSelections = (directory) => {
    try {
        const parsed = JSON.parse(localStorage.getItem(pendingStorageKey(directory)));
        return {
            selected: Array.isArray(parsed?.selected) ? parsed.selected : [],
            deleted: Array.isArray(parsed?.deleted) ? parsed.deleted : [],
        };
    } catch (e) {
        return { selected: [], deleted: [] };
    }
};

const writePendingSelections = (directory, selected, deleted) => {
    try {
        if (selected.size === 0 && deleted.size === 0) {
            localStorage.removeItem(pendingStorageKey(directory));
        } else {
            localStorage.setItem(pendingStorageKey(directory), JSON.stringify({
                selected: Array.from(selected),
                deleted: Array.from(deleted),
            }));
        }
    } catch (e) { /* best-effort */ }
};

const movePendingSelections = (fromDirectory, toDirectory) => {
    try {
        const raw = localStorage.getItem(pendingStorageKey(fromDirectory));
        localStorage.removeItem(pendingStorageKey(fromDirectory));
        if (raw) {
            localStorage.setItem(pendingStorageKey(toDirectory), raw);
        }
    } catch (e) { /* best-effort */ }
};

const prunePendingSelections = (directories) => {
    try {
        const valid = new Set(directories.map(pendingStorageKey));
        const stale = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key && key.startsWith(PENDING_KEY_PREFIX) && !valid.has(key)) {
                stale.push(key);
            }
        }
        stale.forEach(key => localStorage.removeItem(key));
    } catch (e) { /* best-effort */ }
};

// Sessions read "2025-12-11 Holiday Party (12 / 200)" in the selector: how many
// of the folder's photos made it into its selected/ folder, so an old import's
// yield is visible without opening it.
// An opened folder's name is an id, so it goes by its label.
const formatDirectoryLabel = (dir) =>
    `${dir.label || dir.name} (${dir.missing ? 'not found' : `${dir.selected_count} / ${dir.photo_count}`})`;

// Work in an opened folder can go on for days, so a reload comes back to it
// rather than to the newest session. Best-effort like the stash above.
const LAST_FOLDER_KEY = 'camera-rip.last-folder';

const readLastFolder = () => {
    try {
        return localStorage.getItem(LAST_FOLDER_KEY);
    } catch (e) {
        return null;
    }
};

const writeLastFolder = (name) => {
    try {
        if (name) localStorage.setItem(LAST_FOLDER_KEY, name); else localStorage.removeItem(LAST_FOLDER_KEY);
    } catch (e) { /* best-effort */ }
};

// What to show first: the folder the server was started on, else the folder
// being worked in when the page was last open, else the newest session.
const pickFirstDirectory = (directories) => {
    const last = readLastFolder();
    return directories.find(dir => dir.start)
        || directories.find(dir => dir.folder && !dir.missing && dir.name === last)
        || directories[0];
};

// Photos in no scene look themselves up in this rather than a fresh Map.
const NO_SCENES = new Map();
// Likewise when no photo is a GIF frame.
const NO_GIF_FRAMES = new Map();

// Where each photo stands in its scene, for the photos that share one: the
// scene's members still in the session, in film strip order, the photo's
// place among them, and a tone that alternates from one scene to the next so
// two scenes side by side read apart. A scene whose other photos have all
// been deleted from disk no longer counts as one.
const buildSceneIndex = (scenes, photos) => {
    const present = new Set(photos);
    const index = new Map();
    let shown = 0;
    scenes.forEach((scene, id) => {
        if (!Array.isArray(scene)) return;
        const members = scene.filter(name => present.has(name));
        if (members.length < 2) return;
        const tone = shown++ % 2;
        members.forEach((name, i) => index.set(name, { id, tone, members, position: i + 1 }));
    });
    return index;
};

// The photos the scene button acts on: the rest of the photo's scene, less
// any the user has already chosen to keep.
const othersInScene = (scene, photoName, selected, saved) =>
    scene ? scene.members.filter(name => name !== photoName && !selected.has(name) && !saved.has(name)) : [];

// The photos the whole-scene mark acts on: every photo in the scene the user
// has not chosen to keep. A scene with a keeper in it keeps that keeper.
const unchosenInScene = (scene, selected, saved) =>
    scene ? scene.members.filter(name => !selected.has(name) && !saved.has(name)) : [];

const describeScenePlace = (scene) => `${scene.position} of ${scene.members.length} in this scene`;

const thumbnailTitle = (photoName, isEdited, scene) =>
    `${photoName}${isEdited ? ' (edited)' : ''}${scene ? ` · ${scene.position} of ${scene.members.length} in its scene` : ''}`;

function App() {
    const [directories, setDirectories] = useState([]);
    const [currentDirectory, setCurrentDirectory] = useState('');
    const [photos, setPhotos] = useState([]);
    const [currentIndex, setCurrentIndex] = useState(0);
    const [selectedPhotos, setSelectedPhotos] = useState(new Set());
    const [savedPhotos, setSavedPhotos] = useState(new Set());
    const [deletedPhotos, setDeletedPhotos] = useState(new Set());
    const [isImporting, setIsImporting] = useState(false);
    const [importProgress, setImportProgress] = useState(null);
    const [sinceDate, setSinceDate] = useState('');
    const [untilDate, setUntilDate] = useState('');
    const [skipDuplicates, setSkipDuplicates] = useState(true);
    const [addToCurrentBatch, setAddToCurrentBatch] = useState(false);
    const [importVideos, setImportVideos] = useState(false);
    const [importRaws, setImportRaws] = useState(false);
    const [pinnedPhoto, setPinnedPhoto] = useState(null);
    const [exportStatus, setExportStatus] = useState({ selected_count: 0, raw_count: 0, missing_count: 0 });
    const [isExportingRaw, setIsExportingRaw] = useState(false);
    const [showDeleteModal, setShowDeleteModal] = useState(false);
    const [isDeleting, setIsDeleting] = useState(false);
    const [sdCleanup, setSdCleanup] = useState(null);
    const [sdSpace, setSdSpace] = useState(null);
    const [showSDCleanupModal, setShowSDCleanupModal] = useState(false);
    const [isCleaningSD, setIsCleaningSD] = useState(false);
    const [showDeletePhotosModal, setShowDeletePhotosModal] = useState(false);
    const [isDeletingPhotos, setIsDeletingPhotos] = useState(false);
    const [carouselFilter, setCarouselFilter] = useState('all');
    const [isMobile, setIsMobile] = useState(matchesMobile);
    // On phones the drawer starts closed so the photo has the full screen.
    const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(matchesMobile);
    const [showThumbnailView, setShowThumbnailView] = useState(false);
    const [isFullscreen, setIsFullscreen] = useState(false);
    const currentPhotoNameRef = useRef(null);
    const touchStartRef = useRef(null);
    const lastTapRef = useRef({ time: 0, x: 0, y: 0 });
    const [importPreview, setImportPreview] = useState(null);
    const [isLoadingPreview, setIsLoadingPreview] = useState(false);
    const [showRenameModal, setShowRenameModal] = useState(false);
    const [isRenaming, setIsRenaming] = useState(false);
    const [showOpenFolder, setShowOpenFolder] = useState(false);
    const [isOpeningFolder, setIsOpeningFolder] = useState(false);
    const [openFolderError, setOpenFolderError] = useState('');
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [photoMetadata, setPhotoMetadata] = useState(null);
    const [newFolderName, setNewFolderName] = useState(() => formatFolderTimestamp(new Date()));
    const [folderNameEdited, setFolderNameEdited] = useState(false);
    const [galleryConfig, setGalleryConfig] = useState({ configured: false, base_url: '' });
    // The albums the gallery has, for the upload modal's dropdown.
    const [galleryAlbums, setGalleryAlbums] = useState([]);
    // Holds the filename being uploaded; a non-null value opens the modal.
    const [galleryUploadPhoto, setGalleryUploadPhoto] = useState(null);
    const [isUploadingToGallery, setIsUploadingToGallery] = useState(false);
    // A video goes up with the frame the viewer was paused on as its poster,
    // and reports its progress as it goes, since a clip can take minutes.
    const [galleryPoster, setGalleryPoster] = useState(null);
    const [galleryProgress, setGalleryProgress] = useState(null);
    // What the backend says about a clip being uploaded (its size, the
    // smaller copies ffmpeg can make, the gallery's limit), null while it is
    // being read, and what the player knows of it in case the backend cannot
    // say.
    const [galleryVideoInfo, setGalleryVideoInfo] = useState(null);
    const [galleryPlayerInfo, setGalleryPlayerInfo] = useState(null);
    const galleryVideoInfoFor = useRef(null);
    const galleryAbortRef = useRef(null);
    // Adjustments the backend has applied, keyed by filename. Photos listed
    // here have a pristine copy in the session's unedited/ folder.
    const [edits, setEdits] = useState({});
    const [editPhoto, setEditPhoto] = useState(null);
    const [isSavingEdit, setIsSavingEdit] = useState(false);
    const [compareOriginal, setCompareOriginal] = useState(false);
    // Editing rewrites a photo in place, so its URL needs a token the browser
    // has not cached yet. Keyed by filename, bumped on every edit and revert.
    const [photoVersions, setPhotoVersions] = useState({});
    // The session's scenes as the backend groups them: runs of photos taken
    // moments apart, such as the frames of one burst, each a list of names in
    // film strip order. Photos in none of them share their moment with no
    // other.
    const [scenes, setScenes] = useState([]);
    // Photos picked as the frames of an animated GIF (g). A separate pick from
    // selecting for save: a burst's frames make a GIF whether or not any of
    // them is a keeper. They play in film strip order, not the order picked.
    const [gifFrames, setGifFrames] = useState(() => new Set());
    const [showGifModal, setShowGifModal] = useState(false);
    // Progress of a running focus check, {checked, total}; null when idle.
    const [blurCheck, setBlurCheck] = useState(null);
    // Aborts the running focus check, if any.
    const blurCheckAbortRef = useRef(null);
    // The review state as of the last render, for the focus check, which
    // finishes long after the click that started it.
    const reviewStateRef = useRef({ directory: '', photos: [], selected: new Set(), saved: new Set() });

    // Set while a folder opened from elsewhere is on screen rather than an
    // imported session. Nothing to do with the camera or its card applies to
    // one, so all of that steps aside.
    const currentFolder = directories.find(dir => dir.folder && dir.name === currentDirectory) || null;
    const isFolder = Boolean(currentFolder);
    const place = isFolder ? 'folder' : 'session';

    useEffect(() => {
        if (currentDirectory) writeLastFolder(isFolder ? currentDirectory : null);
    }, [currentDirectory, isFolder]);

    useEffect(() => {
        reviewStateRef.current = { directory: currentDirectory, photos, selected: selectedPhotos, saved: savedPhotos };
    }, [currentDirectory, photos, selectedPhotos, savedPhotos]);

    // A focus check belongs to the session it was started in, so switching
    // sessions (or closing the app) stops it rather than letting it mark
    // photos in the wrong place.
    useEffect(() => () => {
        if (blurCheckAbortRef.current) blurCheckAbortRef.current.abort();
    }, [currentDirectory]);

    // A photo rewritten on disk keeps its URL, so bump a token to defeat the
    // browser (and thumbnail) cache for that one file.
    const bumpPhotoVersion = useCallback((filename) => {
        setPhotoVersions(prev => ({ ...prev, [filename]: Date.now() }));
    }, []);

    useEffect(() => {
        if (typeof window.matchMedia !== 'function') return;
        const mq = window.matchMedia(MOBILE_MEDIA_QUERY);
        const onChange = (e) => setIsMobile(e.matches);
        if (mq.addEventListener) {
            mq.addEventListener('change', onChange);
            return () => mq.removeEventListener('change', onChange);
        }
        // Safari < 14
        mq.addListener(onChange);
        return () => mq.removeListener(onChange);
    }, []);

    // Keep the destination folder prefill ticking with the current time until
    // the user touches it, so an untouched field always matches the moment
    // Import is clicked.
    useEffect(() => {
        if (folderNameEdited) return;
        const id = setInterval(() => setNewFolderName(formatFolderTimestamp(new Date())), 1000);
        return () => clearInterval(id);
    }, [folderNameEdited]);

    // Switch the visible directory, clearing the previous directory's photo
    // list in the same update. Clearing in an effect is too late: React
    // commits one frame pairing the new directory with the stale filenames,
    // and the carousel/viewer request photos and thumbnails that don't exist
    // under the new directory (logged as ENOENT errors by the backend).
    const switchDirectory = useCallback((dir) => {
        setPhotos([]);
        setCurrentIndex(0);
        setCurrentDirectory(dir);
    }, []);

    const fetchDirectories = useCallback(() => {
        fetch(`${API_URL}/api/directories`)
            .then(res => res.json())
            .then(data => {
                if (data && !data.error) {
                    setDirectories(data);
                    prunePendingSelections(data.map(dir => dir.name));
                    if (data.length > 0 && !currentDirectory) {
                        switchDirectory(pickFirstDirectory(data).name);
                    }
                }
            })
            .catch(err => toast.error("Error fetching directories."));
    }, [currentDirectory, switchDirectory]);

    const fetchExportStatus = useCallback(() => {
        if (!currentDirectory) return;
        fetch(`${API_URL}/api/export-status?directory=${encodeURIComponent(currentDirectory)}`)
            .then(res => res.json())
            .then(data => {
                if (data && !data.error) {
                    setExportStatus(data);
                }
            })
            .catch(err => {
                // Silently fail - directory might not have a selected folder yet
                setExportStatus({ selected_count: 0, raw_count: 0, missing_count: 0 });
            });
    }, [currentDirectory]);

    useEffect(() => {
        fetchDirectories();
    }, [fetchDirectories]);

    // Upload to Gallery only appears once the backend has both
    // GALLERY_BASE_URL and GALLERY_PASSWORD in its environment.
    useEffect(() => {
        const disabled = { configured: false, base_url: '' };
        fetch(`${API_URL}/api/gallery-config`)
            .then(res => res.json())
            .then(data => setGalleryConfig(data && data.configured ? data : disabled))
            .catch(() => setGalleryConfig(disabled));
    }, []);

    // The albums the upload modal offers, read from the gallery through the
    // backend. Asked for again each time the modal opens, so an album created
    // in the gallery mid-session is not invisible here; a gallery that cannot
    // be reached simply leaves the dropdown out rather than blocking an
    // upload that works perfectly well without an album.
    const isGalleryModalOpen = Boolean(galleryUploadPhoto);
    useEffect(() => {
        if (!galleryConfig.configured) return;
        fetch(`${API_URL}/api/gallery-albums`)
            .then(res => res.json())
            .then(data => setGalleryAlbums(Array.isArray(data && data.albums) ? data.albums : []))
            .catch(() => setGalleryAlbums([]));
    }, [galleryConfig.configured, isGalleryModalOpen]);

    const fetchImportPreview = useCallback(async () => {
        if (isFolder) return;
        setIsLoadingPreview(true);
        try {
            const response = await fetch(`${API_URL}/api/import-preview`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    since: sinceDate,
                    until: untilDate,
                    skip_duplicates: skipDuplicates,
                    target_directory: addToCurrentBatch ? currentDirectory : '',
                    import_videos: importVideos,
                    import_raws: importRaws
                })
            });
            const data = await response.json();
            if (response.ok) {
                setImportPreview(data);
            } else {
                setImportPreview(null);
            }
        } catch (err) {
            setImportPreview(null);
        }
        setIsLoadingPreview(false);
    }, [sinceDate, untilDate, skipDuplicates, addToCurrentBatch, currentDirectory, importVideos, importRaws, isFolder]);

    // Detect trash (.Trashes, .Trash-1000) and OS metadata folders
    // (.fseventsd, .Spotlight-V100, ...) left on the SD card by macOS/Linux.
    const fetchSDCleanup = useCallback(() => {
        fetch(`${API_URL}/api/sd-cleanup`)
            .then(res => res.json())
            .then(data => setSdCleanup(data && !data.error ? data : null))
            .catch(() => setSdCleanup(null));
    }, []);

    // How full the connected SD card is. Null whenever there is no card in the
    // reader or its filesystem could not be measured, which hides the meter.
    const fetchSDSpace = useCallback(() => {
        fetch(`${API_URL}/api/sd-space`)
            .then(res => res.json())
            .then(data => setSdSpace(data && data.usb_connected && !data.error ? data : null))
            .catch(() => setSdSpace(null));
    }, []);

    useEffect(() => {
        fetchImportPreview();
        fetchSDCleanup();
        fetchSDSpace();
    }, [fetchImportPreview, fetchSDCleanup, fetchSDSpace]);

    const handleSDCleanup = async () => {
        setIsCleaningSD(true);
        setShowSDCleanupModal(false);
        const toastId = toast.loading("Cleaning up SD card...");
        try {
            const response = await fetch(`${API_URL}/api/sd-cleanup`, { method: 'POST' });
            if (response.ok) {
                const data = await response.json();
                const message = `Freed ${formatBytes(data.freed)} from SD card (${data.deleted} folder(s) removed${data.errors > 0 ? `, ${data.errors} errors` : ''})`;
                toast.update(toastId, { render: message, type: "success", isLoading: false, autoClose: 5000 });
            } else {
                const text = await response.text();
                toast.update(toastId, { render: text.trim() || 'Failed to clean up SD card.', type: "error", isLoading: false, autoClose: 5000 });
            }
        } catch (err) {
            toast.update(toastId, { render: "Failed to clean up SD card.", type: "error", isLoading: false, autoClose: 5000 });
        }
        fetchSDCleanup();
        fetchSDSpace();
        setIsCleaningSD(false);
    };

    const handleImport = async () => {
        setIsImporting(true);
        setImportProgress(null);
        const toastId = toast.loading("Importing from USB...")
        try {
            const response = await fetch(`${API_URL}/api/import`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    since: sinceDate,
                    until: untilDate,
                    skip_duplicates: skipDuplicates,
                    target_directory: addToCurrentBatch ? currentDirectory : '',
                    new_directory_name: addToCurrentBatch ? '' : newFolderName.trim(),
                    import_videos: importVideos,
                    import_raws: importRaws
                })
            });

            // Hard failures (no USB, bad request) return non-200 plain text.
            if (!response.ok) {
                const text = await response.text();
                toast.update(toastId, { render: text.trim() || 'An unknown error occurred.', type: "error", isLoading: false, autoClose: 5000 });
                setIsImporting(false);
                return;
            }

            // Success streams newline-delimited JSON progress events.
            let doneEvent = null;
            let errorEvent = null;

            await readNDJSON(response, (evt) => {
                if (evt.type === 'start') {
                    setImportProgress({ copied: 0, total: evt.total });
                    toast.update(toastId, { render: `Importing 0 / ${evt.total}...`, isLoading: true });
                } else if (evt.type === 'progress') {
                    setImportProgress({ copied: evt.copied, total: evt.total });
                    toast.update(toastId, { render: `Importing ${evt.copied} / ${evt.total}...`, isLoading: true });
                } else if (evt.type === 'done') {
                    doneEvent = evt;
                } else if (evt.type === 'error') {
                    errorEvent = evt;
                }
            });

            if (errorEvent) {
                toast.update(toastId, { render: errorEvent.message || 'Import failed.', type: "error", isLoading: false, autoClose: 5000 });
            } else if (doneEvent) {
                toast.update(toastId, { render: doneEvent.message, type: "success", isLoading: false, autoClose: 5000 });
                if (doneEvent.new_directory && !addToCurrentBatch) {
                    fetchDirectories();
                    switchDirectory(doneEvent.new_directory);
                    // Re-arm the prefill for the next import.
                    setNewFolderName(formatFolderTimestamp(new Date()));
                    setFolderNameEdited(false);
                } else if (addToCurrentBatch) {
                    // Refresh the current directory's photos
                    window.location.reload();
                }
            } else {
                toast.update(toastId, { render: "Import finished.", type: "success", isLoading: false, autoClose: 5000 });
            }
        } catch (err) {
            toast.update(toastId, { render: "Failed to connect to the server for import.", type: "error", isLoading: false, autoClose: 5000 });
        }
        setImportProgress(null);
        setIsImporting(false);
    };

    useEffect(() => {
        if (!currentDirectory) return;
        setPinnedPhoto(null); // Reset pinned photo when directory changes
        setCompareOriginal(false);

        fetch(`${API_URL}/api/edits?directory=${encodeURIComponent(currentDirectory)}`)
            .then(res => res.json())
            .then(data => setEdits(data && !data.error ? data : {}))
            .catch(() => setEdits({})); // Nothing edited yet is the common case

        const photosPromise = fetch(`${API_URL}/api/photos?directory=${encodeURIComponent(currentDirectory)}`)
            .then(res => res.json())
            .catch(() => ({ error: "Error fetching photos." }));
        const savedPromise = fetch(`${API_URL}/api/selected-photos?directory=${encodeURIComponent(currentDirectory)}`)
            .then(res => res.json())
            .catch(() => null); // Silently fall back — directory might not have a selected folder yet

        // Restoring the stash needs both lists: entries that were saved in a
        // previous session or whose file no longer exists must be dropped.
        Promise.all([photosPromise, savedPromise]).then(([photosData, savedData]) => {
            let photoList = [];
            if (photosData.error) {
                toast.error(photosData.error);
            } else {
                photoList = photosData;
            }
            setPhotos(photoList);
            setCurrentIndex(0);

            let saved = new Set();
            if (savedData) {
                if (savedData.error) {
                    toast.error(savedData.error);
                } else {
                    saved = new Set(savedData);
                }
            }
            setSavedPhotos(saved);

            const inDirectory = new Set(photoList);
            const pending = readPendingSelections(currentDirectory);
            const restorable = (names) => names.filter(name => inDirectory.has(name) && !saved.has(name));
            setSelectedPhotos(new Set(restorable(pending.selected)));
            setDeletedPhotos(new Set(restorable(pending.deleted)));
        });

        fetchExportStatus();
    }, [currentDirectory, fetchExportStatus]);

    // Ask which photos belong together once the session's photo list is in,
    // and again whenever it changes: deleting photos from the middle of a run
    // can leave a gap long enough to split it. The list empties as a session
    // is switched, which drops the old session's scenes before the new
    // session's photos can be matched against them, and the cancelled flag
    // keeps a late reply from landing in the wrong session.
    useEffect(() => {
        if (!currentDirectory || photos.length === 0) {
            setScenes(prev => (prev.length === 0 ? prev : []));
            return;
        }
        let cancelled = false;
        fetch(`${API_URL}/api/scenes?directory=${encodeURIComponent(currentDirectory)}`)
            .then(res => res.json())
            .then(data => {
                if (!cancelled) setScenes(Array.isArray(data && data.scenes) ? data.scenes : []);
            })
            .catch(() => {
                // Without scenes the film strip simply shows no brackets
                if (!cancelled) setScenes([]);
            });
        return () => { cancelled = true; };
    }, [currentDirectory, photos]);

    // Stash unsaved review state whenever it changes. Skipped until the
    // directory's photos have loaded so the pre-restore empty sets can't
    // overwrite a stash that hasn't been read back yet.
    useEffect(() => {
        if (!currentDirectory || photos.length === 0) return;
        writePendingSelections(currentDirectory, selectedPhotos, deletedPhotos);
    }, [currentDirectory, photos, selectedPhotos, deletedPhotos]);

    const handleSelection = useCallback((photoName, select) => {
        if (savedPhotos.has(photoName)) {
            return; // Cannot change selection for saved photos
        }
        setSelectedPhotos(prevSelected => {
            const newSelected = new Set(prevSelected);
            if (select) {
                newSelected.add(photoName);
                // Remove from deleted if it was marked for deletion
                setDeletedPhotos(prevDeleted => {
                    const newDeleted = new Set(prevDeleted);
                    newDeleted.delete(photoName);
                    return newDeleted;
                });
            } else {
                newSelected.delete(photoName);
            }
            return newSelected;
        });
    }, [savedPhotos]);

    const handleDeletion = useCallback((photoName, markForDeletion) => {
        if (savedPhotos.has(photoName)) {
            return; // Cannot mark saved photos for deletion
        }
        setDeletedPhotos(prevDeleted => {
            const newDeleted = new Set(prevDeleted);
            if (markForDeletion) {
                newDeleted.add(photoName);
                // Remove from selected if it was selected
                setSelectedPhotos(prevSelected => {
                    const newSelected = new Set(prevSelected);
                    newSelected.delete(photoName);
                    return newSelected;
                });
            } else {
                newDeleted.delete(photoName);
            }
            return newDeleted;
        });
    }, [savedPhotos]);

    const sceneOf = React.useMemo(() => buildSceneIndex(scenes, photos), [scenes, photos]);

    // Once the keeper of a scene is chosen, mark the rest of it for deletion:
    // the same mark the d key sets, so nothing leaves the disk until Delete
    // from Disk. Photos already selected or saved are choices of their own and
    // stay as they are. With the rest already marked it takes the marks back
    // off instead, the way d does for one photo.
    const toggleSceneOthers = useCallback((photoName) => {
        const scene = sceneOf.get(photoName);
        if (!scene || !(selectedPhotos.has(photoName) || savedPhotos.has(photoName))) return;
        const others = othersInScene(scene, photoName, selectedPhotos, savedPhotos);
        if (others.length === 0) return;
        const unmark = others.every(name => deletedPhotos.has(name));
        setDeletedPhotos(prev => {
            const next = new Set(prev);
            others.forEach(name => (unmark ? next.delete(name) : next.add(name)));
            return next;
        });
    }, [sceneOf, selectedPhotos, savedPhotos, deletedPhotos]);

    // Shift+D: nothing in this scene is worth keeping, so mark all of it for
    // deletion. Selected and saved photos are left alone, as o leaves them.
    // With the whole scene already marked it takes the marks back off. A photo
    // in no scene is a scene of one, so D then does what d does.
    const toggleWholeScene = useCallback((photoName) => {
        const scene = sceneOf.get(photoName);
        if (!scene) {
            handleDeletion(photoName, !deletedPhotos.has(photoName));
            return;
        }
        const members = unchosenInScene(scene, selectedPhotos, savedPhotos);
        if (members.length === 0) return;
        const unmark = members.every(name => deletedPhotos.has(name));
        setDeletedPhotos(prev => {
            const next = new Set(prev);
            members.forEach(name => (unmark ? next.delete(name) : next.add(name)));
            return next;
        });
    }, [sceneOf, selectedPhotos, savedPhotos, deletedPhotos, handleDeletion]);

    // Add the photo to the GIF's frames, or take it out. Videos can't be frames.
    const toggleGifFrame = useCallback((photoName) => {
        if (!photoName || isVideo(photoName)) return;
        setGifFrames(prev => {
            const next = new Set(prev);
            if (next.has(photoName)) next.delete(photoName); else next.add(photoName);
            return next;
        });
    }, []);

    // Shift+G: a whole burst at once. Adds every photo in the scene, or takes
    // them all out again when they are all in already; outside a scene it is g.
    const toggleSceneGif = useCallback((photoName) => {
        const scene = sceneOf.get(photoName);
        if (!scene) {
            toggleGifFrame(photoName);
            return;
        }
        const members = scene.members.filter(name => !isVideo(name));
        setGifFrames(prev => {
            const next = new Set(prev);
            if (members.every(name => next.has(name))) {
                members.forEach(name => next.delete(name));
            } else {
                members.forEach(name => next.add(name));
            }
            return next;
        });
    }, [sceneOf, toggleGifFrame]);

    const removeGifFrame = useCallback((photoName) => {
        setGifFrames(prev => {
            const next = new Set(prev);
            next.delete(photoName);
            return next;
        });
    }, []);

    const handleSave = () => {
        const toastId = toast.loading("Saving...")
        const allFilesToSave = Array.from(new Set([...selectedPhotos, ...savedPhotos]));

        fetch(`${API_URL}/api/save`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                directory: currentDirectory,
                selected_files: allFilesToSave,
            }),
        })
            .then(res => res.json())
            .then(data => {
                if (data.error) {
                    toast.update(toastId, { render: data.error, type: "error", isLoading: false, autoClose: 5000 });
                } else {
                    // Not saved: an opened folder's selected/ has a file of its own by that name
                    const kept = new Set(data.kept || []);
                    toast.update(toastId, { render: data.message, type: kept.size > 0 ? "warning" : "success", isLoading: false, autoClose: kept.size > 0 ? 8000 : 5000 });
                    // Move selected to saved, leaving only those selected
                    setSavedPhotos(new Set(allFilesToSave.filter(name => !kept.has(name))));
                    setSelectedPhotos(kept);
                    fetchExportStatus(); // Update export status after save
                    fetchDirectories(); // Selector counts moved with the save
                }
            })
            .catch(err => {
                toast.update(toastId, { render: "An error occurred while saving.", type: "error", isLoading: false, autoClose: 5000 });
            });
    };

    const handleExportRaw = async () => {
        setIsExportingRaw(true);
        const toastId = toast.loading("Exporting raw files...");
        try {
            const response = await fetch(`${API_URL}/api/export-raw`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ directory: currentDirectory })
            });
            const data = await response.json();
            if (response.ok) {
                const message = `Exported ${data.copied} raw files (${data.skipped} already existed, ${data.not_found} not found)`;
                toast.update(toastId, { render: message, type: "success", isLoading: false, autoClose: 5000 });
                fetchExportStatus(); // Update export status after export
            } else {
                toast.update(toastId, { render: data.error || 'An unknown error occurred.', type: "error", isLoading: false, autoClose: 5000 });
            }
        } catch (err) {
            toast.update(toastId, { render: "Failed to export raw files.", type: "error", isLoading: false, autoClose: 5000 });
        }
        setIsExportingRaw(false);
    };

    const handleDeleteImported = async () => {
        setIsDeleting(true);
        setShowDeleteModal(false);
        const toastId = toast.loading("Deleting imported images from USB...");
        try {
            const response = await fetch(`${API_URL}/api/delete-imported`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                }
            });
            const data = await response.json();
            if (response.ok) {
                const message = `Deleted ${data.deleted} imported files${data.deleted_raw ? ` and ${data.deleted_raw} RAW files` : ''} from USB${data.errors > 0 ? ` (${data.errors} errors)` : ''}`;
                toast.update(toastId, { render: message, type: "success", isLoading: false, autoClose: 5000 });
            } else {
                toast.update(toastId, { render: data.error || 'An unknown error occurred.', type: "error", isLoading: false, autoClose: 5000 });
            }
        } catch (err) {
            toast.update(toastId, { render: "Failed to delete imported images.", type: "error", isLoading: false, autoClose: 5000 });
        }
        // The card just lost the imported files, so the meter is stale.
        fetchSDSpace();
        setIsDeleting(false);
    };

    const handleDeletePhotos = async () => {
        setIsDeletingPhotos(true);
        setShowDeletePhotosModal(false);
        const toastId = toast.loading("Deleting photos from hard drive...");
        try {
            const filesToDelete = Array.from(deletedPhotos);
            const response = await fetch(`${API_URL}/api/delete-photos`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    directory: currentDirectory,
                    files: filesToDelete
                })
            });
            const data = await response.json();
            if (response.ok) {
                const removedNote = data.directory_removed ? `, and removed the now empty folder "${currentDirectory}"` : '';
                const message = `Deleted ${data.deleted} photos from hard drive${data.errors > 0 ? ` (${data.errors} errors)` : ''}${removedNote}`;
                toast.update(toastId, { render: message, type: "success", isLoading: false, autoClose: 5000 });
                if (data.directory_removed) {
                    // Nothing left to review here: move on to the next session.
                    const removed = currentDirectory;
                    setEdits({});
                    setSelectedPhotos(new Set());
                    setDeletedPhotos(new Set());
                    setDirectories(prev => prev.filter(dir => dir.name !== removed));
                    switchDirectory('');
                    fetch(`${API_URL}/api/directories`)
                        .then(res => res.json())
                        .then(dirs => {
                            if (dirs && !dirs.error) {
                                setDirectories(dirs);
                                prunePendingSelections(dirs.map(dir => dir.name));
                                if (dirs.length > 0) switchDirectory(dirs[0].name);
                            }
                        })
                        .catch(() => toast.error("Error fetching directories."));
                    setIsDeletingPhotos(false);
                    return;
                }
                // Refresh photos list
                fetch(`${API_URL}/api/photos?directory=${encodeURIComponent(currentDirectory)}`)
                    .then(res => res.json())
                    .then(data => {
                        if (data.error) {
                            toast.error(data.error);
                            setPhotos([]);
                        } else {
                            setPhotos(data);
                            setCurrentIndex(0);
                        }
                    })
                    .catch(err => toast.error("Error refreshing photos."));
                // Deleted photos take their backed-up originals with them
                setEdits(prev => {
                    const next = { ...prev };
                    filesToDelete.forEach(name => delete next[name]);
                    return next;
                });
                // Clear deleted photos set
                setDeletedPhotos(new Set());
                fetchDirectories(); // Selector counts shrank with the deletion
            } else {
                toast.update(toastId, { render: data.error || 'An unknown error occurred.', type: "error", isLoading: false, autoClose: 5000 });
            }
        } catch (err) {
            toast.update(toastId, { render: "Failed to delete photos.", type: "error", isLoading: false, autoClose: 5000 });
        }
        setIsDeletingPhotos(false);
    };

    // Ask the backend which photos have nothing in focus and mark those for
    // deletion: the same mark the d key sets, so nothing leaves the disk until
    // the user has looked through them and pressed Delete from Disk. Only
    // photos still awaiting a verdict are checked, and the view switches to
    // the deletion review once the results are in. Review carries on while
    // it runs, and a photo selected in the meantime is kept.
    const handleFindBlurry = async () => {
        const directory = currentDirectory;
        const candidates = photos.filter(name => !isVideo(name) && !selectedPhotos.has(name) && !savedPhotos.has(name) && !deletedPhotos.has(name));
        if (candidates.length === 0) {
            toast.info("Every photo here is already selected, saved or marked for deletion.");
            return;
        }
        const controller = new AbortController();
        blurCheckAbortRef.current = controller;
        setBlurCheck({ checked: 0, total: candidates.length });
        const toastId = toast.loading(`Checking focus 0 / ${candidates.length}...`);
        try {
            const response = await fetch(`${API_URL}/api/detect-blur`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ directory, files: candidates }),
                signal: controller.signal,
            });
            if (!response.ok) {
                const text = await response.text();
                toast.update(toastId, { render: text.trim() || 'Failed to check focus.', type: "error", isLoading: false, autoClose: 5000 });
                return;
            }

            let doneEvent = null;
            await readNDJSON(response, (evt) => {
                if (evt.type === 'progress') {
                    setBlurCheck({ checked: evt.checked, total: evt.total });
                    toast.update(toastId, { render: `Checking focus ${evt.checked} / ${evt.total}...`, isLoading: true });
                } else if (evt.type === 'done') {
                    doneEvent = evt;
                }
            });

            const live = reviewStateRef.current;
            if (!doneEvent || live.directory !== directory) {
                toast.update(toastId, { render: "The focus check stopped before it finished.", type: "error", isLoading: false, autoClose: 5000 });
                return;
            }
            // Skip anything selected, or deleted from disk, while the check ran.
            const stillHere = new Set(live.photos);
            const blurry = (doneEvent.blurry || []).filter(name => stillHere.has(name) && !live.selected.has(name) && !live.saved.has(name));
            const failed = doneEvent.failed || [];
            const unreadable = failed.length > 0 ? ` ${failed.length} could not be read and ${failed.length === 1 ? 'was' : 'were'} left alone.` : '';
            if (blurry.length === 0) {
                toast.update(toastId, { render: `No blurry photos among the ${doneEvent.checked} checked.${unreadable}`, type: "success", isLoading: false, autoClose: 5000 });
                return;
            }
            setDeletedPhotos(prev => {
                const next = new Set(prev);
                blurry.forEach(name => next.add(name));
                return next;
            });
            setCarouselFilter('deleted');
            toast.update(toastId, {
                render: `Marked ${blurry.length} blurry photo${blurry.length === 1 ? '' : 's'} for deletion. Press d on any worth keeping, then Delete from Disk.${unreadable}`,
                type: "success", isLoading: false, autoClose: 10000
            });
        } catch (err) {
            if (err.name === 'AbortError') {
                toast.update(toastId, { render: "Focus check cancelled.", type: "info", isLoading: false, autoClose: 3000 });
            } else {
                toast.update(toastId, { render: "Failed to check focus.", type: "error", isLoading: false, autoClose: 5000 });
            }
        } finally {
            if (blurCheckAbortRef.current === controller) {
                blurCheckAbortRef.current = null;
                setBlurCheck(null);
            }
        }
    };

    const handleRenameDirectory = async (newName) => {
        newName = newName.trim();
        if (!newName || newName === currentDirectory) {
            setShowRenameModal(false);
            return;
        }
        setIsRenaming(true);
        const toastId = toast.loading("Renaming folder...");
        try {
            const response = await fetch(`${API_URL}/api/rename-directory`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    directory: currentDirectory,
                    new_name: newName
                })
            });
            if (response.ok) {
                const data = await response.json();
                toast.update(toastId, { render: data.message, type: "success", isLoading: false, autoClose: 5000 });
                setShowRenameModal(false);
                // Carry the stashed unsaved selections over to the new name
                // before switching, or the reload would restore an empty stash.
                movePendingSelections(currentDirectory, data.new_directory);
                // Swap the name in place so the selector stays consistent, then
                // re-fetch the list to restore server-side ordering.
                setDirectories(prev => prev.map(dir => (dir.name === currentDirectory ? { ...dir, name: data.new_directory } : dir)));
                switchDirectory(data.new_directory);
                fetchDirectories();
            } else {
                const text = await response.text();
                toast.update(toastId, { render: text.trim() || 'Failed to rename folder.', type: "error", isLoading: false, autoClose: 5000 });
            }
        } catch (err) {
            toast.update(toastId, { render: "Failed to rename folder.", type: "error", isLoading: false, autoClose: 5000 });
        }
        setIsRenaming(false);
    };

    // Point the app at a folder anywhere on the machine. The reply carries the
    // directory list with the folder in it, so both change in one update.
    const handleOpenFolder = async (path) => {
        setIsOpeningFolder(true);
        setOpenFolderError('');
        try {
            const response = await fetch(`${API_URL}/api/open-folder`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ path })
            });
            const data = await response.json();
            if (response.ok) {
                setDirectories(data.directories);
                if (data.directory !== currentDirectory) switchDirectory(data.directory);
                setCarouselFilter('all');
                setShowOpenFolder(false);
            } else {
                setOpenFolderError(data.error || 'Failed to open the folder.');
            }
        } catch (err) {
            setOpenFolderError('Failed to open the folder.');
        }
        setIsOpeningFolder(false);
    };

    // Take the folder off the list. Nothing in it changes on disk; only marks
    // not yet saved are forgotten.
    const handleCloseFolder = async () => {
        try {
            const response = await fetch(`${API_URL}/api/close-folder`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ directory: currentDirectory })
            });
            const data = await response.json();
            if (!response.ok) {
                toast.error(data.error || 'Failed to close the folder.');
                return;
            }
            writeLastFolder(null);
            prunePendingSelections(data.directories.map(dir => dir.name));
            setEdits({});
            setSelectedPhotos(new Set());
            setSavedPhotos(new Set());
            setDeletedPhotos(new Set());
            setDirectories(data.directories);
            switchDirectory(data.directories.length > 0 ? data.directories[0].name : '');
        } catch (err) {
            toast.error('Failed to close the folder.');
        }
    };

    // Photos come and go in an opened folder without the app's doing, so read
    // it again, staying on the photo on screen and keeping the marks on what is
    // still there.
    const handleRefreshFolder = async () => {
        const directory = currentDirectory;
        const query = `directory=${encodeURIComponent(directory)}`;
        setIsRefreshing(true);
        try {
            const [photoList, savedList, editList] = await Promise.all(
                ['photos', 'selected-photos', 'edits'].map(name => fetch(`${API_URL}/api/${name}?${query}`).then(res => res.json())));
            if (reviewStateRef.current.directory === directory) {
                const saved = new Set(savedList);
                const here = new Set(photoList);
                const keep = prev => new Set(Array.from(prev).filter(name => here.has(name) && !saved.has(name)));
                const now = Date.now();
                setSavedPhotos(saved);
                setSelectedPhotos(keep);
                setDeletedPhotos(keep);
                setEdits(editList);
                // A photo may have been rewritten under the same name
                setPhotoVersions(Object.fromEntries(photoList.map(name => [name, now])));
                setPhotos(photoList);
                if (carouselFilter === 'all') setCurrentIndex(Math.max(0, photoList.indexOf(currentPhotoNameRef.current)));
            }
        } catch (err) {
            toast.error('Could not read the folder.');
        }
        fetchExportStatus(); // raw files may have been added beside the photos
        fetchDirectories();
        setIsRefreshing(false);
    };

    // Open the upload form for a photo or video. A video's poster is grabbed
    // now, from the player on screen, so the frame the user paused on is the
    // one the gallery shows.
    const openGalleryUpload = (filename) => {
        const video = isVideo(filename);
        const player = video ? findViewerVideo(filename) : null;
        setGalleryPoster(video ? captureVideoFrame(player) : null);
        setGalleryPlayerInfo(player && player.readyState >= 1 && player.videoWidth
            ? { width: player.videoWidth, height: player.videoHeight, duration: player.duration }
            : null);
        setGalleryProgress(null);
        setGalleryVideoInfo(null);
        galleryVideoInfoFor.current = video ? filename : null;
        setGalleryUploadPhoto(filename);
        if (!video) return;
        const params = new URLSearchParams({ directory: currentDirectory, filename });
        fetch(`${API_URL}/api/video-info?${params}`)
            .then(res => res.json())
            .catch(() => ({}))
            .then(data => {
                // A slow answer for a clip the form has moved on from is dropped.
                if (galleryVideoInfoFor.current === filename) setGalleryVideoInfo(data || {});
            });
    };

    const cancelGalleryUpload = () => {
        if (galleryAbortRef.current) galleryAbortRef.current.abort();
    };

    // Post one selected photo or video to the gallery. The backend holds the
    // gallery password and does the actual upload, so only the file's identity
    // and what was typed into the modal are sent from here. The modal stays
    // open on failure so a rejected upload can be retried without retyping.
    const handleGalleryUpload = async ({ title, tags, album, resolution }) => {
        const filename = galleryUploadPhoto;
        if (!filename) return;
        const video = isVideo(filename);
        setIsUploadingToGallery(true);
        const toastId = toast.loading(`Uploading ${filename} to gallery...`);
        const succeeded = (url) => {
            const message = url
                ? <span>Uploaded {filename} — <a href={url} target="_blank" rel="noreferrer">view in gallery</a></span>
                : `Uploaded ${filename} to the gallery`;
            toast.update(toastId, { render: message, type: "success", isLoading: false, autoClose: 8000 });
            setGalleryUploadPhoto(null);
        };
        const failed = (message, autoClose = 8000) => {
            toast.update(toastId, { render: message || 'Failed to upload to the gallery.', type: "error", isLoading: false, autoClose });
        };

        const body = { directory: currentDirectory, filename, title, tags, album };
        if (video && galleryPoster) body.poster = galleryPoster.dataUrl;
        if (video && resolution) body.resolution = resolution;
        const controller = video ? new AbortController() : null;
        galleryAbortRef.current = controller;
        try {
            const response = await fetch(`${API_URL}/api/gallery-upload`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    // A video's upload streams its progress back as it goes.
                    ...(video ? { Accept: 'application/x-ndjson' } : {}),
                },
                body: JSON.stringify(body),
                ...(controller ? { signal: controller.signal } : {}),
            });
            const contentType = (response.headers && response.headers.get && response.headers.get('Content-Type')) || '';
            if (video && response.ok && contentType.includes('ndjson')) {
                let outcome = null;
                await readNDJSON(response, (evt) => {
                    if (evt.type === 'transcoding') {
                        setGalleryProgress({ phase: 'transcoding', size: evt.size, done: evt.done, duration: evt.duration });
                        const percent = evt.duration ? Math.round((evt.done / evt.duration) * 100) : 0;
                        toast.update(toastId, { render: `Making a ${evt.size} copy of ${filename}... ${percent}%` });
                    } else if (evt.type === 'start') {
                        setGalleryProgress({ sent: 0, total: evt.total, phase: 'sending' });
                    } else if (evt.type === 'progress') {
                        setGalleryProgress({ sent: evt.sent, total: evt.total, phase: 'sending' });
                        const percent = evt.total ? Math.round((evt.sent / evt.total) * 100) : 0;
                        toast.update(toastId, { render: `Uploading ${filename} to gallery... ${percent}%` });
                    } else if (evt.type === 'processing') {
                        setGalleryProgress(prev => ({ ...(prev || {}), phase: 'processing' }));
                        toast.update(toastId, { render: `Uploaded ${filename}, the gallery is storing it...` });
                    } else if (evt.type === 'done' || evt.type === 'error') {
                        outcome = evt;
                    }
                });
                if (outcome && outcome.type === 'done') {
                    succeeded(outcome.url);
                } else {
                    failed(outcome && outcome.error);
                }
            } else {
                const data = await response.json().catch(() => ({}));
                if (response.ok) {
                    succeeded(data.url);
                } else {
                    failed(data.error);
                }
            }
        } catch (err) {
            if (controller && controller.signal.aborted) {
                failed(`Stopped uploading ${filename}.`, 5000);
            } else {
                failed("Failed to upload to the gallery.", 5000);
            }
        }
        galleryAbortRef.current = null;
        setGalleryProgress(null);
        setIsUploadingToGallery(false);
    };

    // An edit never reaches a file an opened folder came with in selected/, so
    // the photo may no longer be the one saved there, or be it again once
    // restored. Ask, and say so if the copy was left behind.
    const recheckSaved = async (filename) => {
        if (!isFolder) return;
        const directory = currentDirectory;
        try {
            const response = await fetch(`${API_URL}/api/selected-photos?directory=${encodeURIComponent(directory)}`);
            const saved = new Set(await response.json());
            const review = reviewStateRef.current;
            if (!response.ok || review.directory !== directory) return;
            setSavedPhotos(saved);
            setSelectedPhotos(prev => new Set(Array.from(prev).filter(name => !saved.has(name))));
            setDeletedPhotos(prev => new Set(Array.from(prev).filter(name => !saved.has(name))));
            if (review.saved.has(filename) && !saved.has(filename)) {
                toast.warning(`The copy of ${filename} in selected/ was there before, so it was left as it is, without this change.`, { autoClose: 8000 });
            }
        } catch (err) {
            console.error('Failed to recheck saved photos:', err);
        }
    };

    // Apply the editor's flip, crop, tone, sky-balance and mask adjustments to the photo. The
    // backend renders from the pristine original every time, so re-editing
    // never compounds: whatever the sliders say is what the photo becomes.
    const handleApplyEdit = async ({ flip, crop, temperature, tint, exposure, black, highlights, shadows, sky, horizon, masks }) => {
        const filename = editPhoto;
        if (!filename) return;
        setIsSavingEdit(true);
        const toastId = toast.loading(`Editing ${filename}...`);
        try {
            const response = await fetch(`${API_URL}/api/edit-photo`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    directory: currentDirectory, photo: filename,
                    flip: Boolean(flip), crop, temperature, tint, exposure, black, highlights, shadows, sky, horizon,
                    masks: masks || []
                })
            });
            const data = await response.json().catch(() => ({}));
            if (response.ok) {
                const reverted = data.status === 'reverted';
                setEdits(prev => {
                    const next = { ...prev };
                    if (reverted) {
                        delete next[filename];
                    } else {
                        next[filename] = data.edit || {};
                    }
                    return next;
                });
                bumpPhotoVersion(filename);
                recheckSaved(filename);
                if (reverted) setCompareOriginal(false);
                toast.update(toastId, {
                    render: reverted ? `Restored ${filename}` : `Edited ${filename}`,
                    type: "success", isLoading: false, autoClose: 4000
                });
                setEditPhoto(null);
            } else {
                toast.update(toastId, { render: data.error || 'Failed to edit the photo.', type: "error", isLoading: false, autoClose: 6000 });
            }
        } catch (err) {
            toast.update(toastId, { render: "Failed to edit the photo.", type: "error", isLoading: false, autoClose: 5000 });
        }
        setIsSavingEdit(false);
    };

    // Put the backed-up original back in place and forget the adjustments.
    const handleRevertEdit = async (photoName) => {
        const filename = photoName || editPhoto;
        if (!filename) return;
        setIsSavingEdit(true);
        const toastId = toast.loading(`Restoring ${filename}...`);
        try {
            const response = await fetch(`${API_URL}/api/revert-photo`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ directory: currentDirectory, photo: filename })
            });
            const data = await response.json().catch(() => ({}));
            if (response.ok) {
                setEdits(prev => {
                    const next = { ...prev };
                    delete next[filename];
                    return next;
                });
                bumpPhotoVersion(filename);
                recheckSaved(filename);
                setCompareOriginal(false);
                toast.update(toastId, { render: `Restored ${filename}`, type: "success", isLoading: false, autoClose: 4000 });
                setEditPhoto(null);
            } else {
                toast.update(toastId, { render: data.error || 'Failed to restore the original.', type: "error", isLoading: false, autoClose: 6000 });
            }
        } catch (err) {
            toast.update(toastId, { render: "Failed to restore the original.", type: "error", isLoading: false, autoClose: 5000 });
        }
        setIsSavingEdit(false);
    };

    // Filter photos based on carousel filter mode
    const filteredPhotos = React.useMemo(() => {
        if (carouselFilter === 'selected') {
            return photos.filter(photo => selectedPhotos.has(photo) || savedPhotos.has(photo));
        } else if (carouselFilter === 'deleted') {
            return photos.filter(photo => deletedPhotos.has(photo));
        } else if (carouselFilter === 'gif') {
            return photos.filter(photo => gifFrames.has(photo));
        }
        return photos;
    }, [photos, carouselFilter, selectedPhotos, savedPhotos, deletedPhotos, gifFrames]);

    // The GIF's frames in film strip order, which is capture order, and each
    // one's place in it for the badge on its thumbnail. Built from the photo
    // list, so a frame deleted from disk drops out by itself.
    const gifOrder = React.useMemo(() => photos.filter(photo => gifFrames.has(photo)), [photos, gifFrames]);
    const gifIndex = React.useMemo(() => new Map(gifOrder.map((name, i) => [name, i + 1])), [gifOrder]);

    // Calculate counts for each filter option
    const filterCounts = React.useMemo(() => {
        const selectedCount = photos.filter(photo => selectedPhotos.has(photo) || savedPhotos.has(photo)).length;
        const deletedCount = photos.filter(photo => deletedPhotos.has(photo)).length;
        return {
            all: photos.length,
            selected: selectedCount,
            deleted: deletedCount,
            gif: photos.filter(photo => gifFrames.has(photo)).length,
        };
    }, [photos, selectedPhotos, savedPhotos, deletedPhotos, gifFrames]);

    // Share of the SD card in use, for the sidebar capacity meter.
    const sdUsedPercent = sdSpace && sdSpace.total_bytes > 0
        ? Math.min(100, Math.round((sdSpace.used_bytes / sdSpace.total_bytes) * 100))
        : 0;

    // Track current photo name
    useEffect(() => {
        if (filteredPhotos.length > 0 && currentIndex < filteredPhotos.length) {
            currentPhotoNameRef.current = filteredPhotos[currentIndex];
        }
    }, [currentIndex, filteredPhotos]);

    // Update currentIndex when filter changes
    useEffect(() => {
        if (filteredPhotos.length === 0) {
            setCurrentIndex(0);
            return;
        }
        const currentPhotoName = currentPhotoNameRef.current;
        if (currentPhotoName && filteredPhotos.includes(currentPhotoName)) {
            // Photo still in filtered list, find its new index
            const newIndex = filteredPhotos.findIndex(photo => photo === currentPhotoName);
            if (newIndex >= 0) {
                setCurrentIndex(newIndex);
            } else {
                setCurrentIndex(0);
            }
        } else {
            // Current photo not in filtered list, go to first photo
            setCurrentIndex(0);
        }
    }, [carouselFilter, filteredPhotos]); // Run when filter or filtered photos change

    // Ensure currentIndex is valid when filteredPhotos changes (e.g., when selections change)
    useEffect(() => {
        if (filteredPhotos.length === 0) {
            setCurrentIndex(0);
            return;
        }
        const currentPhotoName = currentPhotoNameRef.current;
        if (currentPhotoName && filteredPhotos.includes(currentPhotoName)) {
            // Current photo still in filtered list, ensure index is correct
            const correctIndex = filteredPhotos.findIndex(photo => photo === currentPhotoName);
            if (correctIndex >= 0) {
                setCurrentIndex(correctIndex);
            }
        } else if (currentIndex >= filteredPhotos.length) {
            // Index out of bounds, reset to 0
            setCurrentIndex(0);
        }
    }, [filteredPhotos, currentIndex]); // Include currentIndex to check bounds

    const navigate = useCallback((direction) => {
        if (filteredPhotos.length === 0) return;
        const newIndex = (currentIndex + direction + filteredPhotos.length) % filteredPhotos.length;
        setCurrentIndex(newIndex);
    }, [currentIndex, filteredPhotos.length]);

    // The editor takes over the main column, so opening it from fullscreen
    // drops back to the normal layout first rather than editing underneath.
    const openEditor = useCallback((photoName) => {
        setIsFullscreen(false);
        setEditPhoto(photoName);
    }, []);

    // The sidebar stays usable while editing; switching session takes the
    // editor with it, since the photo it was editing belongs to the old one.
    useEffect(() => {
        setEditPhoto(null);
        setGifFrames(new Set());
        setShowGifModal(false);
    }, [currentDirectory]);

    useEffect(() => {
        const handleKeyDown = (e) => {
            // Ignore shortcuts while typing in a form field (e.g. the rename input)
            const tag = e.target.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
            // The editor owns the keyboard while it is open (it handles Escape)
            if (editPhoto) return;
            // ...and so does the GIF maker (it handles Escape).
            if (showGifModal) return;
            // ...and the folder picker, whose clicks can leave the focus here.
            if (showOpenFolder) return;
            if (filteredPhotos.length === 0) return;
            const currentPhotoName = filteredPhotos[currentIndex];

            if (e.key === 's') {
                handleSelection(currentPhotoName, true);
            } else if (e.key === 'x') {
                handleSelection(currentPhotoName, false);
            } else if (e.key === 'D' || (e.key === 'd' && e.shiftKey)) {
                toggleWholeScene(currentPhotoName);
            } else if (e.key === 'd') {
                handleDeletion(currentPhotoName, !deletedPhotos.has(currentPhotoName));
            } else if (e.key === 'o') {
                toggleSceneOthers(currentPhotoName);
            } else if (e.key === 'G' || (e.key === 'g' && e.shiftKey)) {
                toggleSceneGif(currentPhotoName);
            } else if (e.key === 'g') {
                toggleGifFrame(currentPhotoName);
            } else if (e.key === 'h') {
                if (isFullscreen) return; // Pin-to-compare disabled in fullscreen
                setCompareOriginal(false);
                if (pinnedPhoto === currentPhotoName) {
                    setPinnedPhoto(null); // Unpin if it's the same photo
                } else {
                    setPinnedPhoto(currentPhotoName);
                }
            } else if (e.key === 'e') {
                if (isEditableImage(currentPhotoName)) {
                    openEditor(currentPhotoName);
                }
            } else if (e.key === 'c') {
                if (edits[currentPhotoName]) {
                    setPinnedPhoto(null);
                    setCompareOriginal(prev => !prev);
                }
            } else if (e.key === 'f') {
                setIsFullscreen(prev => {
                    const next = !prev;
                    if (next) setPinnedPhoto(null);
                    return next;
                });
            } else if (e.key === 'ArrowRight' || e.key === 'k') {
                navigate(1);
            } else if (e.key === 'ArrowLeft' || e.key === 'j') {
                navigate(-1);
            } else if (e.key === 'Escape') {
                if (isFullscreen) {
                    setIsFullscreen(false);
                } else if (compareOriginal) {
                    setCompareOriginal(false);
                } else {
                    setPinnedPhoto(null);
                }
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => {
            window.removeEventListener('keydown', handleKeyDown);
        };
    }, [currentIndex, filteredPhotos, handleSelection, handleDeletion, toggleSceneOthers, toggleWholeScene, toggleGifFrame, toggleSceneGif, navigate, pinnedPhoto, deletedPhotos, isFullscreen, editPhoto, showGifModal, showOpenFolder, edits, compareOriginal, openEditor]);

    const currentPhotoName = filteredPhotos.length > 0 && currentIndex < filteredPhotos.length
        ? filteredPhotos[currentIndex]
        : null;
    const isSelected = currentPhotoName ? selectedPhotos.has(currentPhotoName) : false;
    const isSaved = currentPhotoName ? savedPhotos.has(currentPhotoName) : false;
    const isDeleted = currentPhotoName ? deletedPhotos.has(currentPhotoName) : false;
    const currentEdit = currentPhotoName ? edits[currentPhotoName] : null;
    const isEdited = Boolean(currentEdit);
    const canEditCurrent = Boolean(currentPhotoName) && isEditableImage(currentPhotoName);
    const isPinnedSelected = pinnedPhoto ? selectedPhotos.has(pinnedPhoto) : false;
    const isPinnedSaved = pinnedPhoto ? savedPhotos.has(pinnedPhoto) : false;
    const isPinnedDeleted = pinnedPhoto ? deletedPhotos.has(pinnedPhoto) : false;
    // A photo counts as selected for upload whether the mark is still unsaved
    // or already written to the selected/ folder on disk.
    const canUploadToGallery = Boolean(galleryConfig.configured && currentPhotoName && (isSelected || isSaved));

    // The scene the photo on screen belongs to, if it shares one, and what
    // the scene button would do from here. The button only appears once the
    // photo is chosen, selected or saved, since that choice is what makes the
    // rest of the scene expendable.
    const currentScene = currentPhotoName ? sceneOf.get(currentPhotoName) || null : null;
    const canMarkSceneOthers = Boolean(currentScene) && (isSelected || isSaved);
    const sceneOthers = othersInScene(currentScene, currentPhotoName, selectedPhotos, savedPhotos);
    const sceneOthersMarked = sceneOthers.length > 0 && sceneOthers.every(name => deletedPhotos.has(name));
    const sceneKeptCount = currentScene ? currentScene.members.length - 1 - sceneOthers.length : 0;
    const sceneOthersLabel = `${sceneOthers.length} Other${sceneOthers.length === 1 ? '' : 's'}`;
    const sceneOthersTitle = sceneOthers.length === 0
        ? 'Every other photo in this scene is selected or saved, so there is nothing to mark'
        : sceneOthersMarked
            ? `Take the deletion mark off the other ${sceneOthers.length} photo${sceneOthers.length === 1 ? '' : 's'} in this scene (o)`
            : `Mark the other ${sceneOthers.length} photo${sceneOthers.length === 1 ? '' : 's'} in this scene for deletion (o)${sceneKeptCount > 0 ? `. ${sceneKeptCount} more selected photo${sceneKeptCount === 1 ? ' is' : 's are'} kept.` : ''}`;
    // Before a keeper is chosen the scene button marks the whole scene (D)
    // instead; once one is, it marks the others (o). Both keys work either way.
    const wholeScene = unchosenInScene(currentScene, selectedPhotos, savedPhotos);
    const wholeSceneMarked = wholeScene.length > 0 && wholeScene.every(name => deletedPhotos.has(name));
    // "13/14" when a selected or saved photo in the scene will be kept.
    const wholeSceneCount = currentScene && wholeScene.length < currentScene.members.length
        ? `${wholeScene.length}/${currentScene.members.length}`
        : `${wholeScene.length}`;
    const wholeSceneButton = Boolean(currentScene) && !canMarkSceneOthers && wholeScene.length > 0 && (
        <button
            onClick={() => toggleWholeScene(currentPhotoName)}
            className={`scene-others-button scene-tone-${currentScene.tone} ${wholeSceneMarked ? 'marked' : ''}`}
            title={wholeSceneMarked
                ? `Take the deletion mark off ${wholeScene.length} of the ${currentScene.members.length} photos in this scene (Shift+D)`
                : `Mark ${wholeScene.length} of the ${currentScene.members.length} photos in this scene for deletion (Shift+D)${wholeScene.length < currentScene.members.length ? '. Selected and saved photos are kept.' : ''}`}>
            {wholeSceneMarked
                ? <>Unmark Scene ({wholeSceneCount})<kbd aria-hidden="true">D</kbd></>
                : <>Mark Scene ({wholeSceneCount}) for Deletion<kbd aria-hidden="true">D</kbd></>}
        </button>
    );
    // Whether the photo on screen is one of the GIF's frames, and the button
    // that puts it in or takes it out (g). Both bars carry it.
    const isGifFrame = currentPhotoName ? gifFrames.has(currentPhotoName) : false;
    const gifFrameButton = (
        <button
            onClick={() => toggleGifFrame(currentPhotoName)}
            disabled={!currentPhotoName || isVideo(currentPhotoName)}
            className={`gif-frame-button ${isGifFrame ? 'active' : ''}`}
            title={!currentPhotoName || isVideo(currentPhotoName)
                ? 'Videos cannot be GIF frames'
                : isGifFrame
                    ? `Take this photo out of the GIF (g). Shift+G does a whole scene.`
                    : `Add this photo to the GIF's frames (g). Shift+G adds its whole scene. This is separate from selecting it.`}>
            {isGifFrame
                ? <>In GIF #{gifIndex.get(currentPhotoName)}<kbd aria-hidden="true">g</kbd></>
                : <>Add to GIF<kbd aria-hidden="true">g</kbd></>}
        </button>
    );

    // The desktop bar and the fullscreen bar carry the same buttons.
    const sceneOthersButton = canMarkSceneOthers && (
        <button
            onClick={() => toggleSceneOthers(currentPhotoName)}
            disabled={sceneOthers.length === 0}
            className={`scene-others-button scene-tone-${currentScene.tone} ${sceneOthersMarked ? 'marked' : ''}`}
            title={sceneOthersTitle}>
            {sceneOthers.length === 0
                ? 'Mark Others from Scene for Deletion'
                : sceneOthersMarked
                    ? <>Unmark {sceneOthersLabel} from Scene<kbd aria-hidden="true">o</kbd></>
                    : <>Mark {sceneOthersLabel} from Scene for Deletion<kbd aria-hidden="true">o</kbd></>}
        </button>
    );

    // Comparison only makes sense for the photo it was opened on, so moving to
    // another photo (or reverting this one) drops back to the single view.
    useEffect(() => {
        if (compareOriginal && !isEdited) {
            setCompareOriginal(false);
        }
    }, [compareOriginal, isEdited, currentPhotoName]);

    const [folderOptions, sessionOptions] = [true, false].map(folder => directories
        .filter(dir => Boolean(dir.folder) === folder)
        .map(dir => <option key={dir.name} value={dir.name} title={dir.path}>{formatDirectoryLabel(dir)}</option>));

    // Fetch EXIF camera settings (shutter speed, aperture, ISO, focal length)
    // for the photo on display. The cancelled flag drops stale responses when
    // navigating quickly between photos.
    useEffect(() => {
        if (!currentPhotoName || !currentDirectory) {
            setPhotoMetadata(null);
            return;
        }
        let cancelled = false;
        setPhotoMetadata(null);
        fetch(`${API_URL}/api/photo-metadata?directory=${encodeURIComponent(currentDirectory)}&photo=${encodeURIComponent(currentPhotoName)}`)
            .then(res => res.json())
            .then(data => {
                if (!cancelled) {
                    setPhotoMetadata(data && !data.error ? data : null);
                }
            })
            .catch(() => {
                if (!cancelled) {
                    setPhotoMetadata(null);
                }
            });
        return () => { cancelled = true; };
    }, [currentPhotoName, currentDirectory]);

    const metadataParts = photoMetadata
        ? [photoMetadata.shutter_speed, photoMetadata.aperture, photoMetadata.iso, photoMetadata.focal_length].filter(Boolean)
        : [];

    // Touch gestures on the photo (mobile only): swipe left/right to
    // navigate, double-tap to select. Unselect goes through the button in
    // the mobile action bar, so a stray extra tap can't undo a selection.
    const handlePhotoTouchStart = (e) => {
        if (!isMobile || e.touches.length !== 1) {
            touchStartRef.current = null;
            return;
        }
        const t = e.touches[0];
        touchStartRef.current = { x: t.clientX, y: t.clientY, time: Date.now() };
    };

    const handlePhotoTouchEnd = (e) => {
        const start = touchStartRef.current;
        touchStartRef.current = null;
        if (!isMobile || !start) return;
        const t = e.changedTouches[0];
        const dx = t.clientX - start.x;
        const dy = t.clientY - start.y;
        const elapsed = Date.now() - start.time;

        if (elapsed < 600 && Math.abs(dx) > 60 && Math.abs(dy) < 60) {
            lastTapRef.current = { time: 0, x: 0, y: 0 };
            navigate(dx < 0 ? 1 : -1);
            return;
        }

        // A quick tap with no drag; two of them close together is a double-tap
        if (elapsed < 350 && Math.abs(dx) < 12 && Math.abs(dy) < 12) {
            const now = Date.now();
            const last = lastTapRef.current;
            const isDoubleTap = now - last.time < 350
                && Math.abs(t.clientX - last.x) < 50
                && Math.abs(t.clientY - last.y) < 50;
            if (isDoubleTap) {
                lastTapRef.current = { time: 0, x: 0, y: 0 };
                if (currentPhotoName && !isSaved) {
                    e.preventDefault(); // suppress the browser's double-tap zoom
                    handleSelection(currentPhotoName, true);
                }
            } else {
                lastTapRef.current = { time: now, x: t.clientX, y: t.clientY };
            }
        }
    };

    return (
        <div className={`App ${isFullscreen ? 'fullscreen-mode' : ''} ${isMobile && currentPhotoName && (isSelected || isSaved) ? 'mobile-panel-open' : ''}`}>
            <ToastContainer position="bottom-center" autoClose={5000} hideProgressBar={false} newestOnTop={false} closeOnClick rtl={false} pauseOnFocusLoss draggable pauseOnHover theme="dark" />
            {isFullscreen && currentPhotoName && (
                <div className="fullscreen-overlay">
                    <div className="fullscreen-photo">
                        <PhotoViewer
                            photoName={currentPhotoName}
                            directory={currentDirectory}
                            isSelected={isSelected}
                            isSaved={isSaved}
                            isDeleted={isDeleted}
                            version={photoVersions[currentPhotoName]}
                        />
                    </div>
                    <div className="fullscreen-info">
                        <div className="fullscreen-filename">
                            {currentPhotoName}
                            {isEdited && <span className="edited-badge">EDITED</span>}
                        </div>
                        <div className="fullscreen-position">{currentIndex + 1} / {filteredPhotos.length}</div>
                        {currentScene && (
                            <div className={`photo-scene-place scene-tone-${currentScene.tone}`}>{describeScenePlace(currentScene)}</div>
                        )}
                        <div className={`status ${isSaved ? 'status-saved' : (isSelected ? 'status-selected' : (isDeleted ? 'status-deleted' : ''))}`}>
                            {isSaved ? 'SAVED' : (isSelected ? 'SELECTED' : (isDeleted ? 'MARKED FOR DELETION' : 'Not Selected'))}
                        </div>
                    </div>
                    <div className="fullscreen-controls">
                        <div className="control-group" role="group" aria-label="Navigate">
                            <button onClick={() => navigate(-1)} title="Previous photo (← or j)">
                                Previous<kbd aria-hidden="true">←</kbd>
                            </button>
                            <button onClick={() => navigate(1)} title="Next photo (→ or k)">
                                Next<kbd aria-hidden="true">→</kbd>
                            </button>
                        </div>
                        <div className="control-group" role="group" aria-label="Review this photo">
                            <button
                                onClick={() => handleSelection(currentPhotoName, !isSelected)}
                                disabled={isSaved || isDeleted}
                                className={`select-toggle-button ${isSaved ? 'saved' : (isSelected ? 'selected' : '')}`}
                                title={isSaved ? 'Already saved to the selected folder' : (isSelected ? 'Unselect this photo (x)' : 'Select this photo (s)')}>
                                {isSaved ? 'SAVED' : (isSelected
                                    ? <>Unselect<kbd aria-hidden="true">x</kbd></>
                                    : <>Select<kbd aria-hidden="true">s</kbd></>)}
                            </button>
                            <button
                                onClick={() => handleDeletion(currentPhotoName, !isDeleted)}
                                disabled={isSaved}
                                className={`delete-toggle-button ${isDeleted ? 'deleted' : ''}`}
                                title={isDeleted ? 'Keep this photo after all (d)' : 'Mark this photo for deletion (d)'}>
                                {isDeleted
                                    ? <>Unmark Delete<kbd aria-hidden="true">d</kbd></>
                                    : <>Mark Delete<kbd aria-hidden="true">d</kbd></>}
                            </button>
                            {sceneOthersButton}
                            {wholeSceneButton}
                        </div>
                        <div className="control-group" role="group" aria-label="Photo tools">
                            <button
                                onClick={() => openEditor(currentPhotoName)}
                                disabled={!canEditCurrent || isSavingEdit}
                                className={`edit-photo-button ${isEdited ? 'edited' : ''}`}
                                title={canEditCurrent ? 'Crop, white balance, exposure, sky balance and masks (e)' : 'RAW files cannot be edited'}>
                                Edit<kbd aria-hidden="true">e</kbd>{isEdited && <span className="button-mark">✎</span>}
                            </button>
                            {gifFrameButton}
                            {canUploadToGallery && (
                                <button
                                    onClick={() => openGalleryUpload(currentPhotoName)}
                                    disabled={isUploadingToGallery}
                                    className="upload-gallery-button"
                                    title={isVideo(currentPhotoName)
                                        ? 'Post this video to the configured gallery, with the frame on screen as its poster'
                                        : 'Post this photo to the configured gallery'}>
                                    {isUploadingToGallery ? 'Uploading…' : 'Upload to Gallery'}
                                </button>
                            )}
                        </div>
                        <div className="control-group">
                            <button
                                onClick={() => setIsFullscreen(false)}
                                className="fullscreen-exit"
                                title="Leave fullscreen (f or Esc)">
                                Exit Fullscreen<kbd aria-hidden="true">Esc</kbd>
                            </button>
                        </div>
                    </div>
                </div>
            )}
            <ConfirmModal
                isOpen={showDeleteModal}
                onClose={() => setShowDeleteModal(false)}
                onConfirm={handleDeleteImported}
                title="Delete Imported Images"
                message="This will permanently delete all imported images from the USB/SD card. Only files that have been imported to your computer will be deleted. This action cannot be undone. Are you sure you want to continue?"
                confirmText="Delete"
                cancelText="Cancel"
                confirmButtonClass="delete-confirm"
            />
            <ConfirmModal
                isOpen={showSDCleanupModal}
                onClose={() => setShowSDCleanupModal(false)}
                onConfirm={handleSDCleanup}
                title="Clean Up SD Card"
                message={`This will permanently delete ${sdCleanup && sdCleanup.items ? sdCleanup.items.map(item => item.name).join(', ') : ''} from the SD card, freeing ${formatBytes(sdCleanup ? sdCleanup.total_size : 0)}. These folders hold trashed files and operating system metadata — your photos in DCIM will not be touched. This action cannot be undone. Are you sure you want to continue?`}
                confirmText="Delete"
                cancelText="Cancel"
                confirmButtonClass="delete-confirm"
            />
            <ConfirmModal
                isOpen={showDeletePhotosModal}
                onClose={() => setShowDeletePhotosModal(false)}
                onConfirm={handleDeletePhotos}
                title="Delete Photos from Hard Drive"
                message={`This will permanently delete ${deletedPhotos.size} photo(s) from ${isFolder ? currentFolder.path : 'your hard drive'}. This action cannot be undone. Are you sure you want to continue?`}
                confirmText="Delete"
                cancelText="Cancel"
                confirmButtonClass="delete-confirm"
            />
            <RenameModal
                isOpen={showRenameModal}
                onClose={() => setShowRenameModal(false)}
                onConfirm={handleRenameDirectory}
                initialValue={currentDirectory}
                isBusy={isRenaming}
            />
            <OpenFolderModal
                isOpen={showOpenFolder}
                onClose={() => setShowOpenFolder(false)}
                onOpen={handleOpenFolder}
                isBusy={isOpeningFolder}
                error={openFolderError}
            />
            <GalleryUploadModal
                isOpen={Boolean(galleryUploadPhoto)}
                onClose={() => { if (!isUploadingToGallery) setGalleryUploadPhoto(null); }}
                onConfirm={handleGalleryUpload}
                photoName={galleryUploadPhoto}
                galleryUrl={galleryConfig.base_url}
                albums={galleryAlbums}
                isBusy={isUploadingToGallery}
                isVideo={isVideo(galleryUploadPhoto)}
                poster={galleryPoster}
                videoInfo={galleryVideoInfo}
                playerInfo={galleryPlayerInfo}
                progress={galleryProgress}
                onCancelUpload={isVideo(galleryUploadPhoto) ? cancelGalleryUpload : undefined}
            />
            <GifModal
                isOpen={showGifModal}
                onClose={() => setShowGifModal(false)}
                directory={currentDirectory}
                frames={gifOrder}
                versions={photoVersions}
                onRemoveFrame={removeGifFrame}
                onClear={() => setGifFrames(new Set())}
            />

            <div className={`bottom-left-controls ${isSidebarCollapsed ? 'collapsed' : ''}`}>
                <button
                    className="sidebar-toggle"
                    onClick={() => setIsSidebarCollapsed(!isSidebarCollapsed)}
                    title={isSidebarCollapsed ? "Expand Sidebar" : "Collapse Sidebar"}
                >
                    {isSidebarCollapsed ? '→' : '←'}
                </button>
                <div className="sidebar-controls">
                    {filteredPhotos.length > 0 && currentPhotoName && (
                        <div className="photo-info-sidebar">
                            <p>{currentIndex + 1} / {filteredPhotos.length}</p>
                            <p className={`status ${isSaved ? 'status-saved' : (isSelected ? 'status-selected' : (isDeleted ? 'status-deleted' : ''))}`}>
                                {isSaved ? 'SAVED' : (isSelected ? 'SELECTED' : (isDeleted ? 'MARKED FOR DELETION' : 'Not Selected'))}
                            </p>
                        </div>
                    )}
                    {isFolder && (
                        <div className="open-folder-panel">
                            <span className="open-folder-label">Folder</span>
                            <span className="open-folder-path">{currentFolder.path}</span>
                            <button
                                onClick={handleRefreshFolder}
                                disabled={isRefreshing}
                                className="rename-button"
                                title="Look for photos added to or removed from this folder">
                                {isRefreshing ? 'Refreshing...' : 'Refresh'}
                            </button>
                            <button
                                onClick={handleCloseFolder}
                                className="close-folder-button"
                                title="Take this folder off the list. Its photos stay as they are.">
                                Close Folder
                            </button>
                        </div>
                    )}
                    {/* Importing only concerns sessions */}
                    {!isFolder && (<>
                    <div className="date-range-container">
                        <div className="date-picker-container">
                            <label htmlFor="since-date">From:</label>
                            <input
                                type="date"
                                id="since-date"
                                value={sinceDate}
                                onChange={e => setSinceDate(e.target.value)}
                                className="date-picker"
                                max={untilDate || undefined}
                            />
                        </div>
                        <div className="date-picker-container">
                            <label htmlFor="until-date">To:</label>
                            <input
                                type="date"
                                id="until-date"
                                value={untilDate}
                                onChange={e => setUntilDate(e.target.value)}
                                className="date-picker"
                                min={sinceDate || undefined}
                            />
                        </div>
                    </div>
                    <div className="checkbox-container">
                        <label>
                            <input
                                type="checkbox"
                                checked={skipDuplicates}
                                onChange={e => setSkipDuplicates(e.target.checked)}
                            />
                            <span>Skip already imported</span>
                        </label>
                    </div>
                    <div className="checkbox-container">
                        <label>
                            <input
                                type="checkbox"
                                checked={addToCurrentBatch}
                                onChange={e => setAddToCurrentBatch(e.target.checked)}
                                disabled={!currentDirectory}
                            />
                            <span>Add to current batch</span>
                        </label>
                    </div>
                    <div className="checkbox-container">
                        <label>
                            <input
                                type="checkbox"
                                checked={importVideos}
                                onChange={e => setImportVideos(e.target.checked)}
                            />
                            <span>Import videos (.MP4)</span>
                        </label>
                    </div>
                    <div className="checkbox-container">
                        <label>
                            <input
                                type="checkbox"
                                checked={importRaws}
                                onChange={e => setImportRaws(e.target.checked)}
                            />
                            <span>Import RAWs (.CR3, .ORF)</span>
                        </label>
                    </div>

                    {/* Import Preview */}
                    {isLoadingPreview ? (
                        <div className="import-preview loading">
                            <p>Loading preview...</p>
                        </div>
                    ) : importPreview && importPreview.usb_connected ? (
                        <div className="import-preview">
                            {importPreview.error ? (
                                <p className="preview-error">{importPreview.error}</p>
                            ) : (
                                <>
                                    <div className="preview-stat main">
                                        <span className="preview-label">Will import:</span>
                                        <span className="preview-value">{importPreview.files_to_import} photos</span>
                                    </div>
                                    {importPreview.daily_breakdown && Object.keys(importPreview.daily_breakdown).length > 0 && (
                                        <div className="daily-breakdown">
                                            {Object.entries(importPreview.daily_breakdown)
                                                .sort(([a], [b]) => a.localeCompare(b))
                                                .map(([date, count]) => (
                                                    <div key={date} className="preview-stat daily">
                                                        <span className="preview-label">{date}:</span>
                                                        <span className="preview-value">{count} photos</span>
                                                    </div>
                                                ))}
                                        </div>
                                    )}
                                    {importPreview.skipped_duplicates > 0 && (
                                        <div className="preview-stat">
                                            <span className="preview-label">Will skip (duplicates):</span>
                                            <span className="preview-value">{importPreview.skipped_duplicates}</span>
                                        </div>
                                    )}
                                    {importPreview.skipped_by_date > 0 && (
                                        <div className="preview-stat">
                                            <span className="preview-label">Will skip (date filter):</span>
                                            <span className="preview-value">{importPreview.skipped_by_date}</span>
                                        </div>
                                    )}
                                    {importPreview.skipped_videos > 0 && (
                                        <div className="preview-stat">
                                            <span className="preview-label">Will skip (videos):</span>
                                            <span className="preview-value">{importPreview.skipped_videos}</span>
                                        </div>
                                    )}
                                    {importPreview.skipped_raws > 0 && (
                                        <div className="preview-stat">
                                            <span className="preview-label">Will skip (RAWs):</span>
                                            <span className="preview-value">{importPreview.skipped_raws}</span>
                                        </div>
                                    )}
                                    <div className="preview-stat">
                                        <span className="preview-label">Total on USB:</span>
                                        <span className="preview-value">{importPreview.total_files}</span>
                                    </div>
                                </>
                            )}
                        </div>
                    ) : (
                        <div className="import-preview error">
                            <p>USB not detected</p>
                        </div>
                    )}
                    <div className="folder-name-container">
                        <label htmlFor="new-folder-name">Import to folder:</label>
                        <input
                            type="text"
                            id="new-folder-name"
                            value={addToCurrentBatch ? currentDirectory : newFolderName}
                            onChange={e => { setFolderNameEdited(true); setNewFolderName(e.target.value); }}
                            onFocus={() => setFolderNameEdited(true)}
                            className="folder-name-input"
                            disabled={addToCurrentBatch}
                            spellCheck={false}
                        />
                    </div>
                    <button onClick={handleImport} disabled={isImporting} className="import-button">
                        {isImporting ? 'Importing...' : 'Import'}
                    </button>
                    {isImporting && importProgress && importProgress.total > 0 && (
                        <div className="import-progress">
                            <div className="import-progress-track">
                                <div
                                    className="import-progress-fill"
                                    style={{ width: `${Math.round((importProgress.copied / importProgress.total) * 100)}%` }}
                                />
                            </div>
                            <div className="import-progress-label">
                                {importProgress.copied} / {importProgress.total} files
                            </div>
                        </div>
                    )}
                    </>)}
                </div>

                <div className="sidebar-controls">
                    {directories.length > 0 && (
                        <select
                            value={currentDirectory}
                            onChange={e => switchDirectory(e.target.value)}
                            className="directory-selector"
                        >
                            {folderOptions.length > 0 ? (<>
                                <optgroup label="Folders">{folderOptions}</optgroup>
                                <optgroup label="Imported sessions">{sessionOptions}</optgroup>
                            </>) : sessionOptions}
                        </select>
                    )}
                    <button
                        onClick={() => { setOpenFolderError(''); setShowOpenFolder(true); }}
                        className="open-folder-button"
                        title="Review and edit the photos in any folder, without importing them"
                    >
                        Open Folder…
                    </button>
                    {currentDirectory && !isFolder && (
                        <button
                            onClick={() => setShowRenameModal(true)}
                            disabled={isRenaming}
                            className="rename-button"
                        >
                            Rename Folder
                        </button>
                    )}
                    {!isFolder && sdSpace && (
                        <div className="sd-space">
                            <div className="sd-space-header">
                                <span className="sd-space-title">SD card{sdSpace.name ? ` · ${sdSpace.name}` : ''}</span>
                                <span className="sd-space-percent">{sdUsedPercent}% full</span>
                            </div>
                            <div className="sd-space-track">
                                <div
                                    className={`sd-space-fill ${sdUsedPercent >= 90 ? 'critical' : sdUsedPercent >= 75 ? 'warning' : ''}`}
                                    style={{ width: `${sdUsedPercent}%` }}
                                />
                            </div>
                            <div className="preview-stat">
                                <span className="preview-label">Free space:</span>
                                <span className="preview-value">{`${formatBytes(sdSpace.free_bytes)} of ${formatBytes(sdSpace.total_bytes)}`}</span>
                            </div>
                        </div>
                    )}
                    {!isFolder && (
                        <button
                            onClick={() => setShowDeleteModal(true)}
                            disabled={isDeleting}
                            className="delete-button"
                        >
                            {isDeleting ? 'Deleting...' : 'Delete Already Imported from SD Card'}
                        </button>
                    )}
                    {!isFolder && sdCleanup && sdCleanup.usb_connected && sdCleanup.items && sdCleanup.items.length > 0 && (
                        <div className="sd-cleanup">
                            <div className="sd-cleanup-title">SD card clutter detected</div>
                            {sdCleanup.items.map(item => (
                                <div key={item.name} className="preview-stat">
                                    <span className="preview-label">{item.kind === 'trash' ? 'Trash' : 'System'} · {item.name}</span>
                                    <span className="preview-value">{formatBytes(item.size)}</span>
                                </div>
                            ))}
                            <button
                                onClick={() => setShowSDCleanupModal(true)}
                                disabled={isCleaningSD}
                                className="delete-button sd-cleanup-button"
                            >
                                {isCleaningSD ? 'Cleaning...' : `Free ${formatBytes(sdCleanup.total_size)} (Trash & System Files)`}
                            </button>
                        </div>
                    )}
                </div>
            </div>



            <main className={`App-main ${editPhoto ? 'editing' : ''}`}>
                {editPhoto ? (
                    // The editor stands in for the photo, film strip and review
                    // buttons, so the preview is the size the photo was.
                <EditModal
                    isOpen={Boolean(editPhoto)}
                    onClose={() => { if (!isSavingEdit) setEditPhoto(null); }}
                    onApply={handleApplyEdit}
                    onRevert={() => handleRevertEdit(editPhoto)}
                    photoName={editPhoto}
                    directory={currentDirectory}
                    initialEdit={editPhoto ? edits[editPhoto] : null}
                    isEdited={Boolean(editPhoto && edits[editPhoto])}
                    isBusy={isSavingEdit}
                />
                ) : photos.length > 0 ? (
                    <>
                        {showThumbnailView ? (
                            <div className="thumbnail-view-section">
                                <div className="thumbnail-view-header">
                                    <select
                                        value={carouselFilter}
                                        onChange={e => setCarouselFilter(e.target.value)}
                                        className="carousel-filter-select"
                                    >
                                        <option value="all">All Images ({filterCounts.all})</option>
                                        <option value="selected">Selected Only ({filterCounts.selected})</option>
                                        <option value="deleted">Marked for Deletion ({filterCounts.deleted})</option>
                                        {(filterCounts.gif > 0 || carouselFilter === 'gif') && (
                                            <option value="gif">GIF Frames ({filterCounts.gif})</option>
                                        )}
                                    </select>
                                    <span className="thumbnail-view-count">{filteredPhotos.length} photo{filteredPhotos.length !== 1 ? 's' : ''}</span>
                                </div>
                                {filteredPhotos.length > 0 ? (
                                    <ThumbnailGrid
                                        photos={filteredPhotos}
                                        currentIndex={currentIndex}
                                        setCurrentIndex={(index) => {
                                            setCurrentIndex(index);
                                            setShowThumbnailView(false);
                                        }}
                                        currentDirectory={currentDirectory}
                                        selectedPhotos={selectedPhotos}
                                        savedPhotos={savedPhotos}
                                        deletedPhotos={deletedPhotos}
                                        edits={edits}
                                        photoVersions={photoVersions}
                                        sceneOf={sceneOf}
                                        gifIndex={gifIndex}
                                    />
                                ) : (
                                    <div className="empty-filter-message">
                                        <h2>
                                            {carouselFilter === 'selected' ? 'No Selected Photos' :
                                                carouselFilter === 'deleted' ? 'No Photos Marked for Deletion' :
                                                carouselFilter === 'gif' ? 'No GIF Frames' :
                                                    'No Photos'}
                                        </h2>
                                        <p>
                                            {carouselFilter === 'selected' ? 'Switch to "All Images" or select some photos to view them here.' :
                                                carouselFilter === 'deleted' ? 'Switch to "All Images" or mark some photos for deletion to view them here.' :
                                                carouselFilter === 'gif' ? 'Switch to "All Images" and press g on the photos to put in a GIF.' :
                                                    'No photos available.'}
                                        </p>
                                    </div>
                                )}
                            </div>
                        ) : (
                            <>
                                {filteredPhotos.length > 0 ? (
                                    <div
                                        className="main-photo-area"
                                        onTouchStart={handlePhotoTouchStart}
                                        onTouchEnd={handlePhotoTouchEnd}
                                    >
                                        {currentPhotoName && (
                                            <div className="photo-filename-overlay">
                                                <div className="filename">
                                                    {currentPhotoName}
                                                    {isEdited && <span className="edited-badge">EDITED</span>}
                                                </div>
                                                <div className="photo-position-overlay">{currentIndex + 1} / {filteredPhotos.length}</div>
                                                {currentScene && (
                                                    <div className={`photo-scene-place scene-tone-${currentScene.tone}`}>{describeScenePlace(currentScene)}</div>
                                                )}
                                                {metadataParts.length > 0 && (
                                                    <div className="photo-metadata-overlay">{metadataParts.join(' · ')}</div>
                                                )}
                                            </div>
                                        )}
                                        {compareOriginal && isEdited ? (
                                            <div className="comparison-container">
                                                <PhotoViewer
                                                    photoName={currentPhotoName}
                                                    directory={currentDirectory}
                                                    subfolder="unedited"
                                                    version={photoVersions[currentPhotoName]}
                                                >
                                                    <p>{currentPhotoName}</p>
                                                    <p className="status status-original">ORIGINAL</p>
                                                </PhotoViewer>
                                                <PhotoViewer
                                                    photoName={currentPhotoName}
                                                    directory={currentDirectory}
                                                    isSelected={isSelected}
                                                    isSaved={isSaved}
                                                    isDeleted={isDeleted}
                                                    version={photoVersions[currentPhotoName]}
                                                >
                                                    <p>{currentPhotoName}</p>
                                                    <p className="status status-edited">EDITED</p>
                                                </PhotoViewer>
                                            </div>
                                        ) : pinnedPhoto ? (
                                            <div className="comparison-container">
                                                <PhotoViewer
                                                    photoName={pinnedPhoto}
                                                    directory={currentDirectory}
                                                    isSelected={isPinnedSelected}
                                                    isSaved={isPinnedSaved}
                                                    isDeleted={isPinnedDeleted}
                                                    version={photoVersions[pinnedPhoto]}
                                                >
                                                    <p>{pinnedPhoto}</p>
                                                    <p className={`status ${isPinnedSaved ? 'status-saved' : (isPinnedSelected ? 'status-selected' : (isPinnedDeleted ? 'status-deleted' : ''))}`}>
                                                        {isPinnedSaved ? 'SAVED' : (isPinnedSelected ? 'SELECTED' : (isPinnedDeleted ? 'MARKED FOR DELETION' : 'Not Selected'))}
                                                    </p>
                                                    <p className="status status-pinned">PINNED</p>
                                                </PhotoViewer>
                                                <PhotoViewer
                                                    photoName={currentPhotoName}
                                                    directory={currentDirectory}
                                                    isSelected={isSelected}
                                                    isSaved={isSaved}
                                                    isDeleted={isDeleted}
                                                    version={photoVersions[currentPhotoName]}
                                                />
                                            </div>
                                        ) : (
                                            <PhotoViewer
                                                photoName={currentPhotoName}
                                                directory={currentDirectory}
                                                isSelected={isSelected}
                                                isSaved={isSaved}
                                                isDeleted={isDeleted}
                                                version={photoVersions[currentPhotoName]}
                                            />
                                        )}
                                    </div>
                                ) : (
                                    <div className="main-photo-area">
                                        <div className="empty-filter-message">
                                            <h2>
                                                {carouselFilter === 'selected' ? 'No Selected Photos' :
                                                    carouselFilter === 'deleted' ? 'No Photos Marked for Deletion' :
                                                carouselFilter === 'gif' ? 'No GIF Frames' :
                                                        'No Photos'}
                                            </h2>
                                            <p>
                                                {carouselFilter === 'selected' ? 'Switch to "All Images" or select some photos to view them here.' :
                                                    carouselFilter === 'deleted' ? 'Switch to "All Images" or mark some photos for deletion to view them here.' :
                                                carouselFilter === 'gif' ? 'Switch to "All Images" and press g on the photos to put in a GIF.' :
                                                        'No photos available.'}
                                            </p>
                                        </div>
                                    </div>
                                )}
                                <div className="carousel-wrapper">
                                    <div className="carousel-filter-container">
                                        <select
                                            value={carouselFilter}
                                            onChange={e => setCarouselFilter(e.target.value)}
                                            className="carousel-filter-select"
                                        >
                                            <option value="all">All Images ({filterCounts.all})</option>
                                            <option value="selected">Selected Only ({filterCounts.selected})</option>
                                            <option value="deleted">Marked for Deletion ({filterCounts.deleted})</option>
                                        {(filterCounts.gif > 0 || carouselFilter === 'gif') && (
                                            <option value="gif">GIF Frames ({filterCounts.gif})</option>
                                        )}
                                        </select>
                                    </div>
                                    {filteredPhotos.length > 0 ? (
                                        <Carousel
                                            photos={filteredPhotos}
                                            currentIndex={currentIndex}
                                            setCurrentIndex={setCurrentIndex}
                                            currentDirectory={currentDirectory}
                                            selectedPhotos={selectedPhotos}
                                            savedPhotos={savedPhotos}
                                            deletedPhotos={deletedPhotos}
                                            edits={edits}
                                            photoVersions={photoVersions}
                                            sceneOf={sceneOf}
                                            gifIndex={gifIndex}
                                        />
                                    ) : (
                                        <div className="carousel-container">
                                            <p className="carousel-empty-message">No photos to display</p>
                                        </div>
                                    )}
                                    {currentPhotoName && (
                                        <div className="carousel-filename-container">
                                            <span className="carousel-filename">{currentPhotoName}</span>
                                        </div>
                                    )}
                                </div>
                            </>
                        )}
                    </>
                ) : currentFolder ? (
                    <div className="welcome-message">
                        <h1>{currentFolder.label}</h1>
                        {currentFolder.missing
                            ? <p><code>{currentFolder.path}</code> can&apos;t be found. If it is on a drive, connect it and press Refresh.</p>
                            : currentFolder.photo_count > 0
                                ? <p>Loading photos…</p>
                                : <p>No photos in <code>{currentFolder.path}</code> yet. Copy some in and press Refresh.</p>}
                    </div>
                ) : (
                    <div className="welcome-message">
                        <h1>Photo Selector</h1>
                        <p>No photo directories found in <code>~/Pictures/photos</code>.</p>
                        <p>Connect a camera and use the Import button below to get started, or open any folder of photos with Open Folder.</p>
                    </div>
                )}

                {/* Grouped by what each button acts on: the photo row is the
                    review loop, the session row holds the batch actions, so a
                    destructive one never lands next to Next. */}
                {!editPhoto && (<>
                <div className="controls">
                    <div className="control-row control-row-photo">
                        <div className="control-group" role="group" aria-label="Navigate">
                            <button
                                onClick={() => navigate(-1)}
                                disabled={filteredPhotos.length === 0 || photos.length === 0}
                                title="Previous photo (← or j)">
                                Previous<kbd aria-hidden="true">←</kbd>
                            </button>
                            <button
                                onClick={() => navigate(1)}
                                disabled={filteredPhotos.length === 0 || photos.length === 0}
                                title="Next photo (→ or k)">
                                Next<kbd aria-hidden="true">→</kbd>
                            </button>
                        </div>
                        <div className="control-group" role="group" aria-label="Review this photo">
                            <button
                                onClick={() => handleSelection(currentPhotoName, !isSelected)}
                                disabled={filteredPhotos.length === 0 || photos.length === 0 || isSaved || isDeleted || !currentPhotoName}
                                className={`select-toggle-button ${isSaved ? 'saved' : (isSelected ? 'selected' : '')}`}
                                title={isSaved ? 'Already saved to the selected folder' : (isSelected ? 'Unselect this photo (x)' : 'Select this photo (s)')}>
                                {isSaved ? 'SAVED' : (isSelected
                                    ? <>Unselect<kbd aria-hidden="true">x</kbd></>
                                    : <>Select<kbd aria-hidden="true">s</kbd></>)}
                            </button>
                            <button
                                onClick={() => handleDeletion(currentPhotoName, !isDeleted)}
                                disabled={filteredPhotos.length === 0 || photos.length === 0 || isSaved || !currentPhotoName}
                                className={`delete-toggle-button ${isDeleted ? 'deleted' : ''}`}
                                title={isDeleted ? 'Keep this photo after all (d)' : 'Mark this photo for deletion (d)'}>
                                {isDeleted
                                    ? <>Unmark Delete<kbd aria-hidden="true">d</kbd></>
                                    : <>Mark Delete<kbd aria-hidden="true">d</kbd></>}
                            </button>
                            {sceneOthersButton}
                            {wholeSceneButton}
                        </div>
                        <div className="control-group" role="group" aria-label="Photo tools">
                            <button
                                onClick={() => openEditor(currentPhotoName)}
                                disabled={!canEditCurrent || isSavingEdit}
                                className={`edit-photo-button ${isEdited ? 'edited' : ''}`}
                                title={canEditCurrent ? 'Crop, white balance, exposure, sky balance and masks (e)' : 'RAW files cannot be edited'}
                            >
                                Edit<kbd aria-hidden="true">e</kbd>{isEdited && <span className="button-mark">✎</span>}
                            </button>
                            {isEdited && (
                                <button
                                    onClick={() => { setPinnedPhoto(null); setCompareOriginal(prev => !prev); }}
                                    disabled={showThumbnailView}
                                    className={`compare-original-button ${compareOriginal ? 'active' : ''}`}
                                    title={compareOriginal ? 'Hide the untouched original (c)' : 'Show the untouched original beside the edit (c)'}
                                >
                                    {compareOriginal
                                        ? <>Hide Original<kbd aria-hidden="true">c</kbd></>
                                        : <>Compare Original<kbd aria-hidden="true">c</kbd></>}
                                </button>
                            )}
                            {gifFrameButton}
                            {canUploadToGallery && (
                                <button
                                    onClick={() => openGalleryUpload(currentPhotoName)}
                                    disabled={isUploadingToGallery}
                                    className="upload-gallery-button"
                                    title={isVideo(currentPhotoName)
                                        ? 'Post this video to the configured gallery, with the frame on screen as its poster'
                                        : 'Post this photo to the configured gallery'}>
                                    {isUploadingToGallery ? 'Uploading…' : 'Upload to Gallery'}
                                </button>
                            )}
                        </div>
                        <div className="control-group" role="group" aria-label="View">
                            <button
                                onClick={() => setShowThumbnailView(!showThumbnailView)}
                                disabled={photos.length === 0}
                                className={`thumbnail-view-button ${showThumbnailView ? 'active' : ''}`}
                                title={showThumbnailView ? 'Back to the single-photo carousel' : `Show every photo in this ${place} as a grid`}
                            >
                                {showThumbnailView ? 'Carousel View' : 'Thumbnail View'}
                            </button>
                            <button
                                onClick={() => { setPinnedPhoto(null); setIsFullscreen(true); }}
                                disabled={!currentPhotoName || showThumbnailView}
                                className="fullscreen-button"
                                title="Fill the screen with this photo (f)"
                            >
                                Fullscreen<kbd aria-hidden="true">f</kbd>
                            </button>
                        </div>
                    </div>
                    <div className="control-row control-row-session" role="group" aria-label={isFolder ? 'Folder actions' : 'Session actions'}>
                        <span className="control-row-label">This {place}</span>
                        <button
                            onClick={handleSave}
                            disabled={selectedPhotos.size === 0}
                            className="save-button"
                            title={`Move the selected photos into this ${place}’s selected folder, leaving links in their place`}>
                            Save {selectedPhotos.size} Selection{selectedPhotos.size === 1 ? '' : 's'}
                        </button>
                        <button
                            onClick={handleExportRaw}
                            disabled={exportStatus.selected_count === 0 || isExportingRaw || (isFolder && exportStatus.missing_count === 0)}
                            className="export-raw-button"
                            title={isFolder
                                ? 'Move the raw file beside each selected photo into selected/raw, leaving a link in its place'
                                : 'Put the raw file for each selected photo in selected/raw, from this session if imported, otherwise off the card'}>
                            {isExportingRaw ? 'Exporting…' : `Export RAW${exportStatus.missing_count > 0 ? ` (${exportStatus.missing_count} missing)` : ''}`}
                        </button>
                        <button
                            onClick={handleFindBlurry}
                            disabled={photos.length === 0 || Boolean(blurCheck)}
                            className="find-blurry-button"
                            title="Check the focus of every photo not yet selected and mark the blurry ones for deletion. Nothing is deleted until you review them and press Delete from Disk.">
                            {blurCheck ? `Checking Focus ${blurCheck.checked} / ${blurCheck.total}…` : 'Find Blurry'}
                        </button>
                        <button
                            onClick={() => setShowGifModal(true)}
                            disabled={gifOrder.length < 2}
                            className="make-gif-button"
                            title={gifOrder.length < 2
                                ? 'Press g on two or more photos (or Shift+G on a burst) to pick the frames of an animated GIF'
                                : `Preview the ${gifOrder.length} picked photos as an animated GIF, set its speed and save it`}>
                            Make GIF{gifOrder.length > 0 ? ` (${gifOrder.length})` : ''}
                        </button>
                        {carouselFilter === 'deleted' && deletedPhotos.size > 0 && (
                            <button
                                onClick={() => setShowDeletePhotosModal(true)}
                                disabled={isDeletingPhotos}
                                className="delete-photos-button"
                                title="Permanently delete the marked photos from your hard drive">
                                {isDeletingPhotos ? 'Deleting…' : `Delete ${deletedPhotos.size} from Disk`}
                            </button>
                        )}
                    </div>
                </div>
                <div className="instructions">
                    <p>
                        Every shortcut is printed on its button. Also: <kbd>h</kbd> pins a photo to
                        compare side by side, and <kbd>Esc</kbd> leaves fullscreen or clears the
                        pinned and compared photos.
                    </p>
                    <p>
                        Photos shot moments apart, like the frames of a burst, share a bar under
                        the film strip. Select the keeper and <kbd>o</kbd> marks the rest of its
                        scene for deletion, or <kbd>Shift</kbd>+<kbd>D</kbd> marks the whole scene.
                    </p>
                    <p>
                        To make an animated GIF, press <kbd>g</kbd> on each photo to use as a frame
                        (or <kbd>Shift</kbd>+<kbd>G</kbd> for a whole scene), then Make GIF to preview
                        it, set the speed and save it. Picking frames doesn&apos;t select them.
                    </p>
                    {exportStatus.selected_count > 0 && (
                        <p className="export-status">
                            Export Status: {exportStatus.selected_count} selected JPEGs, {exportStatus.raw_count} raw files exported, {exportStatus.missing_count} missing
                        </p>
                    )}
                </div>
                </>)}
            </main>

            {isMobile && photos.length > 0 && !editPhoto && (
                <div className="mobile-action-bar">
                    {currentPhotoName && (isSelected || isSaved) && (
                        <div className="mobile-selected-panel">
                            <div className="mobile-selected-info">
                                <span className={`mobile-selected-status ${isSaved ? 'status-saved' : 'status-selected'}`}>
                                    {isSaved ? 'SAVED' : 'SELECTED'}
                                </span>
                                <span className="mobile-selected-filename">{currentPhotoName}</span>
                                <span className="mobile-selected-meta">
                                    {currentIndex + 1} / {filteredPhotos.length}
                                    {metadataParts.length > 0 ? ` · ${metadataParts.join(' · ')}` : ''}
                                </span>
                                <span className="mobile-selected-counts">
                                    {selectedPhotos.size} unsaved · {exportStatus.selected_count} saved
                                    {exportStatus.missing_count > 0 ? ` · ${exportStatus.missing_count} raw missing` : ''}
                                </span>
                            </div>
                            <div className="mobile-selected-actions">
                                {!isSaved && (
                                    <button
                                        className="mobile-unselect-button"
                                        onClick={() => handleSelection(currentPhotoName, false)}
                                    >
                                        ✕ Unselect
                                    </button>
                                )}
                                <button
                                    className="mobile-save-button"
                                    onClick={handleSave}
                                    disabled={selectedPhotos.size === 0}
                                >
                                    Save ({selectedPhotos.size})
                                </button>
                                {canMarkSceneOthers && (
                                    <button
                                        className={`mobile-scene-button scene-tone-${currentScene.tone} ${sceneOthersMarked ? 'marked' : ''}`}
                                        onClick={() => toggleSceneOthers(currentPhotoName)}
                                        disabled={sceneOthers.length === 0}
                                        title={sceneOthersTitle}
                                    >
                                        {sceneOthersMarked
                                            ? `↺ Unmark ${sceneOthers.length} from scene`
                                            : `🗑 Mark ${sceneOthers.length} other${sceneOthers.length === 1 ? '' : 's'} from scene`}
                                    </button>
                                )}
                                {canUploadToGallery && (
                                    <button
                                        className="mobile-upload-button"
                                        onClick={() => openGalleryUpload(currentPhotoName)}
                                        disabled={isUploadingToGallery}
                                    >
                                        {isUploadingToGallery ? 'Uploading...' : '↑ Upload to Gallery'}
                                    </button>
                                )}
                            </div>
                        </div>
                    )}
                    <div className="mobile-nav-row">
                        <button
                            className="mobile-nav-button"
                            onClick={() => navigate(-1)}
                            disabled={filteredPhotos.length === 0}
                            aria-label="Previous photo"
                        >
                            ←
                        </button>
                        <div className="mobile-nav-center">
                            {currentPhotoName ? (
                                <>
                                    <span className="mobile-nav-position">{currentIndex + 1} / {filteredPhotos.length}</span>
                                    {!isSelected && !isSaved && (
                                        <span className="mobile-nav-hint">
                                            {isDeleted ? 'Marked for deletion' : 'Double-tap photo to select'}
                                        </span>
                                    )}
                                </>
                            ) : (
                                <span className="mobile-nav-hint">No photos</span>
                            )}
                        </div>
                        <button
                            className={`mobile-grid-button ${showThumbnailView ? 'active' : ''}`}
                            onClick={() => setShowThumbnailView(!showThumbnailView)}
                            aria-label="Toggle thumbnail view"
                        >
                            ▦
                        </button>
                        <button
                            className={`mobile-grid-button ${isEdited ? 'active' : ''}`}
                            onClick={() => openEditor(currentPhotoName)}
                            disabled={!canEditCurrent || isSavingEdit}
                            aria-label="Edit photo"
                        >
                            ✎
                        </button>
                        <button
                            className="mobile-nav-button"
                            onClick={() => navigate(1)}
                            disabled={filteredPhotos.length === 0}
                            aria-label="Next photo"
                        >
                            →
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}

// Thumbnails in the film strip under the viewer.
const CAROUSEL_SIZE = 7;

function Carousel({ photos, currentIndex, setCurrentIndex, currentDirectory, selectedPhotos, savedPhotos, deletedPhotos, edits = {}, photoVersions = {}, sceneOf = NO_SCENES, gifIndex = NO_GIF_FRAMES }) {
    const getCarouselPhotos = () => {
        const numPhotos = photos.length;
        if (numPhotos === 0) return [];

        // Fewer photos than the strip holds (a short deletion review, a
        // handful of selections): show each one once, in order, rather
        // than wrapping around and repeating them.
        if (numPhotos < CAROUSEL_SIZE) {
            return photos.map((_, index) => index);
        }

        const indexes = [];
        const half = Math.floor(CAROUSEL_SIZE / 2);
        for (let i = -half; i <= half; i++) {
            indexes.push((((currentIndex + i) % numPhotos) + numPhotos) % numPhotos);
        }
        return indexes;
    };

    const carouselIndexes = getCarouselPhotos();

    // Whether the photo at index i in the list shares a scene with the one
    // after it. The last photo has nothing after it, so the bar breaks where
    // the strip wraps around to the first.
    const continuesNext = (i) => {
        const scene = sceneOf.get(photos[i]);
        const next = i + 1 < photos.length ? sceneOf.get(photos[i + 1]) : null;
        return Boolean(scene && next && scene.id === next.id);
    };

    return (
        <div className="carousel-container">
            {carouselIndexes.map((photoIndex, i) => {
                const photoName = photos[photoIndex];
                const isSelected = selectedPhotos.has(photoName);
                const isSaved = savedPhotos.has(photoName);
                const isDeleted = deletedPhotos.has(photoName);
                const isEdited = Boolean(edits[photoName]);
                const scene = sceneOf.get(photoName);
                // A bar's end is square where its scene carries on, whether
                // into the next thumbnail, which it reaches across to, or past
                // the edge of the strip, so a burst longer than the strip
                // reads as cut off rather than over.
                const sceneBar = [
                    'carousel-scene-bar',
                    scene ? `in-scene scene-tone-${scene.tone}` : '',
                    photoIndex > 0 && continuesNext(photoIndex - 1) ? 'continues-prev' : '',
                    continuesNext(photoIndex) ? 'continues-next' : '',
                    continuesNext(photoIndex) && carouselIndexes[i + 1] === photoIndex + 1 ? 'joins-next' : '',
                ].filter(Boolean).join(' ');
                return (
                    <div key={i} className="carousel-item">
                        <div
                            className={`carousel-thumbnail ${photoIndex === currentIndex ? 'active' : ''} ${isSaved ? 'saved' : (isDeleted ? 'deleted' : (isSelected ? 'selected' : ''))} ${isEdited ? 'edited' : ''}`}
                            onClick={() => setCurrentIndex(photoIndex)}
                            title={thumbnailTitle(photoName, isEdited, scene)}
                        >
                            {isVideo(photoName) ? (
                                <div className="video-thumbnail" aria-label={`video-${photoName}`}>▶</div>
                            ) : (
                                <img
                                    src={thumbnailUrl(currentDirectory, photoName, photoVersions[photoName])}
                                    alt={`thumbnail-${photoName}`}
                                />
                            )}
                            {isEdited && <span className="thumbnail-edited-badge" title="Edited">✎</span>}
                            {gifIndex.has(photoName) && <span className="thumbnail-gif-badge" title={`Frame ${gifIndex.get(photoName)} of the GIF`}>GIF {gifIndex.get(photoName)}</span>}
                        </div>
                        {/* Every thumbnail keeps a bar, empty outside a scene, so the strip stays level */}
                        <span className={sceneBar} aria-hidden="true" />
                    </div>
                );
            })}
        </div>
    );
}

function ThumbnailGrid({ photos, currentIndex, setCurrentIndex, currentDirectory, selectedPhotos, savedPhotos, deletedPhotos, edits = {}, photoVersions = {}, sceneOf = NO_SCENES, gifIndex = NO_GIF_FRAMES }) {
    return (
        <div className="thumbnail-grid">
            {photos.map((photoName, index) => {
                const isSelected = selectedPhotos.has(photoName);
                const isSaved = savedPhotos.has(photoName);
                const isDeleted = deletedPhotos.has(photoName);
                const isEdited = Boolean(edits[photoName]);
                const scene = sceneOf.get(photoName);
                return (
                    <div
                        key={photoName}
                        className={`thumbnail-grid-item ${index === currentIndex ? 'active' : ''} ${isSaved ? 'saved' : (isDeleted ? 'deleted' : (isSelected ? 'selected' : ''))} ${isEdited ? 'edited' : ''}`}
                        onClick={() => setCurrentIndex(index)}
                        title={thumbnailTitle(photoName, isEdited, scene)}
                    >
                        {isVideo(photoName) ? (
                            <div className="video-thumbnail" aria-label={`video-${photoName}`}>▶</div>
                        ) : (
                            <img
                                src={thumbnailUrl(currentDirectory, photoName, photoVersions[photoName])}
                                alt={photoName}
                                loading="lazy"
                            />
                        )}
                        {isEdited && <span className="thumbnail-edited-badge" title="Edited">✎</span>}
                        {gifIndex.has(photoName) && <span className="thumbnail-gif-badge" title={`Frame ${gifIndex.get(photoName)} of the GIF`}>GIF {gifIndex.get(photoName)}</span>}
                        {scene && (
                            <span className={`thumbnail-scene-badge scene-tone-${scene.tone}`} aria-hidden="true">
                                {scene.position}/{scene.members.length}
                            </span>
                        )}
                        <div className="thumbnail-grid-label">{photoName}</div>
                    </div>
                );
            })}
        </div>
    );
}

export default App;
