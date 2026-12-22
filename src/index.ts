// Programmatic SDK entrypoint for `monad-browser`.
export { Browser, sleep, isHostAllowed, type BrowserOptions, type SavedState, type SavedOriginStorage, type NetRequest, type Route, type ActionReceipt, type IsolatedRenderOptions, type IsolatedRenderResult } from "./browser.js";
export { CDP, CDPError } from "./cdp.js";
export { ActionError, type ActionErrorCode } from "./errors.js";
export { takeSnapshot, newRefTable, type SnapshotOptions, type RefTable, type El } from "./snapshot.js";
export { SnapshotIndex, type IndexedAXNode, type SnapshotIndexStats } from "./snapshot-index.js";
export { diffLines, renderDiff, treeChange, applyTreeChange, matchGlob, type TreeChange } from "./diff.js";
export { findChrome, chromeCandidates, launchChrome, resolveCdpEndpoint } from "./chrome.js";
export { installBrowser, findInstalledBrowser } from "./install.js";
export { readUrl, htmlToText, filterSections, outlineMarkdown, type ReadOptions } from "./read.js";
export {
  saveAuthCredentials, saveAuthSession, captureAuthSession, loginWithVault,
  listAuthProfiles, deleteAuthProfile, getVaultEntry, cookieHeaderForUrl,
  type VaultMetadata, type VaultPayload,
} from "./auth.js";
export { discoverChromeProfiles, snapshotChromeProfile, resolveProfileOption, discoverAutoConnectCdp, type DiscoveredProfile } from "./profiles.js";
export {
  addWatch, testWatch, checkWatch, checkWatches, pauseWatch, resumeWatch, editWatch, removeWatch,
  readLogs, readWatchHistory, startWatchScheduler, runWatchForeground, ROOT_WATCH_WARNING, isRunningAsRoot,
  type Watch, type CheckOutcome, type AddWatchOptions,
} from "./watch.js";
export {
  renderSystemdUnit, installWatchService, validateServiceOptions,
  DEFAULT_SERVICE_USER, DEFAULT_SERVICE_HOME, DEFAULT_SERVICE_NAME, DEFAULT_SERVICE_BIN,
  type WatchServiceOptions, type WatchServiceResult,
} from "./watch-service.js";
export { FlowRecorder, saveRecordedFlow, loadFlow, listFlows, deleteFlow, runSavedFlow, type SavedFlow } from "./flow.js";
export { discoverWebMcp, invokeWebMcp, formatWebMcpList, type WebMcpTool } from "./webmcp.js";
export { startLiveView, type LiveServerHandle } from "./live.js";
export { ObserveHub, formatObserveJsonl, type ObserveEvent, type ObserveSubscription } from "./observe.js";
export { ContextPool, type ContextPoolOptions, type ContextPoolStats } from "./context-pool.js";
export { parseFieldSpec, buildQueryExpression, type QueryFieldSpec, type QueryOptions } from "./query.js";
export { rankSnapshotLines, type RankSnapshotOptions, type RankedSnapshotResult } from "./snapshot-rank.js";
export { runGuardedBatch, type GuardedStep, type GuardedStepResult, type GuardedBatchResult } from "./batch-run.js";
export { recoverLocator, isDestructiveFingerprint, type LocatorFingerprint, type LocatorCandidate, type RecoveryResult } from "./locator-recovery.js";
export { PhaseProfiler, explainWatch, type PhaseSpan, type ProfileSummary, type WatchExplanation } from "./profiler.js";
export { FlightRecorder, redactFlightUrl, redactFlightText, type FlightEvent, type FlightEventKind } from "./flight-recorder.js";
export { VERSION } from "./version.js";
