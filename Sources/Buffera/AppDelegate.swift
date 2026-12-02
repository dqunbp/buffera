import BufferaLocalization
import AppKit
import BufferaCore
import BufferaModels
import BufferaSearch
import UniformTypeIdentifiers
import os

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    private var statusItem: NSStatusItem!
    private let appPreferences = AppPreferences()
    private var store: HistoryStore!
    private let secretKeys = KeychainSecretKeyProvider()
    private let singleItemClips = NSCache<NSNumber, NSNumber>()
    private let work = DispatchQueue(label: "app.buffera.history", qos: .userInitiated)
    // Accessed on work alongside capture and history ordering writes.
    private var usePromotion = HistoryUsePromotion()
    private let thumbnailCache = ThumbnailCache()
    private let clipboard = ClipboardService()
    private let clipboardSession = ClipboardSessionMonitor()
    private let hotKeys = HotKeys()
    private var panel: HistoryPanel!
    @MainActor private lazy var updates = AppUpdateController()
    @MainActor private var updateMenuIndicator: UpdateMenuIndicator?
    private var setup: SetupWindow?
    private var settings: SettingsWindow?
    private var modelManager: LocalModelManager?
    private var modelStorageError: String?
    private let modelProbe = ModelProbeController()
    private var modelCheckTokens: [ModelRole: UUID] = [:]
    private var embeddingRuntime: EmbeddingRuntime?
    private var embeddingIndexer: EmbeddingIndexer?
    private var searchService: HybridSearchService!
    private var searchTask: Task<Void, Never>?
    private var historyChat: HistoryChatCoordinator?
    private var embeddingStatus = EmbeddingIndexStatus.disabled
    private var embeddingEnabled: Bool?
    private var assistantEnabled = false
    private var chatMenuItems: [NSMenuItem] = []
    private var preparationMonitor: BackgroundPreparationMonitor?
    private var preparationPolicy = BackgroundPreparationPolicy(environment:
        BackgroundPreparationEnvironment(powerSource: .unknown, lowPowerMode: false, thermalState: .nominal))
    private var assistantIsBusy = false
    private var imageTextIndexer: ImageTextIndexer?
    private var copyTransformService: CopyTransformService?
    private var generation = 0
    private var searchGeneration = 0
    private var confirmationToken = 0
    private var captureSelectionToken = 0
    private let logger = Logger(subsystem: "local.buffera.app", category: "confirmation")
    private let temporaryImageExports = TemporaryImageExports()
    private var exportCleanupTimer: Timer?
    private var secretMaintenanceTimer: DispatchSourceTimer?
    private var lastError: Error?
    private var skipNextItem: NSMenuItem!
    private var recordingNotice: NSPanel?
    private var pauseItem: NSMenuItem!
    private var errorItem: NSMenuItem!
    private var openHistoryItem: NSMenuItem!
    private var imageTextItem: NSMenuItem!
    private var retryImageTextItem: NSMenuItem!
    private var applicationExitObserver: NSObjectProtocol?
    private var countLimit: Int { HistoryLimits.load().maxCount }
    private var byteLimit: Int { HistoryLimits.load().maxBytes }
    private var folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Buffera", isDirectory: true)

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        // Both identities must be stopped before the legacy SQLite directory moves.
        if !NSRunningApplication.runningApplications(withBundleIdentifier: LegacyMigration.previousBundleIdentifier).isEmpty {
            let alert = NSAlert()
            alert.messageText = L10n.text("Сначала завершите предыдущую версию")
            alert.informativeText = L10n.text("Предыдущая версия ещё использует историю. Закройте её через значок в строке меню и откройте Buffera снова — история и настройки перенесутся автоматически.")
            NSApp.activate(ignoringOtherApps: true)
            alert.runModal()
            NSApp.terminate(nil)
            return
        }
        // One instance owns the hotkeys and the history observer.
        if NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "local.buffera.app")
            .contains(where: { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }) { NSApp.terminate(nil); return }
        do {
            folder = try LegacyMigration.prepareHistory(in: folder.deletingLastPathComponent())
            try LegacyMigration.migratePreferences()
        } catch {
            let alert = NSAlert(error: error)
            NSApp.activate(ignoringOtherApps: true)
            alert.runModal()
            NSApp.terminate(nil)
            return
        }
        InterfaceTheme.load().apply()
        buildMenu()
        do {
            store = try HistoryStore(url: folder.appendingPathComponent("history.sqlite"),
                                     secretCipher: SecretPayloadCipher(keyProvider: secretKeys.key))
        }
        catch { showError(error, alert: true); return }
        clipboard.savesConcealed = SecretHistoryMode.load() == .encrypted
        clipboard.savesTemporary = TemporaryHistoryPreferences.load()
        // Queued before capture/indexing, so old plaintext secrets are protected first.
        work.async {
            do {
                try self.store.protectLegacySecrets()
                self.store.performSecretMaintenance()
                self.pruneThumbnails()
            }
            catch { DispatchQueue.main.async { self.showError(error, alert: true) } }
        }
        // One serial owner for mutations and cleanup flags. Busy/failed cleanup
        // retries at most once per 30 seconds, independently of further captures.
        let maintenance = DispatchSource.makeTimerSource(queue: work)
        maintenance.schedule(deadline: .now() + 30, repeating: 30, leeway: .seconds(5))
        maintenance.setEventHandler { [weak self] in
            self?.store.performSecretMaintenance()
            self?.pruneThumbnails()
        }
        secretMaintenanceTimer = maintenance
        maintenance.resume()
        let modelRoot = folder.appendingPathComponent("Models", isDirectory: true)
        let preparationMonitor = BackgroundPreparationMonitor()
        self.preparationMonitor = preparationMonitor
        preparationPolicy = BackgroundPreparationPolicy(
            onlyOnExternalPower: UserDefaults.standard.object(
                forKey: BackgroundPreparationPolicy.preferenceKey) as? Bool ?? true,
            environment: preparationMonitor.environment)
        preparationMonitor.onChange = { [weak self] environment in
            guard let self else { return }
            self.preparationPolicy.updateEnvironment(environment)
            self.updateBackgroundPreparation()
        }
        let runtime = EmbeddingRuntime(modelRootURL: modelRoot)
        embeddingRuntime = runtime
        searchService = HybridSearchService(modelRootURL: modelRoot, embeddingRuntime: runtime)
        historyChat = HistoryChatCoordinator(databaseURL: folder.appendingPathComponent("history.sqlite"),
            modelRootURL: modelRoot, embeddingRuntime: runtime)
        historyChat?.onOpenSource = { [weak self] in self?.openChatSource($0) }
        historyChat?.onActivityChange = { [weak self] busy in
            guard let self else { return }
            self.assistantIsBusy = busy
            self.updateBackgroundPreparation()
        }
        historyChat?.onShowFeatures = { [weak self] in
            self?.showSettings()
            self?.settings?.showFeatures()
        }
        embeddingIndexer = EmbeddingIndexer(databaseURL: folder.appendingPathComponent("history.sqlite"),
            modelRootURL: modelRoot, embeddingRuntime: runtime,
            onProgress: { [weak self] status in
                DispatchQueue.main.async { self?.showEmbeddingProgress(status) }
            },
            onIndexed: { [weak self] in
                DispatchQueue.main.async { self?.panel?.searchIndexDidChange() }
            })
        do {
            let manager = try LocalModelManager(rootURL: modelRoot)
            manager.onChange = { [weak self] snapshots in self?.modelsChanged(snapshots) }
            modelManager = manager
        } catch { modelStorageError = error.localizedDescription; showError(error) }
        modelProbe.onChange = { [weak self] role, status, running in
            self?.settings?.updateModelCheck(role: role, status: status, running: running)
        }
        copyTransformService = CopyTransformService(store: store, storageQueue: work)
        panel = HistoryPanel()
        connectPanel()
        updates.onIndicatorChange = { [weak self] release in
            self?.updateMenuIndicator?.update(release: release)
        }
        updates.start()
        imageTextIndexer = ImageTextIndexer(store: store, storageQueue: work,
            onProgress: { [weak self] in self?.showImageTextProgress($0) },
            onIndexed: { [weak self] in
                self?.panel.searchIndexDidChange()
                self?.scheduleEmbeddings()
            },
            onError: { [weak self] in self?.showError($0) })
        cleanupExports()
        exportCleanupTimer = Timer.scheduledTimer(withTimeInterval: 3600, repeats: true) { [weak self] _ in self?.cleanupExports() }
        clipboard.onCapture = { [weak self] clip in
            guard let self else { return }
            self.captureSelectionToken += 1
            let selectionToken = self.captureSelectionToken
            let date = Date(); let count = self.countLimit; let bytes = self.byteLimit
            self.work.async {
                do {
                    let id = try self.store.insert(payload: clip.payload, kind: clip.kind, title: clip.title, text: clip.text,
                                          source: clip.source, isConcealed: clip.isConcealed, isRemote: clip.isRemote,
                                          date: date, maxCount: count, maxBytes: bytes)
                    // Deduplication can preserve concealment even for an unmarked capture.
                    // The count/size limit may already have pruned this record.
                    if let saved = try? self.store.summary(id: id), !saved.isConcealed {
                        if ClipboardService.canPreviewImage(saved) {
                            _ = self.thumbnailCache.thumbnail(id: id, payload: clip.payload, isConcealed: false)
                        }
                    } else {
                        self.thumbnailCache.remove(id: id)
                    }
                    DispatchQueue.main.async {
                        guard selectionToken == self.captureSelectionToken else { return }
                        self.panel.clipboardDidCapture(id: id)
                    }
                    self.imageTextIndexer?.schedule()
                    self.scheduleEmbeddings()
                } catch { DispatchQueue.main.async { self.showError(error) } }
            }
        }
        clipboard.onError = { [weak self] error in self?.showError(error) }
        clipboard.captureIsAllowed = { [weak self] in self?.clipboardSession.allowsCapture ?? false }
        clipboardSession.onTransition = { [weak self] in self?.clipboard.discardPendingChanges() }
        clipboardSession.start()
        clipboard.discardPendingChanges()
        clipboard.start()
        panel.applyShortcuts(hotKeys.preferences)
        hotKeys.onCapture = { [weak self] keyCode, modifiers in
            self?.settings?.captureRegisteredShortcut(keyCode: keyCode, modifiers: modifiers) ?? false
        }
        hotKeys.onPress = { [weak self] delta, isRepeat in
            guard let self else { return }
            if self.panel.isAvailableForShortcut { self.panel.shortcutPressed(delta, isRepeat: isRepeat, fromGlobalShortcut: true) }
            else if delta > 0, !isRepeat {
                self.logger.notice("Shortcut route: action=open")
                self.open(fromShortcut: true)
            } else {
                self.logger.notice("Shortcut ignored: reason=panelUnavailable, delta=\(delta), repeat=\(isRepeat)")
            }
        }
        hotKeys.onPause = { [weak self] in self?.togglePause() }
        hotKeys.onSkipNext = { [weak self] in self?.toggleSkipNext() }
        clipboard.onRecordingChange = { [weak self] in self?.updateRecordingMenu() }
        updateRecordingMenu()
        registerShortcuts()
        applicationExitObserver = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didTerminateApplicationNotification,
                                                                                     object: nil, queue: .main) { [weak self] _ in
            guard let self, !self.hotKeys.isRegistered else { return }
            self.registerShortcuts()
        }
        if CommandLine.arguments.contains("--show-setup") || !UserDefaults.standard.bool(forKey: SetupPreferences.completionKey) { showSetup() }
        else if CommandLine.arguments.contains("--show-settings") { showSettings() }
        else if !LoginLaunch.isLoginItem(NSAppleEventManager.shared().currentAppleEvent) { open() }
        imageTextIndexer?.start()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if appPreferences.showsMenuBarIcon { open() } else { showSettings() }
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        updates.stop()
        clipboard.paused = true
        secretMaintenanceTimer?.cancel()
        clipboardSession.stop()
        preparationMonitor?.stop()
        imageTextIndexer?.stop()
        modelCheckTokens.removeAll()
        modelManager?.shutdown()
        modelProbe.shutdown()
        searchTask?.cancel()
        embeddingIndexer?.shutdown()
        searchService?.shutdown()
        historyChat?.shutdown()
        embeddingRuntime?.shutdown()
    }

    @MainActor private func connectPanel() {
        panel.onNavigate = { [weak self] in
            self?.searchGeneration += 1
            self?.searchTask?.cancel()
            self?.generation += 1
            self?.confirmationToken += 1
        }
        panel.requestNearby = { [weak self] anchorID, token in
            guard let self else { return }
            self.work.async {
                let result = Result {
                    try (self.store.nearby(anchorID: anchorID), self.store.search(SearchFilter()))
                }
                DispatchQueue.main.async {
                    switch result {
                    case .success(let (rows, prefix)):
                        self.panel.receiveNearby(rows, anchorID: anchorID, token: token, historyPrefix: prefix)
                    case .failure(let error): self.panel.nearbyFailed(error, token: token)
                    }
                }
            }
        }
        panel.onShowFeatures = { [weak self] in
            guard let self, self.setup?.window?.isVisible != true, self.panel.window.attachedSheet == nil else { return }
            self.showSettings(); self.settings?.showFeatures()
        }
        panel.onShowSettings = { [weak self] in self?.showSettings() }
        panel.onShowChat = { [weak self] in self?.showChat() }
        panel.onAppearanceChange = { [weak self] value in self?.settings?.updateAppearance(value) }
        panel.request = { [weak self] filter, offset, limit in
            guard let self else { return }
            let isIndexRefresh = self.panel.isRefreshingSearchIndex
            let refreshSources = offset == 0 && !isIndexRefresh
            let isUnfiltered = self.panel.isShowingUnfilteredHistory
            if offset == 0 {
                self.searchGeneration += 1
                // OCR refreshes the same view: its existing thumbnail/action requests remain valid.
                if !self.panel.isRefreshingSearchIndex { self.generation += 1 }
            }
            let searchGeneration = self.searchGeneration
            self.searchTask?.cancel()
            let mode = self.panel.searchMode
            let usesSemanticSearch = mode.usesSemanticSearch(for: filter) && self.embeddingEnabled == true
            let databaseURL = self.folder.appendingPathComponent("history.sqlite")
            self.searchTask = Task { @MainActor [weak self] in
                guard let self else { return }
                do {
                    if offset == 0, !filter.query.isEmpty, !isIndexRefresh, !self.panel.isPreparingHiddenHistory {
                        // Wait for a short typing pause before doing inference. Index refreshes
                        // are already coalesced by the panel; literal search stays responsive.
                        let delay: UInt64 = usesSemanticSearch ? 450_000_000 : 120_000_000
                        try await Task.sleep(nanoseconds: delay)
                    }
                    // The store queue drains prior capture/usage writes before searching its database.
                    let context = refreshSources
                        ? try await self.historyContext(includePrefix: !isUnfiltered) : nil
                    let response = try await self.searchService.search(databaseURL: databaseURL,
                        filter: filter, mode: mode, limit: limit, offset: offset)
                    try Task.checkCancellation()
                    guard searchGeneration == self.searchGeneration, self.panel.acceptsHistoryResults else { return }
                    if let context {
                        self.panel.setSources(context.sources)
                        self.panel.unfilteredHistoryPrefix = context.prefix ?? response.rows
                    }
                    self.panel.updateSearchMode(response.mode, reason: response.fallbackReason)
                    self.panel.receive(response.rows, total: response.total, offset: offset)
                } catch is CancellationError {
                    return
                } catch {
                    guard searchGeneration == self.searchGeneration, self.panel.acceptsHistoryResults else { return }
                    let reportError = self.panel.isPresenting
                    self.panel.searchFailed(error)
                    if reportError { self.showError(error) }
                }
            }
        }
        singleItemClips.countLimit = 4096
        panel.requestGroupTiles = { [weak self] id, completion in
            guard let self else { return }
            self.work.async {
                let key = NSNumber(value: id)
                guard self.singleItemClips.object(forKey: key) == nil,
                      let summary = try? self.store.summary(id: id), !summary.isConcealed,
                      let payload = try? self.store.payload(id: id) else { return }
                guard payload.items.count > 1 else { self.singleItemClips.setObject(true, forKey: key); return }
                let tiles = GroupTile.previews(payload)
                DispatchQueue.main.async { completion(tiles) }
            }
        }
        panel.requestDragPayload = { [weak self] id, index, completion in
            guard let self else { completion(.failure(ClipDragFailure.unreadable)); return }
            self.work.async {
                let result = Result {
                    if index != nil, try self.store.summary(id: id).isConcealed { throw ClipDragFailure.unreadable }
                    try self.retrySecretAccess(id: id)
                    return try ClipDragPayload.prepare(self.store.restorablePayload(id: id), id: id, exports: self.temporaryImageExports, itemIndex: index)
                }
                DispatchQueue.main.async { completion(result) }
            }
        }
        panel.onDragCompleted = { [weak self] id in self?.recordUse(id: id) }
        panel.onConfirm = { [weak self] id, confirmation in
            guard let self else { return }
            self.confirmationToken += 1
            let token = self.confirmationToken
            // Confirmation owns a snapshot of the choice. Search refreshes must
            // not silently drop it; only closing/reopening the panel cancels it.
            self.work.async {
                let result = Result {
                    try self.retrySecretAccess(id: id)
                    return try self.store.restorablePayload(id: id)
                }
                DispatchQueue.main.async {
                    guard token == self.confirmationToken, self.panel.window.isVisible else {
                        self.logger.notice("Confirm cancelled"); return
                    }
                    do {
                        let version = try self.restoreClipboard(result.get(), id: id)
                        self.logger.notice("Confirm completed")
                        if case let .enter(target?) = confirmation, self.appPreferences.pasteOnEnter {
                            self.panel.closeAfterConfirmation(paste: PasteOnEnter(target: target, clipboardVersion: version))
                        } else {
                            self.panel.closeAfterConfirmation()
                        }
                    } catch {
                        self.logger.error("Confirm failed")
                        self.panel.failed(error); self.showError(error)
                    }
                }
            }
        }
        panel.requestCopyTransformOperations = { [weak self] id, completion in
            guard let service = self?.copyTransformService else {
                completion(.failure(CopyTransformError.unavailable)); return
            }
            service.operations(id: id, completion: completion)
        }
        panel.requestCopyTransform = { [weak self] id, operation, completion in
            guard let service = self?.copyTransformService else {
                completion(.failure(CopyTransformError.unavailable)); return
            }
            service.transform(id: id, operation: operation, completion: completion)
        }
        panel.onCancelCopyTransformed = { [weak self] in self?.confirmationToken += 1 }
        panel.onCopyTransformed = { [weak self] id, operation, text, completion in
            guard let self else { completion(CopyTransformError.cancelled); return }
            self.confirmationToken += 1
            let token = self.confirmationToken
            self.work.async {
                let validation = Result {
                    let clip = try self.store.summary(id: id)
                    guard CopyTransformOperation.available(for: clip).contains(operation) else { throw CopyTransformError.unavailable }
                    return try CopyTransformService.clipboardPayload(text: text, operation: operation,
                                                                     id: id, exports: self.temporaryImageExports,
                                                                     naming: .load())
                }
                DispatchQueue.main.async {
                    guard token == self.confirmationToken, self.panel.isAvailableForShortcut,
                          self.panel.isConfirmingCopyTransform else {
                        completion(CopyTransformError.cancelled); return
                    }
                    do {
                        let payload = try validation.get()
                        try self.restoreClipboard(payload, id: id)
                        completion(nil)
                    } catch { completion(error) }
                }
            }
        }
        panel.requestThumbnail = { [weak self] id, completion in
            guard let self else { return }
            let current = self.generation
            self.work.async {
                let result = Result { () throws -> NSImage? in
                    guard try !self.store.summary(id: id).isConcealed else {
                        self.thumbnailCache.remove(id: id)
                        return nil
                    }
                    return self.thumbnailCache.thumbnail(id: id, payload: try self.store.payload(id: id), isConcealed: false)
                }
                DispatchQueue.main.async {
                    guard current == self.generation else { return }
                    switch result {
                    case .success(let image): completion(image)
                    case .failure(let error): self.showError(error); completion(nil)
                    }
                }
            }
        }
        panel.onReveal = { [weak self] id in
            guard let self else { return }
            self.work.async {
                self.secretKeys.retryAccess()
                do {
                    let clip = try self.store.unconceal(id: id)
                    self.imageTextIndexer?.schedule(); self.scheduleEmbeddings()
                    DispatchQueue.main.async {
                        self.panel.unconcealFinished(clip)
                    }
                } catch {
                    DispatchQueue.main.async {
                        self.panel.visibilityChangeFailed(error, id: id); self.showError(error)
                    }
                }
            }
        }
        panel.onConceal = { [weak self] id in
            guard let self else { return }
            self.work.async {
                self.secretKeys.retryAccess()
                do {
                    try self.store.conceal(id: id)
                    self.thumbnailCache.remove(id: id)
                    self.imageTextIndexer?.schedule(); self.scheduleEmbeddings()
                    DispatchQueue.main.async {
                        self.historyChat?.historyChanged(id: id)
                        self.panel.concealFinished(id: id)
                    }
                }
                catch { DispatchQueue.main.async { self.panel.visibilityChangeFailed(error, id: id); self.showError(error) } }
            }
        }
        panel.onFavorite = { [weak self] id, isFavorite in
            guard let self else { return }
            self.work.async {
                do {
                    try self.store.setFavorite(id: id, isFavorite: isFavorite)
                    DispatchQueue.main.async { self.panel.favoriteFinished(id: id, isFavorite: isFavorite, error: nil) }
                } catch {
                    DispatchQueue.main.async { self.panel.favoriteFinished(id: id, isFavorite: isFavorite, error: error); self.showError(error) }
                }
            }
        }
        panel.onLabel = { [weak self] id, label, completion in
            guard let self else { return }
            self.work.async {
                do {
                    try self.store.setLabel(id: id, label: label)
                    DispatchQueue.main.async { completion(nil) }
                } catch {
                    DispatchQueue.main.async { completion(error); self.showError(error) }
                }
            }
        }
        panel.onPreview = { [weak self] clip, token in
            guard let self, !clip.isConcealed else { return }
            let current = self.generation
            self.work.async {
                let content: ClipPreviewContent
                do {
                    let currentClip = try self.store.summary(id: clip.id)
                    guard !currentClip.isConcealed else { return }
                    let payload = try self.store.payload(id: clip.id)
                    content = ClipPreviewContent.decode(payload, kind: currentClip.kind)
                    if case .image(let image) = content {
                        self.thumbnailCache.save(image, id: clip.id, payload: payload, isConcealed: false)
                    }
                }
                catch { content = .unavailable(error.localizedDescription) }
                DispatchQueue.main.async {
                    guard current == self.generation else { return }
                    self.panel.showPreview(content, id: clip.id, token: token)
                }
            }
        }
        panel.onExport = { [weak self] id, chooseDestination in
            self?.loadPayload(id) { [weak self] payload in self?.exportImage(payload, id: id, chooseDestination: chooseDestination) }
        }
        panel.onDelete = { [weak self] id in
            guard let self else { return }
            self.work.async {
                do {
                    try self.store.delete(id: id)
                    self.thumbnailCache.remove(id: id)
                    self.imageTextIndexer?.schedule(); self.scheduleEmbeddings()
                    DispatchQueue.main.async {
                        self.historyChat?.historyChanged(id: id)
                        self.panel.refresh(preservingSelection: true)
                    }
                }
                catch { DispatchQueue.main.async { self.panel.failed(error) } }
            }
        }
        panel.onShortcutGestureEnd = { [weak self] in self?.hotKeys.resetNavigationPressedKeys() }
        panel.onHistoryReset = { [weak self] in self?.promoteAtHistoryReset() }
        panel.onClose = { [weak self] in
            self?.generation += 1
            self?.searchGeneration += 1
            self?.searchTask?.cancel()
            self?.confirmationToken += 1
            self?.hotKeys.resetNavigationPressedKeys()
            try? self?.hotKeys.setPreviousEnabled(false)
        }
    }

    private func pruneThumbnails() {
        thumbnailCache.prune { id in
            guard let clip = try? store.summary(id: id) else { return false }
            return !clip.isConcealed
        }
    }

    private func historyContext(includePrefix: Bool) async throws -> (sources: [String], prefix: [ClipSummary]?) {
        try await withCheckedThrowingContinuation { continuation in
            work.async {
                continuation.resume(with: Result {
                    try (self.store.sources(), includePrefix ? self.store.search(SearchFilter()) : nil)
                })
            }
        }
    }

    private func scheduleEmbeddings() {
        guard let embeddingIndexer else { return }
        Task { await embeddingIndexer.schedule() }
    }

    private var preparationPauseReason: EmbeddingIndexPauseReason? {
        preparationPolicy.pauseReason ?? (assistantIsBusy ? .foregroundChat : nil)
    }

    private func updateBackgroundPreparation() {
        settings?.updateBackgroundPreparation(onlyOnExternalPower: preparationPolicy.onlyOnExternalPower)
        let reason = preparationPauseReason
        Task { @MainActor [weak self] in
            guard let self, reason == self.preparationPauseReason else { return }
            await self.embeddingIndexer?.setPaused(reason: reason)
        }
    }

    private func modelsChanged(_ snapshots: [LocalModelSnapshot]) {
        settings?.updateModels(snapshots)
        historyChat?.modelsChanged(snapshots)
        let enabled = snapshots.contains {
            $0.descriptor.role == .embedding && $0.isReadyForUse
        }
        let embeddingChanged = enabled != embeddingEnabled
        embeddingEnabled = enabled
        assistantEnabled = snapshots.contains {
            $0.descriptor.role == .assistant && $0.isReadyForUse
        }
        panel?.updateFeatureAvailability(semanticSearch: enabled, chat: assistantEnabled)
        updateSemanticDiscovery(snapshots)
        chatMenuItems.forEach { $0.isHidden = !assistantEnabled }
        guard embeddingChanged else { return }
        // Let an active query finish (or fall back after runtime unload). Cancelling here leaves
        // the panel in its loading state, which also prevents the deferred index refresh.
        Task { @MainActor [weak self] in
            guard let self, enabled == self.embeddingEnabled else { return }
            // Apply the initial power policy before allowing the first document to start.
            await self.embeddingIndexer?.setPaused(reason: self.preparationPauseReason)
            guard enabled == self.embeddingEnabled else { return }
            await self.embeddingIndexer?.setEnabled(enabled)
            guard enabled == self.embeddingEnabled else { return }
            if !enabled {
                self.embeddingRuntime?.unload()
                await self.searchService.unload()
            }
            self.panel?.searchIndexDidChange()
        }
    }

    private func showEmbeddingProgress(_ status: EmbeddingIndexStatus) {
        embeddingStatus = status
        updateSemanticDiscovery(modelManager?.snapshots ?? [])
        settings?.updateEmbeddingIndex(status: status.message, progress: status.fraction,
                                       canRetry: status.canRetry, canContinueNow: status.canContinueNow)
    }

    private func updateSemanticDiscovery(_ snapshots: [LocalModelSnapshot]) {
        guard let snapshot = snapshots.first(where: { $0.descriptor.role == .embedding }) else {
            panel?.updateSemanticSetup(title: L10n.text("Поиск по смыслу · настроить"), detail: modelStorageError)
            return
        }
        let title: String
        if !snapshot.isEnabled { title = L10n.text("Поиск по смыслу · выключен — настроить") }
        else {
            switch snapshot.state {
            case .downloading:
                title = L10n.text("Поиск по смыслу · загрузка \(Int(snapshot.progress * 100))%")
            case .verifying: title = L10n.text("Поиск по смыслу · проверка модели…")
            case .downloaded: title = L10n.text("Поиск по смыслу · настройки")
            case .paused: title = L10n.text("Поиск по смыслу · загрузка приостановлена")
            case .failed: title = L10n.text("Поиск по смыслу · ошибка — открыть настройки")
            case .notDownloaded: title = L10n.text("Поиск по смыслу · нужна модель")
            }
        }
        var preparation: String?
        if snapshot.isReadyForUse {
            if embeddingStatus.canRetry { preparation = L10n.text("ошибка подготовки") }
            else if embeddingStatus.pauseReason == .battery { preparation = L10n.text("ожидает питания") }
            else if embeddingStatus.pauseReason != nil { preparation = L10n.text("подготовка на паузе") }
            else if let fraction = embeddingStatus.fraction, fraction < 1 {
                preparation = L10n.text("подготовка \(Int(fraction * 100))%")
            }
        }
        panel?.updateSemanticPreparation(preparation)
        panel?.updateSemanticSetup(title: title, detail: snapshot.errorMessage ?? embeddingStatus.message)
    }

    /// Normal and transformed copies share suppression and usage ordering.
    @discardableResult
    private func restoreClipboard(_ payload: ClipPayload, id: Int64) throws -> Int {
        let version = try clipboard.restore(payload)
        recordUse(id: id)
        return version
    }

    /// Only successful clipboard writes and accepted copy drops count as use.
    private func recordUse(id: Int64) {
        // A capture queued before this restore remains in history, but cannot reclaim selection.
        captureSelectionToken += 1
        let usedAt = Date()
        let shouldDefer = HistoryPromotionPreferences.shouldDefer(isOnFirstScreen: panel.isOnFirstHistoryScreen(id: id))
        // Queue usage before closing so pruning and the next query see the successful copy.
        work.async {
            do {
                try self.store.markUsed(id: id, date: usedAt, promote: !shouldDefer)
                self.usePromotion.recordUse(id: id, deferred: shouldDefer)
            }
            catch { DispatchQueue.main.async { self.showError(error) } }
        }
    }

    private func promoteAtHistoryReset() {
        // Reset queues this before requesting unfiltered results on the same queue.
        work.async {
            guard let id = self.usePromotion.takePending() else { return }
            do { try self.store.promoteUsedClip(id: id) }
            catch HistoryError.missing { return }
            catch { DispatchQueue.main.async { self.showError(error) } }
        }
    }

    /// Only an explicit operation on a secret retries denied Keychain access.
    /// Ordinary preview/export/copy actions must preserve the background backoff.
    private func retrySecretAccess(id: Int64) throws {
        if try store.summary(id: id).isConcealed { secretKeys.retryAccess() }
    }

    private func loadPayload(_ id: Int64, completion: @escaping (ClipPayload) -> Void) {
        let current = generation
        work.async {
            let result = Result {
                try self.retrySecretAccess(id: id)
                return try self.store.payload(id: id)
            }
            DispatchQueue.main.async {
                guard current == self.generation else { return }
                switch result {
                case .success(let payload): completion(payload)
                case .failure(let error): self.panel.failed(error); self.showError(error)
                }
            }
        }
    }

    private func exportImage(_ payload: ClipPayload, id: Int64, chooseDestination: Bool) {
        guard let (data, ext) = ClipboardService.imageData(payload) else { panel.failed(ClipboardFailure.noImage); return }
        let name = "\(BrandIdentity.name)-\(id).\(ext)"
        if chooseDestination {
            let dialog = NSSavePanel(); dialog.nameFieldStringValue = name; dialog.allowedContentTypes = [.png]
            dialog.beginSheetModal(for: panel.window) { [weak self] response in
                if response == .OK, let url = dialog.url { self?.writeImage(data, to: url, reveal: false) }
            }
        } else {
            do {
                let url = try temporaryImageExports.file(data: data, id: id, fileExtension: ext)
                panel.close(restoreFocus: false)
                NSWorkspace.shared.activateFileViewerSelecting([url])
            } catch { panel.failed(error); showError(error) }
        }
    }

    private func writeImage(_ data: Data, to url: URL, reveal: Bool) {
        do {
            try data.write(to: url, options: .atomic)
            if reveal { panel.close(restoreFocus: false); NSWorkspace.shared.activateFileViewerSelecting([url]) }
        } catch { panel.failed(error); showError(error) }
    }

    private func open(fromShortcut: Bool = false) {
        if setup?.window?.isVisible == true {
            logger.notice("History opening redirected: reason=setup")
            setup?.show(); return
        }
        guard panel != nil else {
            logger.notice("History opening ignored: reason=panelMissing")
            if let lastError { showError(lastError, alert: true) }; return
        }
        confirmationToken += 1
        panel.open(fromShortcut: fromShortcut)
        do { try hotKeys.setPreviousEnabled(true) } catch { panel.failed(error); showError(error) }
    }
    @objc private func showHistory() { open() }
    @objc private func showChat() {
        guard assistantEnabled, let historyChat else { return }
        if panel?.window.attachedSheet != nil { return }
        if panel?.isPresenting == true { panel.close(restoreFocus: false) }
        historyChat.show()
    }

    private func openChatSource(_ id: Int64) {
        guard panel.window.attachedSheet == nil else { return }
        work.async { [weak self] in
            guard let self else { return }
            let result = Result {
                let summary = try self.store.summary(id: id)
                guard !summary.isConcealed else { throw HistoryError.missing }
                return summary
            }
            DispatchQueue.main.async {
                switch result {
                case .success(let clip):
                    self.confirmationToken += 1
                    self.panel.openSource(clip)
                    do { try self.hotKeys.setPreviousEnabled(true) } catch { self.showError(error) }
                case .failure:
                    self.historyChat?.historyChanged(id: id)
                }
            }
        }
    }

    @objc private func showSetup() {
        guard panel?.window.attachedSheet == nil else { return }
        if setup?.window?.isVisible == true { setup?.show(); return }
        let access = MCPAccess(directory: folder)
        let initial = SetupPreferences(mcpEnabled: access.isEnabled(), snapshots: modelManager?.snapshots ?? [],
                                       launchAtLogin: appPreferences.loginRequested)
        #if arch(arm64)
        let modelsAvailable = modelManager != nil
        #else
        let modelsAvailable = false
        #endif
        let controller = SetupWindow(initial: initial, modelsAvailable: modelsAvailable,
                                     modelError: modelStorageError, access: access)
        controller.onCopyConfiguration = { [weak self] value in
            guard let self else { throw MCPSettingsError.copyUnavailable }
            try self.copyMCPConfiguration(value)
        }
        controller.onSkip = { [weak self] in
            UserDefaults.standard.set(true, forKey: SetupPreferences.completionKey)
            self?.open()
        }
        controller.onFinish = { [weak self] draft, initial in
            guard let self else { return }
            let changeLogin = draft.launchAtLogin != initial.launchAtLogin && draft.launchAtLogin != self.appPreferences.loginRequested
            if changeLogin { try self.appPreferences.setLoginEnabled(draft.launchAtLogin) }
            do {
                if draft.mcpEnabled != initial.mcpEnabled { try access.setEnabled(draft.mcpEnabled) }
            } catch {
                if changeLogin { try self.appPreferences.setLoginEnabled(initial.launchAtLogin) }
                throw error
            }
            if draft.pasteOnEnter != initial.pasteOnEnter { self.appPreferences.setPasteOnEnter(draft.pasteOnEnter) }
            if draft.language != initial.language { draft.language.save() }
            if draft.theme != initial.theme { draft.theme.save(); draft.theme.apply() }
            if draft.limits != initial.limits { draft.limits.save() }
            if draft.onlyOnExternalPower != initial.onlyOnExternalPower {
                UserDefaults.standard.set(draft.onlyOnExternalPower, forKey: BackgroundPreparationPolicy.preferenceKey)
                self.preparationPolicy.onlyOnExternalPower = draft.onlyOnExternalPower
                self.updateBackgroundPreparation()
            }
            for (role, value, old) in [(ModelRole.embedding, draft.embeddingEnabled, initial.embeddingEnabled),
                                      (.assistant, draft.assistantEnabled, initial.assistantEnabled)] where value != old {
                if !value {
                    self.modelCheckTokens[role] = nil; self.modelProbe.cancel(role)
                    self.historyChat?.willDisableModel(role)
                }
                self.modelManager?.setEnabled(value, for: role)
            }
            UserDefaults.standard.set(true, forKey: SetupPreferences.completionKey)
            // Let the wizard close before presenting another window.
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                if LanguagePreference.load() != L10n.preference {
                    let alert = NSAlert()
                    alert.messageText = L10n.text("Применить новый язык?")
                    alert.informativeText = L10n.text("Настройки сохранены. Новый язык появится после перезапуска Buffera.")
                    alert.addButton(withTitle: L10n.text("Перезапустить"))
                    alert.addButton(withTitle: L10n.text("Позже"))
                    if alert.runModal() == .alertFirstButtonReturn {
                        do { try AppRelaunch.schedule(); self.quit(); return }
                        catch { self.showError(error, alert: true) }
                    }
                }
                self.open()
            }
        }
        setup = controller
        panel?.close(restoreFocus: false); settings?.close()
        controller.show()
    }

    private func copyMCPConfiguration(_ configuration: String) throws {
        try clipboard.restore(ClipPayload(items: [[Representation(
            type: NSPasteboard.PasteboardType.string.rawValue, data: Data(configuration.utf8))]]))
    }

    @MainActor @objc private func showSettings() {
        openSettings(showUpdates: false)
    }

    @MainActor private func openSettings(showUpdates: Bool) {
        if setup?.window?.isVisible == true { setup?.show(); return }
        // A save sheet must finish before its parent can be hidden.
        if let window = panel?.window, window.attachedSheet != nil {
            window.makeKeyAndOrderFront(nil)
            return
        }
        if settings == nil {
            let controller = SettingsWindow(modelManager: modelManager, modelError: modelStorageError, appPreferences: appPreferences,
                                            mcpAccess: MCPAccess(directory: folder), updateSettings: updates.settingsView)
            controller.onCheckModel = { [weak self] role in
                guard let self, let manager = self.modelManager else { return }
                let token = UUID()
                self.modelCheckTokens[role] = token
                manager.verifyInstalledModel(for: role) { [weak self] result in
                    guard let self, self.modelCheckTokens[role] == token else { return }
                    self.modelCheckTokens[role] = nil
                    switch result {
                    case .success(let url):
                        let engine = manager.snapshots.first { $0.descriptor.role == role }?.descriptor.engine ?? .llama
                        self.modelProbe.check(role, modelURL: url, engine: engine)
                    case .failure(let error):
                        guard !(error is CancellationError) else { return }
                        self.settings?.updateModelCheck(role: role, status: error.localizedDescription, running: false)
                    }
                }
            }
            controller.onCancelModelCheck = { [weak self] role in
                self?.modelCheckTokens[role] = nil
                self?.modelProbe.cancel(role)
            }
            controller.onWillDisableOrRemoveModel = { [weak self] role in
                self?.modelCheckTokens[role] = nil
                self?.modelProbe.cancel(role)
                self?.historyChat?.willDisableModel(role)
            }
            controller.onRetryEmbeddingIndex = { [weak self] in
                guard let indexer = self?.embeddingIndexer else { return }
                Task { await indexer.retry() }
            }
            controller.onOnlyPrepareOnExternalPowerChanged = { [weak self] value in
                guard let self else { return }
                self.preparationPolicy.onlyOnExternalPower = value
                UserDefaults.standard.set(value, forKey: BackgroundPreparationPolicy.preferenceKey)
                self.updateBackgroundPreparation()
            }
            controller.onContinueEmbeddingPreparation = { [weak self] in
                guard let self else { return }
                self.preparationPolicy.continueOnBattery()
                self.updateBackgroundPreparation()
            }
            controller.onShortcutsChange = { [weak self] value in
                guard let self else { throw ShortcutPreferenceError.unavailable }
                try self.hotKeys.apply(value)
                self.panel.applyShortcuts(value)
                self.updateShortcutMenu()
            }
            controller.onTemporaryHistoryChange = { [weak self] enabled in
                self?.clipboard.savesTemporary = enabled
                self?.clipboard.discardPendingChanges()
            }
            controller.onSecretHistoryChange = { [weak self] mode, completion in
                guard let self else { completion(.failure(SecretStorageError.keyUnavailable)); return }
                self.work.async {
                    let result = Result {
                        if mode == .encrypted {
                            self.secretKeys.retryAccess()
                            try self.store.prepareSecretStorage()
                        }
                    }
                    DispatchQueue.main.async {
                        if case .success = result {
                            self.clipboard.savesConcealed = mode == .encrypted
                            self.clipboard.discardPendingChanges()
                        }
                        completion(result)
                    }
                }
            }
            controller.onHistoryPromotionChange = { [weak self] enabled in
                guard !enabled, let self else { return }
                self.work.async { _ = self.usePromotion.takePending() }
            }
            controller.onAppearanceChange = { [weak self] value in self?.panel?.applyAppearance(value) }
            controller.onShowSetup = { [weak self] in self?.showSetup() }
            controller.onRestart = { [weak self] in
                guard let self else { return }
                do {
                    try AppRelaunch.schedule()
                    self.quit()
                } catch { self.showError(error, alert: true) }
            }
            controller.onRevealData = { [weak self] in self?.revealData() }
            controller.onCopyMCPConfiguration = { [weak self] configuration in
                guard let self else { throw MCPSettingsError.copyUnavailable }
                try self.copyMCPConfiguration(configuration)
            }
            settings = controller
            controller.updateBackgroundPreparation(onlyOnExternalPower: preparationPolicy.onlyOnExternalPower)
            showEmbeddingProgress(embeddingStatus)
        }
        if panel?.isPresenting == true { panel.close(restoreFocus: false) }
        if showUpdates { settings?.selectUpdates() }
        settings?.show()
    }
    private func cleanupExports() {
        do { try temporaryImageExports.cleanup() } catch { showError(error) }
    }
    @objc private func registerShortcuts() {
        do {
            try hotKeys.register()
            updateShortcutMenu()
        } catch {
            updateShortcutMenu()
            showError(error)
        }
    }
    private func updateShortcutMenu() {
        let title = hotKeys.preferences.nextTitle
        openHistoryItem.title = L10n.text("Открыть историю    \(title)")
        updateRecordingMenu()
    }
    @objc private func togglePause() {
        clipboard.paused.toggle()
        showRecordingNotice(clipboard.paused ? L10n.text("Запись приостановлена") : L10n.text("Запись возобновлена"))
    }

    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        menuItem.action != #selector(toggleSkipNext) || !clipboard.paused
    }

    @objc private func toggleSkipNext() {
        guard !clipboard.paused else { return }
        clipboard.toggleSkipNextCopy()
        showRecordingNotice(clipboard.skipsNextCopy ? L10n.text("Следующее копирование не сохранится") : L10n.text("Пропуск отменён"))
    }

    private func updateRecordingMenu() {
        guard pauseItem != nil, skipNextItem != nil else { return }
        let preferences = hotKeys.preferences
        func suffix(_ key: ShortcutKey?) -> String { key.map { "    " + preferences.title(for: $0) } ?? "" }
        pauseItem.title = (clipboard.paused ? L10n.text("Возобновить запись") : L10n.text("Приостановить запись")) + suffix(preferences.pause)
        pauseItem.state = clipboard.paused ? .on : .off
        skipNextItem.title = (clipboard.skipsNextCopy ? L10n.text("Отменить пропуск копирования") : L10n.text("Пропустить следующее копирование")) + suffix(preferences.skipNext)
        skipNextItem.state = clipboard.skipsNextCopy ? .on : .off
        skipNextItem.isEnabled = !clipboard.paused
        statusItem.button?.appearsDisabled = clipboard.paused || clipboard.skipsNextCopy
        statusItem.button?.toolTip = clipboard.paused ? L10n.text("Запись приостановлена") : clipboard.skipsNextCopy
            ? L10n.text("Следующее копирование не сохранится") : L10n.text("\(BrandIdentity.name) — история буфера обмена")
    }

    private func showRecordingNotice(_ message: String) {
        recordingNotice?.orderOut(nil)
        let label = NSTextField(labelWithString: message)
        label.font = .systemFont(ofSize: 14, weight: .medium)
        label.sizeToFit()
        let size = NSSize(width: label.frame.width + 40, height: 58)
        let panel = NSPanel(contentRect: NSRect(origin: .zero, size: size),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.level = .floating
        panel.isReleasedWhenClosed = false
        panel.ignoresMouseEvents = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        label.frame.origin = NSPoint(x: 20, y: (size.height - label.frame.height) / 2)
        panel.contentView?.addSubview(label)
        if let screen = NSScreen.main {
            panel.setFrameOrigin(NSPoint(x: screen.visibleFrame.midX - size.width / 2, y: screen.visibleFrame.maxY - 90))
        }
        recordingNotice = panel
        panel.orderFrontRegardless()
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self, weak panel] in
            panel?.orderOut(nil)
            if self?.recordingNotice === panel { self?.recordingNotice = nil }
        }
    }
    @objc private func revealData() { NSWorkspace.shared.open(folder) }
    @objc private func quit() { work.sync {}; NSApp.terminate(nil) }
    @objc private func retryImageText() { imageTextIndexer?.retryFailed() }
    private func showImageTextProgress(_ progress: ImageTextProgress) {
        if progress.pending > 0 {
            imageTextItem.title = L10n.text("Текст в картинках: распознаётся… осталось \(progress.pending)")
        } else if progress.failed > 0 {
            imageTextItem.title = L10n.text("Не удалось распознать: \(progress.failed)")
        } else {
            imageTextItem.title = L10n.text("Текст в картинках: распознан")
        }
        retryImageTextItem.isHidden = progress.failed == 0
    }
    @objc private func showLastError() { if let lastError { showError(lastError, alert: true) } }
    @objc private func help() {
        let alert = NSAlert(); alert.messageText = L10n.text("\(BrandIdentity.name) — клавиши и история")
        let actions = ClipCardAction.allCases.map { "\($0.shortcut) — \($0.title)" }.joined(separator: "\n")
        alert.informativeText = L10n.text("""
        \(hotKeys.preferences.nextTitle) — открыть / следующий элемент
        \(hotKeys.preferences.previousTitle) — предыдущий в открытом окне
        Стрелки — выбрать запись
        ⌘⌥S — скрыть или показать боковое меню
        ⌘, — настройки
        ⌘1–9 — выбрать одну из первых девяти записей
        ⌘F — перейти к поиску, ⌘0 — вся история
        Escape — закрыть просмотр или окно

        \(actions)

        Действия находятся внутри карточек и в их контекстном меню. Подсказки кнопок показывают сочетания. Пробел открывает просмотр при выборе записи; в поле поиска он вводит пробел. ⌘Y открывает просмотр и из поиска.

        Запрос, фильтры и раздел сохраняются между открытиями окна до перезапуска \(BrandIdentity.name). Избранное хранится постоянно и не удаляется автоматически при достижении лимитов обычной истории.

        Текст на новых и ранее сохранённых картинках распознаётся на Mac в фоне и участвует в обычном поиске. Поддерживаются русский и английский. Прогресс и повтор неудачных попыток доступны через значок \(BrandIdentity.name) в строке меню. Скрытые записи не распознаются.

        Enter копирует запись, поднимает её наверх и закрывает окно. Дата копирования сохраняется. Escape и переход в другое приложение закрывают без выбора. По умолчанию вставка выполняется через ⌘V. Вставку по Enter можно включить в основных настройках.

        «Показать в Finder» создаёт временную PNG-копию: очистка через 24 часа, лимит 256 МиБ. «Сохранить как…» сохраняет файл постоянно.

        В настройках истории выберите: не сохранять секреты или сохранять их зашифрованными. Сохранённые секреты скрыты точками. Открытие замка возвращает запись в обычную историю до ручного скрытия. Закрытие замка шифрует и скрывает запись.
        """)
        alert.runModal()
    }

    private func showError(_ error: Error, alert: Bool = false) {
        lastError = error; errorItem.isHidden = false
        errorItem.title = L10n.text("Последняя ошибка…")
        statusItem.button?.toolTip = error.localizedDescription
        if alert { let dialog = NSAlert(error: error); NSApp.activate(ignoringOtherApps: true); dialog.runModal() }
    }

    @MainActor private func buildMenu() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        statusItem.autosaveName = "BufferaClipboard"
        statusItem.isVisible = appPreferences.showsMenuBarIcon
        appPreferences.onMenuBarChange = { [weak self] visible in self?.statusItem.isVisible = visible }
        statusItem.button?.image = BrandIdentity.menuBarIcon()
        statusItem.button?.setAccessibilityLabel(L10n.text("\(BrandIdentity.name) — буфер обмена"))
        statusItem.button?.toolTip = L10n.text("\(BrandIdentity.name) — история буфера обмена")
        let menu = NSMenu()
        func add(_ title: String, _ action: Selector) -> NSMenuItem {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: ""); item.target = self; menu.addItem(item); return item
        }
        openHistoryItem = add(L10n.text("Открыть историю    \(hotKeys.preferences.nextTitle)"), #selector(showHistory))
        let statusChatItem = add(L10n.text("Спросить Buffera…"), #selector(showChat))
        statusChatItem.isHidden = true
        chatMenuItems.append(statusChatItem)
        let settingsItem = add(L10n.text("Настройки…"), #selector(showSettings))
        settingsItem.keyEquivalent = ","
        if let button = statusItem.button {
            let indicator = UpdateMenuIndicator(button: button)
            indicator.onOpenSettings = { [weak self] in self?.openSettings(showUpdates: true) }
            updateMenuIndicator = indicator
            menu.addItem(indicator.menuItem)
            menu.delegate = indicator
        }
        pauseItem = add(L10n.text("Приостановить запись"), #selector(togglePause))
        skipNextItem = add(L10n.text("Пропустить следующее копирование"), #selector(toggleSkipNext))

        menu.addItem(.separator())
        imageTextItem = NSMenuItem(title: L10n.text("Текст в картинках: распознаётся…"), action: nil, keyEquivalent: "")
        menu.addItem(imageTextItem)
        retryImageTextItem = add(L10n.text("Повторить распознавание"), #selector(retryImageText))
        retryImageTextItem.isHidden = true
        menu.addItem(.separator())
        _ = add(L10n.text("Папка данных…"), #selector(revealData))
        _ = add(L10n.text("Клавиши и справка…"), #selector(help))
        errorItem = add(L10n.text("Последняя ошибка…"), #selector(showLastError)); errorItem.isHidden = true
        menu.addItem(.separator()); _ = add(L10n.text("Завершить \(BrandIdentity.name)"), #selector(quit))
        statusItem.menu = menu
        // Standard editing commands are needed for the search field in an accessory app.
        let mainMenu = NSMenu()
        let appItem = NSMenuItem(); let appMenu = NSMenu(title: BrandIdentity.name)
        let chatItem = NSMenuItem(title: L10n.text("Спросить Buffera…"), action: #selector(showChat), keyEquivalent: "")
        chatItem.isHidden = true
        chatMenuItems.append(chatItem)
        chatItem.target = self; appMenu.addItem(chatItem)
        let appearanceItem = NSMenuItem(title: L10n.text("Настройки…"), action: #selector(showSettings), keyEquivalent: ",")
        appearanceItem.target = self; appMenu.addItem(appearanceItem); appMenu.addItem(.separator())
        let helpItem = NSMenuItem(title: L10n.text("Клавиши и справка…"), action: #selector(help), keyEquivalent: "")
        helpItem.target = self; appMenu.addItem(helpItem); appMenu.addItem(.separator())
        appMenu.addItem(SupportBuffera.menuItem())
        appMenu.addItem(.separator())
        let quitItem = NSMenuItem(title: L10n.text("Завершить \(BrandIdentity.name)"), action: #selector(quit), keyEquivalent: "q")
        quitItem.target = self; appMenu.addItem(quitItem); appItem.submenu = appMenu; mainMenu.addItem(appItem)
        let windowItem = NSMenuItem(); let windowMenu = NSMenu(title: L10n.text("Окно"))
        windowMenu.addItem(withTitle: L10n.text("Закрыть окно"), action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowItem.submenu = windowMenu; mainMenu.addItem(windowItem)
        let edit = NSMenuItem(); let editMenu = NSMenu(title: L10n.text("Правка"))
        for (title, selector, key) in [(L10n.text("Вырезать"), #selector(NSText.cut(_:)), "x"), (L10n.text("Копировать"), #selector(NSText.copy(_:)), "c"), (L10n.text("Вставить"), #selector(NSText.paste(_:)), "v"), (L10n.text("Выделить всё"), #selector(NSText.selectAll(_:)), "a")] {
            editMenu.addItem(withTitle: title, action: selector, keyEquivalent: key)
        }
        edit.submenu = editMenu; mainMenu.addItem(edit); NSApp.mainMenu = mainMenu
    }
}
