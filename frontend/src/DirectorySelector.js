import React, { useEffect, useId, useRef, useState } from 'react';

// An opened folder's name is an id, so it goes by its label.
const directoryName = (dir) => dir.label || dir.name;

// Sessions read "2025-12-11 Holiday Party (12 / 200)" in the selector: how many
// of the folder's photos made it into its selected/ folder, so an old import's
// yield is visible without opening it.
const formatDirectoryLabel = (dir) =>
    `${directoryName(dir)} (${dir.missing ? 'not found' : `${dir.selected_count} / ${dir.photo_count}`})`;

// Every word typed has to appear somewhere in the folder's name, in any order,
// so "hike 2025" finds "2025-11-02 Hike". The counts are not searched: a "12"
// is meant as a date.
export const filterDirectories = (directories, query) => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return directories.filter(dir => {
        const name = directoryName(dir).toLowerCase();
        return words.every(word => name.includes(word));
    });
};

const LIST_MAX_HEIGHT = 300;
const LIST_MARGIN = 12; // The gap to the field plus a little air at the window's edge

// The session dropdown. Closed, it shows the open session; focusing it empties
// the field for a search and lists the sessions that match. Folders opened from
// outside the library come first, under a heading of their own.
function DirectorySelector({ directories, value, onChange }) {
    const [isOpen, setIsOpen] = useState(false);
    const [query, setQuery] = useState('');
    const [highlighted, setHighlighted] = useState(0);
    const [placement, setPlacement] = useState({ up: false, maxHeight: LIST_MAX_HEIGHT });
    const inputRef = useRef(null);
    const activeRef = useRef(null);
    const wrapRef = useRef(null);
    const listId = useId();

    const hasFolders = directories.some(dir => dir.folder);
    const ordered = [...directories.filter(dir => dir.folder), ...directories.filter(dir => !dir.folder)];
    const current = directories.find(dir => dir.name === value);
    const currentLabel = current ? formatDirectoryLabel(current) : value;
    const matches = filterDirectories(ordered, query);
    // The list can shrink under the highlight when the sessions are refetched.
    const active = Math.min(highlighted, matches.length - 1);

    useEffect(() => {
        if (isOpen) activeRef.current?.scrollIntoView?.({ block: 'nearest' });
    }, [isOpen, active, query]);

    // A press on a zoomed photo or the editor's preview prevents the default that
    // would have blurred the field, so an outside press blurs it here.
    useEffect(() => {
        if (!isOpen) return undefined;
        const handlePress = (e) => {
            if (!wrapRef.current?.contains(e.target)) inputRef.current?.blur();
        };
        document.addEventListener('pointerdown', handlePress, true);
        return () => document.removeEventListener('pointerdown', handlePress, true);
    }, [isOpen]);

    const open = () => {
        setQuery('');
        setHighlighted(Math.max(0, ordered.findIndex(dir => dir.name === value)));
        // The field sits low in the sidebar, so on a short window the list has
        // to open upwards to be seen.
        const rect = inputRef.current.getBoundingClientRect();
        const below = window.innerHeight - rect.bottom - LIST_MARGIN;
        const above = rect.top - LIST_MARGIN;
        const up = below < LIST_MAX_HEIGHT && above > below;
        setPlacement({ up, maxHeight: Math.min(LIST_MAX_HEIGHT, up ? above : below) });
        setIsOpen(true);
    };

    // Closing always gives up focus, which hands the keyboard back to the
    // review shortcuts; the blur handler does the closing.
    const close = () => inputRef.current?.blur();

    const choose = (dir) => {
        // Re-choosing the open session must not reset it.
        if (dir.name !== value) onChange(dir.name);
        close();
    };

    const handleKeyDown = (e) => {
        // The editor closes on any Escape that reaches the window, which would
        // throw away its unsaved adjustments.
        if (e.key === 'Escape') e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const step = e.key === 'ArrowDown' ? 1 : -1;
            setHighlighted(Math.max(0, Math.min(matches.length - 1, active + step)));
        } else if (e.key === 'Enter') {
            e.preventDefault();
            if (matches[active]) choose(matches[active]);
        } else if (e.key === 'Escape') {
            e.preventDefault();
            close();
        }
    };

    return (
        <div className="directory-selector-wrap" ref={wrapRef}>
            <input
                ref={inputRef}
                type="text"
                role="combobox"
                className="directory-selector"
                aria-label="Imported folder"
                aria-expanded={isOpen}
                aria-controls={listId}
                aria-autocomplete="list"
                aria-activedescendant={isOpen && matches[active] ? `${listId}-${active}` : undefined}
                autoComplete="off"
                spellCheck={false}
                title={currentLabel}
                placeholder="Search folders..."
                value={isOpen ? query : currentLabel}
                onFocus={open}
                onBlur={() => setIsOpen(false)}
                onChange={(e) => { setQuery(e.target.value); setHighlighted(0); }}
                onKeyDown={handleKeyDown}
            />
            {isOpen && (
                // Pressing the mouse in the list must not blur the input, which
                // would close the list before the click lands.
                <div
                    className={`directory-options ${placement.up ? 'up' : ''}`}
                    style={{ maxHeight: placement.maxHeight }}
                    onMouseDown={(e) => e.preventDefault()}
                >
                    <ul id={listId} role="listbox" aria-label="Imported folders">
                        {matches.map((dir, i) => (<React.Fragment key={dir.name}>
                            {hasFolders && (i === 0 || Boolean(dir.folder) !== Boolean(matches[i - 1].folder)) && (
                                <li role="presentation" className="directory-group">
                                    {dir.folder ? 'Folders' : 'Imported sessions'}
                                </li>
                            )}
                            <li
                                id={`${listId}-${i}`}
                                ref={i === active ? activeRef : null}
                                role="option"
                                title={dir.path}
                                aria-selected={dir.name === value}
                                className={`directory-option ${i === active ? 'active' : ''} ${dir.name === value ? 'current' : ''}`}
                                onMouseMove={() => setHighlighted(i)}
                                onClick={() => choose(dir)}
                            >
                                {formatDirectoryLabel(dir)}
                            </li>
                        </React.Fragment>))}
                    </ul>
                    {matches.length === 0 && (
                        <div className="directory-no-matches" role="status">No matching folders</div>
                    )}
                </div>
            )}
        </div>
    );
}

export default DirectorySelector;
