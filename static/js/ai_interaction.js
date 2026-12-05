document.addEventListener('DOMContentLoaded', () => {
    function t(key, defaultVal) {
        if (window.t) {
            return window.t(key, defaultVal);
        }
        return defaultVal;
    }
    console.log('AI Interaction script initialized');
    const chatContainer = document.getElementById('chat-container');
    const mainContent = document.querySelector('.main-content');
    const userInput = document.getElementById('user-input');
    const sendBtn = document.getElementById('send-btn');
    const conversationIdInput = document.getElementById('conversation-id');
    const historyList = document.getElementById('history-list');
    const historySearch = document.getElementById('history-search');
    const editBtn = document.getElementById('edit-btn');

    // Bottom chat elements
    const bottomChatContainer = document.getElementById('bottom-chat-container');
    const bottomChatInput = document.getElementById('chat-bottom-input');
    const bottomChatSendBtn = document.getElementById('chat-send-btn');
    const chatClearBtn = document.getElementById('chat-clear-btn');
    const chatPlusBtn = document.getElementById('chat-plus-btn');
    const chatDropdown = document.getElementById('chat-dropdown');
    const chatSearchTagsContainer = document.getElementById('chat-search-tags');
    const chatFileInput = document.getElementById('chat-attach-file-input');
    
    const topSearchContainer = document.getElementById('top-search-container');
    const searchTabs = document.querySelectorAll('#tab-all, #tab-fast-answer, #tab-map, #tab-alert');

    console.log('DOM Elements found:', { chatContainer, mainContent, userInput, sendBtn, bottomChatContainer });

    let currentEditingMessageId = null;
    let lastResponseData = null;
    let selectedMentionProduct = null;
    let activeTrigger = null; // '@'
    const mentionPopup = document.getElementById('product-mention-popup');
    const replyContext = document.getElementById('chat-reply-context');
    let allTabContent = chatContainer ? chatContainer.innerHTML : '';

    // Search tab: the ranked list is paged server-side, search_id pins it so rows never shift.
    let searchState = { query: '', page: 1, searchId: '' };
    // Agent tab: the transcript travels with every message as the authoritative
    // copy; the session id lets the server keep its own short memory alongside it.
    let chatHistory = [];
    const MAX_CHAT_HISTORY = 40;
    const MAX_CITATIONS = 8;

    /** Stable per-browser id for the server-side conversation memory.
     *  The server keeps the last 10 messages for an hour, so this is context,
     *  not an archive — losing it costs nothing. */
    const SESSION_KEY = 'findle.chat.session';
    let chatSessionId = (function () {
        try {
            const saved = localStorage.getItem(SESSION_KEY);
            if (saved) return saved;
        } catch (e) { /* private mode, or storage blocked */ }
        const fresh = 'w-' + Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
        try { localStorage.setItem(SESSION_KEY, fresh); } catch (e) { /* not fatal */ }
        return fresh;
    })();

    /** Start a new conversation locally: a fresh id is all the server needs. */
    function resetChatSession() {
        chatSessionId = 'w-' + Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
        try { localStorage.setItem(SESSION_KEY, chatSessionId); } catch (e) { /* not fatal */ }
    }

    /** A yes/no dialog for destructive actions.
     *  Its own node rather than the alert-delete modal, which carries that
     *  flow's own state; the classes are shared so the styling stays one thing. */
    function showConfirm({ title, text, confirmLabel, onConfirm }) {
        let overlay = document.getElementById('generic-confirm-modal');
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.className = 'alert-modal-overlay';
            overlay.id = 'generic-confirm-modal';
            overlay.innerHTML = `
                <div class="alert-modal-box">
                    <div class="alert-modal-icon"><i class="fa-regular fa-trash-can"></i></div>
                    <div class="alert-modal-title"></div>
                    <div class="alert-modal-text"></div>
                    <div class="alert-modal-actions">
                        <button class="alert-modal-btn alert-modal-btn-cancel" data-confirm-cancel></button>
                        <button class="alert-modal-btn alert-modal-btn-confirm" data-confirm-ok></button>
                    </div>
                </div>`;
            document.body.appendChild(overlay);
        }

        overlay.querySelector('.alert-modal-title').textContent = title || '';
        overlay.querySelector('.alert-modal-text').textContent = text || '';
        const okBtn = overlay.querySelector('[data-confirm-ok]');
        const cancelBtn = overlay.querySelector('[data-confirm-cancel]');
        okBtn.textContent = confirmLabel || t('confirm', 'Confirm');
        cancelBtn.textContent = t('cancel', 'Cancel');

        const close = () => {
            overlay.classList.remove('show');
            document.removeEventListener('keydown', onKey);
        };
        const onKey = (e) => { if (e.key === 'Escape') close(); };

        // Fresh handlers each time, so an earlier caller's callback cannot fire.
        okBtn.onclick = () => { close(); if (onConfirm) onConfirm(); };
        cancelBtn.onclick = close;
        overlay.onclick = (e) => { if (e.target === overlay) close(); };
        document.addEventListener('keydown', onKey);

        overlay.classList.add('show');
    }

    /** The bin only earns its place in the input once there is something to bin. */
    function updateClearButton() {
        if (!chatClearBtn) return;
        const hasThread = !!(aiChatMessages && aiChatMessages.querySelector('.ai-msg'));
        chatClearBtn.hidden = !hasThread;
    }

    /** Forget the conversation: the server's copy, the replayed transcript and
     *  the thread on screen. A fresh session id means the next message starts
     *  clean even if the delete never reached the API. */
    async function clearConversation() {
        const sessionId = chatSessionId;

        if (chatClearBtn) chatClearBtn.disabled = true;
        try {
            await fetch(`/api/chat/memory/${encodeURIComponent(sessionId)}/`, {
                method: 'DELETE',
                headers: { 'X-CSRFToken': getCookie('csrftoken') }
            });
        } catch (e) {
            // The local reset below still gives the user a clean slate.
            console.warn('Could not clear server memory', e);
        }
        if (chatClearBtn) chatClearBtn.disabled = false;

        resetChatSession();
        chatHistory = [];
        answerSets.clear();

        if (aiChatMessages) {
            aiChatMessages.innerHTML = `<div class="ai-chat-welcome"><h2>${t('chat_with_findle', 'Chat with Findle AI')}</h2></div>`;
        }
        if (bottomChatContainer) {
            bottomChatContainer.classList.add('centered');
            document.body.classList.add('chat-initial-state');
        }
        updateClearButton();
    }

    /** Read an SSE response frame by frame, calling onEvent(name, data) for each.
     *  Written against the response body rather than EventSource because these
     *  are POSTs, and EventSource can only issue GETs. */
    async function readEventStream(response, onEvent) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            // Frames are separated by a blank line; keep the trailing partial.
            let split;
            while ((split = buffer.indexOf('\n\n')) !== -1) {
                const frame = buffer.slice(0, split);
                buffer = buffer.slice(split + 2);

                let name = 'message';
                const dataLines = [];
                frame.split('\n').forEach(line => {
                    line = line.replace(/\r$/, '');
                    if (line.startsWith('event:')) name = line.slice(6).trim();
                    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
                });
                if (!dataLines.length) continue;
                try {
                    onEvent(name, JSON.parse(dataLines.join('\n')));
                } catch (e) {
                    console.warn('Bad SSE frame', e);
                }
            }
        }
    }
    // Each answer keeps the listing set it cited, so older citations still resolve after new searches.
    const answerSets = new Map();
    let answerSetSeq = 0;
    // What the Map tab draws when "Open in map" under an Agent answer opens it, in place of the Search list
    let mapContextOnce = null;

    const aiChatContainer = document.getElementById('ai-chat-container');
    const aiChatMessages = document.getElementById('ai-chat-messages');

    /* ---------------------------------------------------------------
       The Agent thread outlives the page. localStorage holds both the
       rendered transcript — so answers, citations and suggestions come
       back exactly as they were — and the plain-text history that is
       replayed to the API with the next message.
       --------------------------------------------------------------- */
    const TRANSCRIPT_KEY = 'findle.chat.transcript';
    const HISTORY_KEY = 'findle.chat.history';
    const CITE_SEQ_KEY = 'findle.chat.citeseq';

    /** Persist the thread as it should come back: the welcome screen is
     *  scaffolding and an in-flight bubble is not an answer, so neither is
     *  part of what gets stored. */
    function saveChatThread() {
        if (!aiChatMessages) return;

        const copy = aiChatMessages.cloneNode(true);
        copy.querySelectorAll('.ai-msg.thinking, .ai-chat-welcome').forEach(el => el.remove());

        try {
            if (!copy.querySelector('.ai-msg')) {
                [TRANSCRIPT_KEY, HISTORY_KEY, CITE_SEQ_KEY].forEach(key => localStorage.removeItem(key));
                return;
            }
            localStorage.setItem(HISTORY_KEY, JSON.stringify(chatHistory));
            localStorage.setItem(CITE_SEQ_KEY, String(answerSetSeq));

            // A long run of listing answers can outgrow the quota. The recent
            // exchanges are the ones worth keeping, so shed from the top until
            // it fits rather than losing the thread altogether.
            for (;;) {
                try {
                    localStorage.setItem(TRANSCRIPT_KEY, copy.innerHTML);
                    return;
                } catch (e) {
                    const oldest = copy.querySelector('.ai-msg');
                    if (!oldest || copy.querySelectorAll('.ai-msg').length <= 2) throw e;
                    oldest.remove();
                }
            }
        } catch (e) {
            // Private mode, blocked storage, or still too large: the thread on
            // screen is unaffected, only its survival past this page is.
            console.warn('Could not save the chat thread', e);
        }
    }

    /** Put the saved thread back, so the Agent tab opens where it was left. */
    function restoreChatThread() {
        if (!aiChatMessages) return;

        let markup = '';
        let saved = null;
        let seq = 0;
        try {
            markup = localStorage.getItem(TRANSCRIPT_KEY) || '';
            saved = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
            seq = parseInt(localStorage.getItem(CITE_SEQ_KEY) || '0', 10);
        } catch (e) {
            return; // Nothing to restore is the same as no storage at all.
        }
        if (!markup) return;

        aiChatMessages.innerHTML = markup;
        if (Array.isArray(saved)) chatHistory = saved.slice(-MAX_CHAT_HISTORY);

        // The listing sets behind the restored citations did not survive the
        // reload, so number new answers above them instead of reusing — and
        // hijacking — the markers the old ones still point at.
        if (seq > 0) answerSetSeq = seq;

        // Answers saved before "Open in map" (2026-12-05) end in "See listings": the same button now opens the map
        aiChatMessages.querySelectorAll('[data-goto-search]').forEach(old => {
            old.outerHTML = buildMapLink(old.dataset.gotoSearch);
        });

        // A thread is already on screen, so the input belongs at the bottom.
        if (bottomChatContainer) bottomChatContainer.classList.remove('centered');
        document.body.classList.remove('chat-initial-state');
    }

    restoreChatThread();

    if (aiChatMessages) {
        // One observer instead of a call at every point that touches the thread —
        // answers also arrive from the Search tab handing one over.
        new MutationObserver(() => {
            updateClearButton();
            saveChatThread();
        }).observe(aiChatMessages, { childList: true });
        updateClearButton();
    }

    if (chatClearBtn) {
        chatClearBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            showConfirm({
                title: t('clear_conversation_q', 'Clear this conversation?'),
                text: t('clear_conversation_text', 'The messages and what the assistant remembers are deleted. Your search results stay.'),
                confirmLabel: t('clear', 'Clear'),
                onConfirm: clearConversation
            });
        });
    }


    // Tab Switching Logic
    function setChatMode(isChatMode) {
        if (isChatMode) {
            if (topSearchContainer) topSearchContainer.classList.add('hidden');
            if (bottomChatContainer) {
                bottomChatContainer.classList.add('active');
                // Check if we have messages. If not, center the input
                if (aiChatMessages && aiChatMessages.children.length <= 1) { // 1 is for welcome message
                    bottomChatContainer.classList.add('centered');
                    document.body.classList.add('chat-initial-state');
                }
            }
            if (chatContainer) chatContainer.style.display = 'none';
            if (aiChatContainer) aiChatContainer.style.display = 'block';
            document.body.classList.add('ask-ai-mode');
            if (bottomChatInput) {
                bottomChatInput.placeholder = agentPlaceholder();
                bottomChatInput.focus();
            }
        } else {
            if (topSearchContainer) topSearchContainer.classList.remove('hidden');
            if (bottomChatContainer) {
                bottomChatContainer.classList.remove('active');
                bottomChatContainer.classList.remove('centered');
            }
            document.body.classList.remove('chat-initial-state');
            if (chatContainer) chatContainer.style.display = 'block';
            if (aiChatContainer) aiChatContainer.style.display = 'none';
            document.body.classList.remove('ask-ai-mode');
            if (chatDropdown) chatDropdown.classList.remove('show');
            if (bottomChatInput) {
                bottomChatInput.placeholder = t('describe_anything', 'Describe anything...');
            }
        }
    }

    // Chat Dropdown Logic
    if (chatPlusBtn && chatDropdown) {
        chatPlusBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            chatDropdown.classList.toggle('show');
        });

        document.addEventListener('click', (e) => {
            if (!chatDropdown.contains(e.target) && !chatPlusBtn.contains(e.target)) {
                chatDropdown.classList.remove('show');
            }
        });

        const chatOptions = chatDropdown.querySelectorAll('.dropdown-option');
        
        const createChatTag = (text, id) => {
            const tag = document.createElement('div');
            tag.className = 'search-tag';
            tag.dataset.id = id;
            tag.innerHTML = `
                <span>${text}</span>
                <i class="fa-solid fa-xmark"></i>
            `;
            tag.addEventListener('click', (e) => {
                e.stopPropagation();
                tag.remove();
                const option = document.getElementById(id);
                if (option) option.classList.remove('active');
                if (id === 'chat-btn-attach-file' && chatFileInput) chatFileInput.value = '';
            });
            return tag;
        };

        if (chatFileInput) {
            chatFileInput.addEventListener('change', (e) => {
                if (chatFileInput.files && chatFileInput.files[0]) {
                    const fileName = chatFileInput.files[0].name;
                    const id = 'chat-btn-attach-file';
                    const option = document.getElementById(id);
                    let existingTag = chatSearchTagsContainer.querySelector(`.search-tag[data-id="${id}"]`);
                    if (existingTag) existingTag.remove();
                    const tag = createChatTag(`${t('file_prefix', 'File')}: ${fileName}`, id);
                    chatSearchTagsContainer.appendChild(tag);
                    if (option) option.classList.add('active');
                }
            });
        }

        chatOptions.forEach(option => {
            option.addEventListener('click', (e) => {
                e.stopPropagation();
                const id = option.id;

                if (id === 'chat-btn-attach-file') {
                    let existingTag = chatSearchTagsContainer.querySelector(`.search-tag[data-id="${id}"]`);
                    if (existingTag) {
                        existingTag.remove();
                        option.classList.remove('active');
                        if (chatFileInput) chatFileInput.value = '';
                    } else {
                        if (chatFileInput) chatFileInput.click();
                    }
                    return;
                }

                if (id === 'chat-btn-filter') {
                    const filterModal = document.getElementById('filter-modal-overlay');
                    if (filterModal) filterModal.classList.add('active');
                    chatDropdown.classList.remove('show');
                    return;
                }

                const text = option.querySelector('span').innerText;
                let existingTag = chatSearchTagsContainer.querySelector(`.search-tag[data-id="${id}"]`);

                if (existingTag) {
                    existingTag.remove();
                    option.classList.remove('active');
                } else {
                    const tag = createChatTag(text, id);
                    chatSearchTagsContainer.appendChild(tag);
                    option.classList.add('active');
                }
                chatDropdown.classList.remove('show');
            });
        });
    }

    searchTabs.forEach(tab => {
        tab.addEventListener('click', (e) => {
            e.preventDefault(); // Don't prevent default as other logic might rely on it
            const id = tab.id;

            if (mainContent) tabScrollMemory[activeTabId] = mainContent.scrollTop;
            const landing = pendingScroll;
            pendingScroll = null;

            // If switching FROM 'tab-all' to another tab, save current results content
            const activeTabAll = document.querySelector('#tab-all.active');
            if (activeTabAll && id !== 'tab-all') {
                allTabContent = chatContainer.innerHTML;
            }

            // Remove active from all tabs
            searchTabs.forEach(t => t.classList.remove('active'));
            tab.classList.add('active');

            if (id !== 'tab-map' && window.FindleMap) window.FindleMap.hide();

            if (id === 'tab-map') {
                // The last search on a map; the search bar stays, a new search redraws it here
                setChatMode(false);
                if (chatContainer) chatContainer.style.display = 'none';
                const handed = mapContextOnce;
                mapContextOnce = null;
                if (window.FindleMap) window.FindleMap.show(handed || mapContext());
            } else if (id === 'tab-fast-answer') {
                tab.classList.remove('has-unread');
                setChatMode(true);
            } else if (id === 'tab-alert') {
                setChatMode(false);
                if (topSearchContainer) topSearchContainer.classList.add('hidden');
                if (window.renderSavedAlerts) {
                    window.renderSavedAlerts();
                }
            } else {
                setChatMode(false);
                if (id === 'tab-all') {
                    // Nothing typed and nothing searched: back to the landing view.
                    // Results from a chat answer show even with an empty box.
                    const searchInput = document.getElementById('user-input');
                    if (searchInput && searchInput.value.trim() === '' && !searchState.query) {
                        if (typeof window.showLandingView === 'function') {
                            window.showLandingView();
                        } else {
                            window.location.href = '/';
                        }
                        return;
                    }
                    // Restore results if we have them, otherwise clear
                    chatContainer.innerHTML = allTabContent || '';
                    if (allTabContent) {
                        attachSearchResultsListeners();
                    }
                }
            }

            activeTabId = id;
            const resume = tabScrollMemory[id] || 0;
            applyScroll(() => (landing ? landing() : scrollMainTo(resume)));
        });
    });

    // Check initial state from URL or active tab
    const activeTab = document.querySelector('.search-tab.active');
    if (activeTab) {
        if (activeTab.id === 'tab-fast-answer') {
            setChatMode(true);
        } else if (activeTab.id === 'tab-alert') {
            setChatMode(false);
            if (topSearchContainer) topSearchContainer.classList.add('hidden');
            if (window.renderSavedAlerts) {
                window.renderSavedAlerts();
            }
        }
    }


    if (bottomChatInput) {
        bottomChatInput.addEventListener('input', (e) => {
            const value = e.target.value;
            const cursorPos = e.target.selectionStart;
            const lastChar = value.slice(cursorPos - 1, cursorPos);

            if (lastChar === '@') {
                activeTrigger = '@';
                showMentionPopup();
            } else if (!value.includes('@') || lastChar === ' ') {
                hideMentionPopup();
            }
        });

        bottomChatInput.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                hideMentionPopup();
            }
        });
    }

    if (userInput) {
        userInput.addEventListener('input', function () {
            this.style.height = 'auto';
            this.style.height = (this.scrollHeight) + 'px';
        });
    }

    function showMentionPopup() {
        if (!lastResponseData || !lastResponseData.products || lastResponseData.products.length === 0) {
            console.log('No products to mention');
            return;
        }

        mentionPopup.innerHTML = '';
        lastResponseData.products.slice(0, 15).forEach(product => {
            const item = document.createElement('div');
            item.className = 'mention-item';
            item.innerHTML = `
                <img src="${product.image_url || ''}" alt="">
                <div class="mention-info">
                    <div class="mention-title">${escapeHTML(product.title)}</div>
                    <div class="mention-price">${formatPrice(product.price)} ${product.currency || t('som', "so'm")}</div>
                </div>
            `;
            item.addEventListener('click', () => {
                if (activeTrigger === '@') {
                    selectProductForMention(product);
                }
            });
            mentionPopup.appendChild(item);
        });

        mentionPopup.classList.add('active');
    }



    function hideMentionPopup() {
        if (mentionPopup) mentionPopup.classList.remove('active');
    }

    function selectProductForMention(product) {
        selectedMentionProduct = product;
        hideMentionPopup();
        
        // Remove the '@' if it was just typed
        const value = bottomChatInput.value;
        bottomChatInput.value = value.replace(/@$/, '');

        // Show reply context
        if (replyContext) {
            let aboutText = t('question_about', 'question about {title}');
            aboutText = aboutText.replace('{title}', `<strong>${escapeHTML(product.title)}</strong>`);
            replyContext.innerHTML = `
                <div class="reply-content">
                    <i class="fa-solid fa-reply"></i> 
                    ${aboutText}
                </div>
                <div class="reply-close" id="close-reply-context"><i class="fa-solid fa-xmark"></i></div>
            `;
            replyContext.classList.add('active');
            
            document.getElementById('close-reply-context').addEventListener('click', () => {
                selectedMentionProduct = null;
                replyContext.classList.remove('active');
            });
        }
        bottomChatInput.focus();
    }

    function scrollToBottom() {
        if (!mainContent) return;
        mainContent.scrollTo({
            top: mainContent.scrollHeight,
            behavior: 'smooth'
        });
    }

    /* ---------------------------------------------------------------
       Both tabs scroll inside .main-content, so each keeps its own
       offset and a programmatic switch says where it wants to land.
       --------------------------------------------------------------- */
    const tabScrollMemory = {};
    let activeTabId = 'tab-all';
    let pendingScroll = null;

    function scrollMainTo(top) {
        if (mainContent) mainContent.scrollTo({ top: Math.max(0, top), behavior: 'auto' });
    }

    /** Switching tabs animates .content-area's padding for 300ms, which moves the scroll target
     *  underneath us — so place the scroll once now and again once the layout has settled. */
    function applyScroll(place) {
        requestAnimationFrame(place);
        setTimeout(place, 340);
    }

    /** Switch tabs and decide where the new tab lands; without `landing` it resumes where it was. */
    function switchTab(tabId, landing) {
        const tab = document.getElementById(tabId);
        if (!tab) return;

        if (tab.classList.contains('active')) {
            if (landing) applyScroll(landing);
            return;
        }

        pendingScroll = landing || null;
        tab.click();
    }

    /** What the Map tab draws: the search behind the Search tab (its id pins the ranked list). */
    function mapContext() {
        const data = lastResponseData || {};
        return {
            searchId: searchState.searchId || '',
            query: searchState.query || '',
            products: data.products || [],
            near: (data.extracted_data && data.extracted_data.near) || [],
        };
    }

    /** Draw `ctx` on the Map tab, opening the tab if it is not open yet. */
    function showOnMap(ctx) {
        const mapTab = document.getElementById('tab-map');
        if (mapTab && mapTab.classList.contains('active')) {
            if (window.FindleMap) window.FindleMap.show(ctx);
            return;
        }
        mapContextOnce = ctx;
        switchTab('tab-map');
    }

    /** Going home starts the workspace over. Everything tied to the last visit
     *  goes — the results, the query, the plus-menu tags, the tab that was open
     *  — and only the Agent thread carries across. */
    function resetWorkspace() {
        // Leave Ask-AI mode first: .bottom-chat-container is fixed to the
        // viewport and lives outside #app-view, so hiding the app view does
        // not take the chat input with it.
        setChatMode(false);
        if (bottomChatContainer) bottomChatContainer.classList.remove('active', 'centered');
        document.body.classList.remove('ask-ai-mode', 'chat-initial-state');

        // The Search tab and everything pinned to the query behind it.
        if (chatContainer) {
            chatContainer.innerHTML = '';
            chatContainer.style.display = 'block';
        }
        allTabContent = '';
        searchState = { query: '', page: 1, searchId: '' };
        lastResponseData = null;
        if (window.FindleMap) {
            window.FindleMap.reset();
            window.FindleMap.hide();
        }
        selectedMentionProduct = null;
        if (replyContext) replyContext.classList.remove('active');
        hideMentionPopup();
        if (userInput) {
            userInput.value = '';
            userInput.style.height = 'auto';
        }
        document.querySelectorAll('#search-tags .search-tag, #chat-search-tags .search-tag')
            .forEach(tag => tag.remove());
        document.querySelectorAll('#search-dropdown .dropdown-option.active, #chat-dropdown .dropdown-option.active')
            .forEach(option => option.classList.remove('active'));
        [document.getElementById('attach-file-input'), document.getElementById('chat-attach-file-input')]
            .forEach(input => { if (input) input.value = ''; });

        // Back on Search, set directly rather than through the tab handler:
        // that one answers an empty query by returning to the landing view,
        // which is exactly where we already are.
        searchTabs.forEach(t => t.classList.remove('active'));
        const searchTab = document.getElementById('tab-all');
        if (searchTab) searchTab.classList.add('active');
        activeTabId = 'tab-all';
        Object.keys(tabScrollMemory).forEach(key => delete tabScrollMemory[key]);
        pendingScroll = null;
    }

    // The landing view owns the transition; it calls this on the way back.
    window.resetWorkspace = resetWorkspace;
    // scrollToBottom();
    const btnAttachFile = document.getElementById('btn-attach-file');
    const btnFilter = document.getElementById('btn-filter');
    const mobilePlusBtn = document.getElementById('mobile-plus-btn');
    const mobileActionsPopover = document.getElementById('mobile-actions-popover');
    const activeTogglesMobile = document.getElementById('active-toggles-mobile');
    const getActionBtn = (action) => {
        if (action === 'attach-file') return btnAttachFile;
        if (action === 'filter') return btnFilter;
        return null;
    };

    function syncActiveTogglesMobile() {
        if (!activeTogglesMobile || window.innerWidth > 768) {
            if (activeTogglesMobile) activeTogglesMobile.innerHTML = '';
            return;
        }

        const config = [
            { id: 'attach-file', btn: btnAttachFile, label: t('attach_file', 'Attach file'), icon: 'fa-paperclip' },
            { id: 'filter', btn: btnFilter, label: t('filtering', 'Filtering'), icon: 'fa-filter' }
        ];

        let html = '';
        config.forEach(item => {
            if (item.btn && item.btn.classList.contains('active')) {
                html += `
                    <div class="active-tag" data-action="${item.id}">
                        <i class="fa-solid ${item.icon}"></i>
                        <span>${item.label}</span>
                        <i class="fa-solid fa-xmark"></i>
                    </div>
                `;
            }
        });
        activeTogglesMobile.innerHTML = html;
        const contentArea = document.querySelector('.content-area');
        const searchInterface = document.querySelector('.search-interface');
        if (contentArea && searchInterface && window.innerWidth <= 768) {
            setTimeout(() => {
                const height = searchInterface.offsetHeight;
                contentArea.style.paddingBottom = (height + 40) + 'px';
            }, 50);
        }
    }

    // Use MutationObserver to sync visual state (X icon) with class changes
    // This allows search_bar.js to manage the source of truth (tags/active class)
    // without conflict from ai_interaction.js
    const toggleObserver = new MutationObserver((mutations) => {
        mutations.forEach((mutation) => {
            if (mutation.type === 'attributes' && mutation.attributeName === 'class') {
                const btn = mutation.target;
                const isActive = btn.classList.contains('active');
                const xIcon = btn.querySelector('.remove-icon');

                if (isActive && !xIcon) {
                    const icon = document.createElement('i');
                    icon.className = 'fa-solid fa-xmark remove-icon';
                    icon.style.marginLeft = '8px';
                    icon.style.fontSize = '0.8rem';
                    btn.appendChild(icon);
                } else if (!isActive && xIcon) {
                    xIcon.remove();
                }

                // Sync mobile toggles whenever state changes
                syncActiveTogglesMobile();
            }
        });
    });

    [btnAttachFile, btnFilter].forEach(btn => {
        if (btn) {
            toggleObserver.observe(btn, { attributes: true });
        }
    });

    // Remove direct click listeners for simple toggles - let search_bar.js handle it
    // Only kept for Filter to handle modal logic (but not state toggling)

    const filterModalOverlay = document.getElementById('filter-modal-overlay');
    const filterCancel = document.getElementById('filter-cancel');
    const filterConfirm = document.getElementById('filter-confirm');

    if (btnFilter && filterModalOverlay) {
        btnFilter.addEventListener('click', (e) => {
            console.log('Filter button clicked. Active:', btnFilter.classList.contains('active'));
            // Note: search_bar.js handles the tag and active class toggling.
            // We only need to handle the Modal opening/clearing logic.

            // If it WAS active before the click, search_bar.js will deactivate it.
            // If it WAS inactive, search_bar.js will activate it.

            // However, since both run on click, we check the CURRENT state 
            // but we must be careful about race conditions. 
            // Actually, search_bar.js runs AFTER this because it is loaded later?
            // Wait, listeners run in order of attachment. ai_interaction.js is attached first.

            // So at this point:
            // If button is INACTIVE: User wants to ACTIVATE. 
            // We open modal. search_bar.js will follow and set Active + Tag.

            // If button is ACTIVE: User wants to DEACTIVATE.
            // We clear fields. search_bar.js will follow and remove Active + Tag.

            if (btnFilter.classList.contains('active')) {
                // User is turning it OFF
                document.getElementById('filter-price-min').value = '';
                document.getElementById('filter-price-max').value = '';
                document.getElementById('filter-color').value = '';
                document.getElementById('filter-region').value = '';
                document.getElementById('filter-rating').value = '';
                document.getElementById('filter-sort').value = 'relevance';
            } else {
                // User is turning it ON
                filterModalOverlay.classList.add('active');
                console.log('Modal opened');
            }
        });

        if (filterCancel) {
            filterCancel.addEventListener('click', () => {
                filterModalOverlay.classList.remove('active');
                // If user cancels, maybe we should remove the tag if it was just added?
                // But search_bar.js added it on click. 
                // User can click Filter again to remove it. 
            });
        }

        if (filterConfirm) {
            filterConfirm.addEventListener('click', () => {
                // search_bar.js already activated the button on open.
                filterModalOverlay.classList.remove('active');
                setTimeout(() => {
                    syncActiveTogglesMobile();
                }, 100);
            });
        }

        filterModalOverlay.addEventListener('click', (e) => {
            if (e.target === filterModalOverlay) {
                filterModalOverlay.classList.remove('active');
            }
        });
    }

    const currentChatIdParam = new URLSearchParams(window.location.search).get('chat_id');
    const draftKey = currentChatIdParam ? `draft_${currentChatIdParam}` : 'draft_new';

    if (userInput && !userInput.value.trim() && localStorage.getItem(draftKey)) {
        userInput.value = localStorage.getItem(draftKey);
        userInput.style.height = 'auto';
        userInput.style.height = (userInput.scrollHeight) + 'px';
    }

    userInput.addEventListener('input', function () {
        const id = conversationIdInput.value || (new URLSearchParams(window.location.search).get('chat_id')) || 'new';
        localStorage.setItem(`draft_${id}`, this.value);
    });

    function clearDraft() {
        const id = conversationIdInput.value || (new URLSearchParams(window.location.search).get('chat_id')) || 'new';
        localStorage.removeItem(`draft_${id}`);
    }

    /** True when a plus-menu tag such as "deep-research" is active in either search bar. */
    function hasActiveTag(name) {
        return Array.from(document.querySelectorAll('#search-tags .search-tag, #chat-search-tags .search-tag'))
            .some(tag => (tag.dataset.id || '').includes(name));
    }

    async function sendMessage(overridePrompt = null) {
        console.log('sendMessage called');
        let prompt = overridePrompt;
        
        if (prompt === null) {
            const isBottomActive = bottomChatContainer && bottomChatContainer.classList.contains('active');
            const activeInput = isBottomActive ? bottomChatInput : userInput;
            prompt = activeInput ? activeInput.value.trim() : '';
        }

        if (!prompt) return;

        // The Agent tab owns both the chat API and deep research; Search only ever runs /search.
        if (document.body.classList.contains('ask-ai-mode') || hasActiveTag('deep-research')) {
            const agentTab = document.getElementById('tab-fast-answer');
            if (agentTab && !agentTab.classList.contains('active')) agentTab.click();
            await sendAgentMessage(prompt);
            return;
        }

        const isAutoTrigger = sendBtn && sendBtn.dataset.isAutoTrigger === 'true';

        if (!isAutoTrigger) {
            // Always refresh/redirect to update URL and state on manual search
            const isBottomActive = bottomChatContainer && bottomChatContainer.classList.contains('active');
            const tagsSelector = isBottomActive ? '#chat-search-tags .search-tag' : '#search-tags .search-tag';
            const tags = document.querySelectorAll(tagsSelector);

            let params = new URLSearchParams();
            params.set('q', prompt);

            tags.forEach(tag => {
                if ((tag.dataset.id || '').includes('filter')) params.set('filter', '1');
            });

            window.history.pushState(null, '', `/?${params.toString()}`);
            // No return here, allow it to proceed dynamically
        }

        currentEditingMessageId = null;
        await runSearch(prompt, 1);
        clearDraft();
    }

    /** Search tab — POST /search through Django. `page` walks the cached ranked list.
     *  Search never answers a question: the API returns `redirect` to chat instead,
     *  and the question moves to the Agent tab. `opts.filters` carries the conditions
     *  a chat gathered, so a chat→search hop keeps them exactly. */
    async function runSearch(prompt, page = 1, opts = {}) {
        if (!chatContainer) return;

        const previousState = searchState;
        const isNewQuery = page === 1 || prompt !== searchState.query;
        // A place picked in the Agent tab (filters.place_pick) stays with this search's next pages
        if (isNewQuery) searchState = { query: prompt, page: 1, searchId: '', filters: opts.filters || null };

        // A search typed on the Map tab stays on the map: it redraws when the results are in
        const mapTab = document.getElementById('tab-map');
        const onMap = Boolean(mapTab && mapTab.classList.contains('active'));
        // The last search's houses leave the map at once, not when the new ones arrive (owner, 2026-11-26)
        if (onMap && window.FindleMap && window.FindleMap.loading) window.FindleMap.loading();
        const tabAll = document.getElementById('tab-all');
        if (!onMap && tabAll && !tabAll.classList.contains('active')) tabAll.click();
        const previousHTML = chatContainer.innerHTML;

        if (sendBtn) {
            sendBtn.disabled = true;
            sendBtn.style.opacity = '0.5';
        }

        const welcome = document.querySelector('.welcome-screen');
        if (welcome) welcome.remove();

        chatContainer.innerHTML = buildLoadingSkeleton(false);

        try {
            const startTime = Date.now();

            const body = { prompt: prompt, page: page };
            if (page > 1 && searchState.searchId) body.search_id = searchState.searchId;
            if (opts.route) body.route = opts.route;
            const filters = opts.filters || (page > 1 ? searchState.filters : null);
            if (filters) body.filters = filters;

            const response = await fetch('/api/search/stream/', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRFToken': getCookie('csrftoken')
                },
                body: JSON.stringify(body)
            });

            if (!response.ok || !response.body) {
                // An error page (403/500) is HTML, not JSON — don't let the parse mask the status.
                const failed = await response.json().catch(() => null);
                throw new Error((failed && failed.error) || `${t('something_went_wrong', 'Sorry, something went wrong.')} (HTTP ${response.status})`);
            }

            let data = null;
            let streamError = null;
            let redirect = null;

            await readEventStream(response, (event, payload) => {
                if (event === 'redirect') {
                    redirect = payload;
                } else if (event === 'stage') {
                    setSearchProgress(payload);
                } else if (event === 'results') {
                    // The whole point of streaming: listings are ready long before
                    // the written answer, so put them on screen now.
                    data = Object.assign({}, payload, { query: prompt });
                    renderSearchResults(data, prompt);
                } else if (event === 'done') {
                    data = payload;
                } else if (event === 'error') {
                    streamError = (payload && payload.message) || null;
                }
            });

            if (streamError) throw new Error(streamError);
            if (!data) throw new Error(t('something_went_wrong', 'Sorry, something went wrong.'));

            // A question: /search ran nothing and the Agent tab answers it.
            // Leave the Search tab as it was and hand the text over.
            redirect = redirect || data.redirect;
            if (redirect && redirect.to === 'chat') {
                chatContainer.innerHTML = previousHTML;
                searchState = previousState;
                restoreSearchControls();
                if (redirect.reason === 'place_choice' && Array.isArray(redirect.options) && redirect.options.length) {
                    showPlaceChoice(redirect, prompt);
                } else {
                    handoffToAgent(redirect, prompt);
                }
                return;
            }

            const pageInfo = data.page || {};
            searchState = {
                query: prompt,
                page: pageInfo.page || page,
                searchId: pageInfo.search_id || searchState.searchId,
                filters: searchState.filters || null
            };

            lastResponseData = data;
            lastResponseData.prompt = prompt;

            const duration = ((Date.now() - startTime) / 1000).toFixed(2);

            // Re-render once the full payload is in: same grid, now with the
            // final counts and the time the search took. `rendered` only tells us the grid is
            // already up, so this never flashes an empty state.
            renderSearchResults(data, prompt, duration);
            if (onMap) {
                // The Search tab shows these results when the user goes back to it
                allTabContent = chatContainer.innerHTML;
                if (window.FindleMap) window.FindleMap.show(mapContext());
            }
        } catch (error) {
            console.error('Search error:', error);
            chatContainer.innerHTML = `<div class="sr-error"><i class="fa-solid fa-triangle-exclamation"></i> ${escapeHTML(error.message || t('something_went_wrong', 'Sorry, something went wrong.'))}</div>`;
            if (onMap && window.FindleMap && window.FindleMap.failed) window.FindleMap.failed(error.message);
        }

        restoreSearchControls();
    }

    function restoreSearchControls() {
        const activeInput = (bottomChatContainer && bottomChatContainer.classList.contains('active')) ? bottomChatInput : userInput;
        if (activeInput) {
            activeInput.disabled = false;
            activeInput.style.height = 'auto';
            activeInput.style.height = (activeInput.scrollHeight) + 'px';
        }

        if (sendBtn) {
            sendBtn.disabled = false;
            sendBtn.style.opacity = '1';
        }
        if (bottomChatSendBtn) {
            bottomChatSendBtn.disabled = false;
            bottomChatSendBtn.style.opacity = '1';
        }
    }

    /** Search → Agent: /search found a question. `route: 'chat'` keeps /chat from
     *  bouncing it back as a listing request. */
    function handoffToAgent(redirect, prompt) {
        // The question now lives in the Agent thread, so it leaves the Search
        // box, which goes back to the search it was showing before.
        resetSearchInput(searchState.query);
        switchTab('tab-fast-answer');
        // The Search tab already read the intent (reason "statistics_intent", ...).
        const intent = String(redirect.reason || '').replace(/_intent$/, '');
        sendAgentMessage(redirect.query || prompt, { route: 'chat', intent });
    }

    /** Place choices shown in the Agent tab, keyed for the click handler. */
    const placeChoices = new Map();
    let placeChoiceSeq = 0;

    /** Search → Agent for a place name with several places ("boburdan ijara", "Toshkent do'stlikdan ijara"):
     *  /search ran nothing and sent the places it found in its own data. They become buttons in the Agent tab;
     *  the one picked runs the same search with `filters.place_pick` (the rest of the query is read as usual). */
    function showPlaceChoice(redirect, prompt) {
        resetSearchInput(searchState.query);
        switchTab('tab-fast-answer');
        if (!aiChatMessages) return;
        if (bottomChatContainer) bottomChatContainer.classList.remove('centered');
        document.body.classList.remove('chat-initial-state');
        const welcome = aiChatMessages.querySelector('.ai-chat-welcome');
        if (welcome) welcome.remove();

        const userMsgDiv = document.createElement('div');
        userMsgDiv.className = 'ai-msg user-msg';
        userMsgDiv.innerHTML = `<div class="msg-content"><div class="msg-text">${escapeHTML(prompt)}</div></div>`;
        aiChatMessages.appendChild(userMsgDiv);

        const key = `place${++placeChoiceSeq}`;
        placeChoices.set(key, { prompt, options: redirect.options });
        const buttons = redirect.options.map((option, index) => `
            <button type="button" class="place-choice" data-place-choice="${key}" data-index="${index}">
                <span class="place-choice-title">${escapeHTML(option.title || '')}</span>
                ${option.detail ? `<span class="place-choice-detail">${escapeHTML(option.detail)}</span>` : ''}
            </button>`).join('');
        const replyDiv = document.createElement('div');
        replyDiv.className = 'ai-msg ai-response-msg place-choice-msg';
        replyDiv.innerHTML = `
            <div class="msg-content">
                <div class="msg-text">${escapeHTML(redirect.options_text || '')}</div>
                <div class="place-choices">${buttons}</div>
            </div>`;
        aiChatMessages.appendChild(replyDiv);
        scrollToBottom();
    }

    /** A place button: the search runs again, now with that place. */
    function pickPlace(button) {
        const entry = placeChoices.get(button.dataset.placeChoice);
        const option = entry && entry.options[Number(button.dataset.index)];
        if (!option || !option.zone) return;
        const group = button.closest('.place-choices');
        if (group) group.querySelectorAll('.place-choice').forEach(b => b.classList.toggle('selected', b === button));
        if (userInput) userInput.value = entry.prompt;
        runSearch(entry.prompt, 1, { route: 'search', filters: { place_pick: option.zone } });
    }

    /** Put `text` in the Search box, saved draft included — a reload restores the draft. */
    function resetSearchInput(text) {
        if (!userInput) return;
        userInput.value = text || '';
        userInput.style.height = 'auto';
        const id = (conversationIdInput && conversationIdInput.value) || (new URLSearchParams(window.location.search).get('chat_id')) || 'new';
        try {
            if (text) localStorage.setItem(`draft_${id}`, text);
            else localStorage.removeItem(`draft_${id}`);
        } catch (e) { /* storage blocked */ }
    }

    /** /chat names its intent only in the finished reply, so ask for it on the
     *  side and relabel the thinking bubble once it is known. Best effort: the
     *  bubble keeps "Thinking…" if this fails or the reply lands first. */
    function showChatIntent(prompt, thinkingDiv) {
        fetch('/api/ai-chat/intent/', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-CSRFToken': getCookie('csrftoken')
            },
            body: JSON.stringify({ prompt: prompt })
        })
            .then(res => (res.ok ? res.json() : null))
            .then(data => {
                if (!data || !thinkingDiv.isConnected) return;
                const label = thinkingDiv.querySelector('.thinking-label');
                if (label) label.textContent = intentStatus(data.intent);
            })
            .catch(() => {});
    }

    /** Agent → Search: run the query the chat assembled, with its filters so the
     *  conditions are not re-read from text. `route: 'search'` skips the question check. */
    function handoffToSearch(redirect, prompt, searched) {
        // `searched` — the query the Agent's own search ran (its listings came from it). The redirect's
        // query can carry earlier turns of the conversation, so the box would show two questions in one.
        const query = searched || redirect.query || prompt;
        if (userInput) userInput.value = query;
        runSearch(query, 1, { route: 'search', filters: redirect.filters || null });
    }

    /** Redirects offered next to a chat reply (auto: false), keyed for the click handler. */
    const offeredRedirects = new Map();
    let offeredRedirectSeq = 0;

    /** "Open in map" for a reply that suggests a search and has no listings of its own: the search runs on
     *  the Map tab (owner, 2026-12-05: "qidirganini mapda ko'rish uchun"); Search gets the same list. */
    function buildOpenInSearchButton(redirect, prompt, searched) {
        const key = String(++offeredRedirectSeq);
        offeredRedirects.set(key, { redirect, prompt, searched });
        return `
            <button type="button" class="sr-answer-link" data-open-search="${key}">
                <i class="fa-solid fa-map-location-dot"></i>
                ${t('open_in_map', 'Open in map')}
            </button>
        `;
    }

    /** Agent tab — /chat by default, /deep-research while the Deep research tag is on. */
    /** The Agent input's hint takes turns between two texts, fading between them. */
    const AGENT_PLACEHOLDERS = [t('ask_to_task', 'Ask to Task'), t('click_at_to_reply', 'Click @ to reply')];
    const PLACEHOLDER_EVERY_MS = 3000;
    let agentPlaceholderIndex = 0;

    function agentPlaceholder() {
        return AGENT_PLACEHOLDERS[agentPlaceholderIndex];
    }

    setInterval(() => {
        if (!bottomChatInput || !document.body.classList.contains('ask-ai-mode')) return;
        agentPlaceholderIndex = (agentPlaceholderIndex + 1) % AGENT_PLACEHOLDERS.length;
        // Text typed in: swap quietly, there is nothing to fade
        if (bottomChatInput.value) {
            bottomChatInput.placeholder = agentPlaceholder();
            return;
        }
        bottomChatInput.classList.add('placeholder-out');
        setTimeout(() => {
            bottomChatInput.placeholder = agentPlaceholder();
            bottomChatInput.classList.remove('placeholder-out');
        }, 220);
    }, PLACEHOLDER_EVERY_MS);

    async function sendAgentMessage(prompt, opts = {}) {
        if (!aiChatMessages || !prompt) return;

        // Move input to bottom if it was centered
        if (bottomChatContainer) {
            bottomChatContainer.classList.remove('centered');
        }
        document.body.classList.remove('chat-initial-state');

        // Remove welcome screen if present
        const welcome = aiChatMessages.querySelector('.ai-chat-welcome');
        if (welcome) welcome.remove();

        // Add user message
        const userMsgDiv = document.createElement('div');
        userMsgDiv.className = 'ai-msg user-msg';
        
        let replyHTML = '';
        if (selectedMentionProduct) {
            replyHTML = `
                <div class="msg-reply-reference">
                    <img src="${selectedMentionProduct.image_url || ''}" alt="">
                    <div class="reply-ref-info">
                        <div class="reply-ref-title">${escapeHTML(selectedMentionProduct.title)}</div>
                    </div>
                </div>
            `;
        }

        userMsgDiv.innerHTML = `
            <div class="msg-content">
                ${replyHTML}
                <div class="msg-text">${escapeHTML(prompt)}</div>
            </div>
        `;
        aiChatMessages.appendChild(userMsgDiv);
        scrollToBottom();

        // Clear input
        if (bottomChatInput) {
            bottomChatInput.value = '';
            bottomChatInput.style.height = 'auto';
        }

        const isDeepResearch = hasActiveTag('deep-research');
        // A reply (@) asks about a listing already on screen: the API answers from that listing's
        // own data and runs no new search, so the Search tab and its list stay as they are.
        const isReply = !isDeepResearch && !!selectedMentionProduct;

        // Add thinking indicator
        const thinkingDiv = document.createElement('div');
        thinkingDiv.className = 'ai-msg ai-response-msg thinking';
        thinkingDiv.innerHTML = isDeepResearch
            ? `<div class="msg-content"><i class="fa-solid fa-flask fa-fade"></i> ${t('deep_research_running', 'Deep research is running, this may take up to a minute...')}</div>`
            : `<div class="msg-content"><i class="fa-solid fa-ellipsis fa-fade"></i> <span class="thinking-label">${escapeHTML(intentStatus(opts.intent))}</span></div>`;
        aiChatMessages.appendChild(thinkingDiv);
        scrollToBottom();
        // The intent label comes from a side search of the message: a reply is about the
        // listing, not a new search, so it keeps "Thinking…" and sends nothing extra.
        if (!isDeepResearch && !opts.intent && !isReply) showChatIntent(prompt, thinkingDiv);

        const chatPayload = { prompt: prompt };
        if (!isDeepResearch) {
            // Both: the replayed transcript is authoritative, the session id lets
            // the server keep its own short memory of the same conversation.
            chatPayload.history = chatHistory.slice(-MAX_CHAT_HISTORY);
            chatPayload.session_id = chatSessionId;
            if (opts.route) chatPayload.route = opts.route;
        }
        if (selectedMentionProduct) {
            chatPayload.context_product = selectedMentionProduct;
            // Clear context after sending
            selectedMentionProduct = null;
            if (replyContext) replyContext.classList.remove('active');
        }

        if (bottomChatSendBtn) {
            bottomChatSendBtn.disabled = true;
            bottomChatSendBtn.style.opacity = '0.5';
        }

        try {
            const response = await fetch(isDeepResearch ? '/api/deep-research/stream/' : '/api/ai-chat/', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRFToken': getCookie('csrftoken')
                },
                body: JSON.stringify(chatPayload)
            });

            let data = null;
            if (isDeepResearch && response.ok && response.body) {
                // Research runs for ~11s. Showing the plan and then each step as
                // it finishes is the difference between a progress bar and a
                // blank wait, so the thinking bubble becomes a live log.
                let streamError = null;
                await readEventStream(response, (event, payload) => {
                    if (event === 'plan') {
                        renderResearchProgress(thinkingDiv, payload, []);
                    } else if (event === 'step') {
                        renderResearchProgress(thinkingDiv, null, [payload]);
                    } else if (event === 'done') {
                        data = payload;
                    } else if (event === 'error') {
                        streamError = (payload && payload.message) || null;
                    }
                });
                if (streamError) data = { error: streamError };
            } else {
                data = await response.json().catch(() => null);
            }
            thinkingDiv.remove();

            // A plain listing request: /chat ran nothing, the Search tab takes it.
            const redirect = !isDeepResearch && data && data.redirect;
            if (response.ok && redirect && redirect.auto && redirect.to === 'search' && !data.response) {
                // The API no longer sends canned text: the tab just switches.
                if (redirect.notice) {
                    const noticeDiv = document.createElement('div');
                    noticeDiv.className = 'ai-msg ai-response-msg';
                    noticeDiv.innerHTML = `<div class="msg-content"><i class="fa-solid fa-magnifying-glass"></i> ${escapeHTML(redirect.notice || t('moved_to_search', 'Showing this in Search.'))}</div>`;
                    aiChatMessages.appendChild(noticeDiv);
                }
                scrollToBottom();
                if (bottomChatSendBtn) {
                    bottomChatSendBtn.disabled = false;
                    bottomChatSendBtn.style.opacity = '1';
                }
                handoffToSearch(redirect, prompt);
                return;
            }

            const answer = isDeepResearch ? ((data && data.report && data.report.summary) || '') : ((data && data.response) || '');

            if (response.ok && data && answer) {
                data.isReply = isReply;
                if (isReply && lastResponseData && (lastResponseData.products || []).length) {
                    // A reply's listing was picked from the Search list: its citations lead back to that
                    // whole list, never to the listing alone (owner, 2026-12-05).
                    data.citeGroup = String(++answerSetSeq);
                    answerSets.set(data.citeGroup, { data: lastResponseData, prompt: searchState.query || prompt });
                } else {
                    rememberAnswerSet(data, isReply ? (searchState.query || prompt) : ((data && data.search_query) || prompt));
                }

                const aiMsgDiv = document.createElement('div');
                aiMsgDiv.className = 'ai-msg ai-response-msg';
                const offer = redirect && !redirect.auto && redirect.to === 'search' && !hasMapLink(data, isDeepResearch)
                    ? buildOpenInSearchButton(redirect, prompt, data.search_query) : '';
                aiMsgDiv.innerHTML = `<div class="msg-content">${isDeepResearch ? buildDeepResearchAnswer(data) : buildChatAnswer(data)}${offer}</div>`;
                aiChatMessages.appendChild(aiMsgDiv);

                chatHistory.push({ role: 'user', content: prompt }, { role: 'assistant', content: answer });
                chatHistory = chatHistory.slice(-MAX_CHAT_HISTORY);

                // Listings the agent found fill the Search tab only while it has no list yet. A follow-up
                // ("eng arzoni qaysi?", a reply, a suggestion) leaves the list the user is looking at
                // (owner, 2026-12-05): its own listings open from the answer, by a citation or "See
                // listings". A reply found nothing new: its listing is already there, and the @ list
                // keeps the same rows. Deep research goes straight to its listings, so it shows them.
                const searchIsEmpty = !searchListIds().size;
                if (chatContainer && data.products && data.products.length && !isReply && (isDeepResearch || searchIsEmpty)) {
                    // The model writes its own search text for the tool; that text, not the
                    // chat message, is what produced these listings, so Search shows and pages it.
                    const searchQuery = data.search_query || prompt;
                    lastResponseData = data;
                    lastResponseData.prompt = searchQuery;
                    // The Search box shows the query these listings came from, whatever the intent:
                    // Search and its box always describe the same list.
                    resetSearchInput(searchQuery);
                    searchState = { query: searchQuery, page: (data.page && data.page.page) || 1, searchId: (data.page && data.page.search_id) || '' };
                    renderSearchResults(data, searchQuery);
                    chatContainer.style.display = 'none';

                    // A prompt or a question is answered here: the reply is what the user asked for,
                    // and the listings wait in Search behind the link under it. Deep research is
                    // about the listings, so it still goes straight to them, starting at the top.
                    if (isDeepResearch) showSearchTab(() => scrollMainTo(0));
                }
            } else {
                const errorDiv = document.createElement('div');
                errorDiv.className = 'ai-msg ai-response-msg error';
                errorDiv.innerHTML = `<div class="msg-content">${escapeHTML((data && data.error) || t('error_try_again', 'An error occurred. Please try again.'))}</div>`;
                aiChatMessages.appendChild(errorDiv);
            }
            scrollToBottom();
        } catch (error) {
            console.error('Agent error:', error);
            thinkingDiv.remove();
            const errorDiv = document.createElement('div');
            errorDiv.className = 'ai-msg ai-response-msg error';
            errorDiv.innerHTML = `<div class="msg-content">${t('connection_lost', 'Connection with server lost.')}</div>`;
            aiChatMessages.appendChild(errorDiv);
            scrollToBottom();
        }

        if (bottomChatSendBtn) {
            bottomChatSendBtn.disabled = false;
            bottomChatSendBtn.style.opacity = '1';
        }
    }

    function formatAiMessage(text) {
        // Basic markdown-like formatting for AI responses
        let formatted = text
            .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
            .replace(/\*(.*?)\*/g, '<em>$1</em>')
            .replace(/\n/g, '<br>');
        return formatted;
    }

    /** A value the API left empty — null, '' or a stringified None/null. */
    function isBlankValue(v) {
        if (v === null || v === undefined) return true;
        const text = String(v).trim().toLowerCase();
        return !text || text === 'none' || text === 'null' || text === 'undefined';
    }

    /** A step's count, or null when there is none worth printing. */
    function stepCount(v) {
        return isBlankValue(v) || !Number(v) ? null : v;
    }

    /** What the assistant is doing for an intent (search / compare / statistics),
     *  shown while the request runs. Anything else — a plain question, or an
     *  intent not known yet — is just "Thinking…". */
    function intentStatus(intent) {
        const labels = {
            search: t('status_searching_web', 'Searching the Web'),
            prompt: t('status_searching_web', 'Searching the Web'),
            complex_search: t('status_searching_web', 'Searching the Web'),
            compare: t('status_comparing', 'Comparing'),
            statistics: t('status_statistics', 'Calculating statistics'),
        };
        return labels[intent || ''] || t('thinking_label', 'Thinking…');
    }

    /** Name a stage the search stream can be on. `extract` carries the intent
     *  the query was read as, so that stage says what the search is doing.
     *  Unknown stage names return null rather than a raw identifier. */
    function stageLabel(payload) {
        const name = payload && payload.name;
        if (name === 'extract') {
            const intent = payload.intent && payload.intent.name;
            return isBlankValue(intent) ? null : intentStatus(intent);
        }
        const labels = {
            cache: t('stage_cache', 'Checking earlier results'),
            retrieve: t('status_searching_web', 'Searching the Web'),
            rank: t('stage_rank', 'Ranking matches'),
            assist: t('stage_assist', 'Writing the answer')
        };
        return labels[name || ''] || null;
    }

    /** Live "Searching..." note above the skeleton grid, rewritten as each stage lands. */
    function setSearchProgress(payload) {
        const note = document.querySelector('.sr-loading-note');
        if (!note) return;

        const label = stageLabel(payload);
        if (!label) return;

        const found = stepCount(payload.total) || stepCount(payload.found);
        note.innerHTML = `<i class="fa-solid fa-circle-notch fa-spin"></i> ${escapeHTML(label)}` +
            (found ? ` <span class="sr-stage-count">${escapeHTML(String(found))}</span>` : '');
    }

    function buildLoadingSkeleton(isDeepResearch) {
        // The real card's rows (the tags box with its own two-line height, the metro line, the price, the footer
        // with its rule), so each placeholder is as tall as the card that replaces it, on every screen
        const cards = Array.from({ length: 8 }, () => `
            <div class="sr-grid-card sr-grid-card-skeleton">
                <div class="sr-skeleton sr-skeleton-img"></div>
                <div class="sr-grid-card-body">
                    <div class="sr-grid-card-tags">
                        <span class="sr-skeleton sr-skeleton-tag t1"></span>
                        <span class="sr-skeleton sr-skeleton-tag t2"></span>
                        <span class="sr-skeleton sr-skeleton-tag t3"></span>
                        <span class="sr-skeleton sr-skeleton-tag t4"></span>
                        <span class="sr-skeleton sr-skeleton-tag t5"></span>
                    </div>
                    <div class="sr-skeleton sr-skeleton-metro"></div>
                    <div class="sr-grid-card-price-row"><span class="sr-skeleton sr-skeleton-price"></span></div>
                    <div class="sr-grid-card-footer">
                        <span class="sr-skeleton sr-skeleton-foot w35"></span>
                        <span class="sr-skeleton sr-skeleton-foot w25"></span>
                    </div>
                </div>
            </div>
        `).join('');

        // Always present: setSearchProgress() rewrites it as each stage lands.
        const note = isDeepResearch
            ? `<div class="sr-loading-note"><i class="fa-solid fa-flask fa-fade"></i> ${t('deep_research_running', 'Deep research is running, this may take up to a minute...')}</div>`
            : `<div class="sr-loading-note"><i class="fa-solid fa-circle-notch fa-spin"></i> ${t('status_searching_web', 'Searching the Web')}</div>`;

        return `
            <div class="search-results-layout">
                <div class="search-results-main">
                    ${note}
                    <div class="sr-products-grid">${cards}</div>
                </div>
                <div class="search-results-sidebar">
                    <div class="sr-price-viz">
                        <div class="sr-skeleton sr-skeleton-text w60"></div>
                        <div class="sr-skeleton sr-skeleton-text w90"></div>
                        <div class="sr-skeleton sr-skeleton-text w75"></div>
                    </div>
                </div>
            </div>
        `;
    }

    function formatPrice(price) {
        if (!price && price !== 0) return '';
        const num = parseFloat(price);
        if (isNaN(num)) return '';
        return num.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
    }

    /** Thousands separators for counts — 9,035 pages reads faster than 9035. */
    function formatCount(n) {
        return Number(n || 0).toLocaleString('en-US');
    }

    /** Prices in the summary panel. Full figures while they stay short, millions
     *  and billions shortened above that — three seven-digit numbers will not
     *  fit on one line, and that line is the whole point of the panel. */
    function formatPriceShort(value) {
        const num = Number(value) || 0;
        if (num >= 1e9) return `${trimZero(num / 1e9)} ${t('billion_short', 'B')}`;
        if (num >= 1e6) return `${trimZero(num / 1e6)} ${t('million_short', 'M')}`;
        return formatPrice(num);
    }

    /** Two decimals, then the trailing zeros go: 1.01, 6, 1.2 — never "1" for 1,008,390. */
    function trimZero(num) {
        return num.toFixed(2).replace(/\.?0+$/, '');
    }

    /* The currencies listings are priced in. Anything else has no line of its own. */
    const PRICE_CURRENCIES = ['USD', 'UZS'];

    /** Min/average/max, one line per currency.
     *
     *  Averaging dollars together with so'm produces a number that describes
     *  nothing — so each currency keeps its own line, and a currency with no
     *  priced listing on this page gets none.
     */
    function buildPriceLines(products) {
        return PRICE_CURRENCIES.map(code => {
            const prices = products
                .filter(p => (p.currency || '').toUpperCase() === code)
                .map(p => parseFloat(p.price))
                .filter(p => p > 0 && !isNaN(p));

            if (!prices.length) return null;

            return {
                label: code === 'UZS' ? t('som', "so'm") : code,
                min: Math.min(...prices),
                avg: prices.reduce((a, b) => a + b, 0) / prices.length,
                max: Math.max(...prices),
            };
        }).filter(Boolean);
    }

    /* =========================================================
       SEARCH TAB — listings only. Every LLM answer lives in Ask AI.
       ========================================================= */
    /** `duration` (seconds) only once a Search-tab search has finished; listings
     *  rendered from a chat answer, or still streaming in, show no timing. */
    function renderSearchResults(data, prompt, duration) {
        const products = data.products || [];
        const sources = data.sources || {};
        const isDeepResearch = !!data.report;

        const priceLines = buildPriceLines(products);

        const sitesCount = sources.sites_count || 0;
        const sitesLabel = sitesCount === 1 ? t('site', 'site') : t('sites', 'sites');
        const districtsCount = sources.stores_count || 0;
        // The retrieval pool: everything the filter/vector stages went through
        // on the way to the ranked list — how wide the search actually looked,
        // not just how many made the final cut.
        const checkedCount = sources.pages_count || 0;
        // Every listing across all pages of this search. `pageable` is the API's own
        // count of what the pager opens (min(total, hard cap)) and stays fixed from
        // page to page; answers without a pager fall back to the cards on screen.
        const pageInfo = data.page || {};
        const resultsCount = pageInfo.pageable || pageInfo.total || products.length;

        // The written answer lives here now, not in the Agent tab — always visible
        // on its own, never folded behind a click. No source list: just the summary.
        const assist = data.assist || {};
        const assistCitations = assist.citations || [];
        if (assist.answer) rememberAnswerSet(data, prompt);
        // Citations come only from the API's own [n] markers, resolved by `ref`
        // against assist.sources — in the answer and in the highlights alike. A
        // line without markers (an average, a count) is proven by no single
        // listing, so it gets no citation rather than a guessed one.
        const answerHTML = assist.answer
            ? `
                <div class="sr-search-answer">
                    ${linkCitations(formatAiMessage(escapeHTML(assist.answer)), assistCitations, data.citeGroup)}
                </div>
                ${assist.highlights && assist.highlights.length
                    ? `<ul class="sr-answer-list">${assist.highlights.map(h => `<li>${linkCitations(escapeHTML(h), assistCitations, data.citeGroup)}</li>`).join('')}</ul>`
                    : ''}
            `
            : '';

        // How wide the search looked, above the cards it ended up with. A single
        // district says nothing about coverage, so that one only appears when it
        // adds something — but "checked" is worth showing even when it equals
        // the result count, since that itself says the search found everything.
        const resultsLabel = resultsCount === 1 ? t('result', 'result') : t('results', 'results');
        const coverageRows = [
            sitesCount ? { icon: 'fa-globe', label: sitesLabel, value: formatCount(sitesCount) } : null,
            districtsCount > 1 ? { icon: 'fa-location-dot', label: t('districts', 'districts'), value: formatCount(districtsCount) } : null,
            resultsCount ? { icon: 'fa-list', label: resultsLabel, value: formatCount(resultsCount) } : null,
            checkedCount > 0 ? { icon: 'fa-layer-group', label: t('checked', 'Checked'), value: formatCount(checkedCount) } : null,
        ].filter(Boolean);

        // ---- Left column: result header + one uniform grid ----
        // Nothing found: no "Thoughts for" line and no answer (the API asks no model then), only the empty state
        let leftHTML = products.length > 0 ? `
            <div class="sr-result-header">
                <div class="sr-result-headline">
                    ${duration ? `<span class="sr-result-time">${escapeHTML(`${t('thoughts_for', 'Thoughts for')} ${duration}s`)}</span>` : ''}
                    ${isDeepResearch ? `<span class="sr-mode-chip"><i class="fa-solid fa-flask"></i> ${t('deep_research', 'Deep research')}</span>` : ''}
                </div>
                ${answerHTML}
            </div>
        ` : '';

        if (products.length > 0) {
            leftHTML += `<div class="sr-products-grid">${products.map(buildGridCard).join('')}</div>`;
            leftHTML += buildPager(data.page);
        } else {
            leftHTML += `
                <div class="sr-empty">
                    <i class="fa-regular fa-face-frown"></i>
                    <p>${t('no_results_found', 'No listings matched this search.')}</p>
                </div>
            `;
        }

        // ---- Right column: what the prices look like, one line per currency ----
        let rightHTML = '';

        if (priceLines.length) {
            rightHTML += `
                <div class="sr-price-viz">
                    <div class="sr-price-viz-header">
                        <div class="sr-price-viz-title">${t('prices', 'Prices')}</div>
                        <div class="sr-price-legend">${t('min', 'Min')} · ${t('average', 'Average')} · ${t('max', 'Max')}</div>
                    </div>
                    ${priceLines.map(line => `
                        <div class="sr-price-stats-inline">
                            <span class="sr-price-currency-label">${escapeHTML(line.label)}</span>
                            <span class="sr-price-stat-item" title="${t('min', 'Min')}">${formatPriceShort(line.min)}</span>
                            <span class="sr-price-stat-divider">·</span>
                            <span class="sr-price-stat-item" title="${t('average', 'Average')}">${formatPriceShort(line.avg)}</span>
                            <span class="sr-price-stat-divider">·</span>
                            <span class="sr-price-stat-item" title="${t('max', 'Max')}">${formatPriceShort(line.max)}</span>
                        </div>
                    `).join('')}
                </div>
            `;
        }

        if (coverageRows.length) {
            rightHTML += `
                <div class="sr-coverage-panel">
                    <div class="sr-coverage-title">${t('coverage', 'Coverage')}</div>
                    ${coverageRows.map(row => `
                        <div class="sr-coverage-row">
                            <span class="sr-coverage-row-label"><i class="fa-solid ${row.icon}"></i> ${escapeHTML(row.label)}</span>
                            <span class="sr-coverage-row-value">${escapeHTML(row.value)}</span>
                        </div>
                    `).join('')}
                </div>
            `;
        }

        // Nothing found: one centred message, no empty price column beside it
        chatContainer.innerHTML = products.length > 0 ? `
            <div class="search-results-layout">
                <div class="search-results-main">${leftHTML}</div>
                <div class="search-results-sidebar">${rightHTML}</div>
            </div>
        ` : `<div class="search-results-layout is-empty"><div class="search-results-main">${leftHTML}</div></div>`;

        // Update allTabContent whenever new results are rendered
        allTabContent = chatContainer.innerHTML;

        attachSearchResultsListeners();
    }

    /** Pager for the ranked list. The API pages it from cache, so "next" costs one cheap call. */
    function buildPager(page) {
        if (!page || !page.pages || page.pages < 2) return '';

        const current = page.page;
        const last = page.pages;

        // The ends stay reachable and the current page keeps its neighbours: 1 2 3 … 44 45 46
        const shown = [...new Set([1, 2, 3, current - 1, current, current + 1, last - 2, last - 1, last])]
            .filter(n => n >= 1 && n <= last)
            .sort((a, b) => a - b);

        let numbers = '';
        shown.forEach((n, i) => {
            if (i && n - shown[i - 1] > 1) numbers += `<span class="sr-pager-gap">…</span>`;
            numbers += `<button type="button" class="sr-pager-num${n === current ? ' active' : ''}" data-page="${n}">${n}</button>`;
        });

        return `
            <div class="sr-pager">
                <button type="button" class="sr-pager-btn" data-page="${current - 1}" ${page.has_prev ? '' : 'disabled'} title="${t('previous', 'Previous')}">
                    <i class="fa-solid fa-chevron-left"></i>
                </button>
                ${numbers}
                <button type="button" class="sr-pager-btn" data-page="${current + 1}" ${page.has_next ? '' : 'disabled'} title="${t('next', 'Next')}">
                    <i class="fa-solid fa-chevron-right"></i>
                </button>
            </div>
        `;
    }

    function attachSearchResultsListeners() {
        chatContainer.querySelectorAll('.sr-pager [data-page]').forEach(btn => {
            btn.addEventListener('click', () => {
                const page = parseInt(btn.dataset.page, 10);
                if (!page || btn.disabled || page === searchState.page) return;
                runSearch(searchState.query, page);
                scrollMainTo(0);
            });
        });
    }

    function escapeHTML(str) {
        if (str === null || str === undefined) return '';
        return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    /* Every card is the same width and height — a plain grid, no featured row. */
    function formatDistance(meters) {
        return meters >= 1000 ? `${(meters / 1000).toFixed(1)} km` : `${Math.round(meters)} m`;
    }

    // A listing photo that no longer loads (a Telegram CDN address that expired, a photo the site removed)
    // gives way to the placeholder a card without a photo shows. `error` does not bubble: listen while capturing.
    document.addEventListener('error', (event) => {
        const img = event.target;
        if (!(img instanceof HTMLImageElement) || !img.closest('.sr-grid-card-img')) return;
        const holder = document.createElement('span');
        holder.className = 'sr-grid-card-noimg';
        holder.innerHTML = '<i class="fa-regular fa-image"></i>';
        img.replaceWith(holder);
    }, true);

    function buildGridCard(p) {
        const priceText = p.price ? formatPrice(p.price) : '';
        const imgSrc = p.image_url || '';
        const url = p.product_url || '';
        const us = p.units === 'us';

        // No title: a source's title is often a post's first line or a code. The listing's own
        // fields (type, deal, rooms, area, floor, state, amenities) stand in its place as tags,
        // already worded in the page's language by the server (chat/card_tags.py).
        const tags = Array.isArray(p.tags) ? p.tags.filter(Boolean) : [];
        const tagsHtml = tags.length
            ? `<div class="sr-grid-card-tags">${tags.map(tag => `<span class="sr-card-tag">${escapeHTML(tag)}</span>`).join('')}</div>`
            : '';
        const altText = tags.join(', ') || p.title || '';
        // Measured on the map: the distance the search asked about, otherwise the nearest metro
        const measured = (p.geo_match || []).find(m => m.distance_m != null);
        const metroText = measured
            ? `${measured.name} · ${formatDistance(measured.distance_m)}`
            : (p.metro && p.metro_m != null ? `${p.metro} · ${formatDistance(p.metro_m)}` : '');
        const metroHtml = metroText
            ? `<div class="card-metro"><i class="fa-solid ${measured && measured.kind !== 'transit' ? 'fa-ruler-horizontal' : 'fa-train-subway'}"></i>${escapeHTML(metroText)}</div>`
            : '';

        const location = p.who_by || p.district || p.region || '';
        // The source's small logo before its name (Uzbekistan sites and Telegram, chat/views.py _SITE_LOGOS):
        // a site's own favicon drawn by style.css, Telegram's brand icon from Font Awesome
        // Who posted it, next to the price: owner, broker, realtor or agency (chat/views.py _advertiser), and why
        // it is believed as the tooltip ("This phone number is in 37 listings")
        const advertiser = /^[a-z]+$/.test(p.advertiser || '') && p.advertiser_label
            ? `<span class="sr-card-advertiser sr-card-advertiser--${p.advertiser}"${p.advertiser_note ? ` title="${escapeHTML(p.advertiser_note)}"` : ''}>${escapeHTML(p.advertiser_label)}</span>`
            : '';
        const logo = /^[a-z0-9_]+$/.test(p.site_logo || '')
            ? `<i class="sr-site-logo sr-site-logo--${p.site_logo}${p.site_logo === 'telegram' ? ' fa-brands fa-telegram' : ''}" aria-hidden="true"></i>`
            : '';

        const inner = `
            <div class="sr-grid-card-img">
                ${imgSrc
                    ? `<img src="${escapeHTML(imgSrc)}" alt="${escapeHTML(altText)}" loading="lazy">`
                    : `<span class="sr-grid-card-noimg"><i class="fa-regular fa-image"></i></span>`}
            </div>
            <div class="sr-grid-card-body">
                ${tagsHtml}
                ${metroHtml}
                <div class="sr-grid-card-price-row">
                    ${priceText
                        ? (us && p.currency === 'USD'
                            ? `<span class="sr-grid-card-price">$${priceText}${p.monthly ? `<span class="sr-price-currency">${escapeHTML(t('per_month', '/mo'))}</span>` : ''}</span>`
                            : `<span class="sr-grid-card-price">${priceText} <span class="sr-price-currency">${escapeHTML(p.currency || t('som', "so'm"))}</span></span>`)
                        : `<span class="sr-grid-card-price muted">${t('price_not_listed', 'Price on request')}</span>`}
                    ${advertiser}
                </div>
                <div class="sr-grid-card-footer">
                    <span class="sr-grid-card-seller">${escapeHTML(location)}</span>
                    ${p.site_name ? `<span class="sr-grid-card-site">${logo}${escapeHTML(p.site_label || p.site_name)}</span>` : ''}
                </div>
            </div>
        `;

        // Telegram-sourced listings have no public URL — render them as a plain card.
        const attrs = `class="sr-grid-card" data-product-id="${escapeHTML(p.product_id || '')}"`;
        return url
            ? `<div ${attrs}><a href="${escapeHTML(url)}" target="_blank" rel="noopener" class="sr-grid-card-link">${inner}</a></div>`
            : `<div ${attrs}><div class="sr-grid-card-link">${inner}</div></div>`;
    }
    window.FindleCards = { buildGridCard };

    /* =========================================================
       ASK AI TAB — deep-research reports
       ========================================================= */

    /** Tie an answer to the listings behind it, so its citations resolve even after a later search. */
    function rememberAnswerSet(data, prompt) {
        if (!data.products || !data.products.length) return;
        data.citeGroup = String(++answerSetSeq);
        answerSets.set(data.citeGroup, { data: data, prompt: prompt });
    }

    /** A stats-only answer ("419 listings found, avg price...") comes back with
     *  `sources` but no `[n]` markers in the text — that's the API leaving nothing
     *  to link, not a bug. Callers use this to fall back to plain numbered chips
     *  instead of silently dropping the citations on the floor. */
    function hasCitationMarkers(text) {
        return /\[\d{1,3}\]/.test(text || '');
    }

    /** Turn the [1], [2] markers the API writes into links to the listing each one cites.
     *
     *  Matching is by `ref`, not by position: the API drops any marker it could
     *  not ground, so the list legitimately runs 1, 2, 4. A marker with no
     *  matching source is left as plain text rather than pointing somewhere
     *  wrong. Telegram listings have no public page (`url: null`) — those
     *  become buttons that reveal the card in the Search tab instead.
     */
    function linkCitations(html, citations, citeGroup) {
        if (!citations || !citations.length) return html;

        const byRef = new Map(citations.map(c => [Number(c.ref), c]));

        return html.replace(/\[(\d{1,3})\]/g, (whole, digits) => {
            const cite = byRef.get(Number(digits));
            if (!cite) return whole;

            const price = cite.price
                ? `${formatPrice(cite.price)} ${cite.currency || ''}`.trim()
                : t('price_not_listed', 'Price on request');
            const label = `${cite.title || ''} — ${price}`;

            if (cite.url) {
                return `<a class="sr-ref" href="${escapeHTML(cite.url)}" target="_blank" rel="noopener"
                           title="${escapeHTML(label)}">${digits}</a>`;
            }
            return `<button type="button" class="sr-ref sr-ref-nolink"
                        data-cite="${escapeHTML(cite.product_id)}"
                        data-cite-group="${escapeHTML(citeGroup || '')}"
                        title="${escapeHTML(label)}">${digits}</button>`;
        });
    }

    /** The listings behind an answer, listed under it so the [n] markers have a legend. */
    function buildSourceList(citations) {
        if (!citations || !citations.length) return '';

        // Not truncated: the list is collapsed by default, and these are the
        // listings the answer stands on — hiding some while the summary counts
        // them all would misstate what was checked.
        const rows = citations.map(c => {
            const price = c.price ? `${formatPrice(c.price)} ${c.currency || ''}`.trim() : '';
            const meta = [c.site_name, c.district, price].filter(Boolean).join(' · ');
            const title = escapeHTML(c.title || t('listing', 'Listing'));
            const body = `<span class="sr-source-num">${c.ref}</span>
                          <span class="sr-source-title">${title}</span>
                          ${meta ? `<span class="sr-source-meta">${escapeHTML(meta)}</span>` : ''}`;
            return c.url
                ? `<li><a href="${escapeHTML(c.url)}" target="_blank" rel="noopener">${body}</a></li>`
                : `<li><span class="sr-source-offsite" title="${escapeHTML(t('no_public_link', 'No public link'))}">${body}</span></li>`;
        }).join('');

        return `<details class="sr-sources">
                    <summary>${t('sources', 'Sources')} (${citations.length})</summary>
                    <ol class="sr-source-list">${rows}</ol>
                </details>`;
    }

    /** Numbered links from a claim to the listings it stands on. Clicking one reveals that card. */
    function buildCitations(data) {
        const cited = (data.products || []).slice(0, MAX_CITATIONS);
        if (!cited.length) return '';

        const chips = cited.map((p, i) => {
            const price = p.price ? `${formatPrice(p.price)} ${p.currency || ''}`.trim() : t('price_not_listed', 'Price on request');
            const label = `${p.title || ''} — ${price}`;
            return `<button type="button" class="sr-cite" data-cite="${escapeHTML(p.product_id)}" data-cite-group="${escapeHTML(data.citeGroup || '')}" title="${escapeHTML(label)}">${i + 1}</button>`;
        }).join('');

        return `<span class="sr-cites">${chips}</span>`;
    }

    /** One /chat turn: the reply, the facts behind it, its listings and the follow-ups it offers. */
    function buildChatAnswer(data) {
        const products = data.products || [];
        const citations = data.citations || [];

        // Real [n] markers win; the positional chips stay for answers the API
        // returned without markers in the text (a stats summary) or without a source list.
        const body = citations.length && hasCitationMarkers(data.response)
            ? linkCitations(formatAiMessage(data.response), citations, data.citeGroup)
            : formatAiMessage(data.response) + buildCitations(data);

        let html = `<div class="msg-text">${body}</div>`;

        if (data.highlights && data.highlights.length) {
            html += `<ul class="sr-answer-list">${data.highlights.map(h => `<li>${linkCitations(escapeHTML(h), citations, data.citeGroup)}</li>`).join('')}</ul>`;
        }
        html += buildSourceList(citations);
        html += buildSuggestions(data.questions);
        if (hasMapLink(data, false)) html += buildMapLink(data.citeGroup);
        return html;
    }

    /** Does the answer end in its own "Open in map"? A deep-research report always does. A reply is about a
     *  listing the user picked from Search: the button would only show that one listing again. */
    function hasMapLink(data, isDeepResearch) {
        return isDeepResearch || Boolean((data.products || []).length && !data.isReply);
    }

    /** Follow-ups the model wrote for this answer — one click asks the next question. */
    function buildSuggestions(questions) {
        if (!questions || !questions.length) return '';

        const chips = questions
            .map(q => `<button type="button" class="sr-suggestion">${escapeHTML(q)}</button>`)
            .join('');

        return `<div class="sr-answer-subtitle">${t('to_refine_search', 'To narrow the search')}</div>
                <div class="sr-suggestions">${chips}</div>`;
    }

    /** Turn the thinking bubble into a live research log: the plan first, then
     *  each step as it completes. State rides on the element so successive
     *  frames accumulate instead of replacing each other. */
    function renderResearchProgress(bubble, plan, newSteps) {
        if (!bubble) return;
        if (!bubble._research) bubble._research = { goal: '', planned: 0, steps: [] };
        const state = bubble._research;

        if (plan) {
            state.goal = plan.goal || '';
            state.planned = (plan.steps || []).length;
        }
        (newSteps || []).forEach(s => {
            if (s && [s.question, s.query].some(v => !isBlankValue(v))) state.steps.push(s);
        });

        const done = state.steps.length;
        const total = Math.max(state.planned, done);

        // Dot before the text, a connecting line down to the next one after it —
        // a timeline, not a checklist.
        const rows = state.steps.map(s => `
            <li>
                <span>${escapeHTML([s.question, s.query].find(v => !isBlankValue(v)) || '')}</span>
                ${stepCount(s.total) ? `<span class="sr-step-count">${escapeHTML(String(s.total))}</span>` : ''}
            </li>`).join('');

        bubble.innerHTML = `
            <div class="msg-content">
                <div class="sr-research-live">
                    <div class="sr-research-head">
                        <i class="fa-solid fa-flask fa-fade"></i>
                        <span>${escapeHTML(state.goal || t('deep_research_running', 'Deep research is running...'))}</span>
                        ${total ? `<span class="sr-research-progress">${done}/${total}</span>` : ''}
                    </div>
                    <div class="sr-research-loadbar"></div>
                    ${rows ? `<ol class="sr-step-timeline">${rows}</ol>` : ''}
                </div>
            </div>`;
        scrollToBottom();
    }

    function buildDeepResearchAnswer(data) {
        const report = data.report || {};
        const steps = data.steps || [];
        const total = (data.sources && data.sources.total_count) || (data.products || []).length;

        let html = `<div class="sr-answer-badge"><i class="fa-solid fa-flask"></i> ${t('deep_research', 'Deep research')}</div>`;

        if (report.goal) {
            html += `<div class="sr-answer-goal">${escapeHTML(report.goal)}</div>`;
        }
        const citations = data.citations || [];
        // Every round's listings are merged into one list, so [3] means the same
        // listing wherever it turns up in the report.
        const cite = (text) => citations.length
            ? linkCitations(escapeHTML(text), citations, data.citeGroup)
            : escapeHTML(text);

        if (report.summary) {
            const summary = citations.length
                ? linkCitations(formatAiMessage(report.summary), citations, data.citeGroup)
                : formatAiMessage(report.summary) + buildCitations(data);
            html += `<div class="msg-text">${summary}</div>`;
        }
        if (report.findings && report.findings.length) {
            html += `<div class="sr-answer-subtitle">${t('key_findings', 'Key findings')}</div>`;
            html += `<ul class="sr-answer-list">${report.findings.map(f => `<li>${cite(f)}</li>`).join('')}</ul>`;
        }
        if (report.gaps && report.gaps.length) {
            html += `<div class="sr-answer-subtitle">${t('open_questions', 'Open questions')}</div>`;
            html += `<ul class="sr-answer-list">${report.gaps.map(g => `<li>${cite(g)}</li>`).join('')}</ul>`;
        }
        html += buildSourceList(citations);
        if (steps.length) {
            html += `
                <details class="sr-answer-steps">
                    <summary>${t('research_steps', 'Research steps')} (${steps.length})</summary>
                    <ol>${steps.map(s => `<li>${escapeHTML(s.question || s.query)}${stepCount(s.total) ? ` <span class="sr-step-count">${s.total}</span>` : ''}</li>`).join('')}</ol>
                </details>
            `;
        }

        html += buildMapLink(data.citeGroup);
        return html;
    }

    /** "Open in map" under an answer: the listings it stands on, on the Map tab (owner, 2026-12-05). */
    function buildMapLink(group) {
        return `
            <button type="button" class="sr-answer-link" data-goto-map="${escapeHTML(group || '')}">
                <i class="fa-solid fa-map-location-dot"></i>
                ${t('open_in_map', 'Open in map')}
            </button>
        `;
    }

    /** An answer's listings on the map. Search takes them too (an answer with a search of its own), so the Map
     *  and Search tabs show one list. A follow-up about some listings of the Search list has no search of its
     *  own: the map draws those listings alone, from their cards' points. */
    function openAnswerOnMap(group) {
        const answerSet = group ? answerSets.get(group) : null;
        if (!answerSet) {
            // A thread restored after a reload: its listing sets did not survive, the Search list's map opens
            showOnMap(mapContext());
            return;
        }
        restoreAnswerSet(group);
        const data = answerSet.data;
        const searchId = (data.page && data.page.search_id) || '';
        showOnMap({
            key: searchId ? '' : `answer:${group}`,
            searchId,
            query: searchId ? (answerSet.prompt || '') : '',
            products: data.products || [],
            near: (data.extracted_data && data.extracted_data.near) || [],
        });
    }

    function showSearchTab(landing) {
        switchTab('tab-all', landing);
    }

    /** The listings the Search tab holds, whichever tab is open: Alerts draw into the same
     *  container, and Search's own list then waits in `allTabContent` until it is opened again. */
    function searchListIds() {
        if (!chatContainer) return new Set();
        const box = document.createElement('template');
        box.innerHTML = document.querySelector('#tab-all.active') ? chatContainer.innerHTML : (allTabContent || '');
        return new Set([...box.content.querySelectorAll('.sr-grid-card[data-product-id]')].map(card => card.dataset.productId));
    }

    /** Put an Agent answer's listings back into Search, with the query they came from in the box.
     *  A later search may have replaced the grid; nothing to do when it still shows this answer, or
     *  when every listing of it is already in the list on screen (a follow-up about that list).
     *  True when the grid was replaced. */
    function restoreAnswerSet(group) {
        const answerSet = group ? answerSets.get(group) : null;
        if (!answerSet || !chatContainer) return false;
        if (lastResponseData === answerSet.data) {
            resetSearchInput(answerSet.prompt);
            return false;
        }
        const ids = (answerSet.data.products || []).map(p => String(p.product_id));
        const shown = searchListIds();
        if (ids.length && ids.every(id => shown.has(id))) return false;
        resetSearchInput(answerSet.prompt);
        const page = answerSet.data.page || {};
        searchState = { query: answerSet.prompt, page: page.page || 1, searchId: page.search_id || '' };
        lastResponseData = answerSet.data;
        lastResponseData.prompt = answerSet.prompt;
        renderSearchResults(answerSet.data, answerSet.prompt);
        return true;
    }

    /** Open Search on these listings and flash them so the eye lands on them. */
    function showCards(productIds) {
        // The tab switch re-renders the grid from the saved markup, so look the cards up after it.
        showSearchTab(() => {
            const cards = productIds
                .map(id => chatContainer.querySelector(`.sr-grid-card[data-product-id="${CSS.escape(String(id))}"]`))
                .filter(Boolean);
            if (!cards.length) return;

            cards[0].scrollIntoView({ block: 'center' });
            cards.forEach(card => {
                if (card.classList.contains('sr-card-flash')) return;
                card.classList.add('sr-card-flash');
                setTimeout(() => card.classList.remove('sr-card-flash'), 2000);
            });
        });
    }

    /** Follow a citation: open Search on the cited listing. One already in the Search list is found
     *  there, in place; only a listing the list lacks brings its answer's listings in. */
    function focusCitedCard(productId, group) {
        if (!chatContainer) return;
        if (!searchListIds().has(String(productId))) restoreAnswerSet(group);
        showCards([productId]);
    }

    // Inside an Agent answer: citations and "See listings" open Search, suggestions ask the next question
    if (aiChatMessages) {
        aiChatMessages.addEventListener('click', (e) => {
            // `.sr-ref-nolink` — a [n] marker of a listing with no public page (Telegram): it opens the card
            const cite = e.target.closest('.sr-cite, .sr-ref-nolink');
            if (cite && cite.dataset.cite) {
                focusCitedCard(cite.dataset.cite, cite.dataset.citeGroup);
                return;
            }

            const openMap = e.target.closest('[data-goto-map]');
            if (openMap) {
                openAnswerOnMap(openMap.dataset.gotoMap);
                return;
            }

            const openSearch = e.target.closest('[data-open-search]');
            if (openSearch) {
                const offered = offeredRedirects.get(openSearch.dataset.openSearch);
                if (offered) {
                    // On the Map tab first: the search then draws there (runSearch keeps a search typed on the map)
                    showOnMap(mapContext());
                    handoffToSearch(offered.redirect, offered.prompt, offered.searched);
                }
                return;
            }

            const placeButton = e.target.closest('.place-choice');
            if (placeButton) {
                pickPlace(placeButton);
                return;
            }

            const suggestion = e.target.closest('.sr-suggestion');
            if (suggestion) sendAgentMessage(suggestion.textContent.trim());
        });
    }

    sendBtn.addEventListener('click', () => {
        const mode = sendBtn.dataset.mode;

        if (mode === 'edit') {
            userInput.readOnly = false;
            userInput.focus();

            userInput.style.height = 'auto';
            userInput.style.height = (userInput.scrollHeight) + 'px';

            sendBtn.innerHTML = '<i class="fa-solid fa-paper-plane"></i>';
            sendBtn.dataset.mode = 'send';

        } else {
            sendMessage();
        }
    });

    if (userInput) {
        userInput.addEventListener('keypress', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                sendMessage();
            }
        });
    }

    if (bottomChatInput) {
        bottomChatInput.addEventListener('keypress', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                sendMessage();
            }
        });
        bottomChatInput.addEventListener('input', function () {
            this.style.height = 'auto';
            this.style.height = (this.scrollHeight) + 'px';
        });
    }

    if (bottomChatSendBtn) {
        bottomChatSendBtn.addEventListener('click', () => {
            sendMessage();
        });
    }


    // scrollToBottom();

    const newChatBtn = document.querySelector('.new-chat-btn');
    if (newChatBtn) {
        newChatBtn.addEventListener('click', (e) => {
            e.preventDefault();
            conversationIdInput.value = '';
            chatContainer.innerHTML = `
                <div class="welcome-screen" style="text-align: center; margin-top: 10vh;">
                    <h1>${t('welcome_h1', 'How can I help you explore products today?')}</h1>
                    <p style="color: var(--text-muted); margin-top: 10px;">${t('welcome_p', 'Ask about laptops, accessories, or any gadgets.')}</p>
                </div>
            `;
            const newUrl = '/new/';
            window.history.pushState({ path: newUrl }, '', newUrl);

            userInput.value = '';
            userInput.readOnly = false;
            userInput.style.height = 'auto';

            sendBtn.innerHTML = '<i class="fa-solid fa-paper-plane"></i>';
            sendBtn.dataset.mode = 'send';

            userInput.focus();

            document.querySelectorAll('.history-list li').forEach(li => li.classList.remove('active'));
            if (window.innerWidth <= 768) {
            }
        });
    }

    chatContainer.addEventListener('click', (e) => {
        // Citations inside the "Thoughts for" answer — same targets the Agent tab uses.
        const cite = e.target.closest('.sr-cite, .sr-ref-nolink');
        if (cite && cite.dataset.cite) {
            focusCitedCard(cite.dataset.cite, cite.dataset.citeGroup);
            return;
        }

        const editBtn = e.target.closest('.edit-msg-btn');
        if (editBtn) {
            currentEditingMessageId = editBtn.dataset.messageId;

            const messageContentDiv = editBtn.closest('.message-content');
            const clone = messageContentDiv.cloneNode(true);
            const actions = clone.querySelector('.message-actions');
            if (actions) actions.remove();

            const reasoning = clone.querySelector('.reasoning-container');
            if (reasoning) reasoning.remove();

            const text = clone.textContent.trim();
            userInput.value = text;
            userInput.focus();
            userInput.style.height = 'auto';
            userInput.style.height = (userInput.scrollHeight) + 'px';
        }
    });

    window.addEventListener('popstate', (event) => {
        const urlParams = new URLSearchParams(window.location.search);
        const id = urlParams.get('chat_id');
        if (id) {
            loadConversation(id);
        } else if (newChatBtn) {
            newChatBtn.click();
        }
    });


    function deleteChat(chatId) {
        currentChatId = chatId;
        openModal(deleteModal);
    }


    function getCookie(name) {
        let cookieValue = null;
        if (document.cookie && document.cookie !== '') {
            const cookies = document.cookie.split(';');
            for (let i = 0; i < cookies.length; i++) {
                const cookie = cookies[i].trim();
                if (cookie.substring(0, name.length + 1) === (name + '=')) {
                    cookieValue = decodeURIComponent(cookie.substring(name.length + 1));
                    break;
                }
            }
        }
        return cookieValue;
    }

    if (mobilePlusBtn && mobileActionsPopover) {
        mobilePlusBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const isOpen = mobileActionsPopover.classList.toggle('show');
            mobilePlusBtn.classList.toggle('active', isOpen);
        });

        document.addEventListener('click', (e) => {
            if (!mobileActionsPopover.contains(e.target) && !mobilePlusBtn.contains(e.target)) {
                mobileActionsPopover.classList.remove('show');
                mobilePlusBtn.classList.remove('active');
            }
        });

        mobileActionsPopover.addEventListener('click', (e) => {
            const item = e.target.closest('.popover-item');
            if (item) {
                const action = item.dataset.action;
                const btn = getActionBtn(action);
                if (btn) btn.click();

                mobileActionsPopover.classList.remove('show');
                mobilePlusBtn.classList.remove('active');

                syncActiveTogglesMobile();
            }
        });
    }

    if (activeTogglesMobile) {
        activeTogglesMobile.addEventListener('click', (e) => {
            const tag = e.target.closest('.active-tag');
            if (tag) {
                const action = tag.dataset.action;
                const btn = getActionBtn(action);
                if (btn) btn.click();
                syncActiveTogglesMobile();
            }
        });
    }

    [btnAttachFile, btnFilter].forEach(btn => {
        if (btn) {
            btn.addEventListener('click', () => {
                setTimeout(syncActiveTogglesMobile, 50);
            });
        }
    });

    setTimeout(syncActiveTogglesMobile, 500);
    // Bell next to the search box: the current description becomes an alert (static/js/alerts.js)
    const alertBtn = document.getElementById('alert-btn');

    if (alertBtn) {
        alertBtn.addEventListener('click', async () => {
            const query = (userInput && userInput.value.trim()) || (lastResponseData && lastResponseData.prompt) || '';
            if (!query) {
                alert(t('please_search_first', 'Please search something first.'));
                return;
            }
            if (!window.FindleAlerts) return;
            alertBtn.disabled = true;
            const created = await window.FindleAlerts.create(query);
            alertBtn.disabled = false;
            if (created) {
                alertBtn.innerHTML = '<i class="fa-solid fa-check" style="color: #22c55e;"></i>';
                setTimeout(() => {
                    alertBtn.innerHTML = '<i class="fa-regular fa-bell"></i>';
                }, 2000);
                const tabAlert = document.getElementById('tab-alert');
                if (tabAlert && tabAlert.classList.contains('active')) window.renderSavedAlerts();
            }
        });
    }

    // Removed redundant and conflicting tab switching logic that cleared results

    // Alerts tab: server-side alerts and the new listings that matched them (static/js/alerts.js).
    // A query typed in the search box (or carried over from the landing page) prefills a new alert.
    window.renderSavedAlerts = function () {
        if (!window.FindleAlerts) return;
        window.FindleAlerts.render(chatContainer, userInput ? userInput.value.trim() : '');
    };
    // Auth Interceptor
    document.addEventListener('click', (e) => {
        // Find closest element with auth-required class
        const target = e.target.closest('.auth-required');

        if (target) {
            // Check global auth state
            // It should be boolean true/false from base.html injection
            if (window.isAuthenticated === false) {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation(); // Just to be sure

                const authModal = document.getElementById('auth-modal-overlay');
                if (authModal) {
                    authModal.classList.add('active');
                }
            }
        }
    }, true); // Capture phase to intercept before any other listener

    // Auth Modal Controls
    const authModalClose = document.getElementById('auth-modal-close');
    const authModalOverlay = document.getElementById('auth-modal-overlay');

    if (authModalClose) {
        authModalClose.addEventListener('click', () => {
            if (authModalOverlay) authModalOverlay.classList.remove('active');
        });
    }

    if (authModalOverlay) {
        authModalOverlay.addEventListener('click', (e) => {
            if (e.target === authModalOverlay) {
                authModalOverlay.classList.remove('active');
            }
        });
    }

    // Settings Modal Logic
    const settingsModalOverlay = document.getElementById('settings-modal-overlay');
    const settingsClose = document.getElementById('settings-close');
    const settingsTriggers = document.querySelectorAll('.btn-settings');
    const settingsNavItems = document.querySelectorAll('.settings-nav-item');
    const settingsSections = document.querySelectorAll('.settings-section');
    const darkModeToggle = document.getElementById('dark-mode-toggle');

    // Open Settings
    settingsTriggers.forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            if (settingsModalOverlay) settingsModalOverlay.classList.add('active');

            // Close profile dropdown if open
            const profileDropdown = document.getElementById('profile-dropdown');
            const landingProfileDropdown = document.getElementById('landing-profile-dropdown');
            if (profileDropdown) profileDropdown.classList.remove('show');
            if (landingProfileDropdown) landingProfileDropdown.classList.remove('show');
        });
    });

    // Close Settings
    // Close Settings
    if (settingsClose) {
        settingsClose.addEventListener('click', () => {
            settingsModalOverlay.classList.remove('active');
        });
    }

    const settingsCloseTop = document.getElementById('settings-close-top');
    if (settingsCloseTop) {
        settingsCloseTop.addEventListener('click', () => {
            if (settingsModalOverlay) settingsModalOverlay.classList.remove('active');
        });
    }

    // Escape closes Settings too, like its close button
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && settingsModalOverlay && settingsModalOverlay.classList.contains('active')) {
            settingsModalOverlay.classList.remove('active');
        }
    });

    if (settingsModalOverlay) {
        settingsModalOverlay.addEventListener('click', (e) => {
            if (e.target === settingsModalOverlay) {
                settingsModalOverlay.classList.remove('active');
            }
        });
    }

    // Navigation Switching
    settingsNavItems.forEach(item => {
        item.addEventListener('click', () => {
            const target = item.dataset.target;
            // On a phone the sections are a scrolling row of chips: the chosen one comes fully into view, clear of
            // the close button (mobile_responsive.css: scroll-padding)
            item.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });

            // Update nav active state
            settingsNavItems.forEach(nav => nav.classList.remove('active'));
            item.classList.add('active');

            // Update section visibility
            settingsSections.forEach(section => {
                section.classList.remove('active');
                if (section.id === `section-${target}`) {
                    section.classList.add('active');
                }
            });
        });
    });

    // Dark Mode Toggle
    if (darkModeToggle) {
        // Initial state
        if (localStorage.getItem('theme') === 'dark') {
            document.body.classList.add('dark-mode');
            darkModeToggle.checked = true;
        }

        darkModeToggle.addEventListener('change', () => {
            if (darkModeToggle.checked) {
                document.body.classList.add('dark-mode');
                localStorage.setItem('theme', 'dark');
            } else {
                document.body.classList.remove('dark-mode');
                localStorage.setItem('theme', 'light');
            }
        });
    }

    // Color Presets
    const colorDots = document.querySelectorAll('.color-dot');
    colorDots.forEach(dot => {
        dot.addEventListener('click', () => {
            const color = dot.dataset.color;
            document.documentElement.style.setProperty('--primary', color);

            colorDots.forEach(d => d.classList.remove('active'));
            dot.classList.add('active');

            localStorage.setItem('accentColor', color);
        });
    });

    // Load initial accent color
    const savedColor = localStorage.getItem('accentColor');
    if (savedColor) {
        document.documentElement.style.setProperty('--primary', savedColor);
        colorDots.forEach(dot => {
            if (dot.dataset.color === savedColor) {
                colorDots.forEach(d => d.classList.remove('active'));
                dot.classList.add('active');
            }
        });
    }

    // Language Switcher Logic
    const languageSelect = document.getElementById('language-select');
    if (languageSelect) {
        // Load saved language
        const savedLang = localStorage.getItem('language') || 'en';
        languageSelect.value = savedLang;

        languageSelect.addEventListener('change', () => {
            const selectedLang = languageSelect.value;
            localStorage.setItem('language', selectedLang);
            console.log(`Language changed to: ${selectedLang}`);
            
            // Submit form to Django's setlang view
            const form = document.createElement('form');
            form.method = 'POST';
            form.action = '/i18n/setlang/';

            const csrfInput = document.createElement('input');
            csrfInput.type = 'hidden';
            csrfInput.name = 'csrfmiddlewaretoken';
            csrfInput.value = getCookie('csrftoken') || '';
            form.appendChild(csrfInput);

            const langInput = document.createElement('input');
            langInput.type = 'hidden';
            langInput.name = 'language';
            langInput.value = selectedLang;
            form.appendChild(langInput);

            const nextInput = document.createElement('input');
            nextInput.type = 'hidden';
            nextInput.name = 'next';
            nextInput.value = window.location.pathname;
            form.appendChild(nextInput);

            document.body.appendChild(form);
            form.submit();
        });
    }

    // Social Media Alerts Logic
    const socialToggles = [
        { id: 'toggle-telegram', key: 'alert_telegram', name: 'Telegram' },
        { id: 'toggle-whatsapp', key: 'alert_whatsapp', name: 'WhatsApp' },
        { id: 'toggle-discord', key: 'alert_discord', name: 'Discord' },
        { id: 'toggle-email', key: 'alert_email', name: 'Email' }
    ];

    socialToggles.forEach(toggle => {
        const el = document.getElementById(toggle.id);
        if (el) {
            // Load saved state
            el.checked = localStorage.getItem(toggle.key) === 'true';

            el.addEventListener('change', () => {
                localStorage.setItem(toggle.key, el.checked);
                console.log(`${toggle.name} alert toggled: ${el.checked}`);
            });
        }
    });

    // Monitoring Popup Logic
    const monitoringBtn = document.getElementById('btn-monitoring');
    const monitoringPopup = document.getElementById('monitoring-popup');
    const monitoringClose = document.getElementById('monitoring-close');

    function updateMonitoringStats() {
        if (!monitoringPopup) return;

        const emptyState = document.getElementById('mon-empty-state');
        const sections = monitoringPopup.querySelectorAll('.mon-chart-section');

        if (!lastResponseData || !lastResponseData.products || lastResponseData.products.length === 0) {
            if (emptyState) emptyState.style.display = 'block';
            sections.forEach(el => el.style.display = 'none');
            document.getElementById('mon-total').innerText = '0';
            document.getElementById('mon-discounted').innerText = '0';
            return;
        }

        if (emptyState) emptyState.style.display = 'none';
        sections.forEach(el => el.style.display = 'flex');

        const products = lastResponseData.products;
        const total = products.length;
        let drops = 0;
        let increases = 0;
        let stable = 0;

        products.forEach(p => {
            const oldPrice = parseFloat(p.old_price) || 0;
            const currentPrice = parseFloat(p.price) || 0;

            if (oldPrice > 0 && currentPrice > 0) {
                if (currentPrice < oldPrice) {
                    drops++;
                } else if (currentPrice > oldPrice) {
                    increases++;
                } else {
                    stable++;
                }
            } else if (currentPrice > 0) {
                // If only current price exists, assume stable or new
                stable++;
            } else {
                // No price info
                stable++;
            }
        });

        // Update Text
        document.getElementById('mon-total').innerText = total;
        document.getElementById('mon-discounted').innerText = drops;

        // Calculate Percentages
        const pDrops = total > 0 ? Math.round((drops / total) * 100) : 0;
        const pIncreases = total > 0 ? Math.round((increases / total) * 100) : 0;
        const pStable = total > 0 ? Math.round((stable / total) * 100) : 0;

        // Update Bars
        document.getElementById('bar-drops').style.width = `${pDrops}%`;
        document.getElementById('label-drops').innerText = `${pDrops}%`; // Missing element in HTML? Checked

        // I noticed I used label-drops in HTML but I might have missed label-increases/stable.
        // Wait, my HTML insert had them. Let's verify.

        const elIncreases = document.getElementById('label-increases');
        if (elIncreases) elIncreases.innerText = `${pIncreases}%`;
        document.getElementById('bar-increases').style.width = `${pIncreases}%`;

        const elStable = document.getElementById('label-stable');
        if (elStable) elStable.innerText = `${pStable}%`;
        document.getElementById('bar-stable').style.width = `${pStable}%`;
    }

    if (monitoringBtn && monitoringPopup) {
        monitoringBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (monitoringPopup.classList.contains('show')) {
                monitoringPopup.classList.remove('show');
            } else {
                console.log('Opening monitoring stats');
                updateMonitoringStats();
                monitoringPopup.classList.add('show');
            }
        });

        if (monitoringClose) {
            monitoringClose.addEventListener('click', () => {
                monitoringPopup.classList.remove('show');
            });
        }

        document.addEventListener('click', (e) => {
            if (!monitoringPopup.contains(e.target) && !monitoringBtn.contains(e.target)) {
                monitoringPopup.classList.remove('show');
            }
        });
    }

});
