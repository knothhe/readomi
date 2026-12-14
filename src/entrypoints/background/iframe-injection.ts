import { browser } from "#imports"
import { logger } from "@/utils/logger"
import { onMessage } from "@/utils/message"
import { matchDomainPattern } from "@/utils/url"
import { getPageTranslationEnabled } from "./page-translation-state"
import { isTabSiteDisabled } from "./site-disable"

const HOST_CONTENT_SCRIPT_FILE = "/content-scripts/host.js" as const
const INPUT_INJECTOR_SCRIPT_FILE = "/content-scripts/input-injector.js" as const
const INPUT_TRANSLATION_SCRIPT_FILE = "/content-scripts/input-translation.js" as const
const IFRAME_FULL_RUNTIME_AUTO_INJECT_PATTERNS = ["browse.library.kiwix.org"] as const
// X refuses third-party framing, so an X document in a subframe is X framing itself,
// such as site-enhancer's in-tab post pane. Those frames are the reading surface and
// need subtitles without page translation. Embedded posts on other sites use
// platform.twitter.com and are excluded by the exact host match.
const IFRAME_FULL_RUNTIME_AUTO_INJECT_HOSTS = new Set(["x.com", "twitter.com"])

type IframeContentScriptFile = typeof HOST_CONTENT_SCRIPT_FILE | typeof INPUT_INJECTOR_SCRIPT_FILE | typeof INPUT_TRANSLATION_SCRIPT_FILE

const pendingScriptDocumentKeys = new Set<string>()
const injectedDocumentKeysByFrameAndScript = new Map<string, string>()
const fullRuntimeAutoInjectUrlByTab = new Map<number, string>()

interface FrameInjectionDetails {
  tabId: number
  frameId: number
  documentId?: string
  url?: string
}

interface InjectHostContentIntoTabIframesOptions {
  requirePageTranslationEnabled?: boolean
}

interface FrameInfo {
  frameId: number
  url?: string
}

function getDocumentInjectionKey(details: FrameInjectionDetails) {
  // documentId is best, but getAllFrames may not expose it. Fall back to URL so
  // explicit per-tab injections still dedupe until the frame navigates.
  return `${details.tabId}:${details.frameId}:${details.documentId ?? details.url ?? "unknown"}`
}

function getFrameInjectionKey(details: { tabId: number, frameId: number }) {
  return `${details.tabId}:${details.frameId}`
}

function getScriptDocumentInjectionKey(details: FrameInjectionDetails, file: IframeContentScriptFile) {
  return `${getDocumentInjectionKey(details)}:${file}`
}

function getScriptFrameInjectionKey(details: FrameInjectionDetails, file: IframeContentScriptFile) {
  return `${getFrameInjectionKey(details)}:${file}`
}

function clearTabDocumentState(tabId: number) {
  for (const key of pendingScriptDocumentKeys) {
    if (key.startsWith(`${tabId}:`)) {
      pendingScriptDocumentKeys.delete(key)
    }
  }

  for (const key of injectedDocumentKeysByFrameAndScript.keys()) {
    if (key.startsWith(`${tabId}:`)) {
      injectedDocumentKeysByFrameAndScript.delete(key)
    }
  }

  fullRuntimeAutoInjectUrlByTab.delete(tabId)
}

function clearFrameInjectedDocumentState(tabId: number, frameId: number) {
  const frameKeyPrefix = `${getFrameInjectionKey({ tabId, frameId })}:`
  for (const key of injectedDocumentKeysByFrameAndScript.keys()) {
    if (key.startsWith(frameKeyPrefix)) {
      injectedDocumentKeysByFrameAndScript.delete(key)
    }
  }
}

function pruneInjectedFrames(tabId: number, liveFrameIds: Set<number>) {
  for (const frameKey of injectedDocumentKeysByFrameAndScript.keys()) {
    if (!frameKey.startsWith(`${tabId}:`)) {
      continue
    }

    const frameId = Number(frameKey.split(":")[1])
    if (!liveFrameIds.has(frameId)) {
      injectedDocumentKeysByFrameAndScript.delete(frameKey)
    }
  }
}

function getInjectionTarget(details: FrameInjectionDetails) {
  if (details.documentId) {
    return { tabId: details.tabId, documentIds: [details.documentId] }
  }

  return { tabId: details.tabId, frameIds: [details.frameId] }
}

async function getFrameSnapshot(tabId: number): Promise<FrameInfo[]> {
  return await browser.webNavigation.getAllFrames({ tabId }) ?? []
}

function isFullRuntimeAutoInjectUrl(url: string | undefined): url is string {
  if (!url)
    return false

  return IFRAME_FULL_RUNTIME_AUTO_INJECT_PATTERNS.some(pattern => matchDomainPattern(url, pattern))
}

function isFullRuntimeAutoInjectFrameUrl(url: string | undefined): url is string {
  if (isFullRuntimeAutoInjectUrl(url))
    return true
  try {
    return !!url && IFRAME_FULL_RUNTIME_AUTO_INJECT_HOSTS.has(new URL(url).hostname.toLowerCase())
  }
  catch {
    return false
  }
}

async function getShouldInjectHostContentIntoTabIframes(
  tabId: number,
  options: InjectHostContentIntoTabIframesOptions = {},
): Promise<boolean> {
  const requirePageTranslationEnabled = options.requirePageTranslationEnabled ?? true
  return requirePageTranslationEnabled ? await getPageTranslationEnabled(tabId) : true
}

