document.addEventListener('DOMContentLoaded', async () => {
    // Main form elements
    const addQueryForm = document.getElementById('add-query-form');
    const queryTitleInput = document.getElementById('query-title');
    const queryTextInput = document.getElementById('query-text');
    const queryTagsInput = document.getElementById('query-tags');
    const queryList = document.getElementById('query-list');
    const searchBox = document.getElementById('search-box');
    
    // Tags filter elements
    const tagsList = document.getElementById('tags-list');

    // Edit Modal Elements
    const editModal = new bootstrap.Modal(document.getElementById('edit-query-modal'));
    const editQueryIdInput = document.getElementById('edit-query-id');
    const editQueryTitleInput = document.getElementById('edit-query-title');
    const editQueryTextInput = document.getElementById('edit-query-text');
    const editQueryTagsInput = document.getElementById('edit-query-tags');
    const saveQueryButton = document.getElementById('save-query-button');

    // Share Modal Elements
    const shareModal = new bootstrap.Modal(document.getElementById('share-link-modal'));
    const shareLinkInput = document.getElementById('share-link-input');
    const copyShareLinkButton = document.getElementById('copy-share-link-button');
    const shareChangeDays = document.getElementById('share-change-days');

    // History Modal Elements
    const historyModal = new bootstrap.Modal(document.getElementById('history-modal'));
    const historyList = document.getElementById('history-list');

    // Trash Modal Elements
    const trashModal = new bootstrap.Modal(document.getElementById('trash-modal'));
    const trashList = document.getElementById('trash-list');
    const emptyTrashButton = document.getElementById('empty-trash-button');

    // --- Auth & Globals ---

    // Older versions saved the password here in plain text; delete any that is left
    localStorage.removeItem('loginPassword');

    const token = localStorage.getItem('token');
    if (!token) {
        window.location.href = 'auth.html';
        return;
    }

    const API_URL = '/api';
    let allQueries = [];
    let activeTagFilter = null;
    let folders = [];

    // The open folder is kept in the browser's history and not in the address. The address stays clean,
    // and the back button and refresh still work.
    const getOpenFolder = () => folders.find(folder => folder._id === history.state?.folderId) || null;
    const goToFolder = (folderId) => {
        if ((folderId || null) === (history.state?.folderId || null)) return;
        history.pushState({ folderId: folderId || null }, '', window.location.pathname);
        showOpenFolder();
    };
    // The address used to be /#folder=... or /#, so clean up old bookmarks
    const cleanAddress = () => {
        if (!window.location.href.includes('#')) return;
        const folderId = window.location.hash.match(/^#folder=([0-9a-f]{24})$/)?.[1] || null;
        history.replaceState({ folderId }, '', window.location.pathname);
    };
    cleanAddress();
    const folderOf = (query) => folders.find(folder => folder._id === query.folder) || null;

    // --- Theme Toggle Logic ---
    const themeToggle = document.getElementById('theme-toggle');
    const themeToggleMobile = document.getElementById('theme-toggle-mobile');
    
    const currentTheme = localStorage.getItem('theme') || 'dark';
    document.documentElement.setAttribute('data-theme', currentTheme);
    updateThemeIcon(currentTheme);

    const handleThemeToggle = () => {
        const newTheme = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', newTheme);
        localStorage.setItem('theme', newTheme);
        updateThemeIcon(newTheme);
    };

    themeToggle.addEventListener('click', handleThemeToggle);
    themeToggleMobile.addEventListener('click', handleThemeToggle);

    function updateThemeIcon(theme) {
        const desktopIcon = themeToggle.querySelector('i');
        const mobileIcon = themeToggleMobile.querySelector('.theme-icon-mobile');
        
        if (theme === 'light') {
            desktopIcon.className = 'bi bi-sun-fill';
            mobileIcon.className = 'bi bi-sun-fill theme-icon-mobile';
        } else {
            desktopIcon.className = 'bi bi-moon-stars';
            mobileIcon.className = 'bi bi-moon-stars theme-icon-mobile';
        }
    }

    // --- Logout Logic ---
    const handleLogout = () => {
        localStorage.removeItem('token');
        localStorage.removeItem('username');
        window.location.href = 'auth.html';
    };

    document.getElementById('logout-button').addEventListener('click', handleLogout);
    document.getElementById('logout-button-mobile').addEventListener('click', handleLogout);

    const authHeaders = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
    };
    
    // --- Utility Functions ---
    const processTags = (tagsString) => {
        return tagsString.split(',').map(tag => tag.trim().toLowerCase()).filter(tag => tag);
    };

    function escapeHTML(str) {
        if (typeof str !== 'string') return '';
        const p = document.createElement('p');
        p.appendChild(document.createTextNode(str));
        return p.innerHTML;
    }

    // --- API Functions ---

    const fetchAllData = async () => {
        await Promise.all([fetchQueries(), fetchTags()]);
    };

    const fetchQueries = async () => {
        try {
            // Together, so that queries never show up outside their folder for a moment
            const responses = await Promise.all(['queries', 'folders'].map(name => fetch(`${API_URL}/${name}`, { headers: authHeaders })));
            if (responses.some(response => response.status === 401)) {
                handleLogout(); // the login expired; keeps the theme and remembered username
                return;
            }
            if (!responses.every(response => response.ok)) throw new Error('Failed to fetch queries.');
            [allQueries, folders] = await Promise.all(responses.map(response => response.json()));
            showFolderChoice();
            showMatchingQueries();
        } catch (error) {
            console.error(error.message);
            queryList.innerHTML = '<p class="text-center text-danger">Error loading queries.</p>';
        }
    };
    
    const fetchTags = async () => {
        try {
            const response = await fetch(`${API_URL}/tags`, { headers: authHeaders });
            if (!response.ok) throw new Error('Failed to fetch tags.');
            const tags = await response.json();
            if (activeTagFilter && !tags.includes(activeTagFilter)) {
                activeTagFilter = null; // no query uses this tag anymore, so it has no button to turn it off
                showMatchingQueries();
            }
            renderTags(tags);
        } catch (error) {
            console.error(error.message);
        }
    };

    const addQuery = async (title, text, tags, folderId) => {
        try {
            const response = await fetch(`${API_URL}/queries`, {
                method: 'POST',
                headers: authHeaders,
                body: JSON.stringify({ title, text, tags, folderId }),
            });
            if (!response.ok) throw new Error('Failed to save query.');
            addQueryForm.reset();
            // Go where the new query is, so it is never hidden by a filter, a search, or another folder
            activeTagFilter = null;
            searchBox.value = '';
            goToFolder(folderId);
            queryFolderSelect.value = folderId || '';
            fetchAllData();
        } catch (error) {
            console.error(error.message);
            alert('Failed to save your query.');
        }
    };

    const deleteQuery = async (queryId) => {
        const query = allQueries.find(q => q._id === queryId);
        const sharedNote = query && hasWorkingLink(query) ? ' Its shared link will stop working until you restore it.' : '';
        if (!confirm(`Move this query to the trash? You can restore it for 30 days.${sharedNote}`)) return;
        try {
            const response = await fetch(`${API_URL}/queries/${queryId}`, { 
                method: 'DELETE',
                headers: authHeaders 
            });
            if (!response.ok) throw new Error('Failed to delete query.');
            fetchAllData();
        } catch (error) {
            console.error(error.message);
            alert('Failed to delete the query.');
        }
    };

    const updateQuery = async (queryId, title, text, tags) => {
        try {
            const response = await fetch(`${API_URL}/queries/${queryId}`, {
                method: 'PUT',
                headers: authHeaders,
                body: JSON.stringify({ title, text, tags }),
            });
            if (!response.ok) throw new Error('Failed to update query.');
            editModal.hide();
            fetchAllData();
        } catch (error) {
            console.error(error.message);
            alert('Failed to update the query.');
        }
    };

    const togglePin = async (queryId) => {
        try {
            const response = await fetch(`${API_URL}/queries/${queryId}/pin`, {
                method: 'PATCH',
                headers: authHeaders,
            });
            if (!response.ok) throw new Error('Failed to toggle pin.');
            fetchAllData();
        } catch (error) {
            console.error(error.message);
            alert('Failed to pin/unpin the query.');
        }
    };

    // --- Sharing ---

    let sharedQuery = null; // the query in the share window

    const hasWorkingLink = (query) =>
        Boolean(query.isPublic && query.shareId && (!query.shareExpiresAt || new Date(query.shareExpiresAt) > new Date()));

    // "7" -> 7, "forever" -> null
    const daysFrom = (select) => (select.value === 'forever' ? null : Number(select.value));

    const renderShare = () => {
        const isShared = hasWorkingLink(sharedQuery);
        document.getElementById('share-create').classList.toggle('d-none', isShared);
        document.getElementById('share-manage').classList.toggle('d-none', !isShared);
        shareChangeDays.value = '';
        if (!isShared) return;

        const { shareId, shareExpiresAt } = sharedQuery;
        shareLinkInput.value = `${window.location.origin}/share.html?id=${shareId}`;
        document.getElementById('share-expiry').textContent = shareExpiresAt
            ? `It stops working on ${new Date(shareExpiresAt).toLocaleString()}.`
            : 'It works until you turn it off.';
    };

    // Creates or changes the link, or turns it off, then shows the result in the window and the list
    const changeShare = async (method, body, getChanges, failureMessage) => {
        const query = sharedQuery;
        try {
            const response = await fetch(`${API_URL}/queries/${query._id}/share`, {
                method,
                headers: authHeaders,
                body: body && JSON.stringify(body),
            });
            if (!response.ok) throw new Error(failureMessage);
            Object.assign(query, getChanges(await response.json()));
            showMatchingQueries();
        } catch (error) {
            console.error(error.message);
            alert(failureMessage);
        }
        renderShare();
    };

    const saveShare = (expiresInDays) => changeShare('POST', { expiresInDays },
        ({ shareId, shareExpiresAt }) => ({ isPublic: true, shareId, shareExpiresAt }), 'Failed to save the link.');

    const stopSharing = () => changeShare('DELETE', undefined,
        () => ({ isPublic: false, shareId: undefined, shareExpiresAt: undefined }), 'Failed to turn off the link.');

    // --- History ---

    let historyQueryId = null; // the query in the history window

    const fetchHistory = async () => {
        const queryId = historyQueryId;
        try {
            const response = await fetch(`${API_URL}/queries/${queryId}/versions`, { headers: authHeaders });
            if (response.status === 401) {
                handleLogout();
                return;
            }
            if (!response.ok) throw new Error('Failed to fetch earlier versions.');
            const versions = await response.json();
            if (queryId === historyQueryId) renderHistory(versions); // not if another query was opened meanwhile
        } catch (error) {
            console.error(error.message);
            historyList.innerHTML = '<p class="text-center text-danger">Error loading earlier versions.</p>';
        }
    };

    const renderHistory = (versions) => {
        if (versions.length === 0) {
            historyList.innerHTML = '<p class="text-center my-4">No earlier versions. They appear here after you edit this query.</p>';
            return;
        }

        historyList.innerHTML = versions.map(version => `
            <div class="saved-item" data-id="${version._id}">
                <div class="d-flex flex-column flex-sm-row justify-content-between gap-2">
                    <div>
                        <h6 class="mb-1">${escapeHTML(version.title)}</h6>
                        <small>Saved ${new Date(version.savedAt).toLocaleString()}</small>
                    </div>
                    <div class="text-nowrap">
                        <button type="button" class="btn btn-sm btn-outline-primary restore-version-btn">
                            <i class="bi bi-arrow-counterclockwise"></i> Restore
                        </button>
                    </div>
                </div>
                <div class="mt-1">${version.tags.map(tag => `<span class="badge bg-secondary me-1">${escapeHTML(tag)}</span>`).join('')}</div>
                <pre class="mt-2 mb-0">${escapeHTML(version.text)}</pre>
            </div>
        `).join('');
    };

    const restoreVersion = async (versionId) => {
        try {
            const response = await fetch(`${API_URL}/queries/${historyQueryId}/versions/${versionId}/restore`, {
                method: 'POST',
                headers: authHeaders,
            });
            if (!response.ok) throw new Error('Failed to restore version.');
            historyModal.hide();
            fetchAllData();
        } catch (error) {
            console.error(error.message);
            alert('Failed to restore that version.');
            fetchHistory();
        }
    };

    // --- Folders ---

    const queryFolderSelect = document.getElementById('query-folder');
    const folderNameModal = new bootstrap.Modal(document.getElementById('folder-name-modal'));
    const folderNameInput = document.getElementById('folder-name');
    const folderNameError = document.getElementById('folder-name-error');
    const moveModal = new bootstrap.Modal(document.getElementById('move-modal'));
    const moveFolderSelect = document.getElementById('move-folder');
    const moveNewFolderInput = document.getElementById('move-new-folder');
    const moveError = document.getElementById('move-error');
    const addToFolderModal = new bootstrap.Modal(document.getElementById('add-to-folder-modal'));
    const addToFolderForm = document.getElementById('add-to-folder-form');
    const addToFolderSave = document.getElementById('add-to-folder-save');
    const addToFolderError = document.getElementById('add-to-folder-error');

    // Returns the answer, or throws an error with a message for the user
    const sendFolderChange = async (method, path, body) => {
        let response;
        try {
            response = await fetch(`${API_URL}${path}`, { method, headers: authHeaders, body: body && JSON.stringify(body) });
        } catch {
            throw new Error('Could not connect to the server.');
        }
        if (response.status === 401) handleLogout();
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || 'Something went wrong. Please try again.');
        return data;
    };

    const moveQueries = (queryIds, folderId) => sendFolderChange('POST', '/queries/move', { queryIds, folderId });

    const folderOptions = () => [
        '<option value="">No folder</option>',
        ...folders.map(folder => `<option value="${folder._id}">${escapeHTML(folder.name)}</option>`),
    ].join('');

    // The folder field of the "New Query" form. Keeps what was chosen; at first that is the open folder.
    let hasFolderChoice = false;
    const showFolderChoice = () => {
        const chosen = hasFolderChoice ? queryFolderSelect.value : getOpenFolder()?._id;
        hasFolderChoice = true;
        queryFolderSelect.innerHTML = folderOptions();
        queryFolderSelect.value = folders.some(folder => folder._id === chosen) ? chosen : '';
        document.getElementById('query-folder-field').classList.toggle('d-none', folders.length === 0);
    };

    const renderFolders = (openFolder, isFiltering) => {
        document.getElementById('open-folder').classList.toggle('d-none', !openFolder);
        document.getElementById('open-folder-name').textContent = openFolder?.name || '';

        const folderList = document.getElementById('folder-list');
        folderList.classList.toggle('d-none', Boolean(openFolder) || isFiltering || folders.length === 0);
        folderList.innerHTML = folders.map(folder => {
            const count = allQueries.filter(query => query.folder === folder._id).length;
            return `
                <button type="button" class="folder-card" data-folder-id="${folder._id}">
                    <i class="bi bi-folder-fill"></i>
                    <span>
                        <span class="fw-bold">${escapeHTML(folder.name)}</span><br>
                        ${count} ${count === 1 ? 'query' : 'queries'}
                    </span>
                </button>
            `;
        }).join('');
    };

    const showOpenFolder = () => {
        activeTagFilter = null;
        searchBox.value = '';
        document.querySelectorAll('#tags-list .btn').forEach(b => b.classList.remove('active'));
        queryFolderSelect.value = getOpenFolder()?._id || '';
        showMatchingQueries();
    };
    window.addEventListener('popstate', () => { // the browser's back or forward button was used
        cleanAddress();
        showOpenFolder();
    });

    // The folders on the main page, and the folder labels on search results
    document.addEventListener('click', (e) => {
        const target = e.target.closest('[data-folder-id]');
        if (target) goToFolder(target.dataset.folderId);
    });

    // Back to the main page without loading it again
    document.querySelectorAll('.main-page-link').forEach(link => {
        link.addEventListener('click', (e) => {
            if (e.ctrlKey || e.metaKey || e.shiftKey) return; // opens a new tab or window
            e.preventDefault();
            goToFolder(null);
            window.scrollTo(0, 0);
        });
    });

    // Runs action when the form is sent. Closes the window if it worked, and otherwise shows why not.
    const onFolderSubmit = (formId, modal, errorDiv, action) => {
        const form = document.getElementById(formId);
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const button = document.querySelector(`#${formId} [type="submit"], [type="submit"][form="${formId}"]`);
            errorDiv.textContent = '';
            button.disabled = true;
            try {
                await action();
                modal.hide();
            } catch (error) {
                errorDiv.textContent = error.message;
            } finally {
                button.disabled = false;
            }
            fetchAllData();
        });
    };

    // New folder, and rename
    let renamedFolder = null; // null while making a new folder
    const openFolderName = (folder) => {
        renamedFolder = folder;
        document.getElementById('folderNameModalLabel').textContent = folder ? 'Rename folder' : 'New folder';
        folderNameInput.value = folder?.name || '';
        folderNameError.textContent = '';
        folderNameModal.show();
    };
    document.getElementById('folder-name-modal').addEventListener('shown.bs.modal', () => folderNameInput.select());
    document.getElementById('new-folder-button').addEventListener('click', () => openFolderName(null));
    document.getElementById('rename-folder-button').addEventListener('click', () => openFolderName(getOpenFolder()));
    onFolderSubmit('folder-name-form', folderNameModal, folderNameError, async () => {
        const name = folderNameInput.value;
        if (renamedFolder) {
            await sendFolderChange('PUT', `/folders/${renamedFolder._id}`, { name });
            return;
        }
        const folder = await sendFolderChange('POST', '/folders', { name });
        folders.push(folder); // so that it can be opened before everything is loaded again
        showFolderChoice();
        goToFolder(folder._id);
    });

    document.getElementById('delete-folder-button').addEventListener('click', async () => {
        const folder = getOpenFolder();
        if (!confirm(`Delete the folder "${folder.name}"? Its queries are kept, and go back to the main page.`)) return;
        try {
            await sendFolderChange('DELETE', `/folders/${folder._id}`);
            goToFolder(null);
        } catch (error) {
            alert(error.message);
        }
        fetchAllData();
    });

    // Move one query
    const NEW_FOLDER = 'new';
    let movedQueryId = null;
    const showNewFolderField = () => {
        const isNew = moveFolderSelect.value === NEW_FOLDER;
        document.getElementById('move-new-folder-field').classList.toggle('d-none', !isNew);
        moveNewFolderInput.required = isNew;
        if (isNew) moveNewFolderInput.focus();
    };
    const openMove = (query) => {
        movedQueryId = query._id;
        document.getElementById('move-query-title').textContent = query.title;
        moveFolderSelect.innerHTML = `${folderOptions()}<option value="${NEW_FOLDER}">New folder...</option>`;
        moveFolderSelect.value = folderOf(query)?._id || '';
        moveNewFolderInput.value = '';
        moveError.textContent = '';
        showNewFolderField();
        moveModal.show();
    };
    moveFolderSelect.addEventListener('change', showNewFolderField);
    onFolderSubmit('move-form', moveModal, moveError, async () => {
        let folderId = moveFolderSelect.value || null;
        if (folderId === NEW_FOLDER) {
            folderId = (await sendFolderChange('POST', '/folders', { name: moveNewFolderInput.value }))._id;
        }
        await moveQueries([movedQueryId], folderId);
    });

    // Add many queries to the open folder
    const pickedQueryIds = () => [...addToFolderForm.querySelectorAll('input:checked')].map(input => input.value);
    const showPickedCount = () => {
        const count = pickedQueryIds().length;
        addToFolderSave.disabled = count === 0;
        addToFolderSave.textContent = count === 0 ? 'Add' : `Add ${count}`;
    };
    document.getElementById('add-to-folder-button').addEventListener('click', () => {
        const openFolder = getOpenFolder();
        // Queries without a folder first, because those are the ones most likely to be added
        const others = allQueries.filter(query => folderOf(query) !== openFolder)
            .sort((a, b) => Boolean(folderOf(a)) - Boolean(folderOf(b)));
        document.getElementById('addToFolderModalLabel').textContent = `Add queries to "${openFolder.name}"`;
        addToFolderError.textContent = '';
        addToFolderForm.innerHTML = others.map(query => {
            const folder = folderOf(query);
            return `
                <div class="form-check pick-query">
                    <input class="form-check-input" type="checkbox" id="pick-${query._id}" value="${query._id}">
                    <label class="form-check-label" for="pick-${query._id}">
                        ${escapeHTML(query.title)}
                        ${folder ? `<span class="badge bg-secondary"><i class="bi bi-folder"></i> ${escapeHTML(folder.name)}</span>` : ''}
                    </label>
                </div>
            `;
        }).join('') || '<p class="text-center my-4">All your queries are already in this folder.</p>';
        showPickedCount();
        addToFolderModal.show();
    });
    addToFolderForm.addEventListener('change', showPickedCount);
    onFolderSubmit('add-to-folder-form', addToFolderModal, addToFolderError, () => moveQueries(pickedQueryIds(), getOpenFolder()._id));

    // --- Trash ---

    const fetchTrash = async () => {
        try {
            const response = await fetch(`${API_URL}/trash`, { headers: authHeaders });
            if (response.status === 401) {
                handleLogout();
                return;
            }
            if (!response.ok) throw new Error('Failed to fetch the trash.');
            renderTrash(await response.json());
        } catch (error) {
            console.error(error.message);
            emptyTrashButton.disabled = true;
            trashList.innerHTML = '<p class="text-center text-danger">Error loading the trash.</p>';
        }
    };

    // Restores or deletes, then shows what is left
    const changeTrash = async (method, path, failureMessage) => {
        try {
            const response = await fetch(`${API_URL}/trash${path}`, { method, headers: authHeaders });
            if (!response.ok) throw new Error(failureMessage);
        } catch (error) {
            console.error(error.message);
            alert(failureMessage);
        }
        await fetchTrash();
    };

    const renderTrash = (queries) => {
        emptyTrashButton.disabled = queries.length === 0;
        if (queries.length === 0) {
            trashList.innerHTML = '<p class="text-center my-4">The trash is empty.</p>';
            return;
        }

        trashList.innerHTML = queries.map(query => {
            const days = Math.max(1, Math.ceil((new Date(query.removedAt) - Date.now()) / (24 * 60 * 60 * 1000)));
            return `
                <div class="saved-item" data-id="${query._id}">
                    <div class="d-flex flex-column flex-sm-row justify-content-between gap-2">
                        <div>
                            <h6 class="mb-1">${escapeHTML(query.title)}</h6>
                            <small>Deleted ${new Date(query.deletedAt).toLocaleDateString()}, gone for good in ${days} ${days === 1 ? 'day' : 'days'}</small>
                        </div>
                        <div class="text-nowrap">
                            <button type="button" class="btn btn-sm btn-outline-primary restore-btn">
                                <i class="bi bi-arrow-counterclockwise"></i> Restore
                            </button>
                            <button type="button" class="btn btn-sm btn-outline-danger delete-forever-btn">Delete forever</button>
                        </div>
                    </div>
                    <pre class="mt-2 mb-0">${escapeHTML(query.text)}</pre>
                </div>
            `;
        }).join('');
    };

    // --- Rendering ---

    // The only way the list is drawn, so it always agrees with the open folder, the chosen tag, and the search box.
    // The main page shows the folders and the queries outside them, but a tag or a search there looks in all folders.
    const showMatchingQueries = () => {
        const searchTerm = searchBox.value.toLowerCase();
        const isFiltering = Boolean(activeTagFilter || searchTerm);
        const openFolder = getOpenFolder();
        const queries = allQueries.filter(q =>
            (openFolder || !isFiltering ? folderOf(q) === openFolder : true) &&
            (!activeTagFilter || (q.tags || []).includes(activeTagFilter)) &&
            (q.title.toLowerCase().includes(searchTerm) || q.text.toLowerCase().includes(searchTerm))
        );

        let emptyMessage = 'No queries match.';
        if (!isFiltering && openFolder) emptyMessage = 'This folder is empty. Use "Add queries" to fill it.';
        else if (allQueries.length === 0) emptyMessage = 'No queries saved yet.';
        else if (!isFiltering) emptyMessage = 'All your queries are in folders.';

        searchBox.placeholder = openFolder ? 'Search in this folder...' : 'Search queries...';
        renderFolders(openFolder, isFiltering);
        renderQueries(queries, emptyMessage, !openFolder);
    };

    const renderQueries = (queries, emptyMessage, showFolderNames) => {
        queryList.innerHTML = '';
        if (queries.length === 0) {
            queryList.innerHTML = `<p class="text-center text-muted">${emptyMessage}</p>`;
            return;
        }

        queries.forEach(query => {
            const queryItem = document.createElement('div');
            queryItem.className = `list-group-item ${query.isPinned ? 'border-primary' : ''}`;
            queryItem.dataset.id = query._id;
            
            const tagsHtml = (query.tags || []).map(tag => `<span class="badge bg-secondary me-1">${escapeHTML(tag)}</span>`).join('');
            const sharedHtml = hasWorkingLink(query) ? '<span class="badge bg-primary me-1"><i class="bi bi-link-45deg"></i> Shared</span>' : '';
            const folder = showFolderNames && folderOf(query);
            const folderHtml = folder ? `<button type="button" class="badge bg-secondary border-0 me-1" data-folder-id="${folder._id}"><i class="bi bi-folder"></i> ${escapeHTML(folder.name)}</button>` : '';
            const pinClass = query.isPinned ? 'active text-warning' : 'text-muted';

            queryItem.innerHTML = `
                <div class="d-flex w-100 justify-content-between align-items-start">
                    <div>
                        <h5 class="mb-1">
                            ${query.isPinned ? '<i class="bi bi-pin-angle-fill text-primary me-2 pinned-icon"></i>' : ''}
                            ${escapeHTML(query.title)}
                        </h5>
                    </div>
                    <div class="d-flex align-items-center">
                        <button class="btn btn-link p-0 me-3 pin-btn ${pinClass}" title="${query.isPinned ? 'Unpin' : 'Pin'}">
                            <i class="bi ${query.isPinned ? 'bi-pin-angle-fill' : 'bi-pin-angle'}"></i>
                        </button>
                        <small>${new Date(query.createdAt).toLocaleString()}</small>
                    </div>
                </div>
                <div class="mb-2">${folderHtml}${sharedHtml}${tagsHtml}</div>
                <div class="query-content mt-2">
                    <pre><code class="sql">${escapeHTML(query.text)}</code></pre>
                </div>
                <div class="query-actions text-end mt-2">
                    <button class="btn btn-sm btn-outline-info share-btn">
                        <i class="bi bi-share"></i> Share
                    </button>
                    <button class="btn btn-sm btn-outline-secondary history-btn">
                        <i class="bi bi-clock-history"></i> History
                    </button>
                    <button class="btn btn-sm btn-outline-secondary move-btn">
                        <i class="bi bi-folder-symlink"></i> Move
                    </button>
                    <button class="btn btn-sm btn-outline-primary edit-btn">
                        <i class="bi bi-pencil-square"></i> Edit
                    </button>
                    <button class="btn btn-sm btn-outline-secondary copy-btn">
                        <i class="bi bi-clipboard"></i> Copy
                    </button>
                    <button class="btn btn-sm btn-outline-danger delete-btn">
                        <i class="bi bi-trash"></i> Delete
                    </button>
                </div>
            `;
            queryList.appendChild(queryItem);
        });

        hljs.highlightAll();
    };
    
    const renderTags = (tags) => {
        tagsList.innerHTML = '';
        if (tags.length === 0) return;
        
        const clearButton = document.createElement('button');
        clearButton.className = 'btn btn-sm btn-outline-danger me-2';
        clearButton.textContent = 'Clear Filter';
        clearButton.id = 'clear-tag-filter';
        tagsList.appendChild(clearButton);

        tags.forEach(tag => {
            const tagButton = document.createElement('button');
            tagButton.className = 'btn btn-sm btn-outline-primary me-1';
            tagButton.classList.toggle('active', tag === activeTagFilter);
            tagButton.textContent = tag;
            tagButton.dataset.tag = tag;
            tagsList.appendChild(tagButton);
        });
    };

    // --- Event Listeners ---

    addQueryForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const title = queryTitleInput.value.trim();
        const text = queryTextInput.value.trim();
        const tags = processTags(queryTagsInput.value);
        if (title && text) addQuery(title, text, tags, queryFolderSelect.value || null);
    });

    queryList.addEventListener('click', (e) => {
        const target = e.target.closest('button');
        if (!target) return;

        const queryItem = target.closest('.list-group-item');
        const queryId = queryItem.dataset.id;

        if (target.classList.contains('delete-btn')) {
            deleteQuery(queryId);
        } else if (target.classList.contains('pin-btn')) {
            togglePin(queryId);
        } else if (target.classList.contains('copy-btn')) {
            const queryText = queryItem.querySelector('.query-content code').innerText;
            navigator.clipboard.writeText(queryText).then(() => {
                target.innerHTML = '<i class="bi bi-check-lg"></i> Copied!';
                target.classList.add('btn-success');
                setTimeout(() => { 
                    target.innerHTML = '<i class="bi bi-clipboard"></i> Copy';
                    target.classList.remove('btn-success');
                }, 2000);
            });
        } else if (target.classList.contains('edit-btn')) {
            const query = allQueries.find(q => q._id === queryId);
            if (query) {
                editQueryIdInput.value = query._id;
                editQueryTitleInput.value = query.title;
                editQueryTextInput.value = query.text;
                editQueryTagsInput.value = (query.tags || []).join(', ');
                editModal.show();
            }
        } else if (target.classList.contains('share-btn')) {
            sharedQuery = allQueries.find(q => q._id === queryId);
            document.getElementById('share-days').value = 'forever';
            renderShare();
            shareModal.show();
        } else if (target.classList.contains('move-btn')) {
            openMove(allQueries.find(q => q._id === queryId));
        } else if (target.classList.contains('history-btn')) {
            historyQueryId = queryId;
            historyList.innerHTML = '';
            historyModal.show();
            fetchHistory();
        }
    });

    document.getElementById('create-link-button').addEventListener('click', () => {
        saveShare(daysFrom(document.getElementById('share-days')));
    });

    shareChangeDays.addEventListener('change', () => saveShare(daysFrom(shareChangeDays)));

    document.getElementById('stop-sharing-button').addEventListener('click', () => {
        if (!confirm('Turn off this link? It will stop working for everyone who has it. Sharing again makes a new link.')) return;
        stopSharing();
    });

    historyList.addEventListener('click', (e) => {
        const target = e.target.closest('.restore-version-btn');
        if (!target) return;
        target.disabled = true;
        restoreVersion(target.closest('.saved-item').dataset.id);
    });

    document.querySelectorAll('.format-sql-btn').forEach(button => {
        button.addEventListener('click', () => {
            const textInput = document.getElementById(button.dataset.format);
            const message = button.nextElementSibling;
            message.textContent = '';
            if (!textInput.value.trim()) return;

            const formatted = formatSql(textInput.value);
            if (formatted === null) {
                message.textContent = 'This could not be formatted. Is it complete SQL?';
                textInput.addEventListener('input', () => { message.textContent = ''; }, { once: true });
                return;
            }
            // Typed in like a person would, because setting the value directly breaks undo (Ctrl+Z)
            textInput.focus();
            textInput.select();
            if (!document.execCommand('insertText', false, formatted)) textInput.value = formatted;
        });
    });

    saveQueryButton.addEventListener('click', () => {
        const isConfirming = saveQueryButton.dataset.confirming === 'true';

        if (isConfirming) {
            const id = editQueryIdInput.value;
            const title = editQueryTitleInput.value.trim();
            const text = editQueryTextInput.value.trim();
            const tags = processTags(editQueryTagsInput.value);
            if (id && title && text) {
                updateQuery(id, title, text, tags);
            }
            
            saveQueryButton.dataset.confirming = 'false';
            saveQueryButton.textContent = 'Save Changes';
            saveQueryButton.classList.replace('btn-warning', 'btn-primary');

        } else {
            saveQueryButton.dataset.confirming = 'true';
            saveQueryButton.textContent = 'Confirm Update?';
            saveQueryButton.classList.replace('btn-primary', 'btn-warning');

            setTimeout(() => {
                if (saveQueryButton.dataset.confirming === 'true') {
                    saveQueryButton.dataset.confirming = 'false';
                    saveQueryButton.textContent = 'Save Changes';
                    saveQueryButton.classList.replace('btn-warning', 'btn-primary');
                }
            }, 3000);
        }
    });
    
    document.getElementById('edit-query-modal').addEventListener('hidden.bs.modal', () => {
        document.querySelector('#edit-query-modal .format-sql-message').textContent = '';
        saveQueryButton.dataset.confirming = 'false';
        saveQueryButton.textContent = 'Save Changes';
        saveQueryButton.classList.replace('btn-warning', 'btn-primary');
    });

    document.getElementById('trash-button').addEventListener('click', () => {
        trashList.innerHTML = '';
        emptyTrashButton.disabled = true;
        trashModal.show();
        fetchTrash();
    });

    trashList.addEventListener('click', async (e) => {
        const target = e.target.closest('button');
        if (!target) return;
        const { id } = target.closest('.saved-item').dataset;

        if (target.classList.contains('restore-btn')) {
            target.disabled = true;
            await changeTrash('POST', `/${id}/restore`, 'Failed to restore the query.');
            fetchAllData();
        } else if (target.classList.contains('delete-forever-btn')) {
            if (!confirm('Delete this query forever? This cannot be undone.')) return;
            changeTrash('DELETE', `/${id}`, 'Failed to delete the query.');
        }
    });

    emptyTrashButton.addEventListener('click', () => {
        if (!confirm('Delete everything in the trash forever? This cannot be undone.')) return;
        changeTrash('DELETE', '', 'Failed to empty the trash.');
    });

    copyShareLinkButton.addEventListener('click', () => {
        shareLinkInput.select();
        document.execCommand('copy');
        const originalText = copyShareLinkButton.innerHTML;
        copyShareLinkButton.innerHTML = '<i class="bi bi-check-lg"></i> Copied!';
        setTimeout(() => {
            copyShareLinkButton.innerHTML = originalText;
        }, 2000);
    });

    tagsList.addEventListener('click', (e) => {
        const target = e.target;
        if (target.id === 'clear-tag-filter') {
            activeTagFilter = null;
            showMatchingQueries();
            document.querySelectorAll('#tags-list .btn').forEach(b => b.classList.remove('active'));
        } else if (target.dataset.tag) {
            activeTagFilter = target.dataset.tag;
            showMatchingQueries();

            document.querySelectorAll('#tags-list .btn').forEach(b => b.classList.remove('active'));
            target.classList.add('active');
        }
    });

    searchBox.addEventListener('input', showMatchingQueries);

    // --- Initial Load ---
    fetchAllData();
});