async function injectHostContentIntoFrame(
  details: FrameInjectionDetails,
  frames?: FrameInfo[],
) {
  const documentKey = getDocumentInjectionKey(details)
  // Include documents that manifest matching cannot reach.
  // The rich editor bridge must be ready before the isolated input handler.
  const filesToInject = [INPUT_INJECTOR_SCRIPT_FILE, INPUT_TRANSLATION_SCRIPT_FILE, HOST_CONTENT_SCRIPT_FILE].filter((file) => {
    const scriptDocumentKey = getScriptDocumentInjectionKey(details, file)
    const scriptFrameKey = getScriptFrameInjectionKey(details, file)
    return !pendingScriptDocumentKeys.has(scriptDocumentKey)
      && injectedDocumentKeysByFrameAndScript.get(scriptFrameKey) !== documentKey
  })

  if (filesToInject.length === 0) {
    return
  }

  for (const file of filesToInject) {
    pendingScriptDocumentKeys.add(getScriptDocumentInjectionKey(details, file))
  }

  try {
    try {
      const frameSnapshot = frames === undefined ? await getFrameSnapshot(details.tabId) : frames
      const liveFrameIds = new Set(frameSnapshot.map(frame => frame.frameId))
      liveFrameIds.add(details.frameId)
      pruneInjectedFrames(details.tabId, liveFrameIds)
    }
    catch (error) {
      logger.error("[Background][IframeInjection] Failed to resolve iframe injection prerequisites", error)
      return
    }

    try {
      const target = getInjectionTarget(details) as Parameters<typeof browser.scripting.executeScript>[0]["target"]

      for (const file of filesToInject) {
        if (file === HOST_CONTENT_SCRIPT_FILE) {
          await browser.scripting.executeScript({ target, func: () => {
            window.__READOMI_HOVER_ONLY__ = false
            window.__READOMI_ENABLE_FRAME_SUBTITLES__?.()
          } })
        }
        await browser.scripting.executeScript({
          target,
          files: [file],
          world: file === INPUT_INJECTOR_SCRIPT_FILE ? "MAIN" : "ISOLATED",
        })

        injectedDocumentKeysByFrameAndScript.set(
          getScriptFrameInjectionKey(details, file),
          documentKey,
        )
      }
    }
    catch (error) {
      logger.warn("[Background][IframeInjection] Failed to inject iframe content scripts", error)
    }
  }
  finally {
    for (const file of filesToInject) {
      pendingScriptDocumentKeys.delete(getScriptDocumentInjectionKey(details, file))
    }
  }
}

export async function injectHostContentIntoTabIframes(
  tabId: number,
  options: InjectHostContentIntoTabIframesOptions = {},
) {
  let shouldInject: boolean
  try {
    shouldInject = await getShouldInjectHostContentIntoTabIframes(tabId, options)
  }
  catch (error) {
    logger.warn("[Background][IframeInjection] Failed to resolve iframe injection state", error)
    return
  }

  if (!shouldInject)
    return

  let frames: FrameInfo[]
  try {
    frames = await getFrameSnapshot(tabId)
  }
  catch (error) {
    logger.error("[Background][IframeInjection] Failed to resolve tab iframe injection prerequisites", error)
    return
  }

  const liveFrameIds = new Set(frames.map(frame => frame.frameId))
  pruneInjectedFrames(tabId, liveFrameIds)

  await Promise.all(frames
    .filter(frame => frame.frameId !== 0)
    .map(frame => injectHostContentIntoFrame({
      tabId,
      frameId: frame.frameId,
      url: frame.url,
    }, frames)))
}

export function setupIframeInjection() {
  onMessage("activateHoverFrame", async ({ sender }) => {
    const tabId = sender?.tab?.id
    const frameId = sender?.frameId
    if (tabId === undefined || !frameId || await isTabSiteDisabled(tabId))
      return
    const target = getInjectionTarget({ tabId, frameId, documentId: sender?.documentId })
    await browser.scripting.executeScript({ target, func: () => {
      window.__READOMI_HOVER_ONLY__ ??= true
    } })
    await browser.scripting.executeScript({ target, files: [HOST_CONTENT_SCRIPT_FILE] })
  })
  browser.tabs.onRemoved.addListener(clearTabDocumentState)
  browser.webNavigation.onBeforeNavigate.addListener((details) => {
    if (details.frameId === 0) {
      clearTabDocumentState(details.tabId)
      if (isFullRuntimeAutoInjectUrl(details.url)) {
        fullRuntimeAutoInjectUrlByTab.set(details.tabId, details.url)
      }
      return
    }

    clearFrameInjectedDocumentState(details.tabId, details.frameId)
  })

  // Only page translation eagerly injects host content into newly completed
  // subframes.
  browser.webNavigation.onCompleted.addListener(async (details) => {
    if (details.frameId === 0) {
      if (!isFullRuntimeAutoInjectUrl(details.url)) {
        fullRuntimeAutoInjectUrlByTab.delete(details.tabId)
        return
      }

      fullRuntimeAutoInjectUrlByTab.set(details.tabId, details.url)
      await injectHostContentIntoTabIframes(details.tabId, { requirePageTranslationEnabled: false })
      return
    }

    const fullRuntimeAutoInjectUrl = fullRuntimeAutoInjectUrlByTab.get(details.tabId)
      ?? (isFullRuntimeAutoInjectFrameUrl(details.url) ? details.url : undefined)
    if (fullRuntimeAutoInjectUrl) {
      await injectHostContentIntoFrame(details)
      return
    }

    let shouldInject: boolean
    try {
      shouldInject = await getShouldInjectHostContentIntoTabIframes(details.tabId)
      if (!shouldInject)
        return
    }
    catch (error) {
      logger.warn("[Background][IframeInjection] Failed to resolve iframe injection state", error)
      return
    }

    await injectHostContentIntoFrame(details)
  })
}